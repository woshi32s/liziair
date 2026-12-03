/* ==========================================================================
   desktop/video-exporter.js —— 离屏视频渲染 + 本机 ffmpeg 合成 MP4 引擎

   核心链路：
     1. 准备本地临时音频（写入 audioBytes 或下载 audioUrl）
     2. 起一个仅监听 127.0.0.1 的临时 Range 音频服务（零延迟 seek + 无跨域污染）
     3. 启动不可见 offscreen BrowserWindow 加载 /tools/video-export/render.html
     4. 收到 vexp:render-start 后，按高精度单调时钟以恒定帧率把 BGRA 原始帧
        喂给 ffmpeg pipe:0，同时直取原音频对应片段合成为 H.264 + AAC MP4
     5. 支持随时取消、超时中止与应用退出时的全量清理
   ========================================================================== */
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const https = require('node:https');
const zlib = require('node:zlib');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const READY_TIMEOUT_MS = 15000;
const START_TIMEOUT_MS = 20000;
const DOWNLOAD_TIMEOUT_MS = 30000;
const FFMPEG_DOWNLOAD_TIMEOUT_MS = 30000;
const FFMPEG_PROGRESS_THROTTLE_MS = 150;
const MAX_REDIRECTS = 5;

const FFMPEG_WIN32_SOURCES = [
  {
    type: 'tgz',
    url: 'https://registry.npmmirror.com/@ffmpeg-installer/win32-x64/-/win32-x64-4.1.0.tgz',
    label: '国内镜像主线',
  },
  {
    type: 'raw',
    url: 'https://cdn.npmmirror.com/binaries/ffmpeg-static/b6.0/ffmpeg-win32-x64',
    label: '国内镜像备用',
  },
];

const AUDIO_MIME = {
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  aac: 'audio/aac',
  opus: 'audio/opus',
  webm: 'audio/webm',
};

let cachedFfmpegPath = '';
let appRef = null;

function probeFfmpeg(bin) {
  if (!bin || typeof bin !== 'string') return false;
  try {
    const r = spawnSync(bin, ['-version'], { windowsHide: true, timeout: 3000 });
    return !r.error && r.status === 0;
  } catch {
    return false;
  }
}

/** 按优先级检测并缓存可用的 ffmpeg 路径 */
function findFfmpeg(appOverride) {
  if (cachedFfmpegPath) {
    if (cachedFfmpegPath === 'ffmpeg' || fs.existsSync(cachedFfmpegPath)) {
      return cachedFfmpegPath;
    }
    cachedFfmpegPath = '';
  }

  const exeName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [];
  const pushUnique = (p) => {
    if (!p || typeof p !== 'string') return;
    const trimmed = p.trim();
    if (!trimmed) return;
    if (!candidates.includes(trimmed)) candidates.push(trimmed);
  };

  /* 1. 环境变量 FFMPEG_PATH */
  pushUnique(process.env.FFMPEG_PATH);

  /* 2. userData/bin 自动下载目录 */
  const targetApp = appOverride || appRef;
  if (targetApp && typeof targetApp.getPath === 'function') {
    try {
      pushUnique(path.join(targetApp.getPath('userData'), 'bin', exeName));
    } catch { /* ignore */ }
  }

  /* 3. 打包资源路径 / runtime 目录 */
  if (process.resourcesPath) {
    pushUnique(path.join(process.resourcesPath, 'ffmpeg', exeName));
  }
  pushUnique(path.join(__dirname, '..', 'runtime', 'ffmpeg', exeName));

  /* 4. 常见本机路径（Windows） */
  if (process.platform === 'win32') {
    pushUnique('C:\\Users\\86186\\AppData\\Local\\Programs\\Python\\Python313\\Scripts\\ffmpeg.exe');
    if (process.env.LOCALAPPDATA) {
      pushUnique(path.join(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Python313', 'Scripts', 'ffmpeg.exe'));
    }
  }

  for (const p of candidates) {
    try {
      if (fs.existsSync(p) && probeFfmpeg(p)) {
        cachedFfmpegPath = p;
        return cachedFfmpegPath;
      }
    } catch { /* 继续检测下一个候选 */ }
  }

  /* 5. 系统 PATH 中的 ffmpeg */
  if (probeFfmpeg('ffmpeg')) {
    cachedFfmpegPath = 'ffmpeg';
    return cachedFfmpegPath;
  }

  return '';
}

/** 解析 PAX 扩展头中的 path= 字段（按 UTF-8 字节长度切分） */
function parsePaxPath(paxBuf) {
  let pos = 0;
  while (pos < paxBuf.length) {
    const sp = paxBuf.indexOf(0x20, pos); // ' '
    if (sp < 0) break;
    const len = parseInt(paxBuf.subarray(pos, sp).toString('ascii'), 10);
    if (!Number.isFinite(len) || len <= 0 || pos + len > paxBuf.length) break;
    const body = paxBuf.subarray(sp + 1, pos + len).toString('utf8').replace(/\r?\n$/, '');
    if (body.startsWith('path=')) {
      return body.slice(5);
    }
    pos += len;
  }
  return '';
}

/**
 * 纯 Node 内置从 .tgz 中提取以 targetEndsWith 结尾的常规文件（零第三方依赖）
 * 使用 zlib.gunzipSync + 标准 512 字节 POSIX/USTAR TAR 头解析（支持 prefix 与 PAX 跳过）
 */
function extractFileFromTgz(tgzPath, targetEndsWith, destPath) {
  const needle = String(targetEndsWith || '').replace(/\\/g, '/').toLowerCase();
  if (!needle) {
    throw new Error('缺少待提取的目标文件名');
  }

  const gzBuf = fs.readFileSync(tgzPath);
  const buf = zlib.gunzipSync(gzBuf);
  let off = 0;
  let paxPath = '';
  let gnuLongName = '';

  while (off + 512 <= buf.length) {
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (buf[off + i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const nameRaw = buf.subarray(off, off + 100).toString('utf8').replace(/\0.*$/, '');
    const sizeField = buf.subarray(off + 124, off + 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = sizeField ? parseInt(sizeField, 8) : 0;
    if (!Number.isFinite(size) || size < 0) {
      throw new Error('压缩包 TAR 头部文件大小字段无效');
    }

    const typeByte = buf[off + 156];
    const typeFlag = typeByte === 0 ? '\0' : String.fromCharCode(typeByte);
    const prefix = buf.subarray(off + 345, off + 500).toString('utf8').replace(/\0.*$/, '');

    const dataStart = off + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > buf.length) {
      throw new Error('压缩包 TAR 数据不完整');
    }
    const nextOff = dataStart + Math.ceil(size / 512) * 512;

    if (typeFlag === 'x') {
      paxPath = parsePaxPath(buf.subarray(dataStart, dataEnd));
      off = nextOff;
      continue;
    }
    if (typeFlag === 'g') {
      off = nextOff;
      continue;
    }
    if (typeFlag === 'L') {
      gnuLongName = buf.subarray(dataStart, dataEnd).toString('utf8').replace(/\0.*$/, '');
      off = nextOff;
      continue;
    }

    const baseName = prefix ? `${prefix}/${nameRaw}` : nameRaw;
    const entryName = (paxPath || gnuLongName || baseName).replace(/\\/g, '/');
    paxPath = '';
    gnuLongName = '';

    if ((typeFlag === '0' || typeFlag === '\0') && size > 0 && entryName.toLowerCase().endsWith(needle)) {
      fs.writeFileSync(destPath, buf.subarray(dataStart, dataEnd));
      return true;
    }

    off = nextOff;
  }

  throw new Error(`压缩包中未找到目标文件：${targetEndsWith}`);
}

/** 带实时进度回调与取消支持的二进制流下载（支持 HTTP/HTTPS 301/302 重定向） */
function downloadBinaryWithProgress(rawUrl, destPath, opts = {}, redirectsLeft = MAX_REDIRECTS) {
  const { ctx, onProgress, timeoutMs = FFMPEG_DOWNLOAD_TIMEOUT_MS } = opts;
  return new Promise((resolve, reject) => {
    if (ctx && ctx.canceled) {
      reject(new Error('已取消导出'));
      return;
    }

    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      reject(new Error('无效的下载地址'));
      return;
    }

    const client = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    let fileStream = null;
    let activeRes = null;

    const cleanupCancel = () => {
      if (ctx && typeof ctx.offCancel === 'function') ctx.offCancel(onCancel);
    };

    const finish = (err) => {
      if (settled) return;
      settled = true;
      cleanupCancel();
      if (err) {
        if (activeRes) {
          try { activeRes.destroy(); } catch {}
          activeRes = null;
        }
        if (fileStream) {
          const fsRef = fileStream;
          fileStream = null;
          let closed = false;
          const doneErr = () => {
            if (closed) return;
            closed = true;
            reject(err);
          };
          fsRef.once('close', doneErr);
          try { fsRef.destroy(); } catch {}
          setTimeout(doneErr, 150);
        } else {
          reject(err);
        }
      } else {
        resolve();
      }
    };

    const req = client.get(parsed, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: '*/*',
      },
      timeout: timeoutMs,
    }, (res) => {
      activeRes = res;
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) {
          finish(new Error('下载重定向次数过多'));
          return;
        }
        let nextUrl;
        try {
          nextUrl = new URL(res.headers.location, parsed).href;
        } catch {
          finish(new Error('下载重定向地址无效'));
          return;
        }
        cleanupCancel();
        settled = true;
        downloadBinaryWithProgress(nextUrl, destPath, opts, redirectsLeft - 1).then(resolve, reject);
        return;
      }

      if (status < 200 || status >= 300) {
        res.resume();
        finish(new Error(`HTTP ${status}`));
        return;
      }

      const totalBytes = Number(res.headers['content-length']) || 0;
      let receivedBytes = 0;

      fileStream = fs.createWriteStream(destPath);
      fileStream.on('error', (err) => {
        finish(new Error(`写入临时文件失败：${err.message}`));
      });
      res.on('data', (chunk) => {
        receivedBytes += chunk.length;
        if (typeof onProgress === 'function') {
          try { onProgress(receivedBytes, totalBytes); } catch { /* ignore */ }
        }
      });
      res.on('error', (err) => {
        finish(new Error(`网络传输中断：${err.message}`));
      });
      res.on('aborted', () => {
        if (!settled) finish(new Error('网络连接异常中断'));
      });
      fileStream.on('close', () => {
        if (!settled) {
          if (totalBytes > 0 && receivedBytes < totalBytes) {
            finish(new Error('文件下载不完整'));
          } else {
            finish(null);
          }
        }
      });
      res.pipe(fileStream);
    });

    const onCancel = () => {
      try { req.destroy(); } catch {}
      finish(new Error('已取消导出'));
    };
    if (ctx && typeof ctx.onCancel === 'function') {
      ctx.onCancel(onCancel);
    }

    req.on('timeout', () => {
      try { req.destroy(); } catch {}
      finish(new Error('网络下载超时'));
    });
    req.on('error', (err) => {
      finish(new Error(`网络请求失败：${err.message}`));
    });
  });
}

function sanitizeFilename(raw) {
  let name = String(raw || '').trim();
  if (/\.mp4$/i.test(name)) name = name.slice(0, -4);
  name = name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!name) name = 'lizi-export';
  if (name.length > 140) name = name.slice(0, 140).replace(/[. ]+$/g, '') || 'lizi-export';
  return name;
}

function resolveUniqueMp4Path(outputDir, rawFilename) {
  const base = sanitizeFilename(rawFilename);
  let candidate = path.join(outputDir, `${base}.mp4`);
  if (!fs.existsSync(candidate)) return candidate;
  for (let i = 2; i < 10000; i++) {
    candidate = path.join(outputDir, `${base}_${i}.mp4`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(outputDir, `${base}_${Date.now()}.mp4`);
}

function sanitizeExt(rawExt, fallbackUrl) {
  let ext = String(rawExt || '').trim().toLowerCase().replace(/^\./, '');
  if (!ext && typeof fallbackUrl === 'string') {
    try {
      const u = new URL(fallbackUrl, 'http://127.0.0.1');
      const m = u.pathname.match(/\.([a-z0-9]{2,5})$/i);
      if (m) ext = m[1].toLowerCase();
    } catch { /* ignore */ }
  }
  ext = ext.replace(/[^a-z0-9]/g, '');
  if (!ext || ext.length > 6) return 'mp3';
  return ext;
}

function toNodeBuffer(bytes) {
  if (!bytes) return null;
  if (Buffer.isBuffer(bytes)) return bytes;
  if (ArrayBuffer.isView(bytes)) return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes instanceof ArrayBuffer) return Buffer.from(bytes);
  if (Array.isArray(bytes)) return Buffer.from(bytes);
  return null;
}

function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch { /* ignore */ }
}

/** 下载远端或本地音频 URL 到临时文件（支持 301/302 重定向、最多 5 跳、30s 超时） */
function downloadAudioToFile(rawUrl, destPath, ctx, redirectsLeft = MAX_REDIRECTS) {
  return new Promise((resolve, reject) => {
    if (ctx.canceled) {
      reject(new Error('已取消导出'));
      return;
    }

    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      reject(new Error('无效的音频地址'));
      return;
    }

    const client = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    let fileStream = null;

    const finish = (err) => {
      if (settled) return;
      settled = true;
      ctx.offCancel(onCancel);
      if (fileStream) {
        try { fileStream.destroy(); } catch {}
        fileStream = null;
      }
      if (err) reject(err);
      else resolve();
    };

    const req = client.get(parsed, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: '*/*',
      },
      timeout: DOWNLOAD_TIMEOUT_MS,
    }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) {
          finish(new Error('音频下载重定向次数过多'));
          return;
        }
        let nextUrl;
        try {
          nextUrl = new URL(res.headers.location, parsed).href;
        } catch {
          finish(new Error('音频重定向地址无效'));
          return;
        }
        ctx.offCancel(onCancel);
        settled = true;
        downloadAudioToFile(nextUrl, destPath, ctx, redirectsLeft - 1).then(resolve, reject);
        return;
      }

      if (status < 200 || status >= 300) {
        res.resume();
        finish(new Error(`音频下载失败（HTTP ${status}）`));
        return;
      }

      fileStream = fs.createWriteStream(destPath);
      fileStream.on('error', (err) => {
        try { res.destroy(); } catch {}
        finish(new Error(`写入临时音频失败：${err.message}`));
      });
      res.on('error', (err) => {
        finish(new Error(`音频流中断：${err.message}`));
      });
      fileStream.on('finish', () => finish(null));
      res.pipe(fileStream);
    });

    const onCancel = () => {
      try { req.destroy(); } catch {}
      finish(new Error('已取消导出'));
    };
    ctx.onCancel(onCancel);

    req.on('timeout', () => {
      try { req.destroy(); } catch {}
      finish(new Error('音频下载超时（30s）'));
    });
    req.on('error', (err) => {
      finish(new Error(`音频下载出错：${err.message}`));
    });
  });
}

/** 启动仅监听 127.0.0.1 的临时本地 Range 音频服务 */
function startLocalAudioServer(filePath, ext) {
  return new Promise((resolve, reject) => {
    let fileSize = 0;
    try {
      fileSize = fs.statSync(filePath).size;
    } catch (err) {
      reject(new Error(`读取临时音频失败：${err.message}`));
      return;
    }
    const mime = AUDIO_MIME[ext] || 'application/octet-stream';

    const server = http.createServer((req, res) => {
      const reqPath = (req.url || '/').split('?')[0];
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Range');
      res.setHeader('Cache-Control', 'no-store');

      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (reqPath !== '/audio' || (req.method !== 'GET' && req.method !== 'HEAD')) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }

      const rangeHeader = req.headers.range;
      if (rangeHeader) {
        const m = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim());
        if (!m) {
          res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
          res.end();
          return;
        }
        let start;
        let end;
        if (m[1] === '' && m[2] !== '') {
          const suffix = Number(m[2]);
          start = Math.max(0, fileSize - suffix);
          end = fileSize - 1;
        } else {
          start = Number(m[1] || 0);
          end = m[2] !== '' ? Math.min(fileSize - 1, Number(m[2])) : fileSize - 1;
        }
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= fileSize || start > end) {
          res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
          res.end();
          return;
        }
        const chunkLen = end - start + 1;
        res.writeHead(206, {
          'Content-Type': mime,
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          'Content-Length': String(chunkLen),
        });
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        const rs = fs.createReadStream(filePath, { start, end });
        rs.on('error', () => { try { res.destroy(); } catch {} });
        res.on('close', () => { try { rs.destroy(); } catch {} });
        rs.pipe(res);
        return;
      }

      res.writeHead(200, {
        'Content-Type': mime,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(fileSize),
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const rs = fs.createReadStream(filePath);
      rs.on('error', () => { try { res.destroy(); } catch {} });
      res.on('close', () => { try { rs.destroy(); } catch {} });
      rs.pipe(res);
    });

    server.on('error', (err) => reject(err));
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr && typeof addr === 'object' ? addr.port : 0 });
    });
  });
}

function closeServer(server) {
  if (!server) return;
  try {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  } catch { /* ignore */ }
  try { server.close(); } catch { /* ignore */ }
}

function sleepCancellable(ms, ctx) {
  return new Promise((resolve) => {
    if (ctx.canceled || ms <= 0) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      ctx.offCancel(onCancel);
      resolve();
    }, ms);
    const onCancel = () => {
      clearTimeout(timer);
      ctx.offCancel(onCancel);
      resolve();
    };
    ctx.onCancel(onCancel);
  });
}

function waitImmediate() {
  return new Promise((resolve) => setImmediate(resolve));
}

function waitDrainOrClose(ff, ctx) {
  return new Promise((resolve) => {
    if (ctx.canceled || !ff || !ff.stdin || ff.stdin.destroyed || ff.stdin.writableEnded) {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      ctx.offCancel(finish);
      if (ff.stdin) {
        ff.stdin.removeListener('drain', finish);
        ff.stdin.removeListener('close', finish);
        ff.stdin.removeListener('error', finish);
      }
      ff.removeListener('exit', finish);
      ff.removeListener('error', finish);
      resolve();
    };
    ctx.onCancel(finish);
    ff.stdin.once('drain', finish);
    ff.stdin.once('close', finish);
    ff.stdin.once('error', finish);
    ff.once('exit', finish);
    ff.once('error', finish);
  });
}

function createJobContext() {
  const cancelFns = new Set();
  return {
    canceled: false,
    recWin: null,
    ff: null,
    audioServer: null,
    tempAudioPath: '',
    outputPath: '',
    completed: false,
    onCancel(fn) {
      if (typeof fn !== 'function') return;
      if (this.canceled) {
        try { fn(); } catch {}
        return;
      }
      cancelFns.add(fn);
    },
    offCancel(fn) {
      cancelFns.delete(fn);
    },
    triggerCancel() {
      if (this.canceled) return;
      this.canceled = true;
      for (const fn of [...cancelFns]) {
        try { fn(); } catch {}
      }
      cancelFns.clear();
    },
  };
}

function registerVideoExporter({ app, ipcMain, BrowserWindow, dialog, shell, getWin, getServerPort, log }) {
  if (app) appRef = app;
  const logger = typeof log === 'function' ? log : (...a) => console.log('[vexp]', ...a);
  let activeCtx = null;
  let activeFfmpegDownload = null;

  function emitProgress(payload) {
    try {
      const win = typeof getWin === 'function' ? getWin() : null;
      if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
        win.webContents.send('vexp:progress', payload);
      }
    } catch { /* ignore */ }
  }

  /**
   * 静默自动获取精简 FFmpeg（单例并发锁，支持双阿里云镜像互备与随时取消）
   */
  function ensureFfmpeg(emitProgressFn, ctx) {
    const existing = findFfmpeg(app);
    if (existing) return Promise.resolve(existing);

    if (ctx && ctx.canceled) {
      return Promise.reject(new Error('已取消导出'));
    }
    if (process.platform !== 'win32') {
      return Promise.reject(new Error('未检测到 ffmpeg，无法合成 MP4'));
    }
    if (!app || typeof app.getPath !== 'function') {
      return Promise.reject(new Error('自动获取视频编码组件失败（请检查网络连接后重试）'));
    }

    if (!activeFfmpegDownload) {
      const dlCtx = createJobContext();
      const listeners = new Set();
      const broadcast = (payload) => {
        for (const fn of [...listeners]) {
          try { fn(payload); } catch { /* ignore */ }
        }
      };

      const workerPromise = (async () => {
        const binDir = path.join(app.getPath('userData'), 'bin');
        fs.mkdirSync(binDir, { recursive: true });
        const destExe = path.join(binDir, 'ffmpeg.exe');
        const tmpExe = `${destExe}.tmp`;
        const tmpTgz = `${destExe}.tgz.tmp`;

        for (const source of FFMPEG_WIN32_SOURCES) {
          if (dlCtx.canceled) throw new Error('已取消导出');
          safeUnlink(tmpTgz);
          safeUnlink(tmpExe);

          logger(`[vexp] 开始自动获取 ffmpeg（${source.label}）：${source.url}`);
          let lastEmitAt = 0;
          broadcast({
            stage: 'downloading',
            progress: 0.02,
            message: '首次使用，正在自动获取视频编码组件（0%）…',
          });

          const onProgress = (receivedBytes, totalBytes) => {
            if (dlCtx.canceled) return;
            const now = Date.now();
            if (now - lastEmitAt < FFMPEG_PROGRESS_THROTTLE_MS && !(totalBytes > 0 && receivedBytes >= totalBytes)) {
              return;
            }
            lastEmitAt = now;
            const ratio = totalBytes > 0 ? Math.max(0, Math.min(1, receivedBytes / totalBytes)) : 0;
            const pct = Math.round(ratio * 100);
            const message = totalBytes > 0
              ? `首次使用，正在自动获取视频编码组件（${pct}%）…`
              : `首次使用，正在自动获取视频编码组件（${(receivedBytes / 1048576).toFixed(1)} MB）…`;
            broadcast({
              stage: 'downloading',
              progress: 0.02 + 0.12 * ratio,
              message,
            });
          };

          try {
            if (source.type === 'tgz') {
              await downloadBinaryWithProgress(source.url, tmpTgz, {
                ctx: dlCtx,
                onProgress,
                timeoutMs: FFMPEG_DOWNLOAD_TIMEOUT_MS,
              });
              if (dlCtx.canceled) throw new Error('已取消导出');
              broadcast({
                stage: 'downloading',
                progress: 0.14,
                message: '正在解压并校验视频编码组件…',
              });
              extractFileFromTgz(tmpTgz, 'ffmpeg.exe', tmpExe);
              safeUnlink(tmpTgz);
            } else {
              await downloadBinaryWithProgress(source.url, tmpExe, {
                ctx: dlCtx,
                onProgress,
                timeoutMs: FFMPEG_DOWNLOAD_TIMEOUT_MS,
              });
              if (dlCtx.canceled) throw new Error('已取消导出');
              broadcast({
                stage: 'downloading',
                progress: 0.14,
                message: '正在校验视频编码组件…',
              });
            }

            if (dlCtx.canceled) throw new Error('已取消导出');

            const check = spawnSync(tmpExe, ['-version'], { windowsHide: true, timeout: 5000 });
            if (check.error || check.status !== 0) {
              throw new Error(`ffmpeg 校验未通过（status=${check.status}）`);
            }

            try {
              fs.renameSync(tmpExe, destExe);
            } catch {
              safeUnlink(destExe);
              fs.renameSync(tmpExe, destExe);
            }

            cachedFfmpegPath = destExe;
            logger(`[vexp] 自动获取 ffmpeg 成功（${source.label}）：`, destExe);
            return destExe;
          } catch (err) {
            safeUnlink(tmpTgz);
            safeUnlink(tmpExe);
            if (dlCtx.canceled) throw new Error('已取消导出');
            const reason = (err && err.message) ? err.message : String(err);
            logger(`[vexp] 自动获取 ffmpeg 失败（${source.label}）：`, reason);
          }
        }

        safeUnlink(tmpTgz);
        safeUnlink(tmpExe);
        throw new Error('自动获取视频编码组件失败（请检查网络连接后重试）');
      })().finally(() => {
        activeFfmpegDownload = null;
      });

      /* 避免所有等待者取消后 workerPromise 触发 unhandledRejection */
      workerPromise.catch(() => {});

      activeFfmpegDownload = {
        dlCtx,
        listeners,
        waiters: 0,
        promise: workerPromise,
      };
    }

    const dl = activeFfmpegDownload;
    const listener = typeof emitProgressFn === 'function' ? emitProgressFn : null;
    if (listener) dl.listeners.add(listener);
    dl.waiters += 1;

    return new Promise((resolve, reject) => {
      let settled = false;

      const detach = () => {
        if (listener) dl.listeners.delete(listener);
        if (ctx && typeof ctx.offCancel === 'function') ctx.offCancel(onCallerCancel);
        dl.waiters = Math.max(0, dl.waiters - 1);
      };

      const onCallerCancel = () => {
        if (settled) return;
        settled = true;
        detach();
        if (dl.waiters === 0) dl.dlCtx.triggerCancel();
        reject(new Error('已取消导出'));
      };

      if (ctx && typeof ctx.onCancel === 'function') {
        ctx.onCancel(onCallerCancel);
      }

      dl.promise.then(
        (ffmpegPath) => {
          if (settled) return;
          settled = true;
          detach();
          resolve(ffmpegPath);
        },
        (err) => {
          if (settled) return;
          settled = true;
          detach();
          reject(err);
        }
      );
    });
  }

  function destroyResources(ctx, removeOutput) {
    if (!ctx) return;
    if (ctx.recWin) {
      try {
        if (!ctx.recWin.isDestroyed()) ctx.recWin.destroy();
      } catch { /* ignore */ }
      ctx.recWin = null;
    }
    if (ctx.ff) {
      try {
        if (ctx.ff.stdin && !ctx.ff.stdin.destroyed) ctx.ff.stdin.destroy();
      } catch { /* ignore */ }
      try {
        if (ctx.ff.exitCode === null && !ctx.ff.killed) ctx.ff.kill('SIGKILL');
      } catch { /* ignore */ }
      ctx.ff = null;
    }
    if (ctx.audioServer) {
      closeServer(ctx.audioServer);
      ctx.audioServer = null;
    }
    if (ctx.tempAudioPath) {
      safeUnlink(ctx.tempAudioPath);
      ctx.tempAudioPath = '';
    }
    if (removeOutput && !ctx.completed && ctx.outputPath) {
      safeUnlink(ctx.outputPath);
    }
  }

  function cancel(silent = false) {
    const ctx = activeCtx;
    if (!ctx) return false;
    ctx.triggerCancel();
    destroyResources(ctx, true);
    if (!silent) emitProgress({ stage: 'canceled' });
    return true;
  }

  function cleanup() {
    cancel(true);
    if (activeFfmpegDownload && activeFfmpegDownload.dlCtx) {
      try { activeFfmpegDownload.dlCtx.triggerCancel(); } catch { /* ignore */ }
    }
  }

  ipcMain.handle('vexp:capabilities', () => {
    const ffmpegPath = findFfmpeg(app);
    return {
      desktop: true,
      ffmpeg: !!ffmpegPath,
      ffmpegPath: ffmpegPath || '',
      autoDownload: process.platform === 'win32',
    };
  });

  ipcMain.handle('vexp:ensureFfmpeg', async () => {
    try {
      const ffmpegPath = await ensureFfmpeg(emitProgress, null);
      return { ok: true, ffmpegPath };
    } catch (err) {
      return { ok: false, error: (err && err.message) ? err.message : String(err) };
    }
  });

  ipcMain.handle('vexp:pickFolder', async () => {
    const win = typeof getWin === 'function' ? getWin() : null;
    const usable = win && !win.isDestroyed();
    const opts = {
      title: '选择视频保存文件夹',
      properties: ['openDirectory', 'createDirectory'],
    };
    const r = usable ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (!r || r.canceled || !Array.isArray(r.filePaths) || !r.filePaths.length) {
      return { canceled: true, dir: '' };
    }
    return { canceled: false, dir: r.filePaths[0] };
  });

  ipcMain.handle('vexp:openFolder', (_e, filePath) => {
    if (typeof filePath !== 'string' || !filePath.trim()) return false;
    const target = filePath.trim();
    try {
      if (!fs.existsSync(target)) return false;
      shell.showItemInFolder(target);
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle('vexp:openFile', async (_e, filePath) => {
    if (typeof filePath !== 'string' || !filePath.trim()) {
      return { ok: false, error: '无效的文件路径' };
    }
    const target = filePath.trim();
    try {
      if (!fs.existsSync(target)) {
        return { ok: false, error: '文件不存在或已被移动' };
      }
      const err = await shell.openPath(target);
      return { ok: !err, error: err || '' };
    } catch (e) {
      return { ok: false, error: (e && e.message) ? e.message : String(e) };
    }
  });

  ipcMain.handle('vexp:cancel', () => {
    const didCancel = cancel(false);
    return { ok: true, canceled: didCancel };
  });

  ipcMain.handle('vexp:start', async (_e, job) => {
    if (activeCtx) {
      return { ok: false, error: '当前已有视频导出任务正在进行中' };
    }
    if (!job || typeof job !== 'object') {
      return { ok: false, error: '无效的导出参数' };
    }

    const serverPort = typeof getServerPort === 'function' ? getServerPort() : 0;
    if (!serverPort) {
      return { ok: false, error: '本地服务尚未就绪' };
    }

    const outputDir = typeof job.outputDir === 'string' ? job.outputDir.trim() : '';
    if (!outputDir) {
      return { ok: false, error: '请选择视频保存文件夹' };
    }
    try {
      fs.mkdirSync(outputDir, { recursive: true });
    } catch (err) {
      return { ok: false, error: `无法创建保存目录：${err.message}` };
    }

    const outW = Math.max(320, Math.min(2560, Math.round(Number(job.width) || 1280) & ~1));
    const outH = Math.max(320, Math.min(2560, Math.round(Number(job.height) || 720) & ~1));
    const fps = Number(job.fps) === 60 ? 60 : 30;
    const startSec = Math.max(0, Number(job.startSec) || 0);
    const rawEndSec = Number(job.endSec);
    const clipDur = Math.max(1, Math.min(180, (Number.isFinite(rawEndSec) ? rawEndSec : startSec + 15) - startSec));
    const endSec = startSec + clipDur;
    const clipOffsetSec = Math.max(0, (Number(job.clipStartMs) || 0) / 1000);
    const audioStartSec = Math.max(0, startSec - clipOffsetSec);

    const outputPath = resolveUniqueMp4Path(outputDir, job.filename);
    const ctx = createJobContext();
    ctx.outputPath = outputPath;
    activeCtx = ctx;

    let onReadyIpc = null;
    let onStartIpc = null;
    let onEndIpc = null;
    let onErrorIpc = null;

    const detachIpcListeners = () => {
      if (onReadyIpc) { ipcMain.removeListener('vexp:render-ready', onReadyIpc); onReadyIpc = null; }
      if (onStartIpc) { ipcMain.removeListener('vexp:render-start', onStartIpc); onStartIpc = null; }
      if (onEndIpc) { ipcMain.removeListener('vexp:render-end', onEndIpc); onEndIpc = null; }
      if (onErrorIpc) { ipcMain.removeListener('vexp:render-error', onErrorIpc); onErrorIpc = null; }
    };

    try {
      /* ---- Step 1: 确认/自动静默获取 FFmpeg ---- */
      let ffmpegPath = findFfmpeg(app);
      let didDownloadFfmpeg = false;
      if (!ffmpegPath) {
        ffmpegPath = await ensureFfmpeg(emitProgress, ctx);
        didDownloadFfmpeg = true;
      }
      if (ctx.canceled) throw new Error('已取消导出');

      /* ---- Step 2: 准备本地临时音频文件 ---- */
      emitProgress({ stage: 'preparing', progress: didDownloadFfmpeg ? 0.14 : 0.05 });
      const ext = sanitizeExt(job.audioExt, job.audioUrl);
      const tempAudioPath = path.join(
        os.tmpdir(),
        `lizi-vexp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`
      );
      ctx.tempAudioPath = tempAudioPath;

      const audioBuf = toNodeBuffer(job.audioBytes);
      if (audioBuf && audioBuf.length > 0) {
        await fs.promises.writeFile(tempAudioPath, audioBuf);
      } else if (typeof job.audioUrl === 'string' && job.audioUrl.trim()) {
        const resolvedAudioUrl = new URL(job.audioUrl.trim(), `http://127.0.0.1:${serverPort}`).href;
        await downloadAudioToFile(resolvedAudioUrl, tempAudioPath, ctx);
      } else {
        throw new Error('缺少音频源，无法导出视频');
      }

      if (ctx.canceled) throw new Error('已取消导出');

      const audioStat = await fs.promises.stat(tempAudioPath).catch(() => null);
      if (!audioStat || !audioStat.isFile() || audioStat.size <= 1024) {
        throw new Error('音频文件无效或下载不完整');
      }

      /* ---- Step 3: 启动临时本地 Range 音频服务 ---- */
      const { server: audioServer, port: audioPort } = await startLocalAudioServer(tempAudioPath, ext);
      ctx.audioServer = audioServer;
      if (ctx.canceled) throw new Error('已取消导出');

      /* ---- Step 4: 启动后台离屏 BrowserWindow ---- */
      emitProgress({ stage: 'warmup', progress: didDownloadFfmpeg ? 0.15 : 0.12 });
      const recWin = new BrowserWindow({
        width: outW,
        height: outH,
        useContentSize: true,
        show: false,
        frame: false,
        backgroundColor: '#000000',
        webPreferences: {
          offscreen: true,
          preload: path.join(__dirname, 'video-render-preload.js'),
          contextIsolation: true,
          nodeIntegration: false,
          backgroundThrottling: false,
          autoplayPolicy: 'no-user-gesture-required',
        },
      });
      ctx.recWin = recWin;
      recWin.webContents.setFrameRate(fps);

      let latestFrame = null;
      recWin.webContents.on('paint', (_ev, _dirty, image) => {
        if (!image) return;
        const sz = image.getSize();
        if (sz.width > 0 && sz.height > 0) {
          latestFrame = { buf: image.toBitmap(), w: sz.width, h: sz.height };
        }
      });

      let renderEnded = false;
      let renderErr = null;
      let readyResolve = null;
      let readyReject = null;
      let startResolve = null;
      let startReject = null;

      const failPending = (err) => {
        if (!renderErr) renderErr = err;
        if (readyReject) { readyReject(err); readyReject = null; readyResolve = null; }
        if (startReject) { startReject(err); startReject = null; startResolve = null; }
      };

      const readyPromise = new Promise((res, rej) => {
        readyResolve = res;
        readyReject = rej;
      });
      const startPromise = new Promise((res, rej) => {
        startResolve = res;
        startReject = rej;
      });
      /* 避免提前 reject 触发 unhandledRejection */
      readyPromise.catch(() => {});
      startPromise.catch(() => {});

      const targetContents = recWin.webContents;
      onReadyIpc = (ev) => {
        if (ev.sender !== targetContents) return;
        if (readyResolve) { readyResolve(); readyResolve = null; readyReject = null; }
      };
      onStartIpc = (ev, info) => {
        if (ev.sender !== targetContents) return;
        if (startResolve) { startResolve(info || {}); startResolve = null; startReject = null; }
      };
      onEndIpc = (ev) => {
        if (ev.sender !== targetContents) return;
        renderEnded = true;
      };
      onErrorIpc = (ev, msg) => {
        if (ev.sender !== targetContents) return;
        failPending(new Error(String(msg || '离屏渲染出错')));
      };

      ipcMain.on('vexp:render-ready', onReadyIpc);
      ipcMain.on('vexp:render-start', onStartIpc);
      ipcMain.on('vexp:render-end', onEndIpc);
      ipcMain.on('vexp:render-error', onErrorIpc);

      recWin.webContents.on('did-fail-load', (_ev, code, desc) => {
        if (code === -3) return; // ERR_ABORTED
        failPending(new Error(`录制页加载失败（${code}：${desc || ''}）`));
      });
      recWin.webContents.on('render-process-gone', (_ev, details) => {
        failPending(new Error(`离屏渲染进程异常退出（${(details && details.reason) || 'unknown'}）`));
      });

      const onCancelPending = () => failPending(new Error('已取消导出'));
      ctx.onCancel(onCancelPending);

      const renderUrl = `http://127.0.0.1:${serverPort}/tools/video-export/render.html`;
      await recWin.loadURL(renderUrl);

      /* 等待 render-ready（15s 超时） */
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('离屏渲染页初始化超时（15s）')), READY_TIMEOUT_MS);
        readyPromise.then(
          () => { clearTimeout(timer); resolve(); },
          (err) => { clearTimeout(timer); reject(err); }
        );
      });

      if (ctx.canceled) throw new Error('已取消导出');

      /* 下发任务（剥离原始大体积 audioBytes） */
      const { audioBytes: _omitBytes, ...safeJob } = job;
      recWin.webContents.send('vexp:job', {
        ...safeJob,
        width: outW,
        height: outH,
        fps,
        startSec,
        endSec,
        clipDur,
        localAudioUrl: `http://127.0.0.1:${audioPort}/audio`,
        serverOrigin: `http://127.0.0.1:${serverPort}`,
      });

      /* 等待 render-start（20s 超时） */
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('音频预热或形态启动超时（20s）')), START_TIMEOUT_MS);
        startPromise.then(
          (info) => { clearTimeout(timer); resolve(info); },
          (err) => { clearTimeout(timer); reject(err); }
        );
      });

      ctx.offCancel(onCancelPending);
      if (ctx.canceled) throw new Error('已取消导出');
      if (renderErr) throw renderErr;

      /* ---- Step 5: 首帧兜底 + 恒定帧率录制 ---- */
      if (!latestFrame) {
        const deadline = Date.now() + 1000;
        while (!latestFrame && !ctx.canceled && Date.now() < deadline) {
          await sleepCancellable(25, ctx);
        }
      }
      if (!latestFrame && !ctx.canceled && recWin && !recWin.isDestroyed()) {
        try {
          const img = await recWin.webContents.capturePage();
          const sz = img && img.getSize();
          if (sz && sz.width > 0 && sz.height > 0) {
            latestFrame = { buf: img.toBitmap(), w: sz.width, h: sz.height };
          }
        } catch { /* ignore */ }
      }
      if (ctx.canceled) throw new Error('已取消导出');
      if (!latestFrame || !latestFrame.buf || latestFrame.w <= 0 || latestFrame.h <= 0) {
        throw new Error('未能捕获到离屏渲染画面');
      }

      const inW = latestFrame.w;
      const inH = latestFrame.h;
      const expectedBytes = inW * inH * 4;
      let lastValidBuf = latestFrame.buf.length === expectedBytes
        ? latestFrame.buf
        : Buffer.alloc(expectedBytes);

      const vfFilter = (inW === outW && inH === outH)
        ? 'format=yuv420p'
        : `scale=${outW}:${outH}:flags=bilinear,format=yuv420p`;

      const ffArgs = [
        '-nostdin',
        '-y',
        '-f', 'rawvideo',
        '-pixel_format', 'bgra',
        '-video_size', `${inW}x${inH}`,
        '-framerate', String(fps),
        '-i', 'pipe:0',
        '-ss', audioStartSec.toFixed(3),
        '-t', clipDur.toFixed(3),
        '-i', tempAudioPath,
        '-map', '0:v:0',
        '-map', '1:a:0',
        '-dn', '-sn',
        '-vf', vfFilter,
        '-c:v', 'libx264',
        '-preset', 'veryfast',
        '-crf', '19',
        '-threads', '0',
        '-r', String(fps),
        '-c:a', 'aac',
        '-strict', '-2',
        '-b:a', '192k',
        '-ar', '48000',
        '-max_muxing_queue_size', '2048',
        '-movflags', '+faststart',
        '-shortest',
        outputPath,
      ];

      logger(`[vexp] 启动 ffmpeg ${inW}x${inH} -> ${outW}x${outH} @${fps}fps (${clipDur.toFixed(2)}s)`);
      const ff = spawn(ffmpegPath, ffArgs, {
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      ctx.ff = ff;

      const totalFrames = Math.max(1, Math.round(clipDur * fps));
      let stderrTail = '';
      let ffClosed = false;
      let ffSpawnErr = null;
      let ffExited = false;
      let encodingPhase = false;
      let lastFfStderrAt = Date.now();
      let lastEncEmitAt = 0;
      let lastEncodedFrames = 0;

      ff.stderr.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        lastFfStderrAt = Date.now();
        stderrTail += text;
        if (stderrTail.length > 2048) stderrTail = stderrTail.slice(-2048);

        const fm = text.match(/frame=\s*(\d+)/);
        if (fm) {
          const parsedF = parseInt(fm[1], 10);
          if (Number.isFinite(parsedF) && parsedF > lastEncodedFrames) {
            lastEncodedFrames = parsedF;
          }
        }
        if (encodingPhase && !ctx.canceled) {
          const nowMs = Date.now();
          if (nowMs - lastEncEmitAt >= 250) {
            lastEncEmitAt = nowMs;
            const ratio = Math.max(0, Math.min(1, lastEncodedFrames / totalFrames));
            const encProg = 0.90 + 0.09 * ratio;
            const msg = lastEncodedFrames >= totalFrames
              ? '正在封装 MP4 文件头…'
              : `正在合成音视频 MP4（已编码 ${Math.min(lastEncodedFrames, totalFrames)}/${totalFrames} 帧）…`;
            emitProgress({
              stage: 'encoding',
              progress: encProg,
              elapsed: clipDur,
              total: clipDur,
              message: msg,
            });
          }
        }
      });
      ff.stdin.on('error', () => { ffClosed = true; });
      ff.stdin.on('close', () => { ffClosed = true; });

      const ffExitPromise = new Promise((resolve) => {
        let settled = false;
        let exitGraceTimer = null;
        const finish = (code) => {
          if (settled) return;
          settled = true;
          ffExited = true;
          ffClosed = true;
          if (exitGraceTimer) { clearTimeout(exitGraceTimer); exitGraceTimer = null; }
          if (ctx.canceled) safeUnlink(outputPath);
          resolve(typeof code === 'number' ? code : -1);
        };
        ff.once('error', (err) => {
          ffSpawnErr = err;
          finish(-1);
        });
        ff.once('close', (code) => finish(code));
        /* Windows 下偶发子进程已退出但 stdio close 延迟/挂起，补 exit 兜底避免永久卡在合成 */
        ff.once('exit', (code) => {
          ffExited = true;
          ffClosed = true;
          if (!settled && !exitGraceTimer) {
            exitGraceTimer = setTimeout(() => finish(code), 450);
          }
        });
      });

      const frameNs = BigInt(Math.round(1e9 / fps));
      const minEarlyEndFrames = Math.max(1, totalFrames - Math.ceil(fps * 0.25));
      const recStartNs = process.hrtime.bigint();
      let written = 0;
      let lastProgressAt = 0;

      emitProgress({
        stage: 'recording',
        progress: 0.15,
        elapsed: 0,
        total: clipDur,
      });

      while (written < totalFrames && !ctx.canceled && !ffClosed && !renderErr) {
        const targetNs = recStartNs + BigInt(written) * frameNs;
        while (!ctx.canceled && !ffClosed && !renderErr) {
          const remainNs = targetNs - process.hrtime.bigint();
          if (remainNs <= 0n) break;
          if (remainNs > 2_000_000n) {
            const waitMs = Math.max(1, Math.floor(Number(remainNs) / 1e6) - 1);
            await sleepCancellable(waitMs, ctx);
          } else {
            await waitImmediate();
          }
        }

        if (ctx.canceled || ffClosed || renderErr) break;

        if (latestFrame && latestFrame.buf && latestFrame.buf.length === expectedBytes) {
          lastValidBuf = latestFrame.buf;
        }

        if (!ff.stdin.writable) {
          ffClosed = true;
          break;
        }
        const ok = ff.stdin.write(lastValidBuf);
        if (!ok) {
          await waitDrainOrClose(ff, ctx);
        }
        written += 1;

        const nowMs = Date.now();
        if (nowMs - lastProgressAt >= 200 || written === totalFrames) {
          lastProgressAt = nowMs;
          emitProgress({
            stage: 'recording',
            progress: 0.15 + 0.75 * (written / totalFrames),
            elapsed: written / fps,
            total: clipDur,
          });
        }

        /* 收到 render-end 且已写满至少 totalFrames - ceil(fps * 0.25) 时，补齐剩余尾帧后收尾 */
        if (renderEnded && written >= minEarlyEndFrames && written < totalFrames) {
          while (written < totalFrames && !ctx.canceled && !ffClosed && ff.stdin.writable) {
            const padOk = ff.stdin.write(lastValidBuf);
            if (!padOk) await waitDrainOrClose(ff, ctx);
            written += 1;
          }
          break;
        }
      }

      if (ctx.canceled) throw new Error('已取消导出');
      if (renderErr) throw renderErr;

      encodingPhase = true;
      lastFfStderrAt = Date.now();

      try {
        if (ff.stdin && !ff.stdin.destroyed && !ff.stdin.writableEnded) {
          ff.stdin.end();
        }
      } catch { /* ignore */ }

      emitProgress({
        stage: 'encoding',
        progress: 0.90 + 0.08 * Math.max(0, Math.min(1, lastEncodedFrames / totalFrames)),
        elapsed: clipDur,
        total: clipDur,
        message: '正在合成音视频 MP4…',
      });

      /* 录制帧已全部写完，立即销毁离屏窗口与临时音频服务释放 GPU/CPU 及文件句柄 */
      if (ctx.recWin) {
        try {
          if (!ctx.recWin.isDestroyed()) ctx.recWin.destroy();
        } catch { /* ignore */ }
        ctx.recWin = null;
      }
      if (ctx.audioServer) {
        closeServer(ctx.audioServer);
        ctx.audioServer = null;
      }

      /* 合成阶段心跳看门狗：若 ffmpeg 连续 45 秒无任何 stderr 输出且未退出，主动终止并报错，防止死锁 */
      let stallTimedOut = false;
      const stallTimer = setInterval(() => {
        if (ffExited || ctx.canceled) return;
        if (Date.now() - lastFfStderrAt > 45000) {
          stallTimedOut = true;
          try { if (ff.stdin && !ff.stdin.destroyed) ff.stdin.destroy(); } catch { /* ignore */ }
          try { if (ff.exitCode === null && !ff.killed) ff.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }, 3000);

      let exitCode = -1;
      try {
        exitCode = await ffExitPromise;
      } finally {
        clearInterval(stallTimer);
      }
      if (ctx.canceled) throw new Error('已取消导出');
      if (stallTimedOut) {
        const tail = stderrTail.trim().split(/\r?\n/).slice(-3).join(' | ');
        throw new Error(`视频合成超时无响应，请降低分辨率或重试${tail ? `（${tail}）` : ''}`);
      }

      const outExists = fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0;
      if (exitCode === 0 && outExists) {
        ctx.completed = true;
        emitProgress({
          stage: 'done',
          progress: 1,
          outputPath,
        });
        logger('[vexp] 导出完成：', outputPath);
        return { ok: true, outputPath };
      }

      safeUnlink(outputPath);
      const detail = ffSpawnErr
        ? ffSpawnErr.message
        : (stderrTail.trim().split(/\r?\n/).slice(-4).join(' | ') || `exit code ${exitCode}`);
      throw new Error(`ffmpeg 合成失败：${detail}`);
    } catch (err) {
      const msg = (err && err.message) ? err.message : String(err);
      if (ctx.canceled) {
        logger('[vexp] 导出已取消');
        return { ok: false, canceled: true, error: '已取消导出' };
      }
      logger('[vexp] 导出失败：', msg);
      emitProgress({ stage: 'error', error: msg });
      return { ok: false, error: msg };
    } finally {
      detachIpcListeners();
      destroyResources(ctx, !ctx.completed);
      if (activeCtx === ctx) activeCtx = null;
    }
  });

  return {
    cancel: () => cancel(false),
    cleanup,
  };
}

module.exports = {
  findFfmpeg,
  extractFileFromTgz,
  registerVideoExporter,
};

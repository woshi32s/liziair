/* ==========================================================================
   desktop/voice-swap.js —— 主进程 AI 换声双引擎管理器（RVC v2 + Seed-VC v2）
   --------------------------------------------------------------------------
   职责：
     1. 管理两套纯 ONNX 模型资产：
        - 模式 1（RVC v2 极速音色库）：contentvec_768l12.onnx + rmvpe.onnx + 预设/自定义音色 .onnx
        - 模式 2（Seed-VC v2 零样本克隆）：campplus/content/regulator/estimator/vocoder.onnx + mel_basis.npy
     2. 管理预设音色（咕咕嘎嘎、曼波）、用户导入的自定义 RVC .onnx 音色、以及零样本参考音色库
     3. 懒启动 worker_threads 推理线程（DirectML GPU 优先），串行调度推理任务，支持取消与空闲 5 分钟释放显存
     4. 提供原生文件选择器（导入 .onnx / 导入参考音频，仅本机试听不提供导出下载）
   ========================================================================== */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { Worker } = require('node:worker_threads');
const { dialog, shell } = require('electron');
const dsp = require('./voice-swap-dsp');

const IDLE_UNLOAD_MS = 5 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 45000;
const MAX_REDIRECTS = 8;

/* 独立模型资产仓库：不打进安装包，也不占用主仓；首次选用时从独立仓库 Release（多线国内加速）按需下载 */
const VOICE_RELEASE_BASE = (
  process.env.LIZI_VOICE_MODEL_BASE
  || 'https://github.com/woshi32s/liziair-models/releases/download/voiceswap-models'
).replace(/\/+$/, '');

const VOICE_PAN_URLS = {
  pan: 'https://pan.quark.cn/s/6c6e65f3ee4c',
  'pan-bd': 'https://pan.baidu.com/s/1crtOz-RxF6YyKLn9uxykWQ?pwd=lizi',
  github: 'https://github.com/woshi32s/liziair-models/releases/tag/voiceswap-models',
};

function buildVoiceReleaseSources(filename) {
  const raw = `${VOICE_RELEASE_BASE}/${filename}`;
  return [
    { label: '国内加速 1', url: `https://gh-proxy.com/${raw}` },
    { label: '国内加速 2', url: `https://gh-proxy.org/${raw}` },
    { label: 'GitHub 直连', url: raw },
  ];
}

/* 模式 1 共用底座（RVC v2）：优先走独立模型仓库国内多线加速，HF 兜底 */
const RVC_BASE_FILES = [
  {
    key: 'contentvec',
    filename: 'contentvec_768l12.onnx',
    minBytes: 200 * 1024 * 1024,
    label: 'ContentVec 语义编码器',
    sources: [
      ...buildVoiceReleaseSources('contentvec_768l12.onnx'),
      { label: 'HF 镜像', url: 'https://hf-mirror.com/TigreGotico/voiceclonnx-rvc/resolve/main/contentvec_768l12.onnx' },
      { label: 'HuggingFace 源站', url: 'https://huggingface.co/TigreGotico/voiceclonnx-rvc/resolve/main/contentvec_768l12.onnx' },
    ],
  },
  {
    key: 'rmvpe',
    filename: 'rmvpe.onnx',
    minBytes: 200 * 1024 * 1024,
    label: 'RMVPE 音高提取器',
    sources: [
      ...buildVoiceReleaseSources('rmvpe.onnx'),
      { label: 'HF 镜像', url: 'https://hf-mirror.com/TigreGotico/voiceclonnx-rvc/resolve/main/rmvpe.onnx' },
      { label: 'HuggingFace 源站', url: 'https://huggingface.co/TigreGotico/voiceclonnx-rvc/resolve/main/rmvpe.onnx' },
    ],
  },
];

/* 模式 1 预设音色（咕咕嘎嘎 + 曼波，全部按需从独立模型仓库下载，零安装包体积膨胀） */
const PRESET_VOICES = [
  {
    id: 'tomori',
    name: '咕咕嘎嘎',
    subtitle: '清亮通透 · 48kHz 歌姬',
    tags: ['预设', '二次元', '48kHz'],
    filename: 'tomori.onnx',
    naturalPitchHz: 285,
    accent: '#7dd3fc',
    minBytes: 40 * 1024 * 1024,
    sources: buildVoiceReleaseSources('tomori.onnx'),
  },
  {
    id: 'manbo',
    name: '曼波',
    subtitle: '元气清甜 · 48kHz 热门',
    tags: ['预设', '热门', '48kHz'],
    filename: 'manbo.onnx',
    naturalPitchHz: 310,
    accent: '#fbbf24',
    minBytes: 40 * 1024 * 1024,
    sources: buildVoiceReleaseSources('manbo.onnx'),
  },
];

/* 模式 2 零样本克隆底座（Seed-VC v2 FP16 ONNX） */
const SEEDVC_FILES = [
  { filename: 'mel_basis.npy', minBytes: 100 * 1024, label: 'Mel 滤波矩阵' },
  { filename: 'regulator.onnx', minBytes: 5 * 1024 * 1024, label: '时长对齐器' },
  { filename: 'campplus.onnx', minBytes: 10 * 1024 * 1024, label: 'CAM++ 声纹编码器' },
  { filename: 'estimator.onnx', minBytes: 100 * 1024 * 1024, label: 'DiT 流匹配主干' },
  { filename: 'vocoder.onnx', minBytes: 180 * 1024 * 1024, label: 'BigVGAN 声码器' },
  { filename: 'content.onnx', minBytes: 400 * 1024 * 1024, label: 'ASTRAL 内容编码器' },
].map((f) => ({
  ...f,
  sources: [
    { label: 'HF 国内镜像', url: `https://hf-mirror.com/moonbox-dev/Seed-VC-v2-ONNX/resolve/main/fp16/${f.filename}` },
    { label: 'HuggingFace 源站', url: `https://huggingface.co/moonbox-dev/Seed-VC-v2-ONNX/resolve/main/fp16/${f.filename}` },
  ],
}));

function downloadFileWithProgress(url, destTmp, onProgress, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > MAX_REDIRECTS) {
      reject(new Error('下载重定向次数过多'));
      return;
    }
    const mod = url.startsWith('https:') ? https : http;
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve();
    };
    const req = mod.get(url, {
      headers: { 'User-Agent': 'LIZI-Air/1.2', 'Accept-Encoding': 'identity' },
      timeout: DOWNLOAD_TIMEOUT_MS,
    }, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        let nextUrl = res.headers.location;
        try { nextUrl = new URL(nextUrl, url).href; } catch { /* ignore */ }
        downloadFileWithProgress(nextUrl, destTmp, onProgress, redirects + 1).then(() => done(), done);
        return;
      }
      if (code < 200 || code >= 300) {
        res.resume();
        done(new Error(`HTTP ${code}`));
        return;
      }
      const total = Number(res.headers['content-length']) || 0;
      let received = 0;
      let lastEmit = 0;
      const ws = fs.createWriteStream(destTmp);
      res.on('data', (chunk) => {
        received += chunk.length;
        const now = Date.now();
        if (onProgress && (now - lastEmit >= 180 || (total > 0 && received >= total))) {
          lastEmit = now;
          onProgress({ received, total, pct: total > 0 ? Math.min(100, (received / total) * 100) : 0 });
        }
      });
      res.on('error', (err) => {
        try { ws.destroy(); } catch { /* ignore */ }
        done(err);
      });
      ws.on('error', (err) => {
        try { res.destroy(); } catch { /* ignore */ }
        done(err);
      });
      ws.on('finish', () => done());
      res.pipe(ws);
    });
    req.on('timeout', () => {
      req.destroy(new Error('下载连接超时'));
    });
    req.on('error', (err) => done(err));
  });
}

function fileReady(fp, minBytes = 1024) {
  try {
    const st = fs.statSync(fp);
    return st.isFile() && st.size >= minBytes;
  } catch {
    return false;
  }
}

function fileSize(fp) {
  try {
    const st = fs.statSync(fp);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

function readJsonSafe(fp, fallback) {
  try {
    if (!fs.existsSync(fp)) return fallback;
    return JSON.parse(fs.readFileSync(fp, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonSafe(fp, data) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, JSON.stringify(data, null, 2), 'utf8');
}

function toFloat32View(v) {
  if (v instanceof Float32Array) return v;
  if (ArrayBuffer.isView(v)) {
    return new Float32Array(v.buffer, v.byteOffset, Math.floor(v.byteLength / 4));
  }
  if (v instanceof ArrayBuffer) return new Float32Array(v);
  throw new Error('无效的 PCM 音频缓冲');
}

function registerVoiceSwap({ app, ipcMain, getWin, log }) {
  const logger = typeof log === 'function' ? log : (...a) => console.log('[voice-swap]', ...a);

  let worker = null;
  let workerBackend = 'none';
  let idleTimer = 0;
  let reqSeq = 0;
  const pending = new Map();
  const jobQueue = [];
  let queueBusy = false;
  const canceledJobs = new Set();

  let downloadingKind = ''; // '' | 'rvc-base' | 'seedvc'
  let downloadPct = 0;
  let downloadLabel = '';
  let lastError = '';
  let rvcBasePromise = null;
  let seedVcPromise = null;
  let diarizePromise = null;
  const voicePromises = new Map();

  function getRootDir() {
    return path.join(app.getPath('userData'), 'models', 'voiceswap');
  }
  function getVoicesDir() {
    return path.join(getRootDir(), 'voices');
  }
  function getCustomVoicesDir() {
    return path.join(getVoicesDir(), 'custom');
  }
  function getSeedVcDir() {
    return path.join(getRootDir(), 'seedvc-fp16');
  }
  function getRefsDir() {
    return path.join(getRootDir(), 'refs');
  }
  function getCustomMetaPath() {
    return path.join(getRootDir(), 'custom-voices.json');
  }
  function getRefsMetaPath() {
    return path.join(getRootDir(), 'ref-clips.json');
  }

  function sendProgress(payload) {
    try {
      const win = typeof getWin === 'function' ? getWin() : null;
      if (win && !win.isDestroyed() && win.webContents) {
        win.webContents.send('vswap:progress', payload);
      }
    } catch { /* ignore */ }
  }

  function isRvcBaseReady() {
    const dir = getRootDir();
    return RVC_BASE_FILES.every((f) => fileReady(path.join(dir, f.filename), f.minBytes));
  }

  function isSeedVcReady() {
    const dir = getSeedVcDir();
    return SEEDVC_FILES.every((f) => fileReady(path.join(dir, f.filename), f.minBytes));
  }

  function isDiarizeReady() {
    return fileReady(path.join(getSeedVcDir(), 'campplus.onnx'), 10 * 1024 * 1024);
  }

  function listCustomVoices() {
    const arr = readJsonSafe(getCustomMetaPath(), []);
    if (!Array.isArray(arr)) return [];
    return arr.filter((v) => v && v.id && v.filePath && fileReady(v.filePath, 1024 * 1024));
  }

  function listVoices() {
    const vDir = getVoicesDir();
    const presets = PRESET_VOICES.map((p) => {
      const fp = path.join(vDir, p.filename);
      const ready = fileReady(fp, p.minBytes);
      return {
        id: p.id,
        name: p.name,
        subtitle: p.subtitle,
        tags: p.tags,
        naturalPitchHz: p.naturalPitchHz,
        accent: p.accent,
        preset: true,
        ready,
        downloadable: Array.isArray(p.sources) && p.sources.length > 0,
        releaseUrl: `${VOICE_RELEASE_BASE}/${p.filename}`,
        sizeBytes: ready ? fileSize(fp) : 0,
        filePath: fp,
      };
    });
    const customs = listCustomVoices().map((c) => ({
      id: c.id,
      name: c.name || path.basename(c.filePath, '.onnx'),
      subtitle: c.subtitle || '用户导入 RVC 模型',
      tags: ['本地导入', 'ONNX'],
      naturalPitchHz: Number(c.naturalPitchHz) || 260,
      accent: c.accent || '#a78bfa',
      preset: false,
      ready: true,
      sizeBytes: fileSize(c.filePath),
      filePath: c.filePath,
    }));
    return [...presets, ...customs];
  }

  function listRefClips() {
    const arr = readJsonSafe(getRefsMetaPath(), []);
    if (!Array.isArray(arr)) return [];
    return arr.filter((r) => r && r.id && r.filePath && fileReady(r.filePath, 1024));
  }

  function getStatus() {
    const dir = getRootDir();
    const rvcBaseFiles = RVC_BASE_FILES.map((f) => ({
      key: f.key,
      label: f.label,
      filename: f.filename,
      ready: fileReady(path.join(dir, f.filename), f.minBytes),
    }));
    return {
      available: true,
      sampleRate: 44100,
      rvcBaseReady: isRvcBaseReady(),
      rvcBaseFiles,
      seedVcReady: isSeedVcReady(),
      diarizeReady: isDiarizeReady(),
      downloading: !!downloadingKind,
      downloadingKind,
      downloadPct: Math.round(downloadPct),
      downloadLabel,
      backend: workerBackend,
      voices: listVoices(),
      refClips: listRefClips(),
      modelsDir: dir,
      error: lastError,
    };
  }

  function resetIdleTimer() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = 0;
      if (!queueBusy && jobQueue.length === 0 && worker) {
        logger('[voice-swap] 空闲超时，自动释放推理线程与显存');
        terminateWorker();
      }
    }, IDLE_UNLOAD_MS);
  }

  function terminateWorker() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = 0; }
    workerBackend = 'none';
    if (worker) {
      const w = worker;
      worker = null;
      try { w.terminate(); } catch { /* ignore */ }
    }
    for (const [, p] of pending) {
      try { p.reject(new Error('换声推理线程已释放')); } catch { /* ignore */ }
    }
    pending.clear();
  }

  async function detectPreferredGpu() {
    let preferredDeviceId = 0;
    try {
      if (app && typeof app.getGPUInfo === 'function') {
        const gpu = await app.getGPUInfo('basic');
        const devs = (gpu && Array.isArray(gpu.gpuDevice)) ? gpu.gpuDevice : [];
        if (devs.length >= 2 && Number(devs[0].vendorId) === 0x8086) {
          const discreteIdx = devs.findIndex((d, i) => i > 0 && (Number(d.vendorId) === 0x10de || Number(d.vendorId) === 0x1002));
          if (discreteIdx > 0) preferredDeviceId = discreteIdx;
        }
      }
    } catch { /* ignore */ }
    return preferredDeviceId;
  }

  function ensureWorkerInstance() {
    if (worker) return worker;
    const workerPath = path.join(__dirname, 'voice-swap-worker.js');
    const w = new Worker(workerPath);
    w.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'log') {
        logger(`[voice-swap-worker] ${msg.msg}`);
        return;
      }
      if (msg.type === 'stepProgress') {
        sendProgress({
          stage: 'infer',
          engine: 'seedvc',
          jobId: msg.jobId,
          chunk: msg.chunk,
          totalChunks: msg.totalChunks,
          step: msg.step,
          totalSteps: msg.totalSteps,
        });
        return;
      }
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.ok) p.resolve(msg);
      else p.reject(new Error(msg.error || '换声推理失败'));
    });
    w.on('error', (err) => {
      logger('[voice-swap] worker error:', err && err.message ? err.message : err);
      lastError = err && err.message ? err.message : String(err);
      terminateWorker();
    });
    w.on('exit', (code) => {
      if (worker === w) {
        worker = null;
        workerBackend = 'none';
        if (code !== 0) logger(`[voice-swap] worker exited with code ${code}`);
      }
    });
    worker = w;
    return w;
  }

  function sendWorkerMsg(msg, transferList) {
    return new Promise((resolve, reject) => {
      const w = ensureWorkerInstance();
      const id = ++reqSeq;
      pending.set(id, { resolve, reject });
      try {
        w.postMessage({ ...msg, id }, transferList || []);
      } catch (err) {
        pending.delete(id);
        reject(err);
      }
    });
  }

  async function downloadFileList(kind, targetDir, fileList) {
    fs.mkdirSync(targetDir, { recursive: true });
    downloadingKind = kind;
    downloadPct = 0;
    lastError = '';
    const totalFiles = fileList.length;

    try {
      for (let i = 0; i < totalFiles; i++) {
        const f = fileList[i];
        const finalPath = path.join(targetDir, f.filename);
        if (fileReady(finalPath, f.minBytes)) {
          downloadPct = ((i + 1) / totalFiles) * 100;
          continue;
        }
        const tmpPath = `${finalPath}.tmp`;
        downloadLabel = `${f.label} (${i + 1}/${totalFiles})`;
        let ok = false;
        let lastErr = null;
        for (const src of f.sources) {
          try {
            logger(`[voice-swap] 下载 ${f.filename} (${src.label}): ${src.url}`);
            sendProgress({
              stage: 'downloading',
              kind,
              file: f.filename,
              label: `${downloadLabel} · ${src.label}`,
              fileIndex: i + 1,
              totalFiles,
              pct: Math.round((i / totalFiles) * 100),
            });
            await downloadFileWithProgress(src.url, tmpPath, (p) => {
              const overall = ((i + (p.pct / 100)) / totalFiles) * 100;
              downloadPct = overall;
              sendProgress({
                stage: 'downloading',
                kind,
                file: f.filename,
                label: `${downloadLabel} · ${src.label}`,
                fileIndex: i + 1,
                totalFiles,
                received: p.received,
                total: p.total,
                filePct: Math.round(p.pct),
                pct: Math.round(overall),
              });
            });
            if (!fileReady(tmpPath, f.minBytes)) {
              throw new Error(`文件大小异常 (${fileSize(tmpPath)} bytes)`);
            }
            fs.renameSync(tmpPath, finalPath);
            ok = true;
            logger(`[voice-swap] 完成 ${f.filename} (${fileSize(finalPath)} bytes)`);
            break;
          } catch (err) {
            lastErr = err;
            try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
            logger(`[voice-swap] ${src.label} 失败: ${err && err.message ? err.message : err}`);
          }
        }
        if (!ok) {
          throw new Error(`${f.label} 下载失败：${lastErr && lastErr.message ? lastErr.message : '网络异常'}`);
        }
      }
      downloadingKind = '';
      downloadPct = 100;
      downloadLabel = '';
      sendProgress({ stage: 'ready', kind, pct: 100 });
      return getStatus();
    } catch (err) {
      downloadingKind = '';
      downloadLabel = '';
      lastError = err && err.message ? err.message : String(err);
      sendProgress({ stage: 'error', kind, error: lastError });
      throw err;
    }
  }

  function ensureRvcBaseModels() {
    if (isRvcBaseReady()) return Promise.resolve(getStatus());
    if (rvcBasePromise) return rvcBasePromise;
    rvcBasePromise = downloadFileList('rvc-base', getRootDir(), RVC_BASE_FILES).finally(() => {
      rvcBasePromise = null;
    });
    return rvcBasePromise;
  }

  function ensureSeedVcModels() {
    if (isSeedVcReady()) return Promise.resolve(getStatus());
    if (seedVcPromise) return seedVcPromise;
    seedVcPromise = downloadFileList('seedvc', getSeedVcDir(), SEEDVC_FILES).finally(() => {
      seedVcPromise = null;
    });
    return seedVcPromise;
  }

  function ensureDiarizeModel() {
    if (isDiarizeReady()) return Promise.resolve(getStatus());
    if (diarizePromise) return diarizePromise;
    const campFile = SEEDVC_FILES.find((f) => f.filename === 'campplus.onnx');
    diarizePromise = downloadFileList('diarize', getSeedVcDir(), [campFile]).finally(() => {
      diarizePromise = null;
    });
    return diarizePromise;
  }

  function ensurePresetVoice(voiceId) {
    const id = String(voiceId || '');
    const preset = PRESET_VOICES.find((p) => p.id === id);
    if (!preset) return Promise.reject(new Error(`未找到预设音色: ${id}`));
    const fp = path.join(getVoicesDir(), preset.filename);
    if (fileReady(fp, preset.minBytes)) return Promise.resolve(getStatus());
    if (!Array.isArray(preset.sources) || preset.sources.length === 0) {
      return Promise.reject(new Error(`预设音色「${preset.name}」未配置下载地址，请通过本地导入 .onnx`));
    }
    if (voicePromises.has(id)) return voicePromises.get(id);
    const fileSpec = {
      filename: preset.filename,
      minBytes: preset.minBytes,
      label: `${preset.name} 音色模型`,
      sources: preset.sources,
    };
    const p = downloadFileList(`voice:${id}`, getVoicesDir(), [fileSpec]).finally(() => {
      voicePromises.delete(id);
    });
    voicePromises.set(id, p);
    return p;
  }

  async function drainQueue() {
    if (queueBusy) return;
    queueBusy = true;
    try {
      while (jobQueue.length > 0) {
        const item = jobQueue.shift();
        if (!item) continue;
        if (item.jobId && canceledJobs.has(item.jobId)) {
          item.resolve({ canceled: true, jobId: item.jobId, chunkIndex: item.chunkIndex });
          continue;
        }
        try {
          const result = await item.run();
          resetIdleTimer();
          item.resolve(result);
        } catch (err) {
          item.reject(err);
        }
      }
    } finally {
      queueBusy = false;
    }
  }

  function enqueue(jobId, chunkIndex, run) {
    if (jobId && canceledJobs.has(jobId)) {
      return Promise.resolve({ canceled: true, jobId, chunkIndex });
    }
    return new Promise((resolve, reject) => {
      jobQueue.push({ jobId, chunkIndex, run, resolve, reject });
      drainQueue();
    });
  }

  function resolveVoiceById(voiceId) {
    const list = listVoices();
    const found = list.find((v) => v.id === voiceId);
    if (!found) throw new Error(`未找到音色: ${voiceId}`);
    if (!found.ready) throw new Error(`音色模型尚未就绪: ${found.name}`);
    return found;
  }

  /* ---- IPC 注册 ---- */
  ipcMain.handle('vswap:getStatus', () => getStatus());

  ipcMain.handle('vswap:ensureRvcBase', async () => {
    await ensureRvcBaseModels();
    return getStatus();
  });

  ipcMain.handle('vswap:ensureSeedVc', async () => {
    await ensureSeedVcModels();
    return getStatus();
  });

  ipcMain.handle('vswap:ensureDiarize', async () => {
    await ensureDiarizeModel();
    return getStatus();
  });

  ipcMain.handle('vswap:ensureVoice', async (_e, voiceId) => {
    await ensurePresetVoice(voiceId);
    return getStatus();
  });

  ipcMain.handle('vswap:diarizeVocal', (_e, payload) => {
    if (!payload || !payload.vocal) {
      return Promise.reject(new Error('缺少待分析的人声干声'));
    }
    const jobId = String(payload.jobId || '');
    const vocal = toFloat32View(payload.vocal);
    const artistStr = String(payload.artist || '');
    return enqueue(jobId, -2, async () => {
      if (jobId && canceledJobs.has(jobId)) return { canceled: true, jobId };
      if (!isDiarizeReady()) await ensureDiarizeModel();
      const preferredDeviceId = await detectPreferredGpu();
      const campplusPath = path.join(getSeedVcDir(), 'campplus.onnx');
      const copy = new Float32Array(vocal);
      const r = await sendWorkerMsg(
        { type: 'diarizeVocal', vocal: copy, campplusPath, artistStr, preferredDeviceId },
        [copy.buffer]
      );
      if (r.backend) workerBackend = r.backend;
      return {
        canceled: false,
        detectedSpeakers: r.detectedSpeakers,
        artistCount: r.artistCount,
        separationDist: r.separationDist,
        silhouette: r.silhouette,
        minorRatio: r.minorRatio,
        reason: r.reason,
        segments: r.segments,
        ms: r.ms,
        backend: r.backend,
      };
    });
  });

  ipcMain.handle('vswap:analyzeF0', (_e, payload) => {
    const jobId = String((payload && payload.jobId) || '');
    const vocal = toFloat32View(payload.vocal);
    return enqueue(jobId, -1, async () => {
      if (!isRvcBaseReady()) await ensureRvcBaseModels();
      const preferredDeviceId = await detectPreferredGpu();
      const rmvpePath = path.join(getRootDir(), 'rmvpe.onnx');
      const copy = new Float32Array(vocal);
      const r = await sendWorkerMsg(
        { type: 'analyzeF0', vocal: copy, rmvpePath, preferredDeviceId },
        [copy.buffer]
      );
      if (r.backend) workerBackend = r.backend;
      return { canceled: false, medianF0: r.medianF0, backend: r.backend };
    });
  });

  ipcMain.handle('vswap:convertRvcChunk', (_e, payload) => {
    if (!payload || !payload.vocal || !payload.voiceId) {
      return Promise.reject(new Error('缺少人声分块或目标音色 ID'));
    }
    const jobId = String(payload.jobId || '');
    const chunkIndex = Number(payload.chunkIndex) || 0;
    const vocal = toFloat32View(payload.vocal);
    return enqueue(jobId, chunkIndex, async () => {
      if (jobId && canceledJobs.has(jobId)) {
        return { canceled: true, jobId, chunkIndex };
      }
      if (!isRvcBaseReady()) await ensureRvcBaseModels();
      const voice = resolveVoiceById(payload.voiceId);
      const preferredDeviceId = await detectPreferredGpu();
      const contentVecPath = path.join(getRootDir(), 'contentvec_768l12.onnx');
      const rmvpePath = path.join(getRootDir(), 'rmvpe.onnx');
      const copy = new Float32Array(vocal);

      const r = await sendWorkerMsg(
        {
          type: 'convertRvc',
          vocal: copy,
          contentVecPath,
          rmvpePath,
          voicePath: voice.filePath,
          preferredDeviceId,
          pitchShift: payload.pitchShift != null ? payload.pitchShift : 'auto',
          fixedPitchShift: typeof payload.fixedPitchShift === 'number' ? payload.fixedPitchShift : null,
          targetNaturalHz: voice.naturalPitchHz || 285,
          rmsMixRate: payload.rmsMixRate != null ? Number(payload.rmsMixRate) : 0.72,
          reverbMix: payload.reverbMix != null ? Number(payload.reverbMix) : 0.12,
          seed: 42 + chunkIndex,
        },
        [copy.buffer]
      );
      if (r.backend) workerBackend = r.backend;
      return {
        canceled: false,
        jobId,
        chunkIndex,
        vocalLeft: r.vocalLeft,
        vocalRight: r.vocalRight,
        medianF0: r.medianF0,
        appliedPitchShift: r.appliedPitchShift,
        modelSr: r.modelSr,
        ms: r.ms,
        backend: r.backend,
        skippedSilence: r.skippedSilence,
      };
    });
  });

  ipcMain.handle('vswap:convertSeedVc', (_e, payload) => {
    if (!payload || !payload.vocal || !payload.refAudio) {
      return Promise.reject(new Error('缺少源人声或参考干声'));
    }
    const jobId = String(payload.jobId || '');
    const vocal = toFloat32View(payload.vocal);
    const refAudio = toFloat32View(payload.refAudio);
    return enqueue(jobId, 0, async () => {
      if (jobId && canceledJobs.has(jobId)) {
        return { canceled: true, jobId };
      }
      if (!isSeedVcReady()) await ensureSeedVcModels();
      const preferredDeviceId = await detectPreferredGpu();
      const copyV = new Float32Array(vocal);
      const copyR = new Float32Array(refAudio);
      const r = await sendWorkerMsg(
        {
          type: 'convertSeedVc',
          jobId,
          vocal: copyV,
          refAudio: copyR,
          refKey: String(payload.refKey || ''),
          modelDir: getSeedVcDir(),
          preferredDeviceId,
          steps: Math.max(6, Math.min(40, Number(payload.steps) || 15)),
          cfgIntelligibility: payload.cfgIntelligibility != null ? Number(payload.cfgIntelligibility) : 0.7,
          cfgSimilarity: payload.cfgSimilarity != null ? Number(payload.cfgSimilarity) : 0.7,
          rmsMixRate: payload.rmsMixRate != null ? Number(payload.rmsMixRate) : 0.72,
          reverbMix: payload.reverbMix != null ? Number(payload.reverbMix) : 0.12,
          seed: Number(payload.seed) || 0,
        },
        [copyV.buffer, copyR.buffer]
      );
      if (r.backend) workerBackend = r.backend;
      return {
        canceled: false,
        jobId,
        vocalLeft: r.vocalLeft,
        vocalRight: r.vocalRight,
        ms: r.ms,
        backend: r.backend,
      };
    });
  });

  ipcMain.handle('vswap:cancelJob', (_e, jobId) => {
    const id = String(jobId || '');
    if (!id) return { ok: true };
    canceledJobs.add(id);
    if (canceledJobs.size > 64) {
      canceledJobs.delete(canceledJobs.values().next().value);
    }
    for (let i = jobQueue.length - 1; i >= 0; i--) {
      if (jobQueue[i].jobId === id) {
        const [removed] = jobQueue.splice(i, 1);
        removed.resolve({ canceled: true, jobId: id, chunkIndex: removed.chunkIndex });
      }
    }
    return { ok: true };
  });

  ipcMain.handle('vswap:unload', () => {
    terminateWorker();
    return getStatus();
  });

  /* ---- 用户导入自定义 RVC .onnx 音色 ---- */
  ipcMain.handle('vswap:importVoice', async (_e, opts) => {
    const win = typeof getWin === 'function' ? getWin() : null;
    const res = await dialog.showOpenDialog(win || undefined, {
      title: '导入 RVC v2 音色模型 (.onnx)',
      properties: ['openFile'],
      filters: [{ name: 'ONNX 音色模型', extensions: ['onnx'] }],
    });
    if (res.canceled || !res.filePaths || !res.filePaths[0]) {
      return { canceled: true, status: getStatus() };
    }
    const srcPath = res.filePaths[0];
    const baseName = path.basename(srcPath, path.extname(srcPath));
    const safeId = `custom_${Date.now().toString(36)}`;
    const destDir = getCustomVoicesDir();
    fs.mkdirSync(destDir, { recursive: true });
    const destPath = path.join(destDir, `${safeId}.onnx`);
    fs.copyFileSync(srcPath, destPath);

    const list = listCustomVoices();
    const entry = {
      id: safeId,
      name: (opts && opts.name && String(opts.name).trim()) || baseName,
      subtitle: '用户导入 RVC v2 · ONNX',
      naturalPitchHz: (opts && Number(opts.naturalPitchHz)) || 260,
      accent: '#a78bfa',
      filePath: destPath,
      addedAt: Date.now(),
    };
    list.push(entry);
    writeJsonSafe(getCustomMetaPath(), list);
    logger(`[voice-swap] 已导入自定义音色: ${entry.name} (${fileSize(destPath)} bytes)`);
    return { canceled: false, voice: entry, status: getStatus() };
  });

  /* ---- 外部批量导入/拖放：自动识别底模 (contentvec/rmvpe)、预设音色 (tomori/manbo) 及自定义 .onnx ---- */
  function atomicCopyModel(srcPath, destPath) {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    if (path.resolve(srcPath).toLowerCase() === path.resolve(destPath).toLowerCase()) return;
    const tmpPath = `${destPath}.import-${Date.now()}.tmp`;
    try {
      fs.copyFileSync(srcPath, tmpPath);
      fs.renameSync(tmpPath, destPath);
    } catch (err) {
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      throw err;
    }
  }

  function importModelFilePaths(rawPaths) {
    const imported = [];
    const skipped = [];
    let lastVoiceId = '';
    const list = Array.isArray(rawPaths) ? rawPaths : [];
    for (const p of list) {
      const srcPath = typeof p === 'string' ? p.trim() : '';
      if (!srcPath || !fs.existsSync(srcPath)) {
        skipped.push({ file: srcPath || '(空)', reason: '文件不存在' });
        continue;
      }
      const stat = fs.statSync(srcPath);
      if (!stat.isFile()) {
        skipped.push({ file: path.basename(srcPath), reason: '仅支持 .onnx 模型文件' });
        continue;
      }
      const fname = path.basename(srcPath);
      const lower = fname.toLowerCase();
      if (!lower.endsWith('.onnx')) {
        skipped.push({ file: fname, reason: '非 .onnx 模型文件' });
        continue;
      }
      if (lower === 'uvr-mdx-net-inst_hq_3.onnx' || lower.includes('uvr-mdx-net')) {
        if (stat.size < 50 * 1024 * 1024) {
          skipped.push({ file: fname, reason: '文件过小，可能不是完整的人声分离底模' });
          continue;
        }
        const destPath = path.join(app.getPath('userData'), 'models', 'UVR-MDX-NET-Inst_HQ_3.onnx');
        atomicCopyModel(srcPath, destPath);
        imported.push({ kind: 'base', key: 'uvr', label: '人声分离底模 (MDX-Net)', filename: 'UVR-MDX-NET-Inst_HQ_3.onnx' });
        logger(`[voice-swap] 已外部导入人声分离底模: UVR-MDX-NET-Inst_HQ_3.onnx (${stat.size} bytes)`);
        continue;
      }
      const baseMatch = RVC_BASE_FILES.find((f) =>
        lower === f.filename.toLowerCase()
        || (f.key === 'contentvec' && lower.includes('contentvec'))
        || (f.key === 'rmvpe' && lower.includes('rmvpe'))
      );
      if (baseMatch) {
        if (stat.size < baseMatch.minBytes) {
          skipped.push({ file: fname, reason: `文件过小，可能不是完整的 ${baseMatch.label}` });
          continue;
        }
        const destPath = path.join(getRootDir(), baseMatch.filename);
        atomicCopyModel(srcPath, destPath);
        imported.push({ kind: 'base', key: baseMatch.key, label: baseMatch.label, filename: baseMatch.filename });
        logger(`[voice-swap] 已外部导入底模: ${baseMatch.filename} (${stat.size} bytes)`);
        continue;
      }
      const presetMatch = PRESET_VOICES.find((v) =>
        lower === v.filename.toLowerCase()
        || lower.includes(v.id.toLowerCase())
        || fname.includes(v.name)
      );
      if (presetMatch) {
        if (stat.size < presetMatch.minBytes) {
          skipped.push({ file: fname, reason: `文件过小，可能不是完整的「${presetMatch.name}」音色模型` });
          continue;
        }
        const destPath = path.join(getVoicesDir(), presetMatch.filename);
        atomicCopyModel(srcPath, destPath);
        lastVoiceId = presetMatch.id;
        imported.push({ kind: 'preset', id: presetMatch.id, label: presetMatch.name, filename: presetMatch.filename });
        logger(`[voice-swap] 已外部导入预设音色: ${presetMatch.name} (${stat.size} bytes)`);
        continue;
      }
      if (stat.size < 1024 * 1024) {
        skipped.push({ file: fname, reason: '文件过小（< 1 MB）' });
        continue;
      }
      const baseName = path.basename(srcPath, path.extname(srcPath));
      const safeId = `custom_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
      const destPath = path.join(getCustomVoicesDir(), `${safeId}.onnx`);
      atomicCopyModel(srcPath, destPath);
      const customs = listCustomVoices();
      const entry = {
        id: safeId,
        name: baseName,
        subtitle: '用户导入 RVC v2 · ONNX',
        naturalPitchHz: 260,
        accent: '#a78bfa',
        filePath: destPath,
        addedAt: Date.now(),
      };
      customs.push(entry);
      writeJsonSafe(getCustomMetaPath(), customs);
      lastVoiceId = safeId;
      imported.push({ kind: 'custom', id: safeId, label: entry.name, filename: fname });
      logger(`[voice-swap] 已外部导入自定义音色: ${entry.name} (${stat.size} bytes)`);
    }
    return { canceled: false, imported, skipped, lastVoiceId, status: getStatus() };
  }

  ipcMain.handle('vswap:importModels', async (_e, filePaths) => {
    if (Array.isArray(filePaths) && filePaths.length > 0) {
      return importModelFilePaths(filePaths);
    }
    const win = typeof getWin === 'function' ? getWin() : null;
    const res = await dialog.showOpenDialog(win || undefined, {
      title: '导入底模或音色文件（支持一次多选 .onnx）',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'ONNX 模型文件', extensions: ['onnx'] }],
    });
    if (res.canceled || !res.filePaths || res.filePaths.length === 0) {
      return { canceled: true, imported: [], skipped: [], status: getStatus() };
    }
    return importModelFilePaths(res.filePaths);
  });

  ipcMain.handle('vswap:openModelsDir', async () => {
    const dir = getRootDir();
    fs.mkdirSync(getVoicesDir(), { recursive: true });
    await shell.openPath(dir);
    return { ok: true, dir };
  });

  ipcMain.handle('vswap:openPan', (_e, target) => {
    const url = VOICE_PAN_URLS[target] || VOICE_PAN_URLS.pan;
    if (url) shell.openExternal(url).catch(() => {});
    return { ok: true };
  });

  ipcMain.handle('vswap:removeVoice', (_e, voiceId) => {
    const id = String(voiceId || '');
    const list = listCustomVoices();
    const target = list.find((v) => v.id === id);
    const next = list.filter((v) => v.id !== id);
    writeJsonSafe(getCustomMetaPath(), next);
    if (target && target.filePath && fs.existsSync(target.filePath)) {
      try { fs.unlinkSync(target.filePath); } catch { /* ignore */ }
    }
    return { ok: true, status: getStatus() };
  });

  /* ---- 模式 2：导入/保存/读取零样本参考音频 ---- */
  ipcMain.handle('vswap:pickRefAudio', async () => {
    const win = typeof getWin === 'function' ? getWin() : null;
    const res = await dialog.showOpenDialog(win || undefined, {
      title: '选择参考干声音频（建议 10~25 秒清晰人声）',
      properties: ['openFile'],
      filters: [{ name: '音频文件', extensions: ['wav', 'mp3', 'flac', 'm4a', 'ogg', 'aac'] }],
    });
    if (res.canceled || !res.filePaths || !res.filePaths[0]) {
      return { canceled: true };
    }
    const srcPath = res.filePaths[0];
    const bytes = fs.readFileSync(srcPath);
    const name = path.basename(srcPath, path.extname(srcPath));
    return {
      canceled: false,
      name,
      filePath: srcPath,
      ext: path.extname(srcPath).toLowerCase(),
      sizeBytes: bytes.length,
      buffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    };
  });

  ipcMain.handle('vswap:saveRefClip', (_e, payload) => {
    if (!payload || !payload.pcm || !payload.name) {
      return Promise.reject(new Error('缺少参考音频数据或名称'));
    }
    const mono = toFloat32View(payload.pcm);
    const sr = Number(payload.sampleRate) || 44100;
    const safeId = `ref_${Date.now().toString(36)}`;
    const dir = getRefsDir();
    fs.mkdirSync(dir, { recursive: true });
    const destPath = path.join(dir, `${safeId}.wav`);
    const wavBuf = dsp.encodeWavStereo16(mono, mono, sr);
    fs.writeFileSync(destPath, wavBuf);

    const list = listRefClips();
    const entry = {
      id: safeId,
      name: String(payload.name).trim().slice(0, 32) || '参考音色',
      durationSec: Math.round((mono.length / sr) * 10) / 10,
      filePath: destPath,
      addedAt: Date.now(),
    };
    list.unshift(entry);
    writeJsonSafe(getRefsMetaPath(), list);
    return { ok: true, refClip: entry, status: getStatus() };
  });

  ipcMain.handle('vswap:readRefClip', (_e, refId) => {
    const id = String(refId || '');
    const found = listRefClips().find((r) => r.id === id);
    if (!found) throw new Error('未找到该参考音色');
    const bytes = fs.readFileSync(found.filePath);
    return {
      ok: true,
      refClip: found,
      buffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    };
  });

  ipcMain.handle('vswap:removeRefClip', (_e, refId) => {
    const id = String(refId || '');
    const list = listRefClips();
    const target = list.find((r) => r.id === id);
    const next = list.filter((r) => r.id !== id);
    writeJsonSafe(getRefsMetaPath(), next);
    if (target && target.filePath && fs.existsSync(target.filePath)) {
      try { fs.unlinkSync(target.filePath); } catch { /* ignore */ }
    }
    return { ok: true, status: getStatus() };
  });

  return {
    getStatus,
    unload() {
      terminateWorker();
    },
    cleanup() {
      canceledJobs.clear();
      while (jobQueue.length) {
        const item = jobQueue.shift();
        try { item.resolve({ canceled: true }); } catch { /* ignore */ }
      }
      terminateWorker();
    },
  };
}

module.exports = { registerVoiceSwap };

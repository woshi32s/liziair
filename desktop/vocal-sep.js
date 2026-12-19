/* ==========================================================================
   desktop/vocal-sep.js —— 主进程 AI 实时伴奏/人声分轨管理器（DirectML GPU）
   --------------------------------------------------------------------------
   职责：
     1. 管理 MDX-Net 模型文件（UVR-MDX-NET-Inst_HQ_3.onnx）的存在检测与按需下载
     2. 懒启动 worker_threads 推理线程（不阻塞 Electron 主线程与 60fps 舞台）
     3. 串行调度 GPU 分块任务（DirectML 串行最稳），支持切歌时按 jobId 立即取消旧队列
     4. 长时间空闲自动释放推理线程与显存，应用退出时安全清理
   ========================================================================== */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { Worker } = require('node:worker_threads');

const MODEL_FILENAME = 'UVR-MDX-NET-Inst_HQ_3.onnx';
const MODEL_MIN_BYTES = 50 * 1024 * 1024; // ~63.6 MB
const MODEL_RELEASE_BASE = (
  process.env.LIZI_VOICE_MODEL_BASE
  || 'https://github.com/woshi32s/liziair-models/releases/download/voiceswap-models'
).replace(/\/+$/, '');
const MODEL_SOURCES = [
  {
    label: '国内加速 1',
    url: `https://gh-proxy.com/${MODEL_RELEASE_BASE}/${MODEL_FILENAME}`,
  },
  {
    label: '国内加速 2',
    url: `https://gh-proxy.org/${MODEL_RELEASE_BASE}/${MODEL_FILENAME}`,
  },
  {
    label: 'GitHub 直连',
    url: `${MODEL_RELEASE_BASE}/${MODEL_FILENAME}`,
  },
  {
    label: 'HF 镜像兜底',
    url: 'https://hf-mirror.com/seanghay/uvr_models/resolve/main/UVR-MDX-NET-Inst_HQ_3.onnx',
  },
  {
    label: 'HuggingFace 源站',
    url: 'https://huggingface.co/seanghay/uvr_models/resolve/main/UVR-MDX-NET-Inst_HQ_3.onnx',
  },
];

const CHUNK_SAMPLES = 261120; // 1024 * (256 - 1), 44100Hz 下约 5.921 秒
const IDLE_UNLOAD_MS = 5 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 45000;
const MAX_REDIRECTS = 8;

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
      headers: { 'User-Agent': 'LIZI-Air/1.1' },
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
        if (onProgress && (now - lastEmit >= 160 || (total > 0 && received >= total))) {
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

function registerVocalSep({ app, ipcMain, getWin, log }) {
  const logger = typeof log === 'function' ? log : (...a) => console.log('[vocal-sep]', ...a);

  let worker = null;
  let workerReady = false;
  let workerBackend = 'none';
  let workerInitPromise = null;
  let downloadPromise = null;
  let downloading = false;
  let downloadPct = 0;
  let lastError = '';
  let avgChunkMs = 0;
  let chunkCount = 0;
  let idleTimer = 0;
  let reqSeq = 0;
  const pending = new Map();       // msgId -> { resolve, reject }
  const jobQueue = [];             // [{ jobId, chunkIndex, left, right, resolve, reject }]
  let queueBusy = false;
  const canceledJobs = new Set();

  function getModelDir() {
    return path.join(app.getPath('userData'), 'models');
  }

  function getModelPath() {
    return path.join(getModelDir(), MODEL_FILENAME);
  }

  function isModelReady() {
    try {
      const st = fs.statSync(getModelPath());
      return st.isFile() && st.size >= MODEL_MIN_BYTES;
    } catch {
      return false;
    }
  }

  function getModelSize() {
    try {
      const st = fs.statSync(getModelPath());
      return st.isFile() ? st.size : 0;
    } catch {
      return 0;
    }
  }

  function sendProgress(payload) {
    try {
      const win = typeof getWin === 'function' ? getWin() : null;
      if (win && !win.isDestroyed() && win.webContents) {
        win.webContents.send('sing:progress', payload);
      }
    } catch { /* ignore */ }
  }

  function getStatus() {
    const ready = isModelReady();
    return {
      available: true,
      chunkSamples: CHUNK_SAMPLES,
      sampleRate: 44100,
      modelName: MODEL_FILENAME,
      modelReady: ready,
      modelSize: ready ? getModelSize() : 0,
      downloading,
      downloadPct: Math.round(downloadPct),
      workerReady,
      backend: workerBackend,
      avgChunkMs: Math.round(avgChunkMs),
      error: lastError,
    };
  }

  function resetIdleTimer() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = 0;
      if (!queueBusy && jobQueue.length === 0 && worker) {
        logger('[vocal-sep] 空闲超时，自动释放推理线程与显存');
        terminateWorker();
      }
    }, IDLE_UNLOAD_MS);
  }

  function terminateWorker() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = 0; }
    workerReady = false;
    workerBackend = 'none';
    workerInitPromise = null;
    if (worker) {
      const w = worker;
      worker = null;
      try { w.terminate(); } catch { /* ignore */ }
    }
    for (const [, p] of pending) {
      try { p.reject(new Error('推理线程已释放')); } catch { /* ignore */ }
    }
    pending.clear();
  }

  function sendWorkerMsg(msg, transferList) {
    return new Promise((resolve, reject) => {
      if (!worker) {
        reject(new Error('推理线程未运行'));
        return;
      }
      const id = ++reqSeq;
      pending.set(id, { resolve, reject });
      try {
        worker.postMessage({ ...msg, id }, transferList || []);
      } catch (err) {
        pending.delete(id);
        reject(err);
      }
    });
  }

  async function ensureModel() {
    if (isModelReady()) return getStatus();
    if (downloadPromise) return downloadPromise;

    downloadPromise = (async () => {
      downloading = true;
      downloadPct = 0;
      lastError = '';
      const dir = getModelDir();
      fs.mkdirSync(dir, { recursive: true });
      const finalPath = getModelPath();
      const tmpPath = `${finalPath}.tmp`;

      let lastErr = null;
      for (const src of MODEL_SOURCES) {
        try {
          logger(`[vocal-sep] 开始下载模型 (${src.label}): ${src.url}`);
          sendProgress({ stage: 'downloading', label: src.label, pct: 0, received: 0, total: 0 });
          await downloadFileWithProgress(src.url, tmpPath, (p) => {
            downloadPct = p.pct;
            sendProgress({ stage: 'downloading', label: src.label, ...p });
          });
          const st = fs.statSync(tmpPath);
          if (!st.isFile() || st.size < MODEL_MIN_BYTES) {
            throw new Error(`模型文件大小异常 (${st.size} bytes)`);
          }
          fs.renameSync(tmpPath, finalPath);
          downloadPct = 100;
          downloading = false;
          sendProgress({ stage: 'ready', pct: 100 });
          logger(`[vocal-sep] 模型下载完成: ${finalPath} (${st.size} bytes)`);
          return getStatus();
        } catch (err) {
          lastErr = err;
          try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
          logger(`[vocal-sep] ${src.label} 失败: ${err && err.message ? err.message : err}`);
        }
      }
      downloading = false;
      lastError = `模型下载失败：${lastErr && lastErr.message ? lastErr.message : '请检查网络'}`;
      sendProgress({ stage: 'error', error: lastError });
      throw new Error(lastError);
    })().finally(() => {
      downloadPromise = null;
    });

    return downloadPromise;
  }

  async function ensureWorker() {
    if (worker && workerReady) {
      resetIdleTimer();
      return { backend: workerBackend };
    }
    if (workerInitPromise) return workerInitPromise;
    if (!isModelReady()) {
      await ensureModel();
    }

    workerInitPromise = (async () => {
      lastError = '';
      if (!worker) {
        const workerPath = path.join(__dirname, 'vocal-sep-worker.js');
        const w = new Worker(workerPath);
        w.on('message', (msg) => {
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'log') {
            logger(`[vocal-sep-worker] ${msg.msg}`);
            return;
          }
          const p = pending.get(msg.id);
          if (!p) return;
          pending.delete(msg.id);
          if (msg.ok) p.resolve(msg);
          else p.reject(new Error(msg.error || '推理失败'));
        });
        w.on('error', (err) => {
          logger('[vocal-sep] worker error:', err && err.message ? err.message : err);
          lastError = err && err.message ? err.message : String(err);
          terminateWorker();
        });
        w.on('exit', (code) => {
          if (worker === w) {
            worker = null;
            workerReady = false;
            workerBackend = 'none';
            if (code !== 0) logger(`[vocal-sep] worker exited with code ${code}`);
          }
        });
        worker = w;
      }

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

      sendProgress({ stage: 'loading', pct: 100 });
      const info = await sendWorkerMsg({ type: 'init', modelPath: getModelPath(), preferredDeviceId });
      workerReady = true;
      workerBackend = info.backend || 'cpu';
      logger(`[vocal-sep] 模型加载完成，后端=${workerBackend}，耗时=${info.loadMs}ms`);
      sendProgress({ stage: 'ready', backend: workerBackend, pct: 100 });
      resetIdleTimer();
      return info;
    })().catch((err) => {
      lastError = err && err.message ? err.message : String(err);
      terminateWorker();
      throw err;
    }).finally(() => {
      workerInitPromise = null;
    });

    return workerInitPromise;
  }

  async function drainQueue() {
    if (queueBusy) return;
    queueBusy = true;
    try {
      while (jobQueue.length > 0) {
        const item = jobQueue.shift();
        if (!item) continue;
        if (canceledJobs.has(item.jobId)) {
          item.resolve({ canceled: true, jobId: item.jobId, chunkIndex: item.chunkIndex });
          continue;
        }
        try {
          await ensureWorker();
          if (canceledJobs.has(item.jobId)) {
            item.resolve({ canceled: true, jobId: item.jobId, chunkIndex: item.chunkIndex });
            continue;
          }
          const left = new Float32Array(CHUNK_SAMPLES);
          const right = new Float32Array(CHUNK_SAMPLES);
          left.set(item.left.subarray(0, Math.min(CHUNK_SAMPLES, item.left.length)));
          right.set(item.right.subarray(0, Math.min(CHUNK_SAMPLES, item.right.length)));
          const r = await sendWorkerMsg(
            { type: 'separate', left, right },
            [left.buffer, right.buffer]
          );
          if (r.ms > 0) {
            chunkCount++;
            avgChunkMs = chunkCount === 1 ? r.ms : (avgChunkMs * 0.7 + r.ms * 0.3);
          }
          resetIdleTimer();
          item.resolve({
            canceled: false,
            jobId: item.jobId,
            chunkIndex: item.chunkIndex,
            instLeft: r.instLeft,
            instRight: r.instRight,
            ms: r.ms,
            inferMs: r.inferMs,
            backend: r.backend,
          });
        } catch (err) {
          item.reject(err);
        }
      }
    } finally {
      queueBusy = false;
    }
  }

  function toFloat32View(v) {
    if (v instanceof Float32Array) return v;
    if (ArrayBuffer.isView(v)) {
      return new Float32Array(v.buffer, v.byteOffset, Math.floor(v.byteLength / 4));
    }
    if (v instanceof ArrayBuffer) return new Float32Array(v);
    throw new Error('无效的 PCM 音频缓冲');
  }

  /* ---- IPC 注册 ---- */
  ipcMain.handle('sing:getStatus', () => getStatus());

  ipcMain.handle('sing:ensureModel', async () => {
    await ensureModel();
    return getStatus();
  });

  ipcMain.handle('sing:warmup', async () => {
    await ensureWorker();
    return getStatus();
  });

  ipcMain.handle('sing:separateChunk', (_e, payload) => {
    if (!payload || !payload.left || !payload.right) {
      return Promise.reject(new Error('缺少音频分块数据'));
    }
    const jobId = String(payload.jobId || '');
    const chunkIndex = Number(payload.chunkIndex) || 0;
    if (canceledJobs.has(jobId)) {
      return Promise.resolve({ canceled: true, jobId, chunkIndex });
    }
    const left = toFloat32View(payload.left);
    const right = toFloat32View(payload.right);
    return new Promise((resolve, reject) => {
      jobQueue.push({ jobId, chunkIndex, left, right, resolve, reject });
      drainQueue();
    });
  });

  ipcMain.handle('sing:cancelJob', (_e, jobId) => {
    const id = String(jobId || '');
    if (!id) return { ok: true };
    canceledJobs.add(id);
    /* 控制集合大小，避免长时间运行增长 */
    if (canceledJobs.size > 64) {
      const first = canceledJobs.values().next().value;
      canceledJobs.delete(first);
    }
    /* 立刻剔除队列里该 jobId 的待算分块 */
    for (let i = jobQueue.length - 1; i >= 0; i--) {
      if (jobQueue[i].jobId === id) {
        const [removed] = jobQueue.splice(i, 1);
        removed.resolve({ canceled: true, jobId: id, chunkIndex: removed.chunkIndex });
      }
    }
    return { ok: true };
  });

  ipcMain.handle('sing:unload', () => {
    terminateWorker();
    return getStatus();
  });

  return {
    getStatus,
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

module.exports = { registerVocalSep };

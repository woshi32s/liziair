/* ==========================================================================
   desktop/remix.js —— 主进程 AI 对拍混音（Remix / Mashup）管理器
   ========================================================================== */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { dialog, shell } = require('electron');
const dsp = require('./voice-swap-dsp');
const rdsp = require('./remix-dsp');

const IDLE_UNLOAD_MS = 3 * 60 * 1000;

function toFloat32View(v) {
  if (v instanceof Float32Array) return v;
  if (ArrayBuffer.isView(v)) {
    return new Float32Array(v.buffer, v.byteOffset, Math.floor(v.byteLength / 4));
  }
  if (v instanceof ArrayBuffer) return new Float32Array(v);
  throw new Error('无效的 PCM 音频缓冲');
}

function registerRemix({ app, ipcMain, getWin, log }) {
  const logger = typeof log === 'function' ? log : (...a) => console.log('[remix]', ...a);
  let worker = null;
  let idleTimer = 0;
  let seq = 0;
  const pending = new Map();

  function resetIdle() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = 0;
      if (pending.size === 0 && worker) {
        terminateWorker();
      }
    }, IDLE_UNLOAD_MS);
  }

  function terminateWorker() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = 0; }
    if (worker) {
      const w = worker;
      worker = null;
      try { w.terminate(); } catch { /* ignore */ }
    }
    for (const [, p] of pending) {
      try { p.reject(new Error('Remix 线程已释放')); } catch { /* ignore */ }
    }
    pending.clear();
  }

  function ensureWorker() {
    if (worker) return worker;
    const w = new Worker(path.join(__dirname, 'remix-worker.js'));
    w.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      resetIdle();
      if (msg.ok) p.resolve(msg);
      else p.reject(new Error(msg.error || 'Remix DSP 异常'));
    });
    w.on('error', (err) => {
      logger('[remix] worker error:', err && err.message ? err.message : err);
      terminateWorker();
    });
    w.on('exit', (code) => {
      if (worker === w) {
        worker = null;
        if (code !== 0) logger(`[remix] worker exited with code ${code}`);
      }
    });
    worker = w;
    return w;
  }

  function callWorker(msg, xfer = []) {
    return new Promise((resolve, reject) => {
      const w = ensureWorker();
      const id = ++seq;
      pending.set(id, { resolve, reject });
      try {
        w.postMessage({ ...msg, id }, xfer);
      } catch (err) {
        pending.delete(id);
        reject(err);
      }
    });
  }

  ipcMain.handle('remix:pickAudio', async (_e, title) => {
    const win = typeof getWin === 'function' ? getWin() : null;
    const res = await dialog.showOpenDialog(win || undefined, {
      title: String(title || '选择本地音频文件'),
      properties: ['openFile'],
      filters: [{ name: '音频文件', extensions: ['mp3', 'wav', 'flac', 'm4a', 'ogg', 'aac'] }],
    });
    if (res.canceled || !res.filePaths || !res.filePaths[0]) {
      return { canceled: true };
    }
    const fp = res.filePaths[0];
    const bytes = fs.readFileSync(fp);
    return {
      canceled: false,
      name: path.basename(fp, path.extname(fp)),
      filePath: fp,
      sizeBytes: bytes.length,
      buffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    };
  });

  ipcMain.handle('remix:analyze', async (_e, payload) => {
    if (!payload || !payload.mono) throw new Error('缺少待分析音频');
    const mono = new Float32Array(toFloat32View(payload.mono));
    const r = await callWorker(
      { type: 'analyze', mono, sampleRate: Number(payload.sampleRate) || 44100 },
      [mono.buffer]
    );
    return { ok: true, info: r.info, ms: r.ms };
  });

  ipcMain.handle('remix:computeAlign', (_e, payload) => {
    const { instInfo, vocalInfo } = payload || {};
    if (!instInfo || !vocalInfo) throw new Error('缺少节拍分析信息');
    const ratioInfo = rdsp.chooseTempoRatio(instInfo.bpm, vocalInfo.bpm);
    const keyShift = rdsp.suggestKeySemitoneShift(
      instInfo.keyIndex, instInfo.keyMode,
      vocalInfo.keyIndex, vocalInfo.keyMode
    );
    const alignOffsetSec = rdsp.computeAutoAlignOffsetSec(instInfo, vocalInfo, ratioInfo.tempoRatio);
    return {
      ok: true,
      tempoRatio: ratioInfo.tempoRatio,
      effectiveVocalBpm: ratioInfo.effectiveVocalBpm,
      suggestedKeyShift: keyShift,
      alignOffsetSec,
    };
  });

  ipcMain.handle('remix:processVocal', async (_e, payload) => {
    if (!payload || !payload.vocal) throw new Error('缺少待拉伸人声');
    const vocal = new Float32Array(toFloat32View(payload.vocal));
    const xfer = [vocal.buffer];
    let instRef = null;
    if (payload.instRef) {
      instRef = new Float32Array(toFloat32View(payload.instRef));
      xfer.push(instRef.buffer);
    }
    const r = await callWorker({
      type: 'processVocal',
      vocal,
      instRef,
      tempoRatio: Number(payload.tempoRatio) || 1.0,
      semitones: Number(payload.semitones) || 0,
      highPassHz: payload.highPassHz != null ? Number(payload.highPassHz) : 95,
      reverbMix: payload.reverbMix != null ? Number(payload.reverbMix) : 0.14,
      sampleRate: Number(payload.sampleRate) || 44100,
    }, xfer);
    return {
      ok: true,
      vocalLeft: r.vocalLeft,
      vocalRight: r.vocalRight,
      autoGain: r.autoGain,
      ms: r.ms,
    };
  });

  ipcMain.handle('remix:exportWav', async (_e, payload) => {
    if (!payload || !payload.left || !payload.right) throw new Error('缺少混音数据');
    const win = typeof getWin === 'function' ? getWin() : null;
    const defaultName = String(payload.defaultName || 'LIZI-Remix.wav').replace(/[<>:"/\\|?*]+/g, '_');
    const res = await dialog.showSaveDialog(win || undefined, {
      title: '导出对拍混音 Remix 成品',
      defaultPath: path.join(app.getPath('music') || app.getPath('desktop'), defaultName),
      filters: [{ name: 'WAV 无损音频', extensions: ['wav'] }],
    });
    if (res.canceled || !res.filePath) return { canceled: true };
    const left = toFloat32View(payload.left);
    const right = toFloat32View(payload.right);
    const wavBuf = dsp.encodeWavStereo16(left, right, Number(payload.sampleRate) || 44100);
    fs.writeFileSync(res.filePath, wavBuf);
    logger(`[remix] 已导出混音 WAV: ${res.filePath} (${wavBuf.length} bytes)`);
    return { canceled: false, ok: true, filePath: res.filePath, sizeBytes: wavBuf.length };
  });

  ipcMain.handle('remix:openFolder', (_e, fp) => {
    if (fp && fs.existsSync(fp)) {
      shell.showItemInFolder(fp);
      return { ok: true };
    }
    return { ok: false };
  });

  return {
    cleanup() {
      terminateWorker();
    },
  };
}

module.exports = { registerRemix };

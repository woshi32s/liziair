/* ==========================================================================
   desktop/vocal-sep-worker.js —— MDX-Net (UVR-MDX-NET-Inst_HQ_3) GPU 推理线程
   --------------------------------------------------------------------------
   运行于 Node worker_threads，与 Electron 主线程、渲染进程 60fps 舞台完全隔离。
   数学链路严格对齐 UVR5 / PyTorch `torch.stft(..., n_fft=6144, hop=1024,
   window=hann_window(6144), center=True)` 与 `torch.istft(...)`：
     - 采样率: 44100 Hz 立体声
     - N_FFT = 6144 (= 3 × 2048 混合基 FFT，零逐帧分配)
     - HOP = 1024，DIM_F = 3072，DIM_T = 256
     - 单块样本数: CHUNK_SAMPLES = 1024 * (256 - 1) = 261,120 (~5.921s)
     - 模型输入/输出张量: [1, 4, 3072, 256] (L_re, L_im, R_re, R_im)
     - 增益补偿: COMPENSATE = 1.022
   ========================================================================== */
'use strict';

const { parentPort } = require('node:worker_threads');
const path = require('node:path');

const N_FFT = 6144;
const HALF_FFT = N_FFT >> 1;          // 3072
const HOP = 1024;
const DIM_F = 3072;
const DIM_T = 256;
const CHUNK_SAMPLES = HOP * (DIM_T - 1); // 261120
const PADDED_LEN = CHUNK_SAMPLES + N_FFT; // 267264
const COMPENSATE = 1.022;

/* --------------------------------------------------------------------------
 * 1. 高速混合基 FFT / iFFT（N = 6144 = 3 × 2048，预计算全部旋转因子，零 GC）
 * -------------------------------------------------------------------------- */
const M = 2048;
const LOG2_M = 11;
const TWO_PI = Math.PI * 2;

const bitRev = new Uint16Array(M);
for (let i = 0; i < M; i++) {
  let x = i;
  let r = 0;
  for (let b = 0; b < LOG2_M; b++) {
    r = (r << 1) | (x & 1);
    x >>= 1;
  }
  bitRev[i] = r;
}

/* 2048 点基-2 蝴蝶旋转因子（正向 e^{-j 2π k / len}） */
const tw2048Re = new Float64Array(M >> 1);
const tw2048Im = new Float64Array(M >> 1);
for (let k = 0; k < (M >> 1); k++) {
  const a = -TWO_PI * k / M;
  tw2048Re[k] = Math.cos(a);
  tw2048Im[k] = Math.sin(a);
}

/* 6144 = 3 × 2048 的外层旋转因子：W_6144^k 和 W_6144^{2k}（k = 0..2047） */
const tw3aRe = new Float64Array(M);
const tw3aIm = new Float64Array(M);
const tw3bRe = new Float64Array(M);
const tw3bIm = new Float64Array(M);
for (let k = 0; k < M; k++) {
  const a1 = -TWO_PI * k / N_FFT;
  const a2 = -TWO_PI * (2 * k) / N_FFT;
  tw3aRe[k] = Math.cos(a1);
  tw3aIm[k] = Math.sin(a1);
  tw3bRe[k] = Math.cos(a2);
  tw3bIm[k] = Math.sin(a2);
}

const SQRT3_2 = Math.sqrt(3) * 0.5;

/* 预分配工作缓冲（单线程复用） */
const s0Re = new Float64Array(M);
const s0Im = new Float64Array(M);
const s1Re = new Float64Array(M);
const s1Im = new Float64Array(M);
const s2Re = new Float64Array(M);
const s2Im = new Float64Array(M);

const fftBufRe = new Float64Array(N_FFT);
const fftBufIm = new Float64Array(N_FFT);

function fft2048(re, im, inverse) {
  for (let i = 0; i < M; i++) {
    const j = bitRev[i];
    if (j > i) {
      let tmp = re[i]; re[i] = re[j]; re[j] = tmp;
      tmp = im[i]; im[i] = im[j]; im[j] = tmp;
    }
  }
  const sign = inverse ? -1 : 1;
  for (let size = 2; size <= M; size <<= 1) {
    const half = size >> 1;
    const step = M / size;
    for (let i = 0; i < M; i += size) {
      let twIdx = 0;
      for (let j = 0; j < half; j++) {
        const wr = tw2048Re[twIdx];
        const wi = sign * tw2048Im[twIdx];
        const uIdx = i + j;
        const vIdx = uIdx + half;
        const vr = re[vIdx];
        const vi = im[vIdx];
        const tr = wr * vr - wi * vi;
        const ti = wr * vi + wi * vr;
        const ur = re[uIdx];
        const ui = im[uIdx];
        re[uIdx] = ur + tr;
        im[uIdx] = ui + ti;
        re[vIdx] = ur - tr;
        im[vIdx] = ui - ti;
        twIdx += step;
      }
    }
  }
}

/** 6144 点原地复数 FFT / iFFT（Cooley-Tukey 3 × 2048）；inverse=true 时自动 ÷6144 */
function fft6144(re, im, inverse) {
  for (let n = 0; n < M; n++) {
    const idx = n * 3;
    s0Re[n] = re[idx];     s0Im[n] = im[idx];
    s1Re[n] = re[idx + 1]; s1Im[n] = im[idx + 1];
    s2Re[n] = re[idx + 2]; s2Im[n] = im[idx + 2];
  }
  fft2048(s0Re, s0Im, inverse);
  fft2048(s1Re, s1Im, inverse);
  fft2048(s2Re, s2Im, inverse);

  const sign = inverse ? -1 : 1;
  const s3 = inverse ? SQRT3_2 : -SQRT3_2; // e^{±j 2π/3} 虚部符号（正向 -√3/2，逆向 +√3/2）
  const scale = inverse ? (1 / N_FFT) : 1;

  for (let k = 0; k < M; k++) {
    const y0r = s0Re[k];
    const y0i = s0Im[k];

    const w1r = tw3aRe[k];
    const w1i = sign * tw3aIm[k];
    const r1 = s1Re[k], i1 = s1Im[k];
    const y1r = w1r * r1 - w1i * i1;
    const y1i = w1r * i1 + w1i * r1;

    const w2r = tw3bRe[k];
    const w2i = sign * tw3bIm[k];
    const r2 = s2Re[k], i2 = s2Im[k];
    const y2r = w2r * r2 - w2i * i2;
    const y2i = w2r * i2 + w2i * r2;

    const sumR = y1r + y2r;
    const sumI = y1i + y2i;
    const diffR = y1r - y2r;
    const diffI = y1i - y2i;

    const baseR = y0r - 0.5 * sumR;
    const baseI = y0i - 0.5 * sumI;
    const crossR = -s3 * diffI;
    const crossI = s3 * diffR;

    const k0 = k;
    const k1 = k + M;
    const k2 = k + (M << 1);

    re[k0] = (y0r + sumR) * scale;
    im[k0] = (y0i + sumI) * scale;
    re[k1] = (baseR + crossR) * scale;
    im[k1] = (baseI + crossI) * scale;
    re[k2] = (baseR - crossR) * scale;
    im[k2] = (baseI - crossI) * scale;
  }
}

/* 周期型 Hann 窗（与 PyTorch torch.hann_window(6144, periodic=True) 一致） */
const hannWin = new Float64Array(N_FFT);
const hannSq = new Float64Array(N_FFT);
for (let n = 0; n < N_FFT; n++) {
  const w = 0.5 * (1 - Math.cos(TWO_PI * n / N_FFT));
  hannWin[n] = w;
  hannSq[n] = w * w;
}

/* 预计算 iSTFT 整块窗平方和（267264 长度固定，每块完全相同） */
const winSqSum = new Float64Array(PADDED_LEN);
for (let t = 0; t < DIM_T; t++) {
  const off = t * HOP;
  for (let n = 0; n < N_FFT; n++) {
    winSqSum[off + n] += hannSq[n];
  }
}
const invWinSqSum = new Float64Array(PADDED_LEN);
for (let i = 0; i < PADDED_LEN; i++) {
  invWinSqSum[i] = winSqSum[i] > 1e-8 ? (1 / winSqSum[i]) : 0;
}

/* 复用张量与临时缓冲区 */
const paddedL = new Float32Array(PADDED_LEN);
const paddedR = new Float32Array(PADDED_LEN);
const outPadL = new Float64Array(PADDED_LEN);
const outPadR = new Float64Array(PADDED_LEN);
const inputData = new Float32Array(4 * DIM_F * DIM_T);

const STRIDE_CH = DIM_F * DIM_T;

function reflectPad(src, dst) {
  const len = CHUNK_SAMPLES;
  /* 左侧 reflect 镜像（与 PyTorch pad(..., mode='reflect') 对齐：不包含边界点本身） */
  for (let i = 0; i < HALF_FFT; i++) {
    dst[HALF_FFT - 1 - i] = src[i + 1];
  }
  dst.set(src, HALF_FFT);
  /* 右侧 reflect 镜像 */
  const base = HALF_FFT + len;
  for (let i = 0; i < HALF_FFT; i++) {
    dst[base + i] = src[len - 2 - i];
  }
}

function stftChannel(padded, chOffsetRe, chOffsetIm) {
  for (let t = 0; t < DIM_T; t++) {
    const off = t * HOP;
    for (let n = 0; n < N_FFT; n++) {
      fftBufRe[n] = padded[off + n] * hannWin[n];
      fftBufIm[n] = 0;
    }
    fft6144(fftBufRe, fftBufIm, false);
    for (let f = 0; f < DIM_F; f++) {
      const idx = f * DIM_T + t;
      inputData[chOffsetRe + idx] = fftBufRe[f];
      inputData[chOffsetIm + idx] = fftBufIm[f];
    }
  }
}

function stftStereo(pcmL, pcmR) {
  reflectPad(pcmL, paddedL);
  reflectPad(pcmR, paddedR);
  stftChannel(paddedL, 0, STRIDE_CH);
  stftChannel(paddedR, STRIDE_CH * 2, STRIDE_CH * 3);
  return inputData;
}

function istftChannel(specData, chOffsetRe, chOffsetIm, outPad, dstPcm, compensate) {
  outPad.fill(0);
  for (let t = 0; t < DIM_T; t++) {
    /* bin 0 (DC) */
    fftBufRe[0] = specData[chOffsetRe + t];
    fftBufIm[0] = specData[chOffsetIm + t];
    /* bin 1 .. 3071 及共轭对称 bin 6143 .. 3073 */
    for (let f = 1; f < DIM_F; f++) {
      const idx = f * DIM_T + t;
      const r = specData[chOffsetRe + idx];
      const im = specData[chOffsetIm + idx];
      fftBufRe[f] = r;
      fftBufIm[f] = im;
      const sym = N_FFT - f;
      fftBufRe[sym] = r;
      fftBufIm[sym] = -im;
    }
    /* bin 3072 (Nyquist) 置 0 */
    fftBufRe[HALF_FFT] = 0;
    fftBufIm[HALF_FFT] = 0;

    fft6144(fftBufRe, fftBufIm, true);
    const off = t * HOP;
    for (let n = 0; n < N_FFT; n++) {
      outPad[off + n] += fftBufRe[n] * hannWin[n];
    }
  }
  for (let i = 0; i < CHUNK_SAMPLES; i++) {
    const pIdx = i + HALF_FFT;
    let v = outPad[pIdx] * invWinSqSum[pIdx] * compensate;
    if (v > 1.25) v = 1.25;
    else if (v < -1.25) v = -1.25;
    dstPcm[i] = v;
  }
}

function istftStereo(specData, compensate) {
  const instL = new Float32Array(CHUNK_SAMPLES);
  const instR = new Float32Array(CHUNK_SAMPLES);
  istftChannel(specData, 0, STRIDE_CH, outPadL, instL, compensate);
  istftChannel(specData, STRIDE_CH * 2, STRIDE_CH * 3, outPadR, instR, compensate);
  return { instL, instR };
}

/* --------------------------------------------------------------------------
 * 2. ONNX Runtime (DirectML GPU 优先，自动回退 CPU)
 * -------------------------------------------------------------------------- */
let ort = null;
let session = null;
let inputName = 'input';
let outputName = 'output';
let activeBackend = 'none';
let loadedModelPath = '';

async function initSession(modelPath, preferredDeviceId) {
  if (session && loadedModelPath === modelPath) {
    return { backend: activeBackend, loadMs: 0 };
  }
  if (!ort) {
    ort = require(path.join(__dirname, '..', 'node_modules', 'onnxruntime-node'));
  }
  if (session) {
    try { await session.release(); } catch { /* ignore */ }
    session = null;
  }
  const t0 = Date.now();
  let backend = 'cpu';
  let chosenDeviceId = -1;
  if (process.platform === 'win32') {
    const devCandidates = [];
    if (Number.isInteger(preferredDeviceId) && preferredDeviceId > 0) {
      devCandidates.push(preferredDeviceId);
    }
    devCandidates.push(0);

    let lastDmlErr = null;
    for (const devId of devCandidates) {
      try {
        session = await ort.InferenceSession.create(modelPath, {
          executionProviders: [{ name: 'dml', deviceId: devId }],
          executionMode: 'sequential',
          enableMemPattern: false,
          graphOptimizationLevel: 'all',
        });
        backend = 'dml';
        chosenDeviceId = devId;
        break;
      } catch (dmlErr) {
        lastDmlErr = dmlErr;
      }
    }
    if (!session) {
      session = await ort.InferenceSession.create(modelPath, {
        executionProviders: ['cpu'],
        graphOptimizationLevel: 'all',
      });
      backend = 'cpu';
      if (parentPort) {
        parentPort.postMessage({
          type: 'log',
          msg: `DirectML 不可用，已回退 CPU：${lastDmlErr && lastDmlErr.message ? lastDmlErr.message : lastDmlErr}`,
        });
      }
    } else if (parentPort) {
      parentPort.postMessage({
        type: 'log',
        msg: `DirectML 已启用（deviceId=${chosenDeviceId}）`,
      });
    }
  } else {
    session = await ort.InferenceSession.create(modelPath, {
      executionProviders: ['cpu'],
      graphOptimizationLevel: 'all',
    });
    backend = 'cpu';
  }
  inputName = session.inputNames[0] || 'input';
  outputName = session.outputNames[0] || 'output';
  activeBackend = backend;
  loadedModelPath = modelPath;
  return { backend, deviceId: chosenDeviceId, loadMs: Date.now() - t0 };
}

async function separateChunk(pcmL, pcmR) {
  if (!session) throw new Error('ONNX 会话尚未初始化');
  const t0 = Date.now();
  const inBuf = stftStereo(pcmL, pcmR);
  const tStft = Date.now();
  const tensor = new ort.Tensor('float32', inBuf, [1, 4, DIM_F, DIM_T]);
  const res = await session.run({ [inputName]: tensor });
  const tRun = Date.now();
  const outTensor = res[outputName];
  const { instL, instR } = istftStereo(outTensor.data, COMPENSATE);
  const tEnd = Date.now();
  return {
    instL,
    instR,
    ms: tEnd - t0,
    stftMs: tStft - t0,
    inferMs: tRun - tStft,
    istftMs: tEnd - tRun,
    backend: activeBackend,
  };
}

/* 仅用于外部单测调用 */
if (!parentPort) {
  module.exports = {
    N_FFT, HOP, DIM_F, DIM_T, CHUNK_SAMPLES, COMPENSATE,
    stftStereo, istftStereo, initSession, separateChunk,
  };
} else {
  parentPort.on('message', async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    const { id, type } = msg;
    try {
      if (type === 'init') {
        const info = await initSession(msg.modelPath, msg.preferredDeviceId);
        parentPort.postMessage({ id, ok: true, ...info });
      } else if (type === 'separate') {
        const pcmL = msg.left instanceof Float32Array ? msg.left : new Float32Array(msg.left);
        const pcmR = msg.right instanceof Float32Array ? msg.right : new Float32Array(msg.right);
        const r = await separateChunk(pcmL, pcmR);
        parentPort.postMessage(
          {
            id,
            ok: true,
            instLeft: r.instL,
            instRight: r.instR,
            ms: r.ms,
            stftMs: r.stftMs,
            inferMs: r.inferMs,
            istftMs: r.istftMs,
            backend: r.backend,
          },
          [r.instL.buffer, r.instR.buffer]
        );
      } else if (type === 'dispose') {
        if (session) {
          try { await session.release(); } catch { /* ignore */ }
          session = null;
        }
        parentPort.postMessage({ id, ok: true });
      }
    } catch (err) {
      parentPort.postMessage({
        id,
        ok: false,
        error: (err && err.message) ? err.message : String(err),
      });
    }
  });
}

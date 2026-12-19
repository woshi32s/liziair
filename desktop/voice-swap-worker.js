/* ==========================================================================
   desktop/voice-swap-worker.js —— AI 换声独立 GPU 推理线程（DirectML + ONNX）
   --------------------------------------------------------------------------
   双引擎合一（运行于 worker_threads，与主线程及 60fps 舞台隔离）：
     1. 模式 1（RVC v2 纯 ONNX）：
        ContentVec-768 + RMVPE + 目标音色 .onnx（48k/40k/32k 自适应）
        适合热门预设音色（咕咕嘎嘎、曼波）及用户导入的任意 RVC v2 .onnx，百 ms 级极速推理。
     2. 模式 2（Seed-VC v2 零样本克隆纯 ONNX）：
        ASTRAL Content + CAM++ Style + Regulator + DiT Estimator + BigVGAN Vocoder
        用户上传/录制 10~25s 任意参考干声，免训练直接克隆音色翻唱。
   显存保护：
     - 模式 1 与模式 2 互斥占用显存，切换引擎自动释放旧 ONNX Session；
     - 单个会话支持 DirectML 优先、单模型异常自动回退 CPU，绝不整线程崩溃。
   ========================================================================== */
'use strict';

const { parentPort } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
const dsp = require('./voice-swap-dsp');

let ort = null;
function getOrt() {
  if (!ort) {
    ort = require(path.join(__dirname, '..', 'node_modules', 'onnxruntime-node'));
  }
  return ort;
}

function logWorker(msg) {
  if (parentPort) {
    parentPort.postMessage({ type: 'log', msg: String(msg) });
  } else {
    console.log('[voice-swap-worker]', msg);
  }
}

async function createSession(modelPath, preferredDeviceId = 0, forceCpu = false) {
  const O = getOrt();
  const t0 = Date.now();
  if (!forceCpu && process.platform === 'win32') {
    const devCandidates = [];
    if (Number.isInteger(preferredDeviceId) && preferredDeviceId > 0) {
      devCandidates.push(preferredDeviceId);
    }
    devCandidates.push(0);
    let lastErr = null;
    for (const devId of devCandidates) {
      try {
        const sess = await O.InferenceSession.create(modelPath, {
          executionProviders: [{ name: 'dml', deviceId: devId }],
          executionMode: 'sequential',
          enableMemPattern: false,
          graphOptimizationLevel: 'all',
        });
        return { session: sess, backend: 'dml', deviceId: devId, loadMs: Date.now() - t0 };
      } catch (err) {
        lastErr = err;
      }
    }
    logWorker(`DirectML 加载 ${path.basename(modelPath)} 失败，回退 CPU: ${lastErr && lastErr.message ? lastErr.message : lastErr}`);
  }
  const sess = await O.InferenceSession.create(modelPath, {
    executionProviders: ['cpu'],
    graphOptimizationLevel: 'all',
  });
  return { session: sess, backend: 'cpu', deviceId: -1, loadMs: Date.now() - t0 };
}

async function safeRelease(sess) {
  if (!sess) return;
  try { await sess.release(); } catch { /* ignore */ }
}

/* --------------------------------------------------------------------------
 * 会话状态（RVC 与 Seed-VC 互斥持仓，保护 6GB 显存）
 * -------------------------------------------------------------------------- */
let activeEngine = 'none'; // 'rvc' | 'seedvc' | 'none'

// RVC sessions
let rvcContentSess = null;
let rvcContentPath = '';
let rvcContentBackend = 'none';
let rvcRmvpeSess = null;
let rvcRmvpePath = '';
let rvcRmvpeBackend = 'none';
let rvcVoiceSess = null;
let rvcVoicePath = '';
let rvcVoiceBackend = 'none';

// Seed-VC v2 sessions
let svcDir = '';
let svcBackend = 'none';
let svcMelBasis = null; // Float32Array (80 * 513)
let svcSessions = {
  content: null,
  campplus: null,
  regulator: null,
  estimator: null,
  vocoder: null,
};
let svcRefCache = null; // { key, tmel, tmelFrames, promptCond, promptCondDim, style, styleDim }

// Diarization standalone CAM++ session (仅 ~14MB，可与 RVC 共存无需反复卸载)
let diarizeCampSess = null;
let diarizeCampPath = '';
let diarizeCampBackend = 'none';

async function releaseRvc() {
  await safeRelease(rvcVoiceSess);
  await safeRelease(rvcContentSess);
  await safeRelease(rvcRmvpeSess);
  rvcVoiceSess = null; rvcVoicePath = ''; rvcVoiceBackend = 'none';
  rvcContentSess = null; rvcContentPath = ''; rvcContentBackend = 'none';
  rvcRmvpeSess = null; rvcRmvpePath = ''; rvcRmvpeBackend = 'none';
  if (activeEngine === 'rvc') activeEngine = 'none';
}

async function releaseSeedVc() {
  for (const k of Object.keys(svcSessions)) {
    await safeRelease(svcSessions[k]);
    svcSessions[k] = null;
  }
  svcDir = '';
  svcBackend = 'none';
  svcMelBasis = null;
  svcRefCache = null;
  if (activeEngine === 'seedvc') activeEngine = 'none';
}

async function releaseAll() {
  await releaseRvc();
  await releaseSeedVc();
  await safeRelease(diarizeCampSess);
  diarizeCampSess = null; diarizeCampPath = ''; diarizeCampBackend = 'none';
}

/* --------------------------------------------------------------------------
 * 1. 模式 1：RVC v2 纯 ONNX 推理链
 * -------------------------------------------------------------------------- */
async function ensureRvcSessions({ contentVecPath, rmvpePath, voicePath, preferredDeviceId = 0 }) {
  if (activeEngine === 'seedvc') {
    logWorker('切入 RVC 引擎，释放 Seed-VC 显存');
    await releaseSeedVc();
  }
  activeEngine = 'rvc';

  if (!rvcContentSess || rvcContentPath !== contentVecPath) {
    await safeRelease(rvcContentSess);
    const info = await createSession(contentVecPath, preferredDeviceId);
    rvcContentSess = info.session;
    rvcContentPath = contentVecPath;
    rvcContentBackend = info.backend;
    logWorker(`ContentVec 就绪 (${info.backend}, ${info.loadMs}ms) inputs=${JSON.stringify(rvcContentSess.inputNames)}`);
  }

  if (!rvcRmvpeSess || rvcRmvpePath !== rmvpePath) {
    await safeRelease(rvcRmvpeSess);
    const info = await createSession(rmvpePath, preferredDeviceId);
    rvcRmvpeSess = info.session;
    rvcRmvpePath = rmvpePath;
    rvcRmvpeBackend = info.backend;
    logWorker(`RMVPE 就绪 (${info.backend}, ${info.loadMs}ms) inputs=${JSON.stringify(rvcRmvpeSess.inputNames)}`);
  }

  if (voicePath && (!rvcVoiceSess || rvcVoicePath !== voicePath)) {
    await safeRelease(rvcVoiceSess);
    const info = await createSession(voicePath, preferredDeviceId);
    rvcVoiceSess = info.session;
    rvcVoicePath = voicePath;
    rvcVoiceBackend = info.backend;
    logWorker(`音色模型 ${path.basename(voicePath)} 就绪 (${info.backend}, ${info.loadMs}ms)`);
  }

  const backend = (rvcVoiceBackend === 'dml' || rvcContentBackend === 'dml' || rvcRmvpeBackend === 'dml') ? 'dml' : 'cpu';
  return { backend };
}

function findInputMeta(sess, name) {
  const meta = sess && sess.inputMetadata;
  if (Array.isArray(meta)) return meta.find((m) => m && m.name === name) || null;
  if (meta && typeof meta === 'object') return meta[name] || null;
  return null;
}

/** 运行 ContentVec-768，返回 { data: Float32Array(T_50hz * 768), frames: T_50hz, dim: 768 } */
async function runContentVec(wav16k) {
  const O = getOrt();
  const inNames = rvcContentSess.inputNames;
  const firstName = inNames[0];
  const meta0 = findInputMeta(rvcContentSess, firstName);
  const shape0 = meta0 && (meta0.shape || meta0.dimensions);
  const feeds = {};

  if (Array.isArray(shape0) && shape0.length === 3) {
    feeds[firstName] = new O.Tensor('float32', wav16k, [1, 1, wav16k.length]);
  } else {
    feeds[firstName] = new O.Tensor('float32', wav16k, [1, wav16k.length]);
  }

  for (let i = 1; i < inNames.length; i++) {
    const nm = inNames[i];
    const m = findInputMeta(rvcContentSess, nm);
    const lnm = nm.toLowerCase();
    if (lnm.includes('attention')) {
      const tp = (m && m.type) || 'int64';
      if (tp === 'int64') {
        feeds[nm] = new O.Tensor('int64', new BigInt64Array(wav16k.length).fill(1n), [1, wav16k.length]);
      } else if (tp === 'int32') {
        feeds[nm] = new O.Tensor('int32', new Int32Array(wav16k.length).fill(1), [1, wav16k.length]);
      } else {
        feeds[nm] = new O.Tensor('float32', new Float32Array(wav16k.length).fill(1), [1, wav16k.length]);
      }
    } else if (lnm.includes('mask')) {
      const tp = (m && m.type) || 'bool';
      if (tp === 'bool') {
        feeds[nm] = new O.Tensor('bool', new Uint8Array(wav16k.length), [1, wav16k.length]);
      } else {
        feeds[nm] = new O.Tensor('int64', new BigInt64Array(wav16k.length).fill(1n), [1, wav16k.length]);
      }
    }
  }

  const outMap = await rvcContentSess.run(feeds);
  const outTensor = outMap[rvcContentSess.outputNames[0]];
  const dims = outTensor.dims;
  let frames = 0;
  let dim = 768;
  let data = outTensor.data;
  if (dims.length === 3) {
    if (dims[2] === 768 || dims[2] === 256) {
      frames = dims[1];
      dim = dims[2];
    } else if (dims[1] === 768 || dims[1] === 256) {
      // [1, 768, T] -> 转置为 [1, T, 768]
      dim = dims[1];
      frames = dims[2];
      const tr = new Float32Array(frames * dim);
      for (let c = 0; c < dim; c++) {
        const cOff = c * frames;
        for (let t = 0; t < frames; t++) tr[t * dim + c] = data[cOff + t];
      }
      data = tr;
    }
  }
  return { data, frames, dim };
}

/** 运行 RMVPE，自适应原始波形 [1, N] 或 Log-Mel [1, 128, T_pad32] 输入 */
async function runRmvpe(wav16k, threshold = 0.03) {
  const O = getOrt();
  const inName = rvcRmvpeSess.inputNames[0];
  const inMeta = findInputMeta(rvcRmvpeSess, inName);
  const dims = inMeta && (inMeta.shape || inMeta.dimensions);
  const lname = inName.toLowerCase();

  let useMel = false;
  if (Array.isArray(dims) && dims.length === 3) {
    useMel = true;
  } else if (lname.includes('mel') || lname === 'input') {
    useMel = Array.isArray(dims) ? dims.length >= 3 : true;
  }
  if (lname.includes('wav') || lname.includes('audio')) {
    useMel = false;
  }

  let outTensor = null;
  let expectedFrames = Math.floor(wav16k.length / 160) + 1;

  if (useMel) {
    const mel = dsp.computeRmvpeMel(wav16k);
    expectedFrames = mel.frames;
    const tensor = new O.Tensor('float32', mel.data, [1, 128, mel.paddedFrames]);
    const outMap = await rvcRmvpeSess.run({ [inName]: tensor });
    outTensor = outMap[rvcRmvpeSess.outputNames[0]];
  } else {
    const tensor = new O.Tensor('float32', wav16k, [1, wav16k.length]);
    const outMap = await rvcRmvpeSess.run({ [inName]: tensor });
    outTensor = outMap[rvcRmvpeSess.outputNames[0]];
  }

  const oDims = outTensor.dims;
  let salData = outTensor.data;
  let totalFrames = 0;
  if (oDims.length === 3 && oDims[2] === 360) {
    totalFrames = oDims[1];
  } else if (oDims.length === 3 && oDims[1] === 360) {
    totalFrames = oDims[2];
    const tr = new Float32Array(totalFrames * 360);
    for (let c = 0; c < 360; c++) {
      const cOff = c * totalFrames;
      for (let t = 0; t < totalFrames; t++) tr[t * 360 + c] = salData[cOff + t];
    }
    salData = tr;
  } else if (oDims.length === 2 && oDims[1] === 360) {
    totalFrames = oDims[0];
  } else {
    throw new Error(`无法识别的 RMVPE 输出维度: ${JSON.stringify(oDims)}`);
  }

  const useFrames = Math.min(totalFrames, expectedFrames);
  return dsp.rmvpeSalienceToF0(salData, useFrames, threshold);
}

/**
 * RVC v2 推理单块人声（44.1kHz mono Float32Array -> 44.1kHz stereo Float32Array）
 */
async function convertRvcChunk(opts) {
  const t0 = Date.now();
  const {
    vocal44k,
    contentVecPath,
    rmvpePath,
    voicePath,
    preferredDeviceId = 0,
    pitchShift = 'auto',
    targetNaturalHz = 285,
    rmsMixRate = 0.72,
    reverbMix = 0.12,
    f0Threshold = 0.03,
    seed = 42,
    fixedPitchShift = null,
  } = opts;

  const { backend } = await ensureRvcSessions({
    contentVecPath, rmvpePath, voicePath, preferredDeviceId,
  });

  const srcLen44k = vocal44k.length;
  // 若该块几乎全静音（间奏），跳过推理直接返回静音，既省 GPU 又零底噪
  let peak = 0;
  for (let i = 0; i < srcLen44k; i++) {
    const a = Math.abs(vocal44k[i]);
    if (a > peak) peak = a;
  }
  if (peak < 0.0025) {
    const silentL = new Float32Array(srcLen44k);
    const silentR = new Float32Array(srcLen44k);
    return {
      vocalL: silentL,
      vocalR: silentR,
      sampleRate: 44100,
      medianF0: 0,
      appliedPitchShift: typeof fixedPitchShift === 'number' ? fixedPitchShift : 0,
      modelSr: 48000,
      ms: Date.now() - t0,
      backend,
      skippedSilence: true,
    };
  }

  // 1. 重采样至 16kHz（首尾各填 160ms reflect 避免边界伪影）
  const wav16k = dsp.resampleMono(vocal44k, 44100, 16000);
  const pad16k = 1600; // 100ms (10 frames @ 100fps)
  const padded16k = new Float32Array(wav16k.length + pad16k * 2);
  padded16k.set(wav16k, pad16k);

  // 2. ContentVec (50fps -> 2x repeat -> 100fps) & RMVPE (100fps)
  const cv = await runContentVec(padded16k);
  const f0Raw = await runRmvpe(padded16k, f0Threshold);

  const phoneFrames2x = cv.frames * 2;
  const totalFrames = Math.min(phoneFrames2x, f0Raw.length);
  if (totalFrames < 4) {
    return {
      vocalL: new Float32Array(srcLen44k),
      vocalR: new Float32Array(srcLen44k),
      sampleRate: 44100,
      medianF0: 0,
      appliedPitchShift: 0,
      modelSr: 48000,
      ms: Date.now() - t0,
      backend,
    };
  }

  // 2x repeat_interleave ContentVec features
  const dim = cv.dim;
  const phone2x = new Float32Array(totalFrames * dim);
  for (let t = 0; t < totalFrames; t++) {
    const srcT = Math.min(cv.frames - 1, t >> 1);
    phone2x.set(cv.data.subarray(srcT * dim, (srcT + 1) * dim), t * dim);
  }

  // 3. 计算/应用半音偏移
  const medianF0 = dsp.computeMedianVoicedF0(f0Raw);
  let appliedShift = 0;
  if (typeof fixedPitchShift === 'number' && Number.isFinite(fixedPitchShift)) {
    appliedShift = fixedPitchShift;
  } else if (pitchShift === 'auto') {
    appliedShift = dsp.suggestAutoPitchShift(medianF0, targetNaturalHz);
  } else {
    appliedShift = Number(pitchShift) || 0;
  }

  const { pitch, pitchf } = dsp.buildRvcPitchTensors(f0Raw, totalFrames, appliedShift);

  // 4. 构造确定性随机噪声 rnd [1, 192, T]
  const rng = dsp.createSeededRng(seed);
  const rndData = new Float32Array(192 * totalFrames);
  for (let i = 0; i < rndData.length; i++) {
    rndData[i] = rng.nextGaussian() * 0.66666;
  }

  // 5. 运行目标音色 RVC v2 ONNX
  const O = getOrt();
  const feeds = {
    phone: new O.Tensor('float32', phone2x, [1, totalFrames, dim]),
    phone_lengths: new O.Tensor('int64', BigInt64Array.from([BigInt(totalFrames)]), [1]),
    pitch: new O.Tensor('int64', pitch, [1, totalFrames]),
    pitchf: new O.Tensor('float32', pitchf, [1, totalFrames]),
    ds: new O.Tensor('int64', BigInt64Array.from([0n]), [1]),
    rnd: new O.Tensor('float32', rndData, [1, 192, totalFrames]),
  };
  const outMap = await rvcVoiceSess.run(feeds);
  const outTensor = outMap[rvcVoiceSess.outputNames[0]];
  const rawOut = outTensor.data;

  // 自动识别模型采样率（480 -> 48000, 400 -> 40000, 320 -> 32000）
  const hopModel = Math.round(rawOut.length / totalFrames);
  const modelSr = hopModel >= 440 ? 48000 : (hopModel >= 360 ? 40000 : 32000);

  // 裁掉首尾 100ms 填充
  const trimSamples = Math.round(0.1 * modelSr);
  const validStart = Math.min(rawOut.length, trimSamples);
  const validEnd = Math.max(validStart + 1, rawOut.length - trimSamples);
  const trimmed = rawOut.subarray(validStart, validEnd);

  // 6. 重采样回 44.1kHz 并精确对齐源长度
  const conv44k = dsp.resampleMono(trimmed, modelSr, 44100, srcLen44k);

  // 7. 响度包络对齐 + 静音门限 + 柔和立体声空间混响
  const matched = dsp.matchRmsEnvelope(vocal44k, conv44k, rmsMixRate);
  const { left, right } = dsp.applySubtleStereoReverb(matched, reverbMix);

  return {
    vocalL: left,
    vocalR: right,
    sampleRate: 44100,
    medianF0: Math.round(medianF0 * 10) / 10,
    appliedPitchShift: appliedShift,
    modelSr,
    ms: Date.now() - t0,
    backend,
  };
}

/** 仅提取一整段人声的中位 F0（供整首歌自动决定统一的 ±12 半音偏移，避免每块乱跳八度） */
async function analyzeF0Median({ vocal44k, rmvpePath, preferredDeviceId = 0, f0Threshold = 0.03 }) {
  if (activeEngine === 'seedvc') await releaseSeedVc();
  activeEngine = 'rvc';
  if (!rvcRmvpeSess || rvcRmvpePath !== rmvpePath) {
    await safeRelease(rvcRmvpeSess);
    const info = await createSession(rmvpePath, preferredDeviceId);
    rvcRmvpeSess = info.session;
    rvcRmvpePath = rmvpePath;
    rvcRmvpeBackend = info.backend;
  }
  const wav16k = dsp.resampleMono(vocal44k, 44100, 16000);
  const f0 = await runRmvpe(wav16k, f0Threshold);
  return { medianF0: dsp.computeMedianVoicedF0(f0), backend: rvcRmvpeBackend };
}

/**
 * 双人 Feat 声纹分段检测（VAD 切唱段 + CAM++ 192维声纹 + 频谱音色辅助 + 单/双人智能判定）
 */
async function diarizeVocal({ vocal44k, campplusPath, artistStr = '', preferredDeviceId = 0 }) {
  const t0 = Date.now();
  const segments = dsp.segmentVocalPhrases(vocal44k, 44100);
  if (segments.length === 0) {
    return {
      ...dsp.clusterVocalSegments([], artistStr),
      ms: Date.now() - t0,
      backend: diarizeCampBackend,
    };
  }

  if (!diarizeCampSess || diarizeCampPath !== campplusPath) {
    await safeRelease(diarizeCampSess);
    // CAM++ 内部 cam_layer/AveragePool 在 DirectML 上遇到 <2s 短乐句会报 80070057，
    // 且 14MB 模型在 CPU 上比 DML 快 5~6 倍（~25ms/句）且零显存占用
    const info = await createSession(campplusPath, preferredDeviceId, true);
    diarizeCampSess = info.session;
    diarizeCampPath = campplusPath;
    diarizeCampBackend = info.backend;
    logWorker(`CAM++ 声纹模型就绪 (${info.backend}, ${info.loadMs}ms)`);
  }

  const O = getOrt();
  const inName = diarizeCampSess.inputNames[0];
  const outName = diarizeCampSess.outputNames[0];
  const items = [];

  for (const seg of segments) {
    const slice44k = vocal44k.subarray(seg.startSample, seg.endSample);
    const wav16k = dsp.resampleMono(slice44k, 44100, 16000);
    if (wav16k.length < 3200) continue;
    const fb = dsp.computeKaldiFbank(wav16k);
    if (fb.frames < 10) continue;
    const outMap = await diarizeCampSess.run({
      [inName]: new O.Tensor('float32', fb.data, [1, fb.frames, 80]),
    });
    const emb = new Float32Array(outMap[outName].data);
    const timbre = dsp.computeSpectralTimbre(slice44k, 44100);
    items.push({ ...seg, embedding: emb, timbre });
  }

  const clustered = dsp.clusterVocalSegments(items, artistStr);
  return {
    ...clustered,
    ms: Date.now() - t0,
    backend: diarizeCampBackend,
  };
}

/* --------------------------------------------------------------------------
 * 2. 模式 2：Seed-VC v2 零样本克隆纯 ONNX 推理链
 *    100% 对齐 moonbox-dev/Seed-VC-v2-ONNX fp16/pipeline.py
 * -------------------------------------------------------------------------- */
const SVC_SR = 22050;
const SVC_HOP = 256;
const SVC_CONTEXT_S = 30;
const SVC_OVERLAP_FRAMES = 16;

async function ensureSeedVcSessions({ modelDir, preferredDeviceId = 0 }) {
  if (activeEngine === 'rvc') {
    logWorker('切入 Seed-VC 零样本引擎，释放 RVC 显存');
    await releaseRvc();
  }
  activeEngine = 'seedvc';

  if (svcDir === modelDir && svcSessions.estimator && svcSessions.vocoder && svcMelBasis) {
    return { backend: svcBackend };
  }
  await releaseSeedVc();
  activeEngine = 'seedvc';

  const basisPath = path.join(modelDir, 'mel_basis.npy');
  const parsed = dsp.parseNpyFloat32(fs.readFileSync(basisPath));
  svcMelBasis = parsed.data;

  const names = ['content', 'campplus', 'regulator', 'estimator', 'vocoder'];
  let anyDml = false;
  for (const name of names) {
    const fp = path.join(modelDir, `${name}.onnx`);
    const info = await createSession(fp, preferredDeviceId, name === 'campplus');
    svcSessions[name] = info.session;
    if (info.backend === 'dml') anyDml = true;
    logWorker(`Seed-VC ${name}.onnx 就绪 (${info.backend}, ${info.loadMs}ms)`);
  }
  svcDir = modelDir;
  svcBackend = anyDml ? 'dml' : 'cpu';
  return { backend: svcBackend };
}

async function svcRunContent1(wav16k) {
  const O = getOrt();
  const n = wav16k.length;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += wav16k[i];
  const mean = sum / Math.max(1, n);
  let vSum = 0;
  for (let i = 0; i < n; i++) {
    const d = wav16k[i] - mean;
    vSum += d * d;
  }
  const invStd = 1.0 / Math.sqrt(vSum / Math.max(1, n) + 1e-7);
  const norm = new Float32Array(n);
  for (let i = 0; i < n; i++) norm[i] = (wav16k[i] - mean) * invStd;

  const inName = svcSessions.content.inputNames[0];
  const outMap = await svcSessions.content.run({ [inName]: new O.Tensor('float32', norm, [1, n]) });
  const out = outMap[svcSessions.content.outputNames[0]];
  const raw = out.data;
  const res = new BigInt64Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    res[i] = typeof raw[i] === 'bigint' ? raw[i] : BigInt(Math.round(raw[i]));
  }
  return res;
}

async function svcExtractTokens(wav16k) {
  const winLen = 16000 * 30;
  const ovLen = 16000 * 5;
  if (wav16k.length <= winLen) {
    return svcRunContent1(wav16k);
  }
  const parts = [];
  let total = 0;
  let pos = 0;
  let prevTail = null;
  while (pos < wav16k.length) {
    let chunk;
    if (!prevTail) {
      chunk = wav16k.subarray(pos, Math.min(wav16k.length, pos + winLen));
      pos += chunk.length;
    } else {
      const nextSlice = wav16k.subarray(pos, Math.min(wav16k.length, pos + (winLen - ovLen)));
      chunk = new Float32Array(prevTail.length + nextSlice.length);
      chunk.set(prevTail, 0);
      chunk.set(nextSlice, prevTail.length);
      pos += nextSlice.length;
    }
    const toks = await svcRunContent1(chunk);
    const keep = prevTail ? toks.subarray(Math.min(toks.length, 50 * 5)) : toks;
    parts.push(keep);
    total += keep.length;
    prevTail = chunk.length >= ovLen ? chunk.subarray(chunk.length - ovLen) : chunk;
  }
  const merged = new BigInt64Array(total);
  let off = 0;
  for (const p of parts) {
    merged.set(p, off);
    off += p.length;
  }
  return merged;
}

async function svcExtractStyle(wav16k) {
  const O = getOrt();
  const fb = dsp.computeKaldiFbank(wav16k);
  const inName = svcSessions.campplus.inputNames[0];
  const outMap = await svcSessions.campplus.run({
    [inName]: new O.Tensor('float32', fb.data, [1, fb.frames, 80]),
  });
  const out = outMap[svcSessions.campplus.outputNames[0]];
  return { data: new Float32Array(out.data), dims: out.dims.slice() };
}

async function svcRunRegulator(tokensInt64, targetFrames) {
  const O = getOrt();
  const aligned = dsp.nearestTokens(tokensInt64, targetFrames);
  const inName = svcSessions.regulator.inputNames[0];
  const outMap = await svcSessions.regulator.run({
    [inName]: new O.Tensor('int64', aligned, [1, targetFrames]),
  });
  const out = outMap[svcSessions.regulator.outputNames[0]];
  return { data: new Float32Array(out.data), dims: out.dims.slice() }; // [1, T, C]
}

async function svcRunCfm({ condCat, condDim, totalL, promptMel, promptFrames, style, steps, cfg0, cfg1, rng, onStep }) {
  const O = getOrt();
  const M = 80;
  const xLen = M * totalL;
  const x = new Float32Array(xLen);
  for (let i = 0; i < xLen; i++) x[i] = rng.nextGaussian();

  const px = new Float32Array(xLen);
  for (let m = 0; m < M; m++) {
    const dstOff = m * totalL;
    const srcOff = m * promptFrames;
    for (let t = 0; t < promptFrames && t < totalL; t++) {
      px[dstOff + t] = promptMel[srcOff + t];
      x[dstOff + t] = 0;
    }
  }

  // 非均匀时间步调度（与官方 pipeline.py 完全一致）
  const ts = new Float32Array(steps + 1);
  for (let i = 0; i <= steps; i++) {
    const lin = i / steps;
    ts[i] = lin + (-1) * (Math.cos((Math.PI * 0.5) * lin) - 1 + lin);
  }

  const styleLen = style.data.length;
  const condLen = totalL * condDim;
  const x3 = new Float32Array(3 * xLen);
  const px3 = new Float32Array(3 * xLen);
  px3.set(px, 0); // batch 1,2 为 0

  const style3 = new Float32Array(3 * styleLen);
  style3.set(style.data, 0); // batch 1,2 为 0

  const cond3 = new Float32Array(3 * condLen);
  cond3.set(condCat, 0);
  cond3.set(condCat, condLen); // batch 2 为 0

  const t3 = new Float32Array(3);
  const styleDims3 = [3, ...style.dims.slice(1)];
  const tPx3 = new O.Tensor('float32', px3, [3, M, totalL]);
  const tStyle3 = new O.Tensor('float32', style3, styleDims3);
  const tCond3 = new O.Tensor('float32', cond3, [3, totalL, condDim]);

  let t = ts[0];
  let dt = ts[1] - ts[0];
  const wAll = 1.0 + cfg0 + cfg1;

  for (let step = 1; step <= steps; step++) {
    x3.set(x, 0);
    x3.set(x, xLen);
    x3.set(x, xLen * 2);
    t3[0] = t; t3[1] = t; t3[2] = t;

    const outMap = await svcSessions.estimator.run({
      x: new O.Tensor('float32', x3, [3, M, totalL]),
      prompt_x: tPx3,
      t: new O.Tensor('float32', t3, [3]),
      style: tStyle3,
      cond: tCond3,
    });
    const v = outMap[svcSessions.estimator.outputNames[0]].data;
    const v1Off = xLen;
    const v2Off = xLen * 2;
    for (let i = 0; i < xLen; i++) {
      const d = wAll * v[i] - cfg0 * v[v2Off + i] - cfg1 * v[v1Off + i];
      x[i] += dt * d;
    }
    // 保持 prompt 区域置零
    for (let m = 0; m < M; m++) {
      const off = m * totalL;
      for (let k = 0; k < promptFrames && k < totalL; k++) x[off + k] = 0;
    }
    t += dt;
    if (step < steps) dt = ts[step + 1] - t;
    if (onStep) onStep(step, steps);
  }

  // 裁掉前 promptFrames 帧，返回 [1, 80, outFrames]
  const outFrames = Math.max(1, totalL - promptFrames);
  const melOut = new Float32Array(M * outFrames);
  for (let m = 0; m < M; m++) {
    const srcOff = m * totalL + promptFrames;
    const dstOff = m * outFrames;
    melOut.set(x.subarray(srcOff, srcOff + outFrames), dstOff);
  }
  return { data: melOut, frames: outFrames };
}

function crossfadeOverlap(prevTail, curWav, overlap) {
  const out = new Float32Array(curWav);
  const ov = Math.min(overlap, prevTail.length, out.length);
  for (let i = 0; i < ov; i++) {
    const a = (Math.PI * 0.5 * i) / Math.max(1, ov - 1);
    const fadeOut = Math.cos(a) ** 2;
    const fadeIn = Math.sin(a) ** 2;
    out[i] = out[i] * fadeIn + prevTail[prevTail.length - ov + i] * fadeOut;
  }
  return out;
}

async function convertSeedVc(opts) {
  const t0 = Date.now();
  const {
    jobId = '',
    vocal44k,
    ref44k,
    refKey = '',
    modelDir,
    preferredDeviceId = 0,
    steps = 15,
    cfgIntelligibility = 0.7,
    cfgSimilarity = 0.7,
    rmsMixRate = 0.72,
    reverbMix = 0.12,
    seed = 0,
  } = opts;

  const { backend } = await ensureSeedVcSessions({ modelDir, preferredDeviceId });
  const O = getOrt();
  const srcLen44k = vocal44k.length;
  const rng = dsp.createSeededRng(seed || 1337);

  // 1. 编码/缓存参考音色（限制最长 20s，留足够上下文窗口给源音频）
  if (!svcRefCache || !refKey || svcRefCache.key !== refKey) {
    const maxRef44k = Math.min(ref44k.length, 44100 * 18);
    const refSlice = ref44k.subarray(0, maxRef44k);
    const ref22k = dsp.resampleMono(refSlice, 44100, SVC_SR);
    const ref16k = dsp.resampleMono(ref22k, SVC_SR, 16000);
    const tmel = dsp.computeSeedVcMel(ref22k, svcMelBasis);
    const tt = await svcExtractTokens(ref16k);
    const style = await svcExtractStyle(ref16k);
    const promptCond = await svcRunRegulator(tt, tmel.frames);
    svcRefCache = {
      key: refKey || `anon_${Date.now()}`,
      tmel: tmel.data,
      tmelFrames: tmel.frames,
      promptCond: promptCond.data,
      promptCondDim: promptCond.dims[2],
      style,
    };
  }

  // 2. 编码源人声
  const src22k = dsp.resampleMono(vocal44k, 44100, SVC_SR);
  const src16k = dsp.resampleMono(src22k, SVC_SR, 16000);
  const smel = dsp.computeSeedVcMel(src22k, svcMelBasis);
  const st = await svcExtractTokens(src16k);
  const cond = await svcRunRegulator(st, smel.frames);
  const condDim = cond.dims[2];
  const totalSrcFrames = cond.dims[1];

  const tl = svcRefCache.tmelFrames;
  const maxContextFrames = Math.floor(SVC_SR / SVC_HOP) * SVC_CONTEXT_S;
  const windowFrames = Math.max(128, maxContextFrames - tl);
  const ovSamples = SVC_OVERLAP_FRAMES * SVC_HOP;

  // 估算总块数用于进度回报
  const stepAdvance = Math.max(64, windowFrames - SVC_OVERLAP_FRAMES);
  const estTotalChunks = Math.max(1, Math.ceil(Math.max(1, totalSrcFrames - SVC_OVERLAP_FRAMES) / stepAdvance));

  const chunks = [];
  let prevTail = null;
  let doneFrames = 0;
  let chunkIdx = 0;

  while (doneFrames < totalSrcFrames) {
    chunkIdx++;
    const curFrames = Math.min(windowFrames, totalSrcFrames - doneFrames);
    const isLast = (doneFrames + windowFrames) >= totalSrcFrames;
    const totalL = tl + curFrames;

    const condCat = new Float32Array(totalL * condDim);
    condCat.set(svcRefCache.promptCond, 0);
    condCat.set(
      cond.data.subarray(doneFrames * condDim, (doneFrames + curFrames) * condDim),
      tl * condDim
    );

    const melOut = await svcRunCfm({
      condCat,
      condDim,
      totalL,
      promptMel: svcRefCache.tmel,
      promptFrames: tl,
      style: svcRefCache.style,
      steps: Math.max(4, Math.min(50, Number(steps) || 15)),
      cfg0: cfgIntelligibility,
      cfg1: cfgSimilarity,
      rng,
      onStep: (s, totalS) => {
        if (parentPort && jobId) {
          parentPort.postMessage({
            type: 'stepProgress',
            jobId,
            chunk: chunkIdx,
            totalChunks: estTotalChunks,
            step: s,
            totalSteps: totalS,
          });
        }
      },
    });

    const vocInName = svcSessions.vocoder.inputNames[0];
    const vocMap = await svcSessions.vocoder.run({
      [vocInName]: new O.Tensor('float32', melOut.data, [1, 80, melOut.frames]),
    });
    const wav = new Float32Array(vocMap[svcSessions.vocoder.outputNames[0]].data);

    if (doneFrames === 0 && isLast) {
      chunks.push(wav);
      break;
    }
    if (doneFrames === 0) {
      chunks.push(wav.subarray(0, Math.max(1, wav.length - ovSamples)));
      prevTail = wav.subarray(Math.max(0, wav.length - ovSamples));
    } else if (isLast) {
      chunks.push(crossfadeOverlap(prevTail, wav, ovSamples));
      break;
    } else {
      const body = wav.subarray(0, Math.max(1, wav.length - ovSamples));
      chunks.push(crossfadeOverlap(prevTail, body, ovSamples));
      prevTail = wav.subarray(Math.max(0, wav.length - ovSamples));
    }
    doneFrames += Math.max(1, melOut.frames - SVC_OVERLAP_FRAMES);
  }

  let totalOut22k = 0;
  for (const c of chunks) totalOut22k += c.length;
  const merged22k = new Float32Array(totalOut22k);
  let off = 0;
  for (const c of chunks) {
    merged22k.set(c, off);
    off += c.length;
  }

  const conv44k = dsp.resampleMono(merged22k, SVC_SR, 44100, srcLen44k);
  const matched = dsp.matchRmsEnvelope(vocal44k, conv44k, rmsMixRate);
  const { left, right } = dsp.applySubtleStereoReverb(matched, reverbMix);

  return {
    vocalL: left,
    vocalR: right,
    sampleRate: 44100,
    ms: Date.now() - t0,
    backend,
  };
}

/* --------------------------------------------------------------------------
 * Worker 消息入口 / 外部单测导出
 * -------------------------------------------------------------------------- */
if (!parentPort) {
  module.exports = {
    ensureRvcSessions,
    convertRvcChunk,
    analyzeF0Median,
    diarizeVocal,
    ensureSeedVcSessions,
    convertSeedVc,
    releaseAll,
  };
} else {
  parentPort.on('message', async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    const { id, type } = msg;
    try {
      if (type === 'warmupRvc') {
        const info = await ensureRvcSessions(msg);
        parentPort.postMessage({ id, ok: true, ...info });
      } else if (type === 'analyzeF0') {
        const vocal44k = msg.vocal instanceof Float32Array ? msg.vocal : new Float32Array(msg.vocal);
        const info = await analyzeF0Median({ ...msg, vocal44k });
        parentPort.postMessage({ id, ok: true, ...info });
      } else if (type === 'diarizeVocal') {
        const vocal44k = msg.vocal instanceof Float32Array ? msg.vocal : new Float32Array(msg.vocal);
        const info = await diarizeVocal({ ...msg, vocal44k });
        parentPort.postMessage({ id, ok: true, ...info });
      } else if (type === 'convertRvc') {
        const vocal44k = msg.vocal instanceof Float32Array ? msg.vocal : new Float32Array(msg.vocal);
        const r = await convertRvcChunk({ ...msg, vocal44k });
        parentPort.postMessage(
          {
            id,
            ok: true,
            vocalLeft: r.vocalL,
            vocalRight: r.vocalR,
            sampleRate: r.sampleRate,
            medianF0: r.medianF0,
            appliedPitchShift: r.appliedPitchShift,
            modelSr: r.modelSr,
            ms: r.ms,
            backend: r.backend,
            skippedSilence: !!r.skippedSilence,
          },
          [r.vocalL.buffer, r.vocalR.buffer]
        );
      } else if (type === 'warmupSeedVc') {
        const info = await ensureSeedVcSessions(msg);
        parentPort.postMessage({ id, ok: true, ...info });
      } else if (type === 'convertSeedVc') {
        const vocal44k = msg.vocal instanceof Float32Array ? msg.vocal : new Float32Array(msg.vocal);
        const ref44k = msg.refAudio instanceof Float32Array ? msg.refAudio : new Float32Array(msg.refAudio);
        const r = await convertSeedVc({ ...msg, vocal44k, ref44k });
        parentPort.postMessage(
          {
            id,
            ok: true,
            vocalLeft: r.vocalL,
            vocalRight: r.vocalR,
            sampleRate: r.sampleRate,
            ms: r.ms,
            backend: r.backend,
          },
          [r.vocalL.buffer, r.vocalR.buffer]
        );
      } else if (type === 'dispose') {
        await releaseAll();
        parentPort.postMessage({ id, ok: true });
      } else {
        throw new Error(`未知的 voice-swap-worker 指令: ${type}`);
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

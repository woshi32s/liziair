/* ==========================================================================
   desktop/remix-worker.js —— AI 对拍混音（Remix）独立后台 DSP 线程
   --------------------------------------------------------------------------
   负责在不阻塞主进程与 60fps 渲染的前提下执行：
     - analyze：BPM / 节拍相位 / 调性 Key 分析
     - processVocal：WSOLA 变速不变调 + 独立半音变调 + 95Hz 低切 + 响度平衡 + 立体声混响
   ========================================================================== */
'use strict';

const { parentPort } = require('node:worker_threads');
const rdsp = require('./remix-dsp');

if (parentPort) {
  parentPort.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    const { id, type } = msg;
    try {
      if (type === 'analyze') {
        const t0 = Date.now();
        const mono = msg.mono instanceof Float32Array ? msg.mono : new Float32Array(msg.mono);
        const info = rdsp.analyzeBeatAndKey(mono, msg.sampleRate || 44100);
        parentPort.postMessage({ id, ok: true, info, ms: Date.now() - t0 });
      } else if (type === 'processVocal') {
        const t0 = Date.now();
        const vocalMono44k = msg.vocal instanceof Float32Array ? msg.vocal : new Float32Array(msg.vocal);
        const instMonoRef44k = msg.instRef
          ? (msg.instRef instanceof Float32Array ? msg.instRef : new Float32Array(msg.instRef))
          : null;
        const r = rdsp.processMashupVocal({
          vocalMono44k,
          instMonoRef44k,
          tempoRatio: msg.tempoRatio,
          semitones: msg.semitones,
          highPassHz: msg.highPassHz,
          reverbMix: msg.reverbMix,
          sampleRate: msg.sampleRate || 44100,
        });
        parentPort.postMessage(
          {
            id,
            ok: true,
            vocalLeft: r.vocalL,
            vocalRight: r.vocalR,
            autoGain: r.autoGain,
            ms: Date.now() - t0,
          },
          [r.vocalL.buffer, r.vocalR.buffer]
        );
      } else {
        throw new Error(`未知的 remix-worker 指令: ${type}`);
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

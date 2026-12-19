'use strict';
// 仅供本地开发版试听。子进程只接收单声道 PCM 和逐行文本，不接收 URL 或文件路径。
const fs = require('node:fs');
const path = require('node:path');
const { fork } = require('node:child_process');
const rate = 16000;
const modelFile = 'student-s6-r4fix.int8.onnx';

function install({ app, ipcMain, windowOf, originOf, dir }) {
  let current;
  function stop() { current?.cancel(); }
  app.on('before-quit', stop);
  ipcMain.handle('lyrics:s6', async (e, input) => {
    const wc = windowOf()?.webContents;
    if (!wc || wc.isDestroyed() || e.sender !== wc || e.senderFrame !== wc.mainFrame ||
        new URL(e.senderFrame.url).origin !== originOf()) return null;
    if (!input) { stop(); return null; }
    const { pcm, rows, offset } = input;
    if (!(pcm instanceof Float32Array) || pcm.length > rate * 900 ||
        !Number.isFinite(offset) || !Array.isArray(rows) || rows.length > 1000 ||
        !rows.every(r => Number.isFinite(r.t) && typeof r.text === 'string' && r.text.length <= 512)) return null;
    stop();
    return new Promise(resolve => {
      const child = fork(__filename, [dir], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        serialization: 'advanced', windowsHide: true, silent: true
      });
      child.stdout.resume();
      child.stderr.resume();
      const job = current = { cancel: () => finish(null) };
      const timer = setTimeout(job.cancel, 60000);
      function finish(result) {
        if (current !== job) return;
        current = null;
        clearTimeout(timer);
        if (child.exitCode === null && !child.killed) child.kill();
        resolve(result);
      }
      child.once('error', job.cancel);
      child.once('exit', job.cancel);
      child.once('message', finish);
      child.send({ pcm, rows, offset }, err => { if (err) job.cancel(); });
    });
  });
}

// CTC 最优路径：空白、发音交替排列，相同的连续发音必须经过空白。
function align(logits, ids) {
  const [batch, frames, vocab] = logits.dims;
  const width = 2 * ids.length + 1;
  if (batch !== 1 || frames < ids.length || ids.some(i => i >= vocab)) return null;
  let prev = new Float64Array(width).fill(-Infinity), next = new Float64Array(width);
  const trace = new Uint8Array(width * frames);
  prev[0] = 0;
  for (let f = 0; f < frames; f++) {
    for (let k = 0; k < width; k++) {
      const j = k >> 1;
      let best = k;
      if (k && prev[k-1] > prev[best]) best = k-1;
      if ((k & 1) && j && ids[j] !== ids[j-1] && prev[k-2] > prev[best]) best = k-2;
      next[k] = prev[best] + logits.data[f*vocab + ((k & 1) ? ids[j] : 0)];
      trace[f*width+k] = k-best;
    }
    [prev, next] = [next, prev];
  }
  let k = width - 1;
  if (prev[k-1] > prev[k]) k--;
  if (!Number.isFinite(prev[k])) return null;
  const starts = new Array(ids.length);
  for (let f = frames-1; f >= 0; f--) {
    if (k & 1) starts[k >> 1] = f;
    k -= trace[f*width+k];
  }
  return starts;
}

async function infer(dir, { pcm, rows, offset }) {
  const ort = require('onnxruntime-node');
  const tokens = new Map();
  for (const row of fs.readFileSync(path.join(dir,'tokens.txt'),'utf8').split(/\r?\n/)) {
    const at = row.lastIndexOf(' ');
    if (at > 0) tokens.set(row.slice(0,at), Number(row.slice(at+1)));
  }
  const session = await ort.InferenceSession.create(path.join(dir,modelFile), {
    executionProviders: ['cpu'], intraOpNumThreads: 2, interOpNumThreads: 1
  });
  const result = [];
  for (let i = 0; i < rows.length; i++) {
    const { text, t } = rows[i];
    const first = Math.round((t-offset)*rate);
    const last = Math.min(pcm.length, Math.round(((rows[i+1]?.t ?? Infinity)-offset)*rate), first+rate*15);
    if (first < 0 || last-first < rate*.32 || !text.trim() ||
        /^(作词|作曲|词曲|编曲|演唱|制作人|录音|混音|出品|发行|词|曲|lyrics|music|producer)\s*[:：]/i.test(text.trim())) continue;
    const ids = [], positions = [];
    let unknown = 0;
    for (const match of text.matchAll(/[\p{L}\p{N}]/gu)) {
      const ch = match[0];
      const id = tokens.get(ch.toLowerCase()) ?? tokens.get(ch);
      if (id == null) unknown++;
      ids.push(id ?? 3);
      positions.push(match.index);
    }
    if (ids.length < 2 || ids.length > 150 || unknown > ids.length*.25) continue;
    const slice = pcm.subarray(first,last);
    let sum = 0;
    for (let j=0;j<slice.length;j++) sum += slice[j]*slice[j];
    if (sum/slice.length < 1e-8) continue;
    const { logits } = await session.run({samples: new ort.Tensor('float32',slice,[1,slice.length])});
    const frames = align(logits, ids);
    if (!frames) continue;
    // 英文按词，其余按字。标点和空格保留在原文的相邻片段内。
    const spans = [];
    let previousLatin = false;
    for (let j=0;j<positions.length;j++) {
      const pos = positions[j], latin = /[a-zA-Z]/.test(text[pos]);
      if (!(latin && previousLatin && pos === positions[j-1]+1)) {
        const ms = Math.max(0,frames[j]*20+10-41);
        spans.push([j ? pos : 0,ms]);
      }
      previousLatin = latin;
    }
    if (spans.length < 2 || spans[0][1] > 2000) continue;
    // 整行被挤在极短的几帧时保留原句，避免追光瞬间扫完。
    if (spans.at(-1)[1]-spans[0][1] < (spans.length-1)*48) continue;
    result.push([i, Math.round((last-first)/16), spans]);
  }
  return result;
}
module.exports = { install, infer };
if (require.main === module && process.send) {
  process.once('message', async input => {
    try { process.send(await infer(process.argv[2],input)); }
    catch { process.send(null); }
  });
}

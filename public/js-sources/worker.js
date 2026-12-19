/* One interruptible QuickJS/WASM instance per source. Imported code never runs in the
   browser's JS engine. The only guest bridge transports bounded JSON strings. */
'use strict';
importScripts('./quickjs.min.js');
let vm, deadline, online = false, requestTimes = [], timers = 0;
function errors(err) {
  const msg = String(err?.message || err || '脚本执行出错').slice(0,240);
  if (/^interrupted$/i.test(msg)) return '脚本超出运行时限，已停止';
  if (/out of memory/i.test(msg)) return '脚本超出内存限制，已停止';
  if (err?.name === 'SyntaxError') return '脚本语法错误或不支持的写法 · ' + msg;
  return msg;
}
function pump() {
  const pending = vm.runtime.executePendingJobs();
  if (pending.error) vm.unwrapResult(pending);
}
async function bridge(raw) {
  if (raw.length > 1024 * 1024) throw Error('请求内容过大');
  const spec = JSON.parse(raw);
  if (spec.wait != null) {
    if (++timers > 32) { timers--; throw Error('定时器过多'); }
    await new Promise(r => setTimeout(r, Math.min(15000, Math.max(1, +spec.wait || 1))));
    timers--;
    return {};
  }
  if (!online) throw Error('离线识别期间不允许联网');
  const now = Date.now();
  requestTimes = requestTimes.filter(t => now - t < 10000);
  if (requestTimes.length >= 25) throw Error('请求频率过高');
  requestTimes.push(now);
  const result = await fetch('/api/js-source/request', {
    method:'POST', headers:{'Content-Type':'application/json','X-Lizi-Source':'1'},
    body:JSON.stringify({ url:spec.url, method:spec.method, headers:spec.headers, body:spec.body }),
    signal: AbortSignal.timeout(Math.min(16000, Math.max(500,+spec.timeout || 16000))),
  });
  const data = await result.json();
  if (!result.ok) throw Error(data.error || '网络请求失败');
  return data;
}
function expose(name, fn) {
  const fnHandle = vm.newFunction(name, fn);
  vm.setProp(vm.global, name, fnHandle);
  fnHandle.dispose();
}
function evalGuest(script, name) {
  deadline = Date.now() + 2200;
  return vm.unwrapResult(vm.evalCode(script, name, {type:'global'}));
}
async function run(code) {
  const h = evalGuest(code, 'invoke.js');
  const pending = vm.resolvePromise(h);
  h.dispose();
  pump();
  const v = vm.unwrapResult(await pending);
  try {
    const text = vm.getString(v);
    if (text.length > 2 * 1024 * 1024) throw Error('脚本输出过大');
    return JSON.parse(text);
  } finally { v.dispose(); }
}
async function start({ source, allowNetwork, fileName }) {
  online = !!allowNetwork;
  const [engine, libs, adapter] = await Promise.all([self.createJsEngine(),
    ...['libraries.min.js','adapter.js'].map(async file => {
      const r = await fetch('./' + file);
      if (!r.ok) throw Error('缺少脚本运行组件 ' + file);
      return r.text();
    })]);
  vm = engine.newContext();
  vm.runtime.setMemoryLimit(48 * 1024 * 1024);
  vm.runtime.setMaxStackSize(512 * 1024);
  vm.runtime.setInterruptHandler(() => Date.now() > deadline);
  expose('__io', raw => {
    const p = vm.newPromise();
    bridge(vm.getString(raw)).catch(err => ({error:errors(err)})).then(data => {
      deadline = Date.now() + 2200;
      const value = vm.newString(JSON.stringify(data));
      p.resolve(value);
      value.dispose();
      pump();
    }).catch(err => postMessage({fatal:errors(err)}));
    return p.handle;
  });
  expose('__random', n => {
    const b = crypto.getRandomValues(new Uint8Array(Math.min(4096,vm.getNumber(n) >>> 0)));
    return vm.newString(Array.from(b, x => x.toString(16).padStart(2,'0')).join(''));
  });
  evalGuest(libs,'libraries.js').dispose();
  evalGuest(adapter,'adapter.js').dispose();
  return run('startPlugin(' + JSON.stringify(source) + ',' + JSON.stringify(fileName) + ')');
}
self.onmessage = async ({data}) => {
  const {id,method,args} = data;
  try {
    const result = method === 'init' ? await start(args) : await run('callPlugin(' + JSON.stringify({method,args}) + ')');
    postMessage({id,result});
  } catch (err) {
    postMessage({id,error:errors(err)});
  }
};

const maxBytes = 128 * 1024 * 1024;
const maxSeconds = 900;

async function cacheFor(track, rows, duration, offset) {
  const id = track.mid || track.id;
  if (id == null || !window.caches) return;
  const input = JSON.stringify([track.source || 'netease',id,track.name,Math.round(duration*100),offset,rows]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  const key = '/__s6_times__/' + Array.from(new Uint8Array(digest), v => v.toString(16).padStart(2,'0')).join('');
  const store = await caches.open('lizi-s6-times-v1');
  return {
    async read() { return (await store.match(key))?.json(); },
    async write(value) {
      await store.put(key, new Response(JSON.stringify(value)));
      const keys = await store.keys();
      for (const old of keys.slice(0,Math.max(0,keys.length-500))) await store.delete(old);
    }
  };
}

async function decode(url, signal) {
  const response = await fetch(url,{signal, priority:'low'});
  if (!response.ok || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw Error('音频不可用或过大');
  }
  const reader = response.body.getReader();
  let size = 0;
  const chunks = [];
  for (;;) {
    const {value,done} = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) { await reader.cancel(); throw Error('音频过大'); }
    chunks.push(value);
  }
  const buffer = await new Blob(chunks).arrayBuffer();
  chunks.length = 0;
  signal.throwIfAborted();
  const decoder = new OfflineAudioContext(1,1,16000);
  const decoded = await decoder.decodeAudioData(buffer);
  signal.throwIfAborted();
  if (decoded.duration > maxSeconds) throw Error('音频过长');
  if (decoded.numberOfChannels === 1) return decoded.getChannelData(0);
  const mix = new OfflineAudioContext(1,decoded.length,16000);
  const source = mix.createBufferSource();
  source.buffer = decoded;
  source.connect(mix.destination);
  source.start();
  return (await mix.startRendering()).getChannelData(0);
}

function applyTimes(lines, times) {
  if (!Array.isArray(times) || !times.length) return null;
  const result = lines.slice();
  for (const [i,ms,spans] of times) {
    const line = lines[i];
    if (!line || line.chars || !spans.length || spans[0][0] !== 0) return null;
    const chars = spans.map(([pos,start],j) => {
      const [end,stop] = spans[j+1] || [line.text.length, ms];
      if (!(pos < end && start >= 0 && start <= stop && stop <= ms)) throw Error('逐字时间无效');
      return {c:line.text.slice(pos,end), t:line.t+start/1000, d:(stop-start)/1000};
    });
    result[i] = {...line,chars,dur:ms/1000};
  }
  return result;
}

export async function generate({track, lines, url, duration, offset, signal}) {
  const rows = lines.map(({t,text}) => ({t,text}));
  const cache = await cacheFor(track,rows,duration,offset).catch(()=>null);
  const saved = await cache?.read().catch(()=>null);
  signal.throwIfAborted();
  if (saved) return applyTimes(lines,saved);
  const pcm = await decode(url,AbortSignal.any([signal,AbortSignal.timeout(60000)]));
  signal.throwIfAborted();
  if (Math.abs(pcm.length/16000-duration) > Math.max(2,duration*.03)) return null;
  const times = await window.__desktop.alignLyrics({pcm,rows,offset});
  signal.throwIfAborted();
  const upgraded = applyTimes(lines,times);
  if (upgraded) cache?.write(times).catch(()=>{});
  return upgraded;
}

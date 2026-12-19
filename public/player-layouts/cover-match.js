// 跨平台只匹配动态画面。音频、歌词、播放队列始终使用用户选择的原曲。
const online = new Set(['qq', 'kugou', 'kuwo', 'qishui', 'bodian', 'spotify', 'js']);
const norm = s => String(s || '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu, '');
const artists = s => String(s || '').split(/\s*[/、,，&]\s*/).map(norm).filter(Boolean).sort().join('/');
export const canMatch = track => online.has(track.source) && !!track.name &&
  !!artists(track.artists) && !/^(未知歌手|未知艺人|unknown)$/i.test(artists(track.artists)) &&
  /^https?:\/\//i.test(track.cover) && track.duration > 0;

function titleMatches(track, candidate) {
  if (norm(track.name) === norm(candidate.name)) return true;
  // 部分音源只列引号里的短标题。仅当另一边标题等于同名专辑时允许，保留版本后缀。
  const album = norm(track.album);
  if (!album || album !== norm(candidate.album)) return false;
  const quoted = (long, short) => {
    const m = String(long).match(/[「『《“]([^「」『』《》“”]+)[」』》”]\s*$/u);
    return m && norm(long) === album && norm(m[1]) === norm(short) &&
      !/伴奏|翻唱|现场|混音|重制|live|remix|instrumental|cover|acoustic/i.test(long.slice(0, m.index));
  };
  return quoted(track.name, candidate.name) || quoted(candidate.name, track.name);
}

export function sameRecording(track, candidate) {
  return !!(canMatch(track) && candidate.cover && candidate.duration > 0 &&
    Math.abs(track.duration - candidate.duration) <= 3000 &&
    artists(track.artists) === artists(candidate.artists) && titleMatches(track, candidate));
}

// 对比同位置的 RGB 与明暗纹理，容许分辨率和压缩差异，拒绝空白或纯色占位图。
async function sample(cover, signal) {
  const res = await fetch(API.img(cover, 120), { signal });
  if (!res.ok) throw new Error('cover');
  const image = await createImageBitmap(await res.blob(), { resizeWidth: 24, resizeHeight: 24, resizeQuality: 'high' });
  try {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 24;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0);
    return ctx.getImageData(0, 0, 24, 24).data;
  } finally { image.close(); }
}

export function sameCover(a, b) {
  let error = 0, diff = 0, sum = 0, squares = 0;
  const count = a.length / 4;
  for (let i = 0; i < a.length; i += 4) {
    const light = (a[i] + a[i+1] + a[i+2]) / 3;
    sum += light;
    squares += light * light;
    const delta = (Math.abs(a[i]-b[i]) + Math.abs(a[i+1]-b[i+1]) + Math.abs(a[i+2]-b[i+2])) / 3;
    error += delta;
    if (delta > 32) diff++;
  }
  return squares / count - (sum / count) ** 2 > 36 && error / count < 12 && diff / count < .09;
}

// 仅缓存已核对过的歌曲编号，不缓存视频直链或失败结果。
const matches = new Map();
async function findNetease(track, signal) {
  const key = JSON.stringify([track.source, track.id, track.name, track.artists, track.duration, track.cover]);
  if (matches.has(key)) return matches.get(key);
  const res = await fetch('/api/search', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
    body: JSON.stringify({ s: track.name + ' ' + track.artists.split(' / ')[0], limit: 12 })
  });
  const data = await res.json();
  if (!res.ok || data.code !== 200) throw new Error('search');
  const candidates = data.tracks.filter(c => /^\d+$/.test(c.id) && sameRecording(track, c))
    .sort((a,b) => Number(norm(b.album) === norm(track.album)) - Number(norm(a.album) === norm(track.album)) ||
      Math.abs(a.duration - track.duration) - Math.abs(b.duration - track.duration)).slice(0, 3);
  if (!candidates.length) return null;
  const original = await sample(track.cover, signal);
  let unavailable = false;
  for (const candidate of candidates) {
    signal.throwIfAborted();
    let pixels;
    try { pixels = await sample(candidate.cover, signal); }
    catch { signal.throwIfAborted(); unavailable = true; continue; }
    if (!sameCover(original, pixels)) continue;
    signal.throwIfAborted();
    if (matches.size >= 60) matches.delete(matches.keys().next().value);
    matches.set(key, candidate.id);
    return candidate.id;
  }
  if (unavailable) throw new Error('cover');
  return null;
}

// 各提供方分别实现同曲查找、资源请求和媒体来源检查。
const netease = {
  source: 'netease',
  name: '网易云',
  match: findNetease,
  async video(id, signal) {
    const res = await fetch('/api/netease/song/dynamic/cover?id=' + encodeURIComponent(id),
      { signal, cache: 'no-store' });
    const data = await res.json();
    if (data.code === 301 || res.status === 301) return { error: '请先登录网易云音乐' };
    if (!res.ok || data.code !== 200) throw new Error('query');
    if (!data.data?.videoPlayUrl) return null;
    const url = new URL(data.data.videoPlayUrl);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname.endsWith('.music.126.net') ||
        url.port || url.username || url.password) return { error: '暂不支持该媒体来源' };
    url.protocol = 'https:';
    return { url: url.href };
  }
};

const providers = [netease];
export async function resolveCover(track, signal) {
  const native = providers.find(p => p.source === (track.source || 'netease'));
  let fallback;
  for (const p of native ? [native, ...providers.filter(v => v !== native)] : providers) {
    const id = native === p ? track.id : await p.match(track, signal);
    if (!id) continue;
    const result = await p.video(id, signal);
    if (result?.url) return { ...result, name: p.name, cross: native !== p };
    if (result?.error) fallback = result;
  }
  return fallback || { error: native ? '这首歌暂无动态封面' : '未找到同曲同封面的动态版本', retry: false };
}

// JS sources run in a client-side interpreter. Only this relay may perform network I/O.
// No player credentials, local URLs, file paths, arbitrary ports or automatic redirects.
import { lookup } from 'node:dns/promises';
import { BlockList } from 'node:net';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { pipeline } from 'node:stream/promises';

const denied = new BlockList();
for (const [ip, bits] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],
  ['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],
  ['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],
  ['224.0.0.0',4],['240.0.0.0',4]]) denied.addSubnet(ip,bits);

const tickets = new Map();
let active = 0;
function target(raw) {
  if (typeof raw !== 'string' || raw.length > 8192) throw Error('无效的音源地址');
  const url = new URL(raw);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.port ||
      !url.hostname.includes('.') || /(?:^|\.)(?:localhost|local|internal|home|lan)\.?$/i.test(url.hostname)) {
    throw Error('只允许公网 HTTP / HTTPS 的默认端口');
  }
  return url;
}
function headersFor(input) {
  const headers = Object.create(null);
  let size = 0;
  for (const [key, val] of Object.entries(input || {})) {
    if (!/^(?:accept|accept-language|user-agent|content-type|referer|origin|authorization|cookie|x-(?!forwarded-)[\w-]{1,60})$/i.test(key)) continue;
    if (typeof val !== 'string' || /[\r\n]/.test(val)) continue;
    if ((size += key.length + val.length) > 16384) throw Error('请求头过长');
    headers[key.toLowerCase()] = val;
  }
  headers['accept-encoding'] = 'identity';
  return headers;
}
async function read(stream, max) {
  const parts = [];
  let length = 0;
  for await (const part of stream) {
    if ((length += part.length) > max) throw Error('音源请求或返回内容过大');
    parts.push(part);
  }
  return Buffer.concat(parts).toString('utf8');
}
async function upstream(spec, signal, range, hops = 0) {
  const url = target(spec.url);
  const { address } = await lookup(url.hostname, { family: 4 });
  if (denied.check(address)) throw Error('音源不能访问本机或内网');
  const headers = headersFor(spec.headers);
  if (range && /^bytes=\d*-\d*$/.test(range)) headers.range = range;
  const method = spec.method === 'POST' ? 'POST' : 'GET';
  const response = await new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const request = client.request(url, {
      method, headers, signal, agent: false, family: 4,
      lookup: (_host, _opts, done) => done(null, address, 4),
    }, resolve);
    request.setTimeout(20000, () => request.destroy(Error('远端响应超时')));
    request.on('error', reject);
    request.end(method === 'POST' ? String(spec.body || '') : undefined);
  });
  if ([301,302,303,307,308].includes(response.statusCode) && response.headers.location) {
    response.destroy();
    if (hops >= 4) throw Error('音源重定向次数过多');
    const next = new URL(response.headers.location, url);
    const same = url.origin === next.origin;
    const keep = same && [307,308].includes(response.statusCode);
    return upstream({ url: next.href, headers: same ? headers : {}, method: keep ? method : 'GET',
      body: keep ? spec.body : '' }, signal, range, hops + 1);
  }
  return response;
}
function issue(spec) {
  const id = randomBytes(24).toString('hex');
  const kind = spec.kind === 'cover' ? 'cover' : 'audio';
  const now = Date.now();
  for (const [k, t] of tickets) if (t.expires <= now) tickets.delete(k);
  while (tickets.size >= 2048) tickets.delete(tickets.keys().next().value);
  tickets.set(id, { kind, url: target(spec.url).href, headers: headersFor(spec.headers), expires: now + 6 * 3600000 });
  return '/api/js-source/media/' + id;
}

export async function handleJsSource(req, res, url) {
  const send = (status, obj) => {
    if (res.destroyed || res.headersSent) return;
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  };
  const host = req.headers.host || '';
  const media = url.pathname.match(/^\/api\/js-source\/media\/([a-f0-9]{48})$/);
  if (!/^(?:127\.0\.0\.1|localhost):\d+$/.test(host) ||
      (req.headers.origin && req.headers.origin !== 'http://' + host) ||
      (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') ||
      (!media && (req.method !== 'POST' || req.headers['x-lizi-source'] !== '1' || req.headers.origin !== 'http://' + host))) {
    return send(403, { error: '仅接受播放器内请求' });
  }
  if (active >= 40) return send(429, { error: '音源请求过多' });
  active++;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), media ? 30000 : 15000);
  res.once('close', () => controller.abort());
  try {
    if (media) {
      const spec = tickets.get(media[1]);
      if (!spec || spec.expires < Date.now() || !['GET','HEAD'].includes(req.method)) return send(404, { error: '媒体链接已过期' });
      const remote = await upstream(spec, controller.signal, req.headers.range);
      clearTimeout(timer);
      const type = String(remote.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      const ok = spec.kind === 'cover' ? /^image\/(png|jpeg|webp|gif|avif|bmp)$/.test(type)
        : /^(?:audio\/[\w.+-]+|video\/mp4|application\/(?:octet-stream|ogg)|binary\/octet-stream)$/.test(type || 'application/octet-stream');
      if (!ok || ![200,206].includes(remote.statusCode)) {
        remote.destroy();
        return send(502, { error: '音源未返回可用的媒体流' });
      }
      const h = { 'Content-Type': type || 'application/octet-stream', 'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" };
      for (const k of ['content-length','content-range','accept-ranges']) if (remote.headers[k]) h[k] = remote.headers[k];
      res.writeHead(remote.statusCode, h);
      if (req.method === 'HEAD') { remote.destroy(); return res.end(); }
      return await pipeline(remote, res);
    }
    const body = JSON.parse(await read(req, 1024 * 1024));
    if (url.pathname === '/api/js-source/ticket') {
      if (!Array.isArray(body.items) || body.items.length > 50) throw Error('媒体数超限');
      return send(200, { urls: body.items.map(issue) });
    }
    if (url.pathname !== '/api/js-source/request') return send(404, { error: '未知操作' });
    const remote = await upstream(body, controller.signal);
    const text = await read(remote, 3 * 1024 * 1024);
    return send(200, { status: remote.statusCode, statusText: remote.statusMessage, headers: remote.headers, text });
  } catch (error) {
    if (!res.headersSent) send(400, { error: String(error.message || '音源访问失败').slice(0,180) });
    else res.destroy();
  } finally {
    clearTimeout(timer);
    active--;
  }
}

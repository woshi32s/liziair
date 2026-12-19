/* ==========================================================================
   desktop/lite-stages-api.mjs —— LIZI Lite 按需形态下载与本地缓存后端
   --------------------------------------------------------------------------
   - 仅在 LIZI Lite 模式下启用（LIZI_LITE=1 / --lite / lite.marker）
   - 零打包 public/stages，用户点哪个形态就从远程拉哪个形态并缓存到本地 userData/lite-stages/
   - 远程源复用 woshi32s/liziair（支持环境变量 LIZI_STAGE_BASE 覆写 + 国内镜像多线自动回退）
   - 配套接口：
       GET  /api/lite/stages          已下载形态清单 + 占用体积
       POST /api/lite/stages/ensure   按需下载单个形态 HTML（并发去重 + 原子落盘）
       POST /api/lite/stages/remove   卸载单个已下载形态
       POST /api/lite/stages/clear    一键清空已下载形态与资源缓存
   - 静态托管：
       resolveLiteStageFile(rel)      命中已下载的 /stages/*.html 或 /stages/assets/*
       fetchLiteStageAsset(rel)       当已下载形态请求 /stages/assets/* 子资源时自动拉取并缓存
   ========================================================================== */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';

const DEFAULT_MIRRORS = [
  'https://gh-proxy.com/https://raw.githubusercontent.com/woshi32s/liziair/main/public/stages/',
  'https://cdn.jsdelivr.net/gh/woshi32s/liziair@main/public/stages/',
  'https://raw.githubusercontent.com/woshi32s/liziair/main/public/stages/',
];

const inflight = new Map(); // relPath -> Promise<{ buf, bytes, source }>

export function getLiteStagesDir() {
  const base = process.env.LIZI_USER_DATA
    || (process.platform === 'win32'
      ? path.join(process.env.APPDATA || os.homedir(), 'LIZI Lite')
      : path.join(os.homedir(), '.lizi-lite'));
  return path.join(base, 'lite-stages');
}

function sanitizeStageRel(input) {
  let raw = String(input || '').trim().replace(/\\/g, '/');
  raw = raw.replace(/^\/+/, '');
  if (raw.startsWith('stages/')) raw = raw.slice('stages/'.length);
  if (!raw || raw.includes('..') || raw.startsWith('/') || /[\0<>:"|?*]/.test(raw)) return '';
  return raw;
}

function getRemoteBases() {
  const custom = (process.env.LIZI_STAGE_BASE || '').trim();
  const list = [];
  if (custom) list.push(custom.endsWith('/') ? custom : `${custom}/`);
  for (const m of DEFAULT_MIRRORS) list.push(m);
  return list;
}

function httpGetBuffer(urlStr, timeoutMs = 15000, redirectDepth = 0) {
  return new Promise((resolve, reject) => {
    if (redirectDepth > 4) return reject(new Error('too many redirects'));
    let parsed;
    try { parsed = new URL(urlStr); } catch { return reject(new Error('invalid url')); }
    const mod = parsed.protocol === 'http:' ? http : https;
    const req = mod.get(parsed, {
      headers: {
        'User-Agent': 'LIZI-Lite/1.2',
        'Accept': '*/*',
      },
      timeout: timeoutMs,
    }, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        let nextUrl;
        try { nextUrl = new URL(res.headers.location, parsed).href; }
        catch { return reject(new Error('bad redirect location')); }
        return httpGetBuffer(nextUrl, timeoutMs, redirectDepth + 1).then(resolve, reject);
      }
      if (code !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${code}`));
      }
      const chunks = [];
      let total = 0;
      res.on('data', (c) => {
        total += c.length;
        if (total > 25 * 1024 * 1024) {
          req.destroy(new Error('file too large'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

async function downloadStageRel(rel, expectHtml) {
  const dir = getLiteStagesDir();
  const dst = path.join(dir, rel);
  if (!dst.startsWith(dir)) throw new Error('invalid path');

  if (fs.existsSync(dst)) {
    const stat = fs.statSync(dst);
    if (stat.isFile() && stat.size > 0) {
      return { filePath: dst, bytes: stat.size, cached: true, source: 'cache' };
    }
  }

  if (inflight.has(rel)) return inflight.get(rel);

  const task = (async () => {
    const bases = getRemoteBases();
    let lastErr = null;
    for (const base of bases) {
      const remoteUrl = base + rel.split('/').map(encodeURIComponent).join('/');
      try {
        const buf = await httpGetBuffer(remoteUrl, 16000);
        if (!buf || buf.length < 32) throw new Error('empty payload');
        if (expectHtml) {
          const head = buf.subarray(0, Math.min(buf.length, 512)).toString('utf8').toLowerCase();
          if (!head.includes('<html') && !head.includes('<!doctype') && !head.includes('<script') && !head.includes('<canvas') && !head.includes('<style')) {
            throw new Error('unexpected non-html response');
          }
        }
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        const tmp = `${dst}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, dst);
        return { filePath: dst, bytes: buf.length, cached: false, source: base };
      } catch (err) {
        lastErr = err;
      }
    }
    throw new Error(`下载形态失败 (${rel})：${lastErr && lastErr.message ? lastErr.message : '网络不可达'}`);
  })();

  inflight.set(rel, task);
  try {
    return await task;
  } finally {
    inflight.delete(rel);
  }
}

function scanCachedStages() {
  const dir = getLiteStagesDir();
  const items = [];
  let totalBytes = 0;
  let assetBytes = 0;
  if (!fs.existsSync(dir)) return { items, downloaded: [], totalBytes: 0, assetBytes: 0 };

  const walk = (cur, prefix) => {
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (ent.name.endsWith('.tmp')) continue;
      const full = path.join(cur, ent.name);
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(full, rel);
      } else if (ent.isFile()) {
        let st;
        try { st = fs.statSync(full); } catch { continue; }
        totalBytes += st.size;
        if (!prefix && ent.name.endsWith('.html')) {
          items.push({ url: `stages/${rel}`, file: rel, bytes: st.size, mtime: st.mtimeMs });
        } else {
          assetBytes += st.size;
        }
      }
    }
  };
  walk(dir, '');
  items.sort((a, b) => b.mtime - a.mtime);
  return {
    items,
    downloaded: items.map((x) => x.url),
    totalBytes,
    assetBytes,
  };
}

export function resolveLiteStageFile(urlPathname) {
  if (!urlPathname || !urlPathname.startsWith('/stages/')) return null;
  const rel = sanitizeStageRel(urlPathname);
  if (!rel) return null;
  const dir = getLiteStagesDir();
  const dst = path.join(dir, rel);
  if (!dst.startsWith(dir)) return null;
  try {
    const st = fs.statSync(dst);
    if (st.isFile() && st.size > 0) return dst;
  } catch { /* not cached */ }
  return null;
}

export async function fetchLiteStageAssetIfNeeded(urlPathname) {
  if (!urlPathname || !urlPathname.startsWith('/stages/assets/')) return null;
  const rel = sanitizeStageRel(urlPathname);
  if (!rel || !rel.startsWith('assets/')) return null;
  try {
    const res = await downloadStageRel(rel, false);
    return res.filePath;
  } catch {
    return null;
  }
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let len = 0;
    req.on('data', (c) => {
      len += c.length;
      if (len <= 64 * 1024) chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': body.length,
  });
  res.end(body);
}

export async function handleLiteStagesApi(req, res, url, isLite) {
  if (!url.pathname.startsWith('/api/lite/')) return false;

  if (url.pathname === '/api/lite/stages' && req.method === 'GET') {
    const info = scanCachedStages();
    sendJson(res, 200, { lite: !!isLite, ...info });
    return true;
  }

  if (url.pathname === '/api/lite/stages/ensure' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const rel = sanitizeStageRel(body.url || body.file);
    if (!rel || !rel.endsWith('.html')) {
      sendJson(res, 400, { error: '无效的形态路径' });
      return true;
    }
    try {
      const r = await downloadStageRel(rel, true);
      sendJson(res, 200, { ok: true, url: `stages/${rel}`, bytes: r.bytes, cached: r.cached });
    } catch (err) {
      sendJson(res, 502, { error: err && err.message ? err.message : '下载失败' });
    }
    return true;
  }

  if (url.pathname === '/api/lite/stages/remove' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const rel = sanitizeStageRel(body.url || body.file);
    if (!rel) {
      sendJson(res, 400, { error: '无效的形态路径' });
      return true;
    }
    const dir = getLiteStagesDir();
    const dst = path.join(dir, rel);
    if (dst.startsWith(dir) && fs.existsSync(dst)) {
      try { fs.unlinkSync(dst); } catch { /* ignore */ }
    }
    sendJson(res, 200, { ok: true, ...scanCachedStages() });
    return true;
  }

  if (url.pathname === '/api/lite/stages/clear' && req.method === 'POST') {
    const dir = getLiteStagesDir();
    if (fs.existsSync(dir)) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    sendJson(res, 200, { ok: true, ...scanCachedStages() });
    return true;
  }

  return false;
}

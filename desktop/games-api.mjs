/* ==========================================================================
   desktop/games-api.mjs —— 音乐小游戏按需下载与本地缓存后端（零第三方依赖）
   --------------------------------------------------------------------------
   - 桌面端（完整版 / 轻量版）与安卓端共用：运行在 server.mjs 内，无需 Electron IPC
   - 5 款小游戏默认不打进用户安装包（省约 13 MB 包体、加快冷启动）：
       tageimpact (踏歌行) / aftershock (余震·异潮) / saltline (声迹公路) /
       ringescape (破环解压) / worldcup (歌单世界杯)
   - 用户在「更多」点击未下载游戏时，从独立资产仓 woshi32s/liziair-models (games-v1)
     走国内多线加速按需拉取单个 gzip 包、校验 SHA-256 并原子解压到 userData/ondemand-games/
   - 接口：
       GET  /api/games/status    返回全部 5 款游戏的安装状态、体积与实时下载进度
       POST /api/games/download  按需下载指定游戏（并发去重 + 实时进度）
       POST /api/games/remove    卸载本地缓存的游戏文件以释放空间
   - 静态托管：
       resolveOnDemandGameFile(rel)  当 public/tools/<dir>/* 不存在时，从用户缓存目录提供
   ========================================================================== */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_TOOLS_DIR = path.join(MODULE_DIR, '..', 'public', 'tools');

const DEFAULT_GAMES_BASE = 'https://github.com/woshi32s/liziair-models/releases/download/games-v1';

export const ON_DEMAND_GAMES = {
  tageimpact: {
    id: 'tageimpact',
    dir: 'tage-impact',
    name: '踏歌行',
    bundle: 'tage-impact.bundle.json.gz',
    estMB: 6.1,
    entryJs: 'tools/tage-impact/tage-impact.js',
    entryCss: 'tools/tage-impact/tage-impact.css',
    requiredFile: 'play.html',
    globalName: 'LIZI_TAGE_IMPACT',
  },
  aftershock: {
    id: 'aftershock',
    dir: 'aftershock',
    name: '余震 · 异潮',
    bundle: 'aftershock.bundle.json.gz',
    estMB: 2.8,
    entryJs: 'tools/aftershock/aftershock.js',
    entryCss: 'tools/aftershock/aftershock.css',
    requiredFile: 'play.html',
    globalName: 'LIZI_AFTERSHOCK',
  },
  saltline: {
    id: 'saltline',
    dir: 'saltline',
    name: '声迹公路',
    bundle: 'saltline.bundle.json.gz',
    estMB: 2.1,
    entryJs: 'tools/saltline/saltline.js',
    entryCss: 'tools/saltline/saltline.css',
    requiredFile: 'play.html',
    globalName: 'LIZI_SALTLINE',
  },
  ringescape: {
    id: 'ringescape',
    dir: 'ring-escape',
    name: '破环解压',
    bundle: 'ring-escape.bundle.json.gz',
    estMB: 0.1,
    entryJs: 'tools/ring-escape/ring-escape.js',
    entryCss: 'tools/ring-escape/ring-escape.css',
    requiredFile: 'ring-escape.js',
    globalName: 'LIZI_RING_ESCAPE',
  },
  worldcup: {
    id: 'worldcup',
    dir: 'worldcup',
    name: '歌单世界杯',
    bundle: 'worldcup.bundle.json.gz',
    estMB: 0.1,
    entryJs: 'tools/worldcup/worldcup.js',
    entryCss: '',
    requiredFile: 'worldcup.js',
    globalName: 'LIZI_WORLDCUP',
  },
};

const GAME_DIR_TO_ID = new Map(Object.values(ON_DEMAND_GAMES).map((g) => [g.dir, g.id]));
const inflight = new Map(); // id -> Promise
const progressMap = new Map(); // id -> { downloading, pct, received, total, label, error }

export function getGamesCacheDir() {
  const base = process.env.LIZI_USER_DATA
    || (process.platform === 'win32'
      ? path.join(process.env.APPDATA || os.homedir(), 'LIZI')
      : path.join(os.homedir(), '.lizi'));
  return path.join(base, 'ondemand-games');
}

function getGameSources(bundleName) {
  const customBase = (process.env.LIZI_GAMES_BASE || DEFAULT_GAMES_BASE).replace(/\/+$/, '');
  const raw = `${customBase}/${bundleName}`;
  return [
    { label: '国内加速 1', url: `https://gh-proxy.com/${raw}` },
    { label: '国内加速 2', url: `https://gh-proxy.org/${raw}` },
    { label: 'GitHub 直连', url: raw },
  ];
}

function dirSizeBytes(dirPath) {
  let total = 0;
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dirPath, ent.name);
      if (ent.isDirectory()) total += dirSizeBytes(full);
      else if (ent.isFile()) {
        try { total += fs.statSync(full).size; } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
  return total;
}

function isBundledGame(g) {
  if (process.env.LIZI_GAMES_FORCE_ONDEMAND === '1') return false;
  return fs.existsSync(path.join(PUBLIC_TOOLS_DIR, g.dir, g.requiredFile));
}

function isDownloadedGame(g) {
  return fs.existsSync(path.join(getGamesCacheDir(), g.dir, g.requiredFile));
}

export function getGamesStatusSnapshot() {
  const items = {};
  for (const g of Object.values(ON_DEMAND_GAMES)) {
    const bundled = isBundledGame(g);
    const downloaded = isDownloadedGame(g);
    const prog = progressMap.get(g.id) || null;
    items[g.id] = {
      id: g.id,
      dir: g.dir,
      name: g.name,
      estMB: g.estMB,
      entryJs: g.entryJs,
      entryCss: g.entryCss,
      globalName: g.globalName,
      bundled,
      downloaded,
      installed: bundled || downloaded,
      removable: downloaded && !bundled,
      sizeBytes: downloaded ? dirSizeBytes(path.join(getGamesCacheDir(), g.dir)) : 0,
      downloading: !!(prog && prog.downloading),
      pct: prog ? prog.pct : (bundled || downloaded ? 100 : 0),
      received: prog ? prog.received : 0,
      total: prog ? prog.total : 0,
      label: prog ? prog.label : '',
      error: prog ? prog.error : '',
    };
  }
  return { code: 200, games: items };
}

function httpGetBufferWithProgress(urlStr, onProgress, timeoutMs = 30000, redirectDepth = 0) {
  return new Promise((resolve, reject) => {
    if (redirectDepth > 6) return reject(new Error('重定向次数过多'));
    let parsed;
    try { parsed = new URL(urlStr); } catch { return reject(new Error('下载地址无效')); }
    const mod = parsed.protocol === 'http:' ? http : https;
    const req = mod.get(parsed, {
      headers: { 'User-Agent': 'LIZI-Air/1.3', Accept: '*/*' },
      timeout: timeoutMs,
    }, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        let nextUrl;
        try { nextUrl = new URL(res.headers.location, parsed).href; }
        catch { return reject(new Error('无效的重定向地址')); }
        return httpGetBufferWithProgress(nextUrl, onProgress, timeoutMs, redirectDepth + 1).then(resolve, reject);
      }
      if (code !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${code}`));
      }
      const total = Number(res.headers['content-length']) || 0;
      const chunks = [];
      let received = 0;
      res.on('data', (c) => {
        received += c.length;
        if (received > 40 * 1024 * 1024) {
          req.destroy(new Error('游戏包体积异常'));
          return;
        }
        chunks.push(c);
        if (onProgress) onProgress(received, total);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('下载超时')));
    req.on('error', reject);
  });
}

async function downloadGame(gameId) {
  const g = ON_DEMAND_GAMES[gameId];
  if (!g) throw new Error('未知游戏模块');
  if (isBundledGame(g) || isDownloadedGame(g)) {
    return getGamesStatusSnapshot();
  }
  if (inflight.has(gameId)) return inflight.get(gameId);

  const job = (async () => {
    const sources = getGameSources(g.bundle);
    let lastErr = null;
    let gzBuf = null;
    for (const src of sources) {
      progressMap.set(gameId, {
        downloading: true,
        pct: 1,
        received: 0,
        total: Math.round(g.estMB * 1024 * 1024),
        label: `正在通过${src.label}下载…`,
        error: '',
      });
      try {
        gzBuf = await httpGetBufferWithProgress(src.url, (received, total) => {
          const denom = total > 0 ? total : Math.round(g.estMB * 1024 * 1024);
          const pct = denom > 0 ? Math.min(96, Math.max(1, Math.round((received / denom) * 96))) : 50;
          progressMap.set(gameId, {
            downloading: true,
            pct,
            received,
            total: denom,
            label: `${src.label} · ${pct}%`,
            error: '',
          });
        });
        if (gzBuf && gzBuf.length > 512) break;
      } catch (err) {
        lastErr = err;
        gzBuf = null;
      }
    }
    if (!gzBuf) {
      const msg = (lastErr && lastErr.message) ? String(lastErr.message) : '网络连接失败';
      progressMap.set(gameId, {
        downloading: false,
        pct: 0,
        received: 0,
        total: 0,
        label: '',
        error: `下载失败（${msg}），请检查网络后重试`,
      });
      throw new Error(`下载失败：${msg}`);
    }

    progressMap.set(gameId, {
      downloading: true,
      pct: 98,
      received: gzBuf.length,
      total: gzBuf.length,
      label: '正在校验并解压…',
      error: '',
    });

    const rawJson = zlib.gunzipSync(gzBuf).toString('utf8');
    const bundle = JSON.parse(rawJson);
    if (!bundle || typeof bundle.files !== 'object') {
      throw new Error('游戏包格式异常');
    }

    const cacheRoot = getGamesCacheDir();
    const targetDir = path.join(cacheRoot, g.dir);
    const tmpDir = path.join(cacheRoot, `${g.dir}.tmp-${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    try {
      for (const [rel, meta] of Object.entries(bundle.files)) {
        const cleanRel = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
        if (!cleanRel || cleanRel.includes('..') || cleanRel.startsWith('/')) {
          throw new Error('非法文件路径');
        }
        const buf = Buffer.from(meta.b64, 'base64');
        if (meta.sha256) {
          const gotHash = crypto.createHash('sha256').update(buf).digest('hex');
          if (gotHash !== String(meta.sha256).toLowerCase()) {
            throw new Error(`文件校验失败：${cleanRel}`);
          }
        }
        const outPath = path.join(tmpDir, cleanRel);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, buf);
      }
      if (!fs.existsSync(path.join(tmpDir, g.requiredFile))) {
        throw new Error('游戏入口文件缺失');
      }
      if (fs.existsSync(targetDir)) {
        fs.rmSync(targetDir, { recursive: true, force: true });
      }
      fs.renameSync(tmpDir, targetDir);
    } catch (err) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      progressMap.set(gameId, {
        downloading: false,
        pct: 0,
        received: 0,
        total: 0,
        label: '',
        error: err && err.message ? String(err.message) : '解压失败',
      });
      throw err;
    }

    progressMap.delete(gameId);
    return getGamesStatusSnapshot();
  })();

  inflight.set(gameId, job);
  try {
    return await job;
  } finally {
    inflight.delete(gameId);
  }
}

function removeGame(gameId) {
  const g = ON_DEMAND_GAMES[gameId];
  if (!g) throw new Error('未知游戏模块');
  const targetDir = path.join(getGamesCacheDir(), g.dir);
  if (fs.existsSync(targetDir)) {
    fs.rmSync(targetDir, { recursive: true, force: true });
  }
  progressMap.delete(gameId);
  return getGamesStatusSnapshot();
}

export function resolveOnDemandGameFile(relPath) {
  const clean = String(relPath || '').replace(/\\/g, '/');
  if (!clean.startsWith('/tools/')) return null;
  const parts = clean.slice('/tools/'.length).split('/');
  if (parts.length < 2) return null;
  const dir = parts[0];
  if (!GAME_DIR_TO_ID.has(dir)) return null;
  const sub = parts.slice(1).join('/');
  if (!sub || sub.includes('..')) return null;
  const cacheRoot = getGamesCacheDir();
  const full = path.resolve(cacheRoot, dir, sub);
  if (!full.startsWith(path.resolve(cacheRoot, dir))) return null;
  if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
  return null;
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
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

export async function handleOnDemandGamesApi(req, res, url) {
  if (!url.pathname.startsWith('/api/games/')) return false;
  if (req.method === 'GET' && url.pathname === '/api/games/status') {
    sendJson(res, 200, getGamesStatusSnapshot());
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/games/download') {
    const body = await readJsonBody(req);
    const id = String(body.id || '').trim();
    if (!ON_DEMAND_GAMES[id]) {
      sendJson(res, 400, { code: 400, error: '未知游戏 ID' });
      return true;
    }
    try {
      const snap = await downloadGame(id);
      sendJson(res, 200, snap);
    } catch (err) {
      sendJson(res, 502, {
        code: 502,
        error: err && err.message ? String(err.message) : '下载失败',
        ...getGamesStatusSnapshot(),
      });
    }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/games/remove') {
    const body = await readJsonBody(req);
    const id = String(body.id || '').trim();
    if (!ON_DEMAND_GAMES[id]) {
      sendJson(res, 400, { code: 400, error: '未知游戏 ID' });
      return true;
    }
    try {
      sendJson(res, 200, removeGame(id));
    } catch (err) {
      sendJson(res, 500, { code: 500, error: err && err.message ? String(err.message) : '卸载失败' });
    }
    return true;
  }
  return false;
}

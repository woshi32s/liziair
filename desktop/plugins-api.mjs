/* ==========================================================================
   desktop/plugins-api.mjs —— LIZI Air 本地插件中心后端（零第三方依赖）
   --------------------------------------------------------------------------
   职责：
     1. 管理用户插件目录（%APPDATA%/LIZI/plugins 或 LIZI_USER_DATA/plugins）
     2. 提供插件目录清单（内置本地预览库；预留 GitHub 仓库 + 国内镜像多线拉取与 SHA-256 校验）
     3. 安装 / 卸载 / 启用停用 / 本地文件导入（支持单 HTML、JSON 描述包、标准 ZIP 解压）
     4. 安全托管 /plugins/tools/<id>/* 与 /plugins/stages/<id>/* 静态资源，
        为工具 HTML 自动注入轻量 LiziSDK postMessage 桥接脚本
   ========================================================================== */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const APP_PACKAGE = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(MODULE_DIR, '..', 'package.json'), 'utf8')); }
  catch { return {}; }
})();
const APP_VERSION = APP_PACKAGE.version || '1.2.0';
const buildId = (value) => /^\d{4}-\d{2}-\d{2}\.[1-9]\d*$/.test(value || '') ? value : '';
const BUNDLED_BUILD = buildId(APP_PACKAGE.liziBuild);
const IS_LITE = process.env.LIZI_LITE === '1' || process.argv.includes('--lite')
  || fs.existsSync(path.join(MODULE_DIR, '..', 'lite.marker'));
const LEGACY_SHELLS = new Set(['core-shell', 'ui-mobile']);

function obsoletePlayerOverlay(module) {
  if (!module) return false;
  if (!BUNDLED_BUILD) return false;
  const build = buildId(module.build);
  if (LEGACY_SHELLS.has(module.id)) return compareBuild(build, BUNDLED_BUILD) < 0;
  // The hall, carousel and shared effects must use the same player API.
  // Check the whole overlay for both installed records and remote manifests.
  const hall = module.id === 'ui-hall-bgfx' || (Array.isArray(module.files) &&
    module.files.some(file => {
      const target = typeof file === 'string' ? file : file?.target;
      return target && ['hall/circular-carousel.js', 'hall/circular-carousel.css',
        'hall/bgfx/bgfx.js', 'tools-bg.js', 'tools-bg.css'].includes(sanitizeHotTarget(target));
    }));
  if (!hall) return false;
  if (build) return compareBuild(build, BUNDLED_BUILD) < 0;
  return compareSemver(module.version, APP_VERSION) <= 0;
}

function compareBuild(a, b) {
  const [dateA, numberA] = a.split('.');
  const [dateB, numberB] = b.split('.');
  return dateA < dateB ? -1 : dateA > dateB ? 1 : (Number(numberA) || 0) - (Number(numberB) || 0);
}

function displayVersion(modules) {
  let activeBuild = BUNDLED_BUILD;
  if (process.env.LIZI_DEV_NO_HOT !== '1' && !IS_LITE) {
    for (const entry of Object.values(modules)) {
      if (!entry || entry.enabled === false || obsoletePlayerOverlay(entry)) continue;
      const build = buildId(entry.build);
      if (compareBuild(build, activeBuild) > 0) activeBuild = build;
    }
  }
  return activeBuild ? APP_VERSION + '.' + activeBuild.slice(5).replace('-', '') : APP_VERSION;
}

let bundledHotBaselineCache = null;
function loadBundledHotBaseline() {
  if (bundledHotBaselineCache) return bundledHotBaselineCache;
  try {
    const raw = fs.readFileSync(path.join(MODULE_DIR, 'hot-baseline.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.modules && typeof parsed.modules === 'object') {
      bundledHotBaselineCache = parsed;
      return bundledHotBaselineCache;
    }
  } catch { /* ignore */ }
  bundledHotBaselineCache = { appVersion: APP_VERSION, modules: {} };
  return bundledHotBaselineCache;
}

function computeModuleContentHash(files) {
  if (!Array.isArray(files) || !files.length) return '';
  const lines = files
    .filter((f) => f && f.target && f.sha256)
    .map((f) => `${String(f.target).replace(/\\/g, '/').replace(/^\/+/, '')}:${String(f.sha256).toLowerCase()}`)
    .sort();
  if (!lines.length) return '';
  return crypto.createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex');
}

function getRemoteModuleHash(mod) {
  if (!mod) return '';
  if (typeof mod.contentHash === 'string' && mod.contentHash.trim()) {
    return mod.contentHash.trim().toLowerCase();
  }
  return computeModuleContentHash(mod.files);
}

function moduleNeedsUpdate(mod, local, baseline) {
  if (obsoletePlayerOverlay(mod)) return false;
  if (local && obsoletePlayerOverlay(local)) local = null;
  const installedBuild = buildId(local?.build);
  if (installedBuild && compareBuild(buildId(mod?.build), installedBuild) < 0) return false;
  const curVer = (local && local.version) ? local.version : APP_VERSION;
  const remoteVer = (mod && mod.version) || APP_VERSION;
  if (compareSemver(remoteVer, curVer) > 0) return true;
  const remoteHash = getRemoteModuleHash(mod);
  if (!remoteHash) return false;
  const localHash = (local && typeof local.contentHash === 'string' && local.contentHash)
    ? local.contentHash.toLowerCase()
    : String((baseline && baseline.modules && baseline.modules[mod.id]) || '').toLowerCase();
  return !localHash || remoteHash !== localHash;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

const MAX_IMPORT_BYTES = 16 * 1024 * 1024;
const REMOTE_TIMEOUT_MS = 8000;
const DEFAULT_PLUGIN_REPO = 'woshi32s/liziair-plugins';

function json(res, code, data) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': body.length,
  });
  res.end(body);
  return true;
}

function readJsonBody(req, limit = MAX_IMPORT_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('请求体过大（超过 16MB 上限）'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text ? JSON.parse(text) : {});
      } catch (e) {
        reject(new Error('JSON 格式无效：' + e.message));
      }
    });
    req.on('error', reject);
  });
}

function pluginsRootDir() {
  if (process.env.LIZI_PLUGINS_DIR) return path.resolve(process.env.LIZI_PLUGINS_DIR);
  if (process.env.LIZI_USER_DATA) return path.join(path.resolve(process.env.LIZI_USER_DATA), 'plugins');
  let home = '';
  try { home = os.homedir(); } catch { /* ignore */ }
  const appData = process.env.APPDATA
    || (process.platform === 'win32' && home ? path.join(home, 'AppData', 'Roaming') : '');
  return appData
    ? path.join(appData, 'LIZI', 'plugins')
    : path.join(home || process.cwd(), '.lizi', 'plugins');
}

function sanitizeId(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return s.slice(0, 48) || ('plugin-' + Date.now().toString(36));
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, obj) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  try { fs.renameSync(tmp, file); } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

const IS_ANDROID_RUNTIME = (() => {
  if (process.env.LIZI_ANDROID === '1' || process.platform === 'android') return true;
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    return fs.existsSync(path.join(dir, '..', 'no-credentials.marker'));
  } catch {
    return false;
  }
})();

const CURRENT_PLATFORM = IS_ANDROID_RUNTIME ? 'android' : 'desktop';

function statePaths() {
  const root = pluginsRootDir();
  return {
    root,
    toolsDir: path.join(root, 'tools'),
    stagesDir: path.join(root, 'stages'),
    hotDir: path.join(root, 'hot-modules'),
    installedFile: path.join(root, 'installed.json'),
    configFile: path.join(root, 'config.json'),
    cacheFile: path.join(root, 'registry-cache.json'),
    hotStateFile: path.join(root, 'hot-state.json'),
    hotBootFile: path.join(root, 'hot-boot.json'),
  };
}

/* ---------------- 全量 GitHub 热更新叠加层（第 1/2/2+ 层 · 零侵入 · 可一键还原） ---------------- */
const HOT_PUBLIC_PREFIXES = [
  'tools/', 'studio/', 'lab/', 'pages/',
  'stages/', 'forms-labs/',
  'audio/', 'player-layouts/', 'player-skins/', 'player-bar-next/',
  'themes/', 'hall/', 'local/', 'm/', 'mobile/', 'assets/',
];

const HOT_CORE_EXACT = new Set([
  'index.html', 'app.js', 'app.css', 'player.js', 'api.js', 'tokens.css',
]);

const HOT_PUBLIC_EXACT = new Set([
  ...HOT_CORE_EXACT,
  'migrate.js', 'migrate.css',
  'bg-sound.js', 'bg-sound.css',
  'beat.js', 'kick.js',
  'like.js', 'like.css',
  'logger.js', 'lyric-delay.js',
  'onboard.js', 'onboard.css',
  'playbar-drawer.js', 'playbar-drawer.css',
  'sleep-timer.js', 'sleep-timer.css',
  'snow-queue.js', 'snow-queue.css',
  'splash.js',
  'stage-viz.js', 'stage-viz.css',
  'tools-bg.js', 'tools-bg.css',
  'vip-notice.js',
  'wake-volume.js', 'wake-volume.css',
  'win-anim.js', 'win-controls.css', 'win-controls.html',
  'desktop-lyrics.html', 'mini-player.html', 'wallpaper.html',
  'ar-pair.js',
]);

const HOT_SERVICE_DIRS = new Set([
  'qq-api', 'netease-api', 'kugou-api', 'qishui-api', 'bodian-api', 'kuwo-api',
]);

const HOT_FORBIDDEN_BASENAMES = new Set([
  '.session.json', '.netease-device.json', '.auth-session.json',
  '.auth-device.json', '.auth-cookies.json', '.auth-cookies-lite.json',
  '.auth-secret', '.auth-token.json', '.client.json',
  '.port', '.port-lite', '.log', '.log-lite',
]);

let hotServicesChangedHook = null;
export function setHotServicesChangedHook(fn) {
  hotServicesChangedHook = typeof fn === 'function' ? fn : null;
}

function isServiceHotTarget(rel) {
  return typeof rel === 'string' && rel.startsWith('services/');
}

function serviceDirOfTarget(rel) {
  if (!isServiceHotTarget(rel)) return '';
  const parts = rel.split('/');
  return parts.length >= 3 ? parts[1] : '';
}

function sanitizeHotTarget(raw) {
  const rel = String(raw || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!rel || rel.includes('..') || rel.includes('\0') || /^[a-zA-Z]:/.test(rel)) return '';
  const parts = rel.split('/');
  if (parts.some((seg) => !seg || seg === '.' || seg === '..' || seg === 'node_modules' || seg === '.auth-state')) return '';
  const base = parts[parts.length - 1];
  if (HOT_FORBIDDEN_BASENAMES.has(base)) return '';
  if (/\.(?:exe|dll|so|dylib|node|bat|cmd|ps1|sh)$/i.test(base)) return '';

  /* 音源边车（Tier 2+）：仅允许白名单边车目录下的纯文本脚本/配置 */
  if (parts[0] === 'services') {
    if (parts.length < 3 || !HOT_SERVICE_DIRS.has(parts[1])) return '';
    if (!/\.(?:mjs|js|cjs|json)$/i.test(base)) return '';
    return rel;
  }

  if (HOT_PUBLIC_EXACT.has(rel)) return rel;
  if (HOT_PUBLIC_PREFIXES.some((p) => rel.startsWith(p))) return rel;
  return '';
}

function isCoreTarget(rel) {
  return HOT_CORE_EXACT.has(rel);
}

function inferModuleScope(mod) {
  if (mod && typeof mod.scope === 'string' && ['core', 'tools', 'stages', 'ui', 'services'].includes(mod.scope)) {
    return mod.scope;
  }
  const files = Array.isArray(mod && mod.files) ? mod.files : [];
  const targets = files.map((f) => (typeof f === 'string' ? f : (f && f.target) || ''));
  if (targets.some((t) => isServiceHotTarget(t))) return 'services';
  if (targets.some((t) => isCoreTarget(t))) return 'core';
  if (targets.length && targets.every((t) => t.startsWith('stages/'))) return 'stages';
  if (targets.some((t) => /^(?:tools|studio|lab|pages)\/|^(?:migrate|bg-sound)\./.test(t))) return 'tools';
  return 'ui';
}

function checkHotCompat(mod) {
  if (!mod) return { ok: false, reason: '无效模块定义' };
  if (obsoletePlayerOverlay(mod)) return { ok: false, reason: '此界面补丁适用于旧版播放器' };
  const plat = String(mod.platform || 'all').toLowerCase();
  if (plat !== 'all' && plat !== CURRENT_PLATFORM) {
    return { ok: false, reason: plat === 'desktop' ? '仅适用于桌面端' : '仅适用于安卓端' };
  }
  if (mod.minAppVersion && compareSemver(APP_VERSION, mod.minAppVersion) < 0) {
    return { ok: false, reason: `需要安装包底座 >= v${mod.minAppVersion}（当前 v${APP_VERSION}）` };
  }
  if (mod.maxAppVersion && compareSemver(APP_VERSION, mod.maxAppVersion) > 0) {
    return { ok: false, reason: `仅适用于底座 <= v${mod.maxAppVersion}` };
  }
  return { ok: true, reason: '' };
}

function compareSemver(a, b) {
  const pa = String(a || '0').replace(/^v/i, '').split(/[.+-]/).slice(0, 3).map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '0').replace(/^v/i, '').split(/[.+-]/).slice(0, 3).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function loadHotState() {
  const { hotStateFile } = statePaths();
  const data = readJsonFile(hotStateFile, { modules: {} });
  return (data && typeof data.modules === 'object' && data.modules) ? data.modules : {};
}

function saveHotState(modulesMap) {
  const { hotStateFile } = statePaths();
  writeJsonAtomic(hotStateFile, { updatedAt: new Date().toISOString(), modules: modulesMap });
  rebuildHotOverrideIndex(modulesMap);
}

function loadHotBoot() {
  const { hotBootFile } = statePaths();
  const data = readJsonFile(hotBootFile, null);
  if (data && typeof data === 'object') {
    return {
      pendingCoreIds: Array.isArray(data.pendingCoreIds) ? data.pendingCoreIds : [],
      attempts: Number(data.attempts) || 0,
      maxAttempts: Number(data.maxAttempts) || 2,
      healthyAt: data.healthyAt || null,
      lastRollback: data.lastRollback || null,
    };
  }
  return { pendingCoreIds: [], attempts: 0, maxAttempts: 2, healthyAt: null, lastRollback: null };
}

function saveHotBoot(boot) {
  const { hotBootFile } = statePaths();
  writeJsonAtomic(hotBootFile, boot);
}

let hotOverrideIndex = null;
let hotServiceDirsActive = new Set();
let hotOverrideRootSnap = '';

function rebuildHotOverrideIndex(modulesMap) {
  const { root, hotDir } = statePaths();
  hotOverrideRootSnap = root;
  const map = new Map();
  const svcDirs = new Set();
  const mods = modulesMap || loadHotState();
  const baseAbs = path.resolve(hotDir);
  for (const rec of Object.values(mods)) {
    if (!rec || rec.enabled === false || obsoletePlayerOverlay(rec) || !Array.isArray(rec.files)) continue;
    for (const rel of rec.files) {
      const safe = sanitizeHotTarget(rel);
      if (!safe) continue;
      const abs = path.resolve(hotDir, safe);
      if (abs.startsWith(baseAbs + path.sep) && fs.existsSync(abs)) {
        if (isServiceHotTarget(safe)) {
          const sDir = serviceDirOfTarget(safe);
          if (sDir) svcDirs.add(sDir);
        } else {
          map.set(safe, abs);
        }
      }
    }
  }
  hotOverrideIndex = map;
  hotServiceDirsActive = svcDirs;
}

/** 供 server.mjs 在静态文件分发前 O(1) 查询热更新叠加文件，未命中返回 null */
export function resolveHotOverride(reqRelPath) {
  if (process.env.LIZI_DEV_NO_HOT === '1') return null;
  const curRoot = pluginsRootDir();
  if (!hotOverrideIndex || hotOverrideRootSnap !== curRoot) {
    rebuildHotOverrideIndex();
  }
  const safe = sanitizeHotTarget(reqRelPath);
  if (!safe || isServiceHotTarget(safe)) return null;
  const hit = hotOverrideIndex.get(safe);
  if (!hit) return null;
  return fs.existsSync(hit) ? hit : null;
}

/** 供 server.mjs 拉起音源边车时查询当前是否有生效中的边车热更文件 */
export function getHotServiceRuntime(serviceDir) {
  if (process.env.LIZI_DEV_NO_HOT === '1') return null;
  const curRoot = pluginsRootDir();
  if (!hotOverrideIndex || hotOverrideRootSnap !== curRoot) {
    rebuildHotOverrideIndex();
  }
  if (!serviceDir || !hotServiceDirsActive.has(serviceDir)) return null;
  const { hotDir } = statePaths();
  return {
    hotServicesDir: path.join(hotDir, 'services'),
    serviceDir,
  };
}

/** 核心壳层（index.html / app.js / app.css / player.js / api.js）启动自检状态 */
export function getCoreHotStatus() {
  const hotState = loadHotState();
  const coreIds = Object.values(hotState)
    .filter((rec) => rec && rec.enabled !== false && !obsoletePlayerOverlay(rec) && (rec.scope === 'core' || (Array.isArray(rec.files) && rec.files.some(isCoreTarget))))
    .map((rec) => rec.id);
  const boot = loadHotBoot();
  return {
    hasActiveCore: coreIds.length > 0,
    activeCoreIds: coreIds,
    pendingCoreIds: boot.pendingCoreIds.filter((id) => coreIds.includes(id)),
    attempts: boot.attempts,
    maxAttempts: boot.maxAttempts,
    healthyAt: boot.healthyAt,
    lastRollback: boot.lastRollback,
  };
}

/** 供 server.mjs 在返回 /index.html 时调用：若连续多次未收到健康握手，自动回滚待验证核心热更 */
export function onIndexHtmlServed() {
  const status = getCoreHotStatus();
  if (!status.pendingCoreIds.length) {
    return { guardNeeded: status.hasActiveCore, rolledBack: false, reason: '' };
  }
  const boot = loadHotBoot();
  boot.attempts = (Number(boot.attempts) || 0) + 1;
  if (boot.attempts > (boot.maxAttempts || 2)) {
    const rolled = rollbackCoreHotModules('连续启动未通过健康自检，已自动回滚核心界面热补丁', status.pendingCoreIds);
    return { guardNeeded: false, rolledBack: rolled.removed > 0, reason: rolled.reason };
  }
  saveHotBoot(boot);
  return { guardNeeded: true, rolledBack: false, reason: '' };
}

export function markHotBootHealthy() {
  const boot = loadHotBoot();
  boot.pendingCoreIds = [];
  boot.attempts = 0;
  boot.healthyAt = new Date().toISOString();
  saveHotBoot(boot);
  return boot;
}

export function rollbackCoreHotModules(reason = '核心界面热补丁启动异常，已自动回滚', targetIds = null) {
  const hotState = loadHotState();
  const ids = Array.isArray(targetIds) && targetIds.length
    ? targetIds
    : Object.values(hotState)
        .filter((rec) => rec && (rec.scope === 'core' || (Array.isArray(rec.files) && rec.files.some(isCoreTarget))))
        .map((rec) => rec.id);
  let removed = 0;
  for (const id of ids) {
    if (hotState[id]) {
      const r = revertHotModule(id);
      removed += r.removed;
    }
  }
  const boot = loadHotBoot();
  boot.pendingCoreIds = [];
  boot.attempts = 0;
  boot.lastRollback = {
    at: new Date().toISOString(),
    ids,
    reason: String(reason || '核心热补丁已自动回滚'),
  };
  saveHotBoot(boot);
  return { removed, ids, reason: boot.lastRollback.reason };
}

/** 音源边车启动即崩时自动回滚该边车对应的热更模块 */
export function rollbackHotServiceDir(serviceDir, reason = '音源边车热更启动异常，已自动回滚内置版') {
  if (!serviceDir) return { removed: 0, ids: [] };
  const hotState = loadHotState();
  const prefix = `services/${serviceDir}/`;
  const ids = Object.values(hotState)
    .filter((rec) => rec && Array.isArray(rec.files) && rec.files.some((f) => String(f).startsWith(prefix)))
    .map((rec) => rec.id);
  let removed = 0;
  for (const id of ids) {
    const r = revertHotModule(id, { silentHook: true });
    removed += r.removed;
  }
  if (removed > 0) {
    const boot = loadHotBoot();
    boot.lastRollback = { at: new Date().toISOString(), ids, reason: `${serviceDir}: ${reason}` };
    saveHotBoot(boot);
  }
  return { removed, ids };
}

const REMOVED_PREVIEW_IDS = new Set([
  'local-blindbox',
  'live-spectrum',
  'rhythm-tap',
  'ambient-mixer',
  'neon-matrix',
  'ink-poem',
]);

function loadInstalled() {
  const { installedFile, toolsDir, stagesDir } = statePaths();
  const data = readJsonFile(installedFile, { items: [] });
  const raw = Array.isArray(data.items) ? data.items : [];
  /* 自动清理历史内置示例插件（source==='preview'），保留用户自导入与远程仓库插件 */
  const cleaned = [];
  let changed = false;
  for (const x of raw) {
    if (x && x.source === 'preview' && REMOVED_PREVIEW_IDS.has(String(x.id || ''))) {
      changed = true;
      try {
        const base = x.type === 'stage' ? stagesDir : toolsDir;
        const dir = path.resolve(base, sanitizeId(x.id));
        if (dir.startsWith(path.resolve(base) + path.sep)) {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      } catch { /* ignore */ }
      continue;
    }
    cleaned.push(x);
  }
  if (changed) saveInstalled(cleaned);
  return cleaned;
}

function saveInstalled(items) {
  const { installedFile } = statePaths();
  writeJsonAtomic(installedFile, { updatedAt: new Date().toISOString(), items });
}

function normalizeCnMirrorBase(raw, branch = 'main') {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  /* 允许用户直接粘贴 GitCode / Gitee 仓库主页地址，自动转为原始文件直链前缀 */
  const mGitcode = s.match(/^https?:\/\/gitcode\.com\/([^/]+\/[^/]+?)(?:\.git)?$/i);
  if (mGitcode) return `https://raw.gitcode.com/${mGitcode[1]}/raw/${branch}`;
  const mGitee = s.match(/^https?:\/\/gitee\.com\/([^/]+\/[^/]+?)(?:\.git)?$/i);
  if (mGitee) return `https://gitee.com/${mGitee[1]}/raw/${branch}`;
  return s;
}

function loadConfig() {
  const { configFile } = statePaths();
  const cfg = readJsonFile(configFile, {});
  const branch = typeof cfg.branch === 'string' && cfg.branch.trim() ? cfg.branch.trim() : 'main';
  const rawCn = typeof cfg.cnMirrorBase === 'string' && cfg.cnMirrorBase.trim()
    ? cfg.cnMirrorBase.trim()
    : (process.env.LIZI_HOT_CN_MIRROR || '').trim();
  return {
    repo: typeof cfg.repo === 'string' ? cfg.repo.trim() : DEFAULT_PLUGIN_REPO,
    branch,
    preferMirror: cfg.preferMirror !== false,
    customMirror: typeof cfg.customMirror === 'string' ? cfg.customMirror.trim() : '',
    cnMirrorBase: normalizeCnMirrorBase(rawCn, branch),
  };
}

function saveConfig(next) {
  const { configFile } = statePaths();
  const prev = loadConfig();
  const branch = typeof next.branch === 'string' && next.branch.trim() ? next.branch.trim() : prev.branch;
  const merged = {
    repo: typeof next.repo === 'string' ? next.repo.trim() : prev.repo,
    branch,
    preferMirror: typeof next.preferMirror === 'boolean' ? next.preferMirror : prev.preferMirror,
    customMirror: typeof next.customMirror === 'string' ? next.customMirror.trim() : prev.customMirror,
    cnMirrorBase: typeof next.cnMirrorBase === 'string'
      ? normalizeCnMirrorBase(next.cnMirrorBase, branch)
      : prev.cnMirrorBase,
  };
  writeJsonAtomic(configFile, merged);
  return merged;
}

/* ---------------- 零依赖 ZIP 解压器（支持 Store=0 与 Deflate=8） ---------------- */
function extractZipEntries(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) {
    if (b.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('无效的 ZIP 文件（缺少目录尾）');
  const cdCount = b.readUInt16LE(eocd + 10);
  let ptr = b.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let idx = 0; idx < cdCount; idx++) {
    if (ptr + 46 > b.length || b.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error('ZIP 中央目录损坏');
    }
    const method = b.readUInt16LE(ptr + 10);
    const compSize = b.readUInt32LE(ptr + 20);
    const nameLen = b.readUInt16LE(ptr + 28);
    const extraLen = b.readUInt16LE(ptr + 30);
    const cmtLen = b.readUInt16LE(ptr + 32);
    const localOff = b.readUInt32LE(ptr + 42);
    const rawName = b.slice(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + cmtLen;

    const cleanName = rawName.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanName || cleanName.endsWith('/') || cleanName.includes('..')) continue;
    if (localOff + 30 > b.length || b.readUInt32LE(localOff) !== 0x04034b50) {
      throw new Error('ZIP 本地文件头损坏');
    }
    const lNameLen = b.readUInt16LE(localOff + 26);
    const lExtraLen = b.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const compData = b.slice(dataStart, dataStart + compSize);
    let content;
    if (method === 0) content = compData;
    else if (method === 8) content = zlib.inflateRawSync(compData);
    else throw new Error(`不支持的 ZIP 压缩方式 (${method})`);
    files.set(cleanName, content);
  }
  return files;
}

/* ---------------- 预留远端 GitHub / 国内镜像拉取（未填仓库时不打外网） ---------------- */
function fetchUrlBuffer(url, timeoutMs = REMOTE_TIMEOUT_MS, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('重定向次数过多'));
    const mod = url.startsWith('https:') ? https : http;
    const req = mod.get(url, { headers: { 'User-Agent': 'LIZI-Air-Plugins/1.0' }, timeout: timeoutMs }, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        let next = res.headers.location;
        try { next = new URL(next, url).href; } catch { /* ignore */ }
        fetchUrlBuffer(next, timeoutMs, redirects + 1).then(resolve, reject);
        return;
      }
      if (code < 200 || code >= 300) {
        res.resume();
        reject(new Error(`HTTP ${code}`));
        return;
      }
      const chunks = [];
      let total = 0;
      res.on('data', (c) => {
        total += c.length;
        if (total > MAX_IMPORT_BYTES) {
          req.destroy(new Error('远端资源超过 16MB 限制'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
  });
}

let lastFastestMirrorId = '';

function buildRemoteCandidates(cfg, relPath) {
  const cleanRel = String(relPath || '').replace(/^\/+/, '');
  const branch = cfg.branch || 'main';
  const list = [];

  /* 1. 国内直连镜像仓库 / 国内对象存储（GitCode / Gitee / COS / OSS，零翻墙、实时无缓存滞后） */
  if (cfg.cnMirrorBase) {
    const base = normalizeCnMirrorBase(cfg.cnMirrorBase, branch).replace(/\/+$/, '');
    list.push({ id: 'cn-mirror', label: '国内直连镜像', url: `${base}/${cleanRel}`, zeroCache: true });
  }

  const cleanRepo = String(cfg.repo || '').replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  if (cleanRepo && cleanRepo.includes('/')) {
    const rawUrl = `https://raw.githubusercontent.com/${cleanRepo}/${branch}/${cleanRel}`;
    if (cfg.customMirror) {
      const prefix = cfg.customMirror.replace(/\/+$/, '');
      /* 支持两种写法：代理前缀（https://gh-proxy.com）或直链目录（https://xxx.com/liziair） */
      const customUrl = /\/raw\/|\/main$|\/master$|cdn|oss|cos/i.test(prefix)
        ? `${prefix}/${cleanRel}`
        : `${prefix}/${rawUrl}`;
      list.push({ id: 'custom', label: '自定义镜像', url: customUrl, zeroCache: true });
    }

    const cnEdges = [
      { id: 'gh-proxy', label: '国内代理加速', url: `https://gh-proxy.com/${rawUrl}`, zeroCache: true },
      { id: 'jsd-fastly', label: 'Fastly CDN', url: `https://fastly.jsdelivr.net/gh/${cleanRepo}@${branch}/${cleanRel}`, zeroCache: false },
      { id: 'jsd-cf', label: 'jsDelivr CF', url: `https://testingcf.jsdelivr.net/gh/${cleanRepo}@${branch}/${cleanRel}`, zeroCache: false },
      { id: 'jsd-cdn', label: 'jsDelivr 主站', url: `https://cdn.jsdelivr.net/gh/${cleanRepo}@${branch}/${cleanRel}`, zeroCache: false },
      { id: 'jsd-gcore', label: 'jsDelivr GCore', url: `https://gcore.jsdelivr.net/gh/${cleanRepo}@${branch}/${cleanRel}`, zeroCache: false },
    ];
    const githubRaw = { id: 'github-raw', label: 'GitHub 直连', url: rawUrl, zeroCache: true };

    if (cfg.preferMirror) {
      list.push(...cnEdges, githubRaw);
    } else {
      list.push(githubRaw, ...cnEdges);
    }
  }

  /* 将上次竞速胜出的最快健康节点排到首位，后续多文件下载秒开 */
  if (lastFastestMirrorId) {
    const idx = list.findIndex((x) => x.id === lastFastestMirrorId);
    if (idx > 0) {
      const [hit] = list.splice(idx, 1);
      list.unshift(hit);
    }
  }
  return list;
}

async function downloadVerifiedBuffer(candidates, expectedSha256, timeoutMs = 8000) {
  const errors = [];
  for (const c of candidates) {
    try {
      const buf = await fetchUrlBuffer(c.url, timeoutMs);
      if (expectedSha256) {
        const hash = crypto.createHash('sha256').update(buf).digest('hex');
        if (hash.toLowerCase() !== String(expectedSha256).toLowerCase()) {
          /* 若某条 CDN 节点返回旧缓存导致哈希不匹配，自动切下一条（无缓存镜像）继续拿最新文件 */
          errors.push(`${c.label}: SHA-256 不匹配（可能为旧缓存）`);
          continue;
        }
      }
      if (c.id) lastFastestMirrorId = c.id;
      return { buf, via: c.label, mirrorId: c.id || '' };
    } catch (e) {
      errors.push(`${c.label}: ${e.message || e}`);
    }
  }
  throw new Error(errors.length ? errors.slice(0, 3).join('；') : '所有下载源不可达');
}

/* ---------------- 工具 SDK 注入脚本（仅注入到 /plugins/tools/*.html） ---------------- */
function buildToolSdkScript(plugin) {
  const meta = {
    id: plugin.id,
    name: plugin.name,
    version: plugin.version || '1.0.0',
    hostMode: plugin.hostMode === 'bridge' ? 'bridge' : 'standalone',
    permissions: Array.isArray(plugin.permissions) ? plugin.permissions : [],
  };
  return `<script>
(function(){
  var META = ${JSON.stringify(meta)};
  var seq = 0;
  var pending = new Map();
  var listeners = new Map();
  function emit(ev, data) {
    var set = listeners.get(ev);
    if (!set) return;
    set.forEach(function(fn){ try { fn(data); } catch(e) {} });
  }
  window.addEventListener('message', function(e) {
    var d = e && e.data;
    if (!d || d.__liziPlugin !== 1) return;
    if (d.kind === 'res' && d.reqId && pending.has(d.reqId)) {
      var p = pending.get(d.reqId);
      pending.delete(d.reqId);
      if (d.error) p.reject(new Error(d.error));
      else p.resolve(d.result);
    } else if (d.kind === 'event' && d.event) {
      emit(d.event, d.payload);
    }
  });
  function callHost(action, payload) {
    if (META.hostMode !== 'bridge') {
      return Promise.reject(new Error('当前插件为独立模式（standalone），未申请宿主权限'));
    }
    return new Promise(function(resolve, reject) {
      var id = 'r' + (++seq);
      var timer = setTimeout(function() {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error('宿主响应超时'));
        }
      }, 8000);
      pending.set(id, {
        resolve: function(v) { clearTimeout(timer); resolve(v); },
        reject: function(err) { clearTimeout(timer); reject(err); }
      });
      try {
        parent.postMessage({ __liziPlugin: 1, kind: 'req', reqId: id, pluginId: META.id, action: action, payload: payload }, '*');
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  }
  function on(ev, fn) {
    if (typeof fn !== 'function') return function(){};
    if (!listeners.has(ev)) listeners.set(ev, new Set());
    listeners.get(ev).add(fn);
    return function() { var s = listeners.get(ev); if (s) s.delete(fn); };
  }
  window.LiziSDK = {
    meta: META,
    hostMode: META.hostMode,
    permissions: META.permissions.slice(),
    getPlayerState: function() { return callHost('player.state'); },
    getQueue: function() { return callHost('player.queue'); },
    getLyrics: function() { return callHost('lyric.current'); },
    getLocalTracks: function() { return callHost('library.local'); },
    playTracks: function(tracks, index) { return callHost('player.playQueue', { tracks: tracks, index: index || 0 }); },
    togglePlay: function() { return callHost('player.toggle'); },
    nextTrack: function() { return callHost('player.next'); },
    prevTrack: function() { return callHost('player.prev'); },
    seek: function(sec) { return callHost('player.seek', { sec: sec }); },
    storageGet: function(key) { return callHost('storage.get', { key: key }); },
    storageSet: function(key, val) { return callHost('storage.set', { key: key, val: val }); },
    onTrack: function(fn) { return on('track', fn); },
    onBeat: function(fn) { return on('beat', fn); },
    onLive: function(fn) { return on('live', fn); },
    onLyric: function(fn) { return on('lyric', fn); },
    ready: function() {
      try { parent.postMessage({ __liziPlugin: 1, kind: 'ready', pluginId: META.id }, '*'); } catch(e) {}
    }
  };
})();
</script>`;
}

/* 扩展目录仅来源于用户配置的远程仓库或本地导入包，不内置示例插件 */
function installLocalBundle(body) {
  const { toolsDir, stagesDir } = statePaths();
  const filename = String(body.filename || 'plugin.html');
  const type = body.type === 'stage' ? 'stage' : 'tool';
  const hostMode = type === 'stage'
    ? 'stage'
    : (body.hostMode === 'bridge' ? 'bridge' : 'standalone');

  if (body.zipBase64) {
    const rawZip = Buffer.from(String(body.zipBase64), 'base64');
    const entries = extractZipEntries(rawZip);
    if (!entries.size) throw new Error('ZIP 包内没有可用文件');
    let manifest = null;
    for (const [k, v] of entries) {
      if (k === 'manifest.json' || k.endsWith('/manifest.json')) {
        manifest = JSON.parse(v.toString('utf8'));
        break;
      }
    }
    const id = sanitizeId((manifest && manifest.id) || path.basename(filename, path.extname(filename)));
    const pType = manifest && manifest.type === 'stage' ? 'stage' : type;
    const targetDir = path.join(pType === 'stage' ? stagesDir : toolsDir, id);
    fs.rmSync(targetDir, { recursive: true, force: true });
    ensureDir(targetDir);
    const hasRootEntry = entries.has('manifest.json') || entries.has('index.html');
    for (const [rel, content] of entries) {
      const safeRel = hasRootEntry ? rel : rel.replace(/^[^/]+\//, '');
      const dest = path.resolve(targetDir, safeRel || rel);
      if (!dest.startsWith(targetDir + path.sep)) continue;
      ensureDir(path.dirname(dest));
      fs.writeFileSync(dest, content);
    }
    const entry = (manifest && manifest.entry) || 'index.html';
    if (!fs.existsSync(path.join(targetDir, entry))) {
      throw new Error(`ZIP 内未找到入口文件 ${entry}`);
    }
    const record = {
      id,
      type: pType,
      name: (manifest && manifest.name) || body.name || id,
      version: (manifest && manifest.version) || '1.0.0',
      desc: (manifest && manifest.desc) || '本地导入插件包',
      author: (manifest && manifest.author) || '本地导入',
      category: pType === 'stage' ? 'stage' : (hostMode === 'bridge' ? 'music' : 'standalone'),
      hostMode: pType === 'stage' ? 'stage' : ((manifest && manifest.hostMode) || hostMode),
      permissions: Array.isArray(manifest && manifest.permissions) ? manifest.permissions : [],
      entry,
      accent: (manifest && manifest.accent) || '#1f222a',
      enabled: true,
      source: 'local',
      installedAt: new Date().toISOString(),
    };
    const items = loadInstalled().filter((x) => !(x.id === record.id && x.type === record.type));
    items.push(record);
    saveInstalled(items);
    return record;
  }

  const html = String(body.rawHtml || '');
  if (!html.trim()) throw new Error('插件内容为空');
  const id = sanitizeId(body.id || path.basename(filename, path.extname(filename)));
  const targetDir = path.join(type === 'stage' ? stagesDir : toolsDir, id);
  ensureDir(targetDir);
  fs.writeFileSync(path.join(targetDir, 'index.html'), html, 'utf8');
  const record = {
    id,
    type,
    name: String(body.name || '').trim() || id,
    version: '1.0.0',
    desc: String(body.desc || '').trim() || (type === 'stage' ? '本地导入形态插件' : '本地导入工具插件'),
    author: '本地导入',
    category: type === 'stage' ? 'stage' : (hostMode === 'bridge' ? 'music' : 'standalone'),
    hostMode,
    permissions: Array.isArray(body.permissions)
      ? body.permissions
      : (hostMode === 'bridge' ? ['player.read', 'player.control', 'library.read', 'audio.live', 'lyric.read'] : []),
    entry: 'index.html',
    accent: '#1f222a',
    enabled: true,
    source: 'local',
    installedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(targetDir, 'manifest.json'), JSON.stringify(record, null, 2), 'utf8');
  const items = loadInstalled().filter((x) => !(x.id === record.id && x.type === record.type));
  items.push(record);
  saveInstalled(items);
  return record;
}

function catalogFreshnessScore(parsed) {
  const rev = Number(parsed && parsed.revision) || 0;
  const modCount = Array.isArray(parsed && parsed.modules) ? parsed.modules.length : 0;
  const itemCount = Array.isArray(parsed && parsed.items) ? parsed.items.length : 0;
  const updatedMs = (parsed && parsed.updatedAt) ? (Date.parse(parsed.updatedAt) || 0) : 0;
  return { rev, modCount, itemCount, updatedMs };
}

function isCatalogFresher(a, b) {
  if (!b) return true;
  if (a.rev !== b.rev) return a.rev > b.rev;
  if (a.modCount !== b.modCount) return a.modCount > b.modCount;
  if (a.updatedMs !== b.updatedMs) return a.updatedMs > b.updatedMs;
  if (a.itemCount !== b.itemCount) return a.itemCount > b.itemCount;
  return a.ms < b.ms;
}

/**
 * 国内多线并发竞速拉取 registry.json：
 * 1) 所有国内镜像/CDN 并发发起请求，绝不被单个超时节点卡死；
 * 2) 首个合法清单返回后再等待最多 450ms 竞速窗口，自动择优选择最新 revision（避开旧 CDN 缓存）；
 * 3) 记住胜出的最快健康节点，供后续多文件下载秒开复用。
 */
async function fetchRemoteCatalog(cfg) {
  const candidates = buildRemoteCandidates(cfg, 'registry.json');
  if (!candidates.length) return { ok: false, tried: [] };

  const tried = [];
  const successes = [];
  let pending = candidates.length;
  let settled = false;
  let graceTimer = null;

  return new Promise((resolve) => {
    const finish = () => {
      if (settled) return;
      settled = true;
      if (graceTimer) clearTimeout(graceTimer);
      if (!successes.length) {
        resolve({ ok: false, tried });
        return;
      }
      let best = null;
      for (const s of successes) {
        if (isCatalogFresher(s, best)) best = s;
      }
      if (best.mirrorId) lastFastestMirrorId = best.mirrorId;
      const { cacheFile } = statePaths();
      writeJsonAtomic(cacheFile, {
        fetchedAt: new Date().toISOString(),
        via: best.via,
        revision: best.rev,
        items: best.items,
        modules: best.modules,
      });
      resolve({
        ok: true,
        mode: 'remote',
        via: `${best.via} (${best.ms}ms)`,
        revision: best.rev,
        items: best.items,
        modules: best.modules,
        tried,
      });
    };

    for (const c of candidates) {
      const t0 = Date.now();
      fetchUrlBuffer(c.url, 5500)
        .then((buf) => {
          const parsed = JSON.parse(buf.toString('utf8'));
          const items = Array.isArray(parsed && parsed.items) ? parsed.items : (Array.isArray(parsed) ? parsed : null);
          if (!items) throw new Error('清单格式缺少 items');
          const modules = Array.isArray(parsed && parsed.modules) ? parsed.modules : [];
          const score = catalogFreshnessScore(parsed);
          const entry = {
            ...score,
            ms: Date.now() - t0,
            via: c.label,
            mirrorId: c.id || '',
            items,
            modules,
          };
          successes.push(entry);
          /* 若国内直连镜像 / 无缓存镜像已率先返回有效清单，且有 modules，缩短宽限期至 180ms 更快响应 */
          if (!graceTimer && !settled) {
            const waitMs = (c.id === 'cn-mirror' && score.modCount > 0) ? 180 : 450;
            graceTimer = setTimeout(finish, waitMs);
          }
        })
        .catch((e) => {
          tried.push({ label: c.label, error: String((e && e.message) || e) });
        })
        .finally(() => {
          pending--;
          if (pending <= 0) finish();
        });
    }
  });
}

async function applyHotModuleUpdate(mod, cfg) {
  if (!mod || !mod.id || !Array.isArray(mod.files) || !mod.files.length) {
    throw new Error('热更新模块定义缺少文件清单');
  }
  const compat = checkHotCompat(mod);
  if (!compat.ok) {
    throw new Error(`模块 ${mod.name || mod.id} 不兼容当前环境：${compat.reason}`);
  }
  const { hotDir } = statePaths();
  const baseAbs = path.resolve(hotDir);
  const downloaded = new Array(mod.files.length);
  let lastVia = '';

  /* 1. 并发（最多 4 路）下载全部文件并逐个执行 SHA-256 校验（遇旧 CDN 缓存自动切无缓存源） */
  const concurrency = Math.min(4, mod.files.length);
  let cursor = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= mod.files.length) break;
      const f = mod.files[idx];
      const safeTarget = sanitizeHotTarget(f.target);
      if (!safeTarget) throw new Error(`不允许的热更新目标路径：${f.target}`);
      const remotePath = f.url || f.path || '';
      if (!remotePath) throw new Error(`模块 ${mod.id} 缺少文件下载地址`);
      const candidates = /^https?:\/\//i.test(remotePath)
        ? [{ id: 'direct', label: '直连', url: remotePath, zeroCache: true }]
        : buildRemoteCandidates(cfg, remotePath);
      const { buf, via } = await downloadVerifiedBuffer(candidates, f.sha256, 10000);
      lastVia = via || lastVia;
      downloaded[idx] = { safeTarget, buf };
    }
  });
  await Promise.all(workers);

  /* 2. 全部校验通过后原子写入 hot-modules 目录 */
  const writtenFiles = [];
  for (const d of downloaded) {
    const dest = path.resolve(hotDir, d.safeTarget);
    if (!dest.startsWith(baseAbs + path.sep)) throw new Error('非法热更新路径');
    ensureDir(path.dirname(dest));
    const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, d.buf);
    try {
      fs.renameSync(tmp, dest);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw e;
    }
    writtenFiles.push(d.safeTarget);
  }

  const hotState = loadHotState();
  const prev = hotState[mod.id];
  const touchedServiceDirs = new Set();
  if (prev && Array.isArray(prev.files)) {
    const nextSet = new Set(writtenFiles);
    for (const oldRel of prev.files) {
      const oldSvc = serviceDirOfTarget(oldRel);
      if (oldSvc) touchedServiceDirs.add(oldSvc);
      if (!nextSet.has(oldRel)) {
        const oldSafe = sanitizeHotTarget(oldRel);
        if (oldSafe) {
          const oldAbs = path.resolve(hotDir, oldSafe);
          if (oldAbs.startsWith(baseAbs + path.sep)) {
            try { fs.unlinkSync(oldAbs); } catch { /* ignore */ }
          }
        }
      }
    }
  }
  for (const rel of writtenFiles) {
    const sDir = serviceDirOfTarget(rel);
    if (sDir) touchedServiceDirs.add(sDir);
  }

  const scope = inferModuleScope(mod);
  const rec = {
    id: String(mod.id),
    name: mod.name || mod.id,
    scope,
    platform: mod.platform || 'all',
    minAppVersion: mod.minAppVersion || '',
    maxAppVersion: mod.maxAppVersion || '',
    version: mod.version || APP_VERSION,
    contentHash: getRemoteModuleHash(mod),
    build: buildId(mod.build),
    notes: mod.notes || '',
    files: writtenFiles,
    via: lastVia || 'remote',
    enabled: true,
    updatedAt: new Date().toISOString(),
  };
  hotState[mod.id] = rec;
  saveHotState(hotState);

  /* 若涉及核心界面热补丁，登记到启动自检队列（下次刷新若 8 秒内未通过自检则自动回滚） */
  if (scope === 'core' || writtenFiles.some(isCoreTarget)) {
    const boot = loadHotBoot();
    const set = new Set(boot.pendingCoreIds || []);
    set.add(rec.id);
    boot.pendingCoreIds = Array.from(set);
    boot.attempts = 0;
    boot.maxAttempts = 2;
    saveHotBoot(boot);
  }

  /* 若涉及音源边车脚本，通知 server.mjs 自动重启对应边车以便新代码立即生效 */
  const restartedServices = [];
  if (touchedServiceDirs.size && hotServicesChangedHook) {
    try {
      const list = Array.from(touchedServiceDirs);
      await hotServicesChangedHook(list);
      restartedServices.push(...list);
    } catch { /* ignore */ }
  }

  return { ...rec, restartedServices };
}

function revertHotModule(id, opts = {}) {
  const { hotDir } = statePaths();
  const baseAbs = path.resolve(hotDir);
  const hotState = loadHotState();
  const targets = id === '__all__' ? Object.keys(hotState) : [String(id || '').trim()];
  const touchedServiceDirs = new Set();
  let removed = 0;
  for (const key of targets) {
    const rec = hotState[key];
    if (!rec) continue;
    if (Array.isArray(rec.files)) {
      for (const rel of rec.files) {
        const sDir = serviceDirOfTarget(rel);
        if (sDir) touchedServiceDirs.add(sDir);
        const safe = sanitizeHotTarget(rel);
        if (!safe) continue;
        const abs = path.resolve(hotDir, safe);
        if (abs.startsWith(baseAbs + path.sep)) {
          try { fs.unlinkSync(abs); } catch { /* ignore */ }
        }
      }
    }
    delete hotState[key];
    removed++;
  }
  saveHotState(hotState);

  if (removed > 0) {
    const boot = loadHotBoot();
    if (id === '__all__') {
      boot.pendingCoreIds = [];
      boot.attempts = 0;
      saveHotBoot(boot);
    } else if (Array.isArray(boot.pendingCoreIds) && boot.pendingCoreIds.includes(id)) {
      boot.pendingCoreIds = boot.pendingCoreIds.filter((x) => x !== id);
      if (!boot.pendingCoreIds.length) boot.attempts = 0;
      saveHotBoot(boot);
    }
    if (!opts.silentHook && touchedServiceDirs.size && hotServicesChangedHook) {
      try { Promise.resolve(hotServicesChangedHook(Array.from(touchedServiceDirs))).catch(() => {}); } catch { /* ignore */ }
    }
  }
  return { removed, state: hotState, restartedServices: Array.from(touchedServiceDirs) };
}

async function installRemoteEntry(item, cfg) {
  const { toolsDir, stagesDir } = statePaths();
  const baseDir = item.type === 'stage' ? stagesDir : toolsDir;
  const targetDir = path.join(baseDir, sanitizeId(item.id));
  const pkgPath = item.packageUrl || item.entryUrl || item.path || '';
  if (!pkgPath) throw new Error('清单未提供插件包下载地址');
  const candidates = /^https?:\/\//i.test(pkgPath)
    ? [{ id: 'direct', label: '直连', url: pkgPath, zeroCache: true }]
    : buildRemoteCandidates(cfg, pkgPath);
  const { buf, via } = await downloadVerifiedBuffer(candidates, item.sha256, 10000);
  if (/\.zip(?:$|\?)/i.test(pkgPath)) {
    const rec = installLocalBundle({
      zipBase64: buf.toString('base64'),
      filename: `${item.id}.zip`,
      type: item.type,
      name: item.name,
      hostMode: item.hostMode,
    });
    rec.source = via || 'remote';
    if (item.version && rec.version === '1.0.0') rec.version = item.version;
    if (item.desc && rec.desc === '本地导入插件包') rec.desc = item.desc;
    if (item.author && rec.author === '本地导入') rec.author = item.author;
    const all = loadInstalled().map((x) => (x.id === rec.id && x.type === rec.type ? rec : x));
    saveInstalled(all);
    return rec;
  }
  ensureDir(targetDir);
  fs.writeFileSync(path.join(targetDir, 'index.html'), buf);
  const record = {
    id: sanitizeId(item.id),
    type: item.type === 'stage' ? 'stage' : 'tool',
    name: item.name || item.id,
    version: item.version || '1.0.0',
    desc: item.desc || '',
    author: item.author || '',
    category: item.category || (item.type === 'stage' ? 'stage' : 'standalone'),
    hostMode: item.hostMode || (item.type === 'stage' ? 'stage' : 'standalone'),
    permissions: Array.isArray(item.permissions) ? item.permissions : [],
    entry: 'index.html',
    accent: item.accent || '#1f222a',
    enabled: true,
    source: via || 'remote',
    installedAt: new Date().toISOString(),
  };
  const items = loadInstalled().filter((x) => !(x.id === record.id && x.type === record.type));
  items.push(record);
  saveInstalled(items);
  return record;
}

export async function handlePlugins(req, res, url) {
  const p = url.pathname;

  /* ---- 静态托管已安装插件：/plugins/tools/<id>/... 与 /plugins/stages/<id>/... ---- */
  if (p.startsWith('/plugins/')) {
    const rel = decodeURIComponent(p.slice('/plugins/'.length));
    const parts = rel.split('/').filter(Boolean);
    if (parts.length < 2 || (parts[0] !== 'tools' && parts[0] !== 'stages')) {
      return json(res, 404, { code: 404, error: 'not found' });
    }
    const kind = parts[0];
    const id = parts[1];
    const subRel = parts.slice(2).join('/') || 'index.html';
    const { toolsDir, stagesDir } = statePaths();
    const baseDir = kind === 'stages' ? stagesDir : toolsDir;
    const pluginDir = path.resolve(baseDir, id);
    const filePath = path.resolve(pluginDir, subRel);
    if (!filePath.startsWith(pluginDir + path.sep)) {
      return json(res, 403, { code: 403, error: 'forbidden' });
    }
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      return json(res, 404, { code: 404, error: 'file not found' });
    }
    const ext = path.extname(filePath).toLowerCase();
    let body = fs.readFileSync(filePath);
    if (ext === '.html' && kind === 'tools') {
      const installed = loadInstalled().find((x) => x.type === 'tool' && x.id === id);
      const sdkTag = buildToolSdkScript(installed || { id, name: id, hostMode: 'standalone', permissions: [] });
      let html = body.toString('utf8');
      if (/<head\b[^>]*>/i.test(html)) html = html.replace(/<head\b[^>]*>/i, (m) => `${m}\n${sdkTag}`);
      else html = `${sdkTag}\n${html}`;
      body = Buffer.from(html, 'utf8');
    } else if (ext === '.html' && kind === 'stages' && IS_ANDROID_RUNTIME) {
      let html = body.toString('utf8');
      const androidStagePatch = `\n<style id="lizi-android-select">*{-webkit-tap-highlight-color:transparent;}html,body,body *{-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;}input,textarea,[contenteditable="true"],[contenteditable=""]{-webkit-user-select:text;user-select:text;-webkit-touch-callout:default;}</style>\n<script id="lizi-android-flag">window.__liziAndroid=true;</script>\n`;
      if (!html.includes('id="lizi-android-flag"')) {
        if (/<\/head\s*>/i.test(html)) html = html.replace(/<\/head\s*>/i, `${androidStagePatch}</head>`);
        else html = androidStagePatch + html;
      }
      body = Buffer.from(html, 'utf8');
    }
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'Content-Security-Policy': "default-src 'self' 'unsafe-inline' data: blob:; img-src * data: blob:; connect-src 'none';",
      'Content-Length': body.length,
    });
    res.end(body);
    return true;
  }

  if (!p.startsWith('/api/plugins')) return false;
  const sub = p.slice('/api/plugins'.length) || '/';

  try {
    if (sub === '/installed' && req.method === 'GET') {
      return json(res, 200, { code: 200, dir: statePaths().root, items: loadInstalled() });
    }

    if (sub === '/config' && req.method === 'GET') {
      return json(res, 200, { code: 200, config: loadConfig() });
    }

    if (sub === '/config' && req.method === 'POST') {
      const body = await readJsonBody(req);
      return json(res, 200, { code: 200, config: saveConfig(body) });
    }

    if (sub === '/registry' && req.method === 'GET') {
      const cfg = loadConfig();
      const installed = loadInstalled();
      let mode = 'empty';
      let via = '未配置仓库';
      let catalog = [];
      let tried = [];
      let warning = '';

      if (cfg.repo || cfg.cnMirrorBase) {
        const remote = await fetchRemoteCatalog(cfg);
        if (remote.ok) {
          mode = 'remote';
          via = remote.via;
          catalog = remote.items;
          tried = remote.tried;
        } else {
          tried = remote.tried;
          const cached = readJsonFile(statePaths().cacheFile, null);
          if (cached && Array.isArray(cached.items)) {
            mode = 'cache';
            via = `离线缓存（上次：${cached.via || '远端'}）`;
            catalog = cached.items;
            warning = '远端仓库暂时不可达，已展示上次缓存清单';
          } else {
            warning = '配置的远端仓库拉取失败，请检查仓库地址或网络';
          }
        }
      }

      const instMap = new Map(installed.map((x) => [`${x.type}:${x.id}`, x]));
      const merged = catalog.map((it) => {
        const key = `${it.type}:${it.id}`;
        const cur = instMap.get(key);
        return {
          ...it,
          installed: !!cur,
          enabled: cur ? cur.enabled !== false : false,
          installedVersion: cur ? cur.version : null,
          hasUpdate: !!(cur && it.version && cur.version !== it.version),
        };
      });
      return json(res, 200, {
        code: 200,
        mode,
        via,
        warning,
        tried,
        config: cfg,
        items: merged,
        installed,
      });
    }

    if (sub === '/install' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const id = String(body.id || '').trim();
      const type = body.type === 'stage' ? 'stage' : (body.type === 'tool' ? 'tool' : '');
      const cfg = loadConfig();
      let item = null;
      if (cfg.repo || cfg.cnMirrorBase) {
        const cached = readJsonFile(statePaths().cacheFile, null);
        if (cached && Array.isArray(cached.items)) {
          item = cached.items.find((x) => x.id === id && (!type || x.type === type));
        }
        if (!item) {
          const remote = await fetchRemoteCatalog(cfg);
          if (remote.ok && Array.isArray(remote.items)) {
            item = remote.items.find((x) => x.id === id && (!type || x.type === type));
          }
        }
      }
      if (!item) return json(res, 404, { code: 404, error: '未在仓库清单中找到该插件' });
      const record = await installRemoteEntry(item, cfg);
      return json(res, 200, { code: 200, item: record, items: loadInstalled() });
    }

    if (sub === '/import' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const record = installLocalBundle(body);
      return json(res, 200, { code: 200, item: record, items: loadInstalled() });
    }

    if (sub === '/toggle' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const id = String(body.id || '').trim();
      const type = body.type === 'stage' ? 'stage' : 'tool';
      const items = loadInstalled();
      const hit = items.find((x) => x.id === id && x.type === type);
      if (!hit) return json(res, 404, { code: 404, error: '未安装该插件' });
      hit.enabled = body.enabled !== false;
      saveInstalled(items);
      return json(res, 200, { code: 200, item: hit, items });
    }

    if (sub === '/uninstall' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const id = String(body.id || '').trim();
      const type = body.type === 'stage' ? 'stage' : 'tool';
      const { toolsDir, stagesDir } = statePaths();
      const dir = path.resolve(type === 'stage' ? stagesDir : toolsDir, sanitizeId(id));
      const base = path.resolve(type === 'stage' ? stagesDir : toolsDir);
      if (dir.startsWith(base + path.sep)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
      const items = loadInstalled().filter((x) => !(x.id === id && x.type === type));
      saveInstalled(items);
      return json(res, 200, { code: 200, items });
    }

    if (sub === '/hot-modules' && req.method === 'GET') {
      const cfg = loadConfig();
      const forceRefresh = url.searchParams.get('refresh') === '1';
      let via = '未配置仓库';
      let warning = '';
      let remoteModules = [];
      const localOnly = url.searchParams.get('local') === '1';

      if (!localOnly && !IS_LITE && (cfg.repo || cfg.cnMirrorBase)) {
        const cached = readJsonFile(statePaths().cacheFile, null);
        const cacheAgeMs = cached && cached.fetchedAt ? (Date.now() - Date.parse(cached.fetchedAt)) : Infinity;
        if (!forceRefresh && cached && Array.isArray(cached.modules) && cacheAgeMs < 60000) {
          via = cached.via || '远端缓存';
          remoteModules = cached.modules;
        } else {
          const remote = await fetchRemoteCatalog(cfg);
          if (remote.ok) {
            via = remote.via;
            remoteModules = Array.isArray(remote.modules) ? remote.modules : [];
          } else if (cached && Array.isArray(cached.modules)) {
            via = `离线缓存（上次：${cached.via || '远端'}）`;
            remoteModules = cached.modules;
            warning = '远端仓库暂时不可达，已展示上次缓存';
          } else {
            warning = '热更新目录拉取失败，请检查网络或仓库设置';
          }
        }
      }

      const hotState = loadHotState();
      const baseline = loadBundledHotBaseline();
      const byId = new Map();
      for (const m of remoteModules) {
        if (!m || !m.id) continue;
        const found = hotState[m.id];
        const local = found && found.enabled !== false && !obsoletePlayerOverlay(found) ? found : null;
        const curVer = (local && local.version) ? local.version : APP_VERSION;
        const remoteVer = m.version || APP_VERSION;
        const compat = checkHotCompat(m);
        const scope = inferModuleScope(m);
        const hasUpdate = compat.ok && moduleNeedsUpdate(m, local, baseline);
        byId.set(m.id, {
          id: m.id,
          name: m.name || m.id,
          scope,
          platform: m.platform || 'all',
          minAppVersion: m.minAppVersion || '',
          maxAppVersion: m.maxAppVersion || '',
          compatible: compat.ok,
          compatReason: compat.reason,
          remoteVersion: remoteVer,
          installedVersion: local ? local.version : null,
          effectiveVersion: curVer,
          contentHash: getRemoteModuleHash(m),
          installedHash: local?.contentHash || '',
          overridden: !!local,
          hasUpdate,
          notes: m.notes || '',
          fileCount: Array.isArray(m.files) ? m.files.length : 0,
          updatedAt: local ? local.updatedAt : null,
        });
      }
      for (const [id, local] of Object.entries(hotState)) {
        if (!byId.has(id) && local && local.enabled !== false && !obsoletePlayerOverlay(local)) {
          byId.set(id, {
            id,
            name: local.name || id,
            scope: inferModuleScope(local),
            platform: local.platform || 'all',
            minAppVersion: local.minAppVersion || '',
            maxAppVersion: local.maxAppVersion || '',
            compatible: true,
            compatReason: '',
            remoteVersion: local.version || APP_VERSION,
            installedVersion: local.version || APP_VERSION,
            effectiveVersion: local.version || APP_VERSION,
            installedHash: local.contentHash || '',
            overridden: true,
            hasUpdate: false,
            notes: local.notes || '',
            fileCount: Array.isArray(local.files) ? local.files.length : 0,
            updatedAt: local.updatedAt || null,
          });
        }
      }

      const list = Array.from(byId.values());
      const scopeOrder = { core: 0, stages: 1, tools: 2, ui: 3, services: 4 };
      list.sort((a, b) => (scopeOrder[a.scope] ?? 9) - (scopeOrder[b.scope] ?? 9));
      return json(res, 200, {
        code: 200,
        appVersion: APP_VERSION,
        displayVersion: displayVersion(hotState),
        platform: CURRENT_PLATFORM,
        via,
        warning,
        updateCount: list.filter((x) => x.hasUpdate).length,
        overriddenCount: list.filter((x) => x.overridden).length,
        boot: getCoreHotStatus(),
        modules: list,
      });
    }

    if (sub === '/hot-modules/update' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const cfg = loadConfig();
      if (!cfg.repo && !cfg.cnMirrorBase) return json(res, 400, { code: 400, error: '尚未配置热更新仓库或国内镜像' });

      const cached = readJsonFile(statePaths().cacheFile, null);
      let remoteModules = (cached && Array.isArray(cached.modules)) ? cached.modules : null;
      if (!remoteModules || body.refresh) {
        const remote = await fetchRemoteCatalog(cfg);
        if (!remote.ok) return json(res, 502, { code: 502, error: '拉取远端热更新清单失败' });
        remoteModules = Array.isArray(remote.modules) ? remote.modules : [];
      }

      const hotState = loadHotState();
      const baseline = loadBundledHotBaseline();
      const filterScope = body.scope ? String(body.scope).trim() : '';
      const targets = [];
      const skipped = [];
      if (body.all) {
        for (const m of remoteModules) {
          if (!m || !m.id) continue;
          if (filterScope && inferModuleScope(m) !== filterScope) continue;
          const compat = checkHotCompat(m);
          if (!compat.ok) {
            skipped.push({ id: m.id, reason: compat.reason });
            continue;
          }
          const local = hotState[m.id];
          if (body.force || moduleNeedsUpdate(m, local, baseline)) {
            targets.push(m);
          }
        }
      } else {
        const id = String(body.id || '').trim();
        const hit = remoteModules.find((m) => m && m.id === id);
        if (!hit) return json(res, 404, { code: 404, error: `未在仓库热更新目录中找到模块：${id}` });
        const compat = checkHotCompat(hit);
        if (!compat.ok) return json(res, 409, { code: 409, error: compat.reason });
        targets.push(hit);
      }

      const updated = [];
      const restartedServices = new Set();
      let needsReload = false;
      for (const m of targets) {
        const rec = await applyHotModuleUpdate(m, cfg);
        updated.push(rec);
        if (Array.isArray(rec.restartedServices)) {
          for (const s of rec.restartedServices) restartedServices.add(s);
        }
        if (rec.scope !== 'services') needsReload = true;
      }
      return json(res, 200, {
        code: 200,
        updated,
        skipped,
        restartedServices: Array.from(restartedServices),
        needsReload,
      });
    }

    if (sub === '/hot-modules/revert' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const targetId = body.all ? '__all__' : String(body.id || '').trim();
      if (!targetId) return json(res, 400, { code: 400, error: '缺少模块 id' });
      const r = revertHotModule(targetId);
      return json(res, 200, {
        code: 200,
        removed: r.removed,
        restartedServices: r.restartedServices || [],
        needsReload: r.removed > 0,
      });
    }

    if (sub === '/hot-health' && req.method === 'POST') {
      const boot = markHotBootHealthy();
      return json(res, 200, { code: 200, ok: true, boot });
    }

    if (sub === '/hot-rollback-core' && req.method === 'POST') {
      let body = {};
      try { body = await readJsonBody(req, 64 * 1024); } catch { /* beacon/text fallback */ }
      const reason = (body && body.reason) ? String(body.reason).slice(0, 200) : '核心界面启动异常，已自动回滚内置版';
      const r = rollbackCoreHotModules(reason);
      return json(res, 200, { code: 200, ok: true, ...r });
    }

    return json(res, 404, { code: 404, error: 'unknown plugins route' });
  } catch (err) {
    return json(res, 400, { code: 400, error: String((err && err.message) || err) });
  }
}

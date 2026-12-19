/* ==========================================================================
   desktop/main.js —— Electron 主进程

   架构（参照 Mineradio 的 resources/app 结构，但服务复用现有 server.mjs）：

     Folia式.exe 启动
        └─ main.js
             ├─ 已有服务在跑？（.port 指向的 http://127.0.0.1:x 健康检查）
             │    ├─ 是 → 直接用（浏览器工作流和桌面版共用同一个服务）
             │    └─ 否 → 用 ELECTRON_RUN_AS_NODE 起子进程跑 server.mjs
             ├─ 轮询 .port 直到服务就绪 → BrowserWindow.loadURL
             ├─ 托盘（打开 / 开机自启 / 退出）
             ├─ 关窗口 = 最小化到托盘（真正退出走托盘菜单）
             ├─ 全局媒体键 → 转发给页面里的 Player
             └─ 自动更新（仅打包版）：GitHub Releases + electron-updater

   没有打包成 asar：保持散装，改 public/ 里的文件刷新窗口就生效
   （和浏览器工作流一致，这是这个项目的开发方式）。
   ========================================================================== */
const { app, BrowserWindow, Tray, Menu, globalShortcut, shell, nativeImage, dialog, screen } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const ROOT = path.join(__dirname, '..');
const IS_LITE = process.env.LIZI_LITE === '1'
  || process.argv.includes('--lite')
  || fs.existsSync(path.join(ROOT, 'lite.marker'));
const APP_NAME = IS_LITE ? 'LIZI Lite' : 'LIZI';

function optRequire(rel) {
  if (IS_LITE) return null;
  try { return require(rel); } catch { return null; }
}
const videoExporterMod = optRequire('./video-exporter');
const wallpaperMod = optRequire('./wallpaper');
const vocalSepMod = optRequire('./vocal-sep');
const voiceSwapMod = optRequire('./voice-swap');
const remixMod = optRequire('./remix');
const { registerMiniPlayer } = require('./mini-player');

/* 防一枪：如果整个进程被 ELECTRON_RUN_AS_NODE=1 污染（比如从 Electron 系
   agent/终端里启动），electron.exe 会退化成纯 Node，app 就是 undefined。
   必须在 require('electron') 生效的进程里把这个变量摘掉。
   注意时机：这行要在本文件最顶部生效 —— 但 require 已在上面，
   所以更稳的是在 package.json 的 start 脚本里清（见 DESKTOP.md）。 */
delete process.env.ELECTRON_RUN_AS_NODE;

const PORT_FILE = path.join(ROOT, IS_LITE ? '.port.lite' : '.port');
const IS_PACKAGED = app.isPackaged;
// 仅 01 工位试用，正式包与其他工位不加载模型。
const s6Dir = process.env.LIZI_S6_DIR || 'D:/Project codex/2026-12-19/work/mimia';
const s6Enabled = !IS_PACKAGED && !IS_LITE && process.env.PORT === '24519' &&
  process.argv.includes('--edition=dev') &&
  ['student-s6-r4fix.int8.onnx','tokens.txt'].every(file => fs.existsSync(path.join(s6Dir,file)));

/* ---- Windows SMTC（系统媒体传输控制）启动期初始化 ----
   必须在 app.whenReady() 之前设置 AppUserModelID 与 Chromium SMTC 特性开关，
   才能让 Windows 10/11 媒体浮窗、锁屏、任务栏、蓝牙/硬件多媒体键及第三方 SMTC 读取器正确识别 LIZI。 */
const APP_USER_MODEL_ID = IS_LITE ? 'app.lizi.lite' : 'app.lizi.player';
function smtcConfigFile() {
  return path.join(app.getPath('userData'), 'smtc.json');
}
function readSmtcEnabled() {
  try {
    const raw = fs.readFileSync(smtcConfigFile(), 'utf8');
    const obj = JSON.parse(raw);
    if (obj && typeof obj.enabled === 'boolean') return obj.enabled;
  } catch { /* 首次启动或尚未配置，默认开启 */ }
  return true;
}
let smtcEnabled = readSmtcEnabled();
const smtcBootEnabled = smtcEnabled;
let smtcPlaying = false;
let smtcTrackTip = '';
let downloadingUpdate = false;

if (process.platform === 'win32') {
  try { app.setAppUserModelId(APP_USER_MODEL_ID); } catch {}
  try {
    if (smtcEnabled) {
      app.commandLine.appendSwitch('enable-features', 'HardwareMediaKeyHandling,MediaSessionService,GlobalMediaControls');
    } else {
      app.commandLine.appendSwitch('disable-features', 'HardwareMediaKeyHandling');
    }
  } catch {}
}

/* ---- 自动更新 / 下载页 ------------------------------------------------
   两个网盘链接都是「固定分享目录」：链接本身永久不变，以后每次发版
   只把新安装包拖进这个文件夹，代码不用再改。弹窗文案统一叫「网盘」，
   不写具体平台名，这样以后换渠道也不用改代码。 */
const PAN_QUARK_URL = 'https://pan.quark.cn/s/6c6e65f3ee4c';
const PAN_BAIDU_URL = 'https://pan.baidu.com/s/1crtOz-RxF6YyKLn9uxykWQ?pwd=lizi'; // 备用；「网盘备用」目前打开夸克

/* 和 package.json 的 build.publish 保持一致；换仓库时两处一起改。 */
const GITHUB_OWNER = 'woshi32s';
const GITHUB_REPO = 'liziair';
const RELEASES_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;

let win = null;
let serverPort = 0;

/* 开发者版启动参数 --edition=dev|release。只影响页面 URL 的 ?edition=，
   app.js 会把它当成形态版本写进 localStorage（dev = 形态长廊列全部）。 */
function editionFromArgv(argv) {
  if (IS_PACKAGED && !IS_LITE) return 'release';
  const hit = (argv || []).find((a) => typeof a === 'string' && a.startsWith('--edition='));
  const v = hit ? hit.slice('--edition='.length) : '';
  return (v === 'dev' || v === 'release') ? v : '';
}
/* 正式候选版独立隔离开关：默认关闭；仅显式传 --rc 或 LIZI_RC=1 且非 dev 时启用（支持普通版与 Lite 轻量版）。
   候选版与 Lite 强制以普通用户权限（edition=release）运行，绝不加载本地开发者 F7 调试工具。 */
function rcFromArgv(argv) {
  if (editionFromArgv(argv) === 'dev') return false;
  return (argv || []).includes('--rc') || process.env.LIZI_RC === '1';
}
function pageUrl(port, edition, previewUpd, rc) {
  const qs = [];
  if (previewUpd) qs.push(`upd=${encodeURIComponent(previewUpd)}`);
  if (edition) qs.push(`edition=${edition}`);
  if (rc && edition !== 'dev') qs.push('rc=1');
  return `http://127.0.0.1:${port}/${qs.length ? `?${qs.join('&')}` : ''}`;
}
let tray = null;
let serverChild = null;
let quitting = false;

/* 自动更新状态：同一时间只弹一个窗，下载中也只认一次。
   checkingUpdates 复用同一次网络检查：启动 6 秒后的自动检查与设置页
   手动「检查更新」撞在一起时，electron-updater 会拒绝第二次检查。 */
let updater = null;
let updateDialogOpen = false;
let downloading = false;
let checkingUpdates = null;

const MAIN_LOGS = [];
const MAIN_LOGS_MAX = 200;
function redactMainLog(str) {
  let s = String(str == null ? '' : str);
  s = s.replace(
    /(\b(?:MUSIC_U|__csrf|qm_keyst|p_skey|skey|SESSDATA|token|access_token|refresh_token|authorization|cookie|set-cookie|password|passwd|pwd|secret|dfid)\s*[=:]\s*)([^;\s&,"'\n\r]+)/gi,
    '$1***'
  );
  s = s.replace(/([?&](?:cookie|token|t|key|keyst|sig|sign|auth|secret|pwd|password)=)([^&#\s]+)/gi, '$1***');
  s = s.replace(/([A-Za-z]:\\Users\\)([^\\/\s]+)/g, '$1<user>');
  s = s.replace(/(\/Users\/|\/home\/)([^\\/\s]+)/g, '$1<user>');
  return s;
}
function pushMainLog(args) {
  try {
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const ts = `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
    const body = args.map((v) => {
      if (v instanceof Error) return v.stack || `${v.name}: ${v.message}`;
      if (typeof v === 'object' && v !== null) {
        try { return JSON.stringify(v); } catch { return String(v); }
      }
      return String(v);
    }).join(' ');
    const line = `[${ts}] ${redactMainLog(body).replace(/\r\n?/g, ' ').slice(0, 500)}`;
    MAIN_LOGS.push(line);
    if (MAIN_LOGS.length > MAIN_LOGS_MAX) MAIN_LOGS.splice(0, MAIN_LOGS.length - MAIN_LOGS_MAX);
  } catch { /* ignore */ }
}
const log = (...a) => {
  pushMainLog(a);
  console.log('[desktop]', ...a);
};

/* ---------------------------------------------------------------- 服务 ---- */

function readPortFile() {
  try {
    const v = fs.readFileSync(PORT_FILE, 'utf8').trim();
    return /^\d+$/.test(v) ? Number(v) : null;
  } catch { return null; }
}

/** GET / 带 2 秒超时：活着才算"已有服务" */
function ping(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/', timeout: 2000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

/** 用 Electron 自带的 Node 跑 server.mjs（ELECTRON_RUN_AS_NODE=1），
 *  不需要额外打包一个 node.exe。 */
function startServer() {
  const child = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
    cwd: ROOT,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      LIZI_USER_DATA: app.getPath('userData'),
      ...(IS_LITE ? { LIZI_LITE: '1' } : {}),
      ...(IS_PACKAGED ? {} : { LIZI_DEV_NO_HOT: '1' }),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => log('[server]', String(d).trim()));
  child.stderr.on('data', (d) => log('[server!]', String(d).trim()));
  child.on('exit', (code) => { log('[server] 退出', code); serverChild = null; });
  serverChild = child;
  return child;
}

async function ensureServer() {
  /* ① .port 指向的服务还活着 → 复用（不抢端口、不搅动 .port） */
  const existing = readPortFile();
  if (existing && await ping(existing)) {
    log('复用已在运行的服务，端口', existing);
    return existing;
  }
  /* ② 起自己的 */
  startServer();
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const p = readPortFile();
    if (p && await ping(p)) { log('服务已就绪，端口', p); return p; }
  }
  throw new Error('服务 20 秒内没就绪');
}

/* ---------------------------------------------------------------- 窗口 ---- */

/* 正常态尺寸：还原时以它为准。
   Windows 自己会记「最大化前的尺寸」，但透明无边框窗口在个别路径下会丢；
   而且 win.unmaximize() 不保证每次都精确回到原位。窗口每次处于正常态
   （显示 / 移动 / 拖边）就记一份，还原时用来核对和兜底。 */
let normalBounds = null;
/* 最大化 / 还原过程中 Windows 会连发几次 resize，中间态的尺寸不能当正常态记。
   进入切换后先静默一段时间，等窗口落定再恢复记录。 */
let boundsSettlingUntil = 0;

/** 窗口是不是铺满了当前显示器的工作区。
    系统级最大化时 Electron 的 isMaximized() 可能不认，几何上却能看出来。 */
function coversWorkArea() {
  if (!win || win.isDestroyed()) return false;
  const b = win.getBounds();
  const wa = screen.getDisplayMatching(b).workArea;
  return b.x <= wa.x + 2 && b.y <= wa.y + 2
    && b.width >= wa.width - 16 && b.height >= wa.height - 16;
}

function rememberNormalBounds() {
  if (!win || win.isDestroyed()) return;
  if (Date.now() < boundsSettlingUntil) return;   // 切换动画中间态
  if (win.isMaximized() || win.isFullScreen() || win.isMinimized()) return;
  if (coversWorkArea()) return;              // 最大化途中 / 系统级最大化，不能当正常态
  const b = win.getBounds();
  if (b.width < 200 || b.height < 150) return;
  normalBounds = b;
}

/* 右上角放大键默认走真全屏（隐藏任务栏），可在设置 → 外观切换回窗口最大化 */
let maxBtnMode = 'fullscreen';
let wantFullScreen = false;

function defaultNormalBounds() {
  const wa = screen.getPrimaryDisplay().workArea;
  const width = Math.min(1320, Math.max(960, wa.width - 80));
  const height = Math.min(860, Math.max(640, wa.height - 80));
  return {
    x: Math.round(wa.x + (wa.width - width) / 2),
    y: Math.round(wa.y + (wa.height - height) / 2),
    width,
    height,
  };
}

function coversFullScreen() {
  if (!win || win.isDestroyed()) return false;
  const b = win.getBounds();
  const sb = screen.getDisplayMatching(b).bounds;
  return b.x <= sb.x + 2 && b.y <= sb.y + 2
    && b.width >= sb.width - 4 && b.height >= sb.height - 4;
}

/** 真实的真全屏状态：Electron 标记 + 几何兜底（Windows 无边框透明窗偶发 isFullScreen 不同步） */
function isFullScreenNow() {
  if (!win || win.isDestroyed()) return false;
  return win.isFullScreen() || (wantFullScreen && coversFullScreen());
}

/** 真实的最大化状态：Electron 的标记 + 工作区几何兜底。图标状态跟它走。 */
function isMaximizedNow() {
  return !!win && !win.isDestroyed() && (win.isMaximized() || coversWorkArea());
}

/** 切换真全屏（隐藏任务栏，沉浸全屏）；
    Windows 下 transparent:true + frame:false 退出真全屏常卡在满屏或退回最大化态，
    因此退出时同步退出 fullscreen + unmaximize + 强制 setBounds 回 normalBounds。 */
function toggleFullscreen() {
  if (!win || win.isDestroyed()) return;
  if (isFullScreenNow()) {
    wantFullScreen = false;
    boundsSettlingUntil = Date.now() + 1000;
    const target = (normalBounds && normalBounds.width >= 960 && normalBounds.height >= 640)
      ? { ...normalBounds }
      : defaultNormalBounds();
    try { if (win.isFullScreen()) win.setFullScreen(false); } catch {}
    try { if (win.isMaximized()) win.unmaximize(); } catch {}
    const restore = () => {
      if (!win || win.isDestroyed() || wantFullScreen) return;
      try { if (win.isFullScreen()) win.setFullScreen(false); } catch {}
      try { if (win.isMaximized()) win.unmaximize(); } catch {}
      try { win.setBounds(target); } catch {}
      pushWinState();
    };
    setTimeout(restore, 40);
    setTimeout(restore, 220);
    pushWinState();
  } else {
    rememberNormalBounds();
    if (!normalBounds) {
      const b = win.getBounds();
      if (b.width >= 960 && b.height >= 640 && !coversWorkArea()) normalBounds = { ...b };
      else normalBounds = defaultNormalBounds();
    }
    wantFullScreen = true;
    boundsSettlingUntil = Date.now() + 1000;
    /* 若当前是最大化态先取消最大化，避免退出真全屏时被 Windows 弹回最大化 */
    try { if (win.isMaximized()) win.unmaximize(); } catch {}
    try { win.setFullScreen(true); } catch {}
    setTimeout(() => {
      if (!win || win.isDestroyed() || !wantFullScreen) return;
      if (!win.isFullScreen() && !coversFullScreen()) {
        const sb = screen.getDisplayMatching(win.getBounds()).bounds;
        try { win.setBounds(sb); } catch {}
      }
      pushWinState();
    }, 120);
    pushWinState();
  }
}

/** 点一下放大键 = 最大化到工作区；再点 = 精确回到记下的正常尺寸和位置 */
function toggleMaximize() {
  if (!win || win.isDestroyed()) return;
  if (isFullScreenNow()) { toggleFullscreen(); return; }
  if (isMaximizedNow()) {
    boundsSettlingUntil = Date.now() + 900;
    const target = normalBounds || defaultNormalBounds();
    win.unmaximize();
    /* unmaximize 之后核对一次：没回到正常尺寸就自己摆回去。
       个别情况下（窗口被系统按最大化处理）Electron 的 unmaximize 会空转。 */
    setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      if (target && !win.isMaximized() && coversWorkArea()) win.setBounds(target);
      pushWinState();
    }, 180);
  } else {
    rememberNormalBounds();
    boundsSettlingUntil = Date.now() + 900;
    win.maximize();
  }
}

/** 双击顶栏 / 顶部拖动带：跟随设置（默认真全屏，切到窗口最大化后走最大化） */
function hookCaptionDoubleClick() {
  if (process.platform !== 'win32' || typeof win.hookWindowMessage !== 'function') return;
  win.hookWindowMessage(0x0112 /* WM_SYSCOMMAND */, (wParam) => {
    let cmd = 0;
    try {
      cmd = Buffer.isBuffer(wParam) ? wParam.readUInt32LE(0) : Number(wParam) >>> 0;
    } catch { return; }
    if ((cmd & 0xfff0) !== 0xf030 /* SC_MAXIMIZE */) return;
    if (maxBtnMode === 'fullscreen') {
      setTimeout(() => toggleFullscreen(), 0);
      return;
    }
    const before = isMaximizedNow();
    /* 等默认处理走完再核对：系统若已经自己翻了状态，就不要再翻一次 */
    setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      if (isMaximizedNow() !== before) { pushWinState(); return; }
      toggleMaximize();
    }, 0);
  });
}

function createWindow(port) {
  win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: APP_NAME,
    /* 无边框 + 透明：Win10 没有原生大圆角，只能靠页面 body 自己裁。
       hasShadow 必须关掉 —— Windows 会给透明窗口画一圈白边/阴影，圆角外就是它。 */
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    roundedCorners: false,
    icon: path.join(__dirname, '..', 'build', 'icon.ico'),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      additionalArguments: s6Enabled ? ['--lizi-lyric-s6'] : [],
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  /* 预览更新提示条：LIZI_UPDATE_PREVIEW=1.0.1 启动时给页面带上 ?upd=，
     只为在桌面壳里看样式（app.js 里按 preview 分支直接亮出来）。
     不带这个环境变量时 URL 和原来完全一样。 */
  const previewUpd = String(process.env.LIZI_UPDATE_PREVIEW || '').trim();
  /* 不带 --edition 时按发行版加载（显式带 ?edition=release，
     避免开发者版写进 localStorage 后，普通启动也继续列全部形态）。 */
  // 本地开发工具在打包清单之外，发行版、候选版及 Lite 均不加载、不注册快捷键。
  const launchEdition = editionFromArgv(process.argv);
  const launchRc = rcFromArgv(process.argv);
  if (!IS_PACKAGED && !IS_LITE && launchEdition === 'dev') {
    const devTools = path.join(ROOT, 'tools', 'dev-track-export.cjs');
    if (fs.existsSync(devTools)) require(devTools)(win, port);
  }
  win.loadURL(pageUrl(port, launchEdition || 'release', previewUpd, launchRc));

  win.once('ready-to-show', () => {
    win.show();
    rememberNormalBounds();
    updateThumbar(smtcPlaying);
  });

  /* 点歌、登录这类新窗口一律走系统浏览器（server 的登录流程在浏览器里更顺） */
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://127.0.0.1:')) return { action: 'allow' };
    shell.openExternal(url);
    return { action: 'deny' };
  });

  /* 关窗口 = 藏到托盘（音乐软件的惯例）；真退出在托盘菜单里 */
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      win.hide();
    }
  });

  /* 窗口状态一变就推给页面：最大化 / 还原 / 进全屏 / 退全屏 / 缩放 / 显隐。
     resize 一定要接 —— 拖边改尺寸、最大化动画结束时都只有 resize。 */
  for (const evName of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'resize', 'show', 'hide']) {
    win.on(evName, pushWinState);
  }
  /* 最大化 / 还原 / 全屏切换期间先别记尺寸（Windows 会连发中间态 resize） */
  win.on('maximize', () => { boundsSettlingUntil = Date.now() + 900; });
  win.on('unmaximize', () => { boundsSettlingUntil = Date.now() + 900; });
  win.on('enter-full-screen', () => { wantFullScreen = true; boundsSettlingUntil = Date.now() + 900; });
  win.on('leave-full-screen', () => { wantFullScreen = false; boundsSettlingUntil = Date.now() + 900; });
  /* 正常态的尺寸随时记：移动 / 拖边 / 从托盘显示回来都要更新 */
  win.on('move', rememberNormalBounds);
  win.on('resize', rememberNormalBounds);
  win.on('show', () => {
    rememberNormalBounds();
    updateThumbar(smtcPlaying);
    if (miniPlayer) miniPlayer.onMainShown();
  });
  win.on('restore', () => {
    if (miniPlayer) miniPlayer.onMainShown();
  });
  win.on('minimize', () => {
    if (miniPlayer) miniPlayer.onMainHidden();
  });
  win.on('hide', () => {
    if (miniPlayer) miniPlayer.onMainHidden();
  });

  /* 双击顶栏 / 拖动带（非客户区）：接住系统发的 SC_MAXIMIZE */
  hookCaptionDoubleClick();

  win.webContents.on('did-finish-load', () => log('页面加载完成'));
  /* 页面一加载好先给一次真实状态（页面启动时也会自己读一次 isMaximized） */
  win.webContents.on('did-finish-load', pushWinState);
  /* 首次页面加载完成后延迟 1.2s 按用户偏好自动开启桌面动态壁纸 */
  win.webContents.once('did-finish-load', () => {
    setTimeout(() => {
      if (!quitting && wallpaper) wallpaper.maybeAutoStart();
    }, 1200);
  });
}

/* ---------------------------------------------------------------- 托盘 ---- */

function rebuildTrayMenu() {
  if (!tray) return;
  const dlyricsItems = DLYRICS_ENABLED ? [
    { type: 'separator' },
    {
      label: '桌面透明形态字幕',
      type: 'checkbox',
      checked: lyricOpen,
      click: (item) => setDesktopLyricsOpen(item.checked),
    },
    {
      label: '锁定鼠标穿透（Alt+Shift+L）',
      type: 'checkbox',
      checked: lyricLocked,
      enabled: lyricOpen,
      click: (item) => setDesktopLyricsLocked(item.checked),
    },
    {
      label: '铺满整个屏幕',
      type: 'checkbox',
      checked: lyricFullscreen,
      enabled: lyricOpen,
      click: (item) => setDesktopLyricsFullscreen(item.checked),
    },
  ] : [];
  const wpState = (process.platform === 'win32' && wallpaper) ? wallpaper.getState() : null;
  const wpDisplays = (wpState && wallpaper) ? wallpaper.getDisplays() : [];
  const wallpaperItems = wpState ? [
    { type: 'separator' },
    {
      label: '设为电脑动态壁纸',
      type: 'checkbox',
      checked: !!wpState.open,
      click: (item) => {
        wallpaper.setOpen(item.checked).catch((err) => log('[wallpaper] 切换失败', err && err.message ? err.message : err));
      },
    },
    {
      label: '壁纸显示器',
      enabled: !!wpState.open,
      submenu: wpDisplays.length
        ? wpDisplays.map((d) => ({
          label: d.label,
          type: 'radio',
          checked: wpState.displayId === d.id,
          click: () => {
            wallpaper.setDisplay(d.id).catch((err) => log('[wallpaper] 切换显示器失败', err && err.message ? err.message : err));
          },
        }))
        : [{ label: '主显示器', enabled: false }],
    },
    {
      label: '暂停壁纸动画',
      type: 'checkbox',
      checked: !!wpState.paused,
      enabled: !!wpState.open,
      click: (item) => wallpaper.setPaused(item.checked),
    },
  ] : [];
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示主窗口', click: () => { if (win) { win.show(); win.focus(); } } },
    { type: 'separator' },
    { label: '播放 / 暂停', click: () => sendToPage('media:toggle') },
    { label: '下一首', click: () => sendToPage('media:next') },
    { label: '上一首', click: () => sendToPage('media:prev') },
    {
      label: '桌面迷你播放窗',
      type: 'checkbox',
      checked: !!(miniPlayer && miniPlayer.isOpen()),
      click: () => { if (miniPlayer) miniPlayer.toggle(); },
    },
    {
      label: '最小化时自动弹出迷你窗',
      type: 'checkbox',
      checked: !!(miniPlayer && miniPlayer.getState && miniPlayer.getState().autoOnMinimize),
      click: (item) => { if (miniPlayer && miniPlayer.setAutoOnMinimize) miniPlayer.setAutoOnMinimize(!!item.checked); },
    },
    ...dlyricsItems,
    ...wallpaperItems,
    { type: 'separator' },
    {
      label: '开机自启',
      type: 'checkbox',
      checked: app.getLoginItemSettings().openAtLogin,
      click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked }),
    },
    { type: 'separator' },
    {
      label: '退出（结束后台服务）',
      click: () => { quitting = true; app.quit(); },
    },
  ]));
}

function createTray() {
  const iconPath = path.join(__dirname, '..', 'build', 'icon.png');
  const img = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
  tray = new Tray(img);
  tray.setToolTip(APP_NAME);
  rebuildTrayMenu();
  tray.on('double-click', () => { if (win) { win.show(); win.focus(); } });
}

function sendToPage(channel) {
  if (win) win.webContents.send(channel);
}

/* ---- 自绘窗口控制：最小化 / 真全屏(最大化) / 关闭(到托盘) ---- */
const { ipcMain } = require('electron');
if (s6Enabled) require('./auto-lyrics.cjs').install({
  app, ipcMain, dir:s6Dir, windowOf:()=>win, originOf:()=>'http://127.0.0.1:'+serverPort
});
require('./phone-remote.cjs')({app, ipcMain, windowOf:()=>win, originOf:()=>'http://127.0.0.1:'+serverPort});
ipcMain.on('win:minimize', () => win && win.minimize());
ipcMain.on('win:maximize', toggleMaximize);
ipcMain.on('win:fullscreen', toggleFullscreen);
ipcMain.on('win:setMaxMode', (_e, m) => {
  maxBtnMode = m === 'maximize' ? 'maximize' : 'fullscreen';
});
ipcMain.on('win:close', () => win && win.hide());        // 关 = 到托盘
ipcMain.on('win:isMaximized', (e) => { e.returnValue = isMaximizedNow(); });
ipcMain.on('win:isFullScreen', (e) => { e.returnValue = isFullScreenNow(); });

/* ---- 窗口状态（新增）：页面点完三键不能靠猜，真实状态只有主进程知道 ---- */

/** 一次性读全：最大化 / 最小化 / 全屏 / 可见 */
function winState() {
  return {
    maximized: isMaximizedNow(),
    minimized: !!win && win.isMinimized(),
    fullscreen: isFullScreenNow(),
    visible: !!win && win.isVisible(),
  };
}

/** 主进程主动推给页面（事件形状固定为这三项，别往里面塞别的） */
function pushWinState() {
  if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) return;
  const s = winState();
  win.webContents.send('win:state', { maximized: s.maximized, fullscreen: s.fullscreen, visible: s.visible });
}

/* getState()：一次拿全部（测试/页面兜底用；异步，不卡渲染进程） */
ipcMain.handle('win:getState', () => winState());

/* ------------------------------------------------ 桌面透明形态字幕窗 ---- */
/* 2026-11-25 暂缓上线：先隐藏入口，不占托盘菜单和全局快捷键；后续需要时改 true 即可恢复 */
const DLYRICS_ENABLED = false;
let lyricWin = null;
let lyricOpen = false;
let lyricLocked = false;
let lyricFullscreen = false;
let lyricNormalBounds = null;
let lastLyricConfig = null;
let lastStageInit = null;
let lyricSaveTimer = 0;

function lyricStateFile() {
  return path.join(app.getPath('userData'), 'desktop-lyrics.json');
}

function defaultLyricBounds() {
  const wa = screen.getPrimaryDisplay().workArea;
  const width = Math.min(960, Math.max(520, Math.round(wa.width * 0.62)));
  const height = Math.min(460, Math.max(240, Math.round(wa.height * 0.42)));
  return {
    x: Math.round(wa.x + (wa.width - width) / 2),
    y: Math.round(wa.y + wa.height - height - 28),
    width,
    height,
  };
}

function fullDisplayBounds() {
  try {
    const ref = (lyricWin && !lyricWin.isDestroyed())
      ? lyricWin.getBounds()
      : (lyricNormalBounds || defaultLyricBounds());
    return screen.getDisplayMatching(ref).bounds;
  } catch {
    return screen.getPrimaryDisplay().bounds;
  }
}

function loadLyricPref() {
  try {
    const raw = fs.readFileSync(lyricStateFile(), 'utf8');
    const obj = JSON.parse(raw);
    if (obj && typeof obj === 'object') {
      if (typeof obj.locked === 'boolean') lyricLocked = obj.locked;
      if (typeof obj.fullscreen === 'boolean') lyricFullscreen = obj.fullscreen;
      const b = obj.bounds;
      if (b && Number.isFinite(b.x) && Number.isFinite(b.y) && b.width >= 380 && b.height >= 160) {
        const wa = screen.getDisplayMatching(b).workArea;
        const width = Math.min(wa.width, Math.max(420, Math.round(b.width)));
        const height = Math.min(wa.height, Math.max(160, Math.round(b.height)));
        const x = Math.min(wa.x + wa.width - 80, Math.max(wa.x - width + 80, Math.round(b.x)));
        const y = Math.min(wa.y + wa.height - 40, Math.max(wa.y, Math.round(b.y)));
        lyricNormalBounds = { x, y, width, height };
        return lyricNormalBounds;
      }
    }
  } catch { /* 首次使用或坏文件，走默认居中位置 */ }
  lyricNormalBounds = defaultLyricBounds();
  return lyricNormalBounds;
}

function saveLyricPrefSoon() {
  clearTimeout(lyricSaveTimer);
  lyricSaveTimer = setTimeout(() => {
    try {
      if (lyricWin && !lyricWin.isDestroyed() && !lyricFullscreen) {
        const b = lyricWin.getBounds();
        if (b.width >= 380 && b.height >= 160) lyricNormalBounds = b;
      }
      const prev = (() => {
        try { return JSON.parse(fs.readFileSync(lyricStateFile(), 'utf8')); } catch { return {}; }
      })();
      fs.writeFileSync(lyricStateFile(), JSON.stringify({
        bounds: lyricNormalBounds || prev.bounds || defaultLyricBounds(),
        locked: lyricLocked,
        fullscreen: lyricFullscreen,
      }), 'utf8');
    } catch { /* ignore */ }
  }, 240);
}

function pushDesktopLyricState() {
  const st = { open: lyricOpen, locked: lyricLocked, fullscreen: lyricFullscreen };
  if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
    win.webContents.send('dlyrics:state', st);
  }
  if (lyricWin && !lyricWin.isDestroyed() && lyricWin.webContents && !lyricWin.webContents.isDestroyed()) {
    lyricWin.webContents.send('dlyrics:state', st);
  }
}

function applyDesktopLyricLock() {
  if (!lyricWin || lyricWin.isDestroyed()) return;
  try {
    lyricWin.setIgnoreMouseEvents(lyricLocked, lyricLocked ? { forward: true } : undefined);
    lyricWin.setResizable(!lyricLocked && !lyricFullscreen);
    if (typeof lyricWin.setFocusable === 'function') lyricWin.setFocusable(!lyricLocked);
    lyricWin.setAlwaysOnTop(true, 'screen-saver');
  } catch (e) {
    log('[dlyrics] 更新穿透态失败', e && e.message ? e.message : e);
  }
}

function setDesktopLyricsFullscreen(on) {
  const want = !!on;
  if (lyricWin && !lyricWin.isDestroyed() && !lyricFullscreen && want) {
    const b = lyricWin.getBounds();
    if (b.width >= 380 && b.height >= 160) lyricNormalBounds = b;
  }
  lyricFullscreen = want;
  if (lyricWin && !lyricWin.isDestroyed()) {
    try {
      const target = lyricFullscreen
        ? fullDisplayBounds()
        : (lyricNormalBounds || defaultLyricBounds());
      lyricWin.setBounds(target);
      applyDesktopLyricLock();
    } catch (e) {
      log('[dlyrics] 切换铺满失败', e && e.message ? e.message : e);
    }
  }
  saveLyricPrefSoon();
  pushDesktopLyricState();
  rebuildTrayMenu();
  return { open: lyricOpen, locked: lyricLocked, fullscreen: lyricFullscreen };
}

function setDesktopLyricsOpen(on) {
  if (!DLYRICS_ENABLED) return { open: false, locked: false, fullscreen: false };
  const want = !!on;
  if (want) {
    if (lyricWin && !lyricWin.isDestroyed()) {
      lyricOpen = true;
      lyricWin.showInactive();
      applyDesktopLyricLock();
      pushDesktopLyricState();
      rebuildTrayMenu();
      return { open: lyricOpen, locked: lyricLocked, fullscreen: lyricFullscreen };
    }
    if (!serverPort) return { open: false, locked: lyricLocked, fullscreen: lyricFullscreen };
    const normal = loadLyricPref();
    const b = lyricFullscreen ? fullDisplayBounds() : normal;
    lyricWin = new BrowserWindow({
      x: b.x,
      y: b.y,
      width: b.width,
      height: b.height,
      minWidth: 420,
      minHeight: 160,
      title: 'LIZI 桌面形态字幕',
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      roundedCorners: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      focusable: !lyricLocked,
      resizable: !lyricLocked && !lyricFullscreen,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        preload: path.join(__dirname, 'preload.js'),
      },
    });
    lyricOpen = true;
    try { lyricWin.setAlwaysOnTop(true, 'screen-saver'); } catch {}
    try { lyricWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch {}
    const showLyricWin = () => {
      if (!lyricWin || lyricWin.isDestroyed()) return;
      applyDesktopLyricLock();
      if (!lyricWin.isVisible()) lyricWin.showInactive();
    };
    lyricWin.loadURL(`http://127.0.0.1:${serverPort}/desktop-lyrics.html`);
    lyricWin.once('ready-to-show', showLyricWin);
    lyricWin.webContents.on('did-finish-load', () => {
      if (!lyricWin || lyricWin.isDestroyed()) return;
      showLyricWin();
      lyricWin.webContents.send('dlyrics:state', { open: lyricOpen, locked: lyricLocked, fullscreen: lyricFullscreen });
      if (lastLyricConfig) {
        lyricWin.webContents.send('dlyrics:config', { ...lastLyricConfig, locked: lyricLocked, fullscreen: lyricFullscreen });
      }
      if (lastStageInit) {
        lyricWin.webContents.send('dlyrics:stageMsg', lastStageInit);
      }
    });
    lyricWin.on('move', saveLyricPrefSoon);
    lyricWin.on('resize', saveLyricPrefSoon);
    lyricWin.on('closed', () => {
      lyricWin = null;
      lyricOpen = false;
      pushDesktopLyricState();
      rebuildTrayMenu();
    });
  } else {
    lyricOpen = false;
    if (lyricWin && !lyricWin.isDestroyed()) {
      try { lyricWin.close(); } catch {}
      lyricWin = null;
    }
  }
  pushDesktopLyricState();
  rebuildTrayMenu();
  return { open: lyricOpen, locked: lyricLocked, fullscreen: lyricFullscreen };
}

function setDesktopLyricsLocked(locked) {
  lyricLocked = !!locked;
  applyDesktopLyricLock();
  saveLyricPrefSoon();
  pushDesktopLyricState();
  rebuildTrayMenu();
  return { open: lyricOpen, locked: lyricLocked, fullscreen: lyricFullscreen };
}

ipcMain.handle('dlyrics:getState', () => ({ open: lyricOpen, locked: lyricLocked, fullscreen: lyricFullscreen }));
ipcMain.handle('dlyrics:setOpen', (_e, on) => setDesktopLyricsOpen(!!on));
ipcMain.handle('dlyrics:setLocked', (_e, locked) => setDesktopLyricsLocked(!!locked));
ipcMain.handle('dlyrics:setFullscreen', (_e, on) => setDesktopLyricsFullscreen(!!on));
ipcMain.handle('dlyrics:resetPos', () => {
  lyricFullscreen = false;
  const b = defaultLyricBounds();
  lyricNormalBounds = b;
  if (lyricWin && !lyricWin.isDestroyed()) {
    lyricWin.setBounds(b);
    applyDesktopLyricLock();
    saveLyricPrefSoon();
  }
  pushDesktopLyricState();
  rebuildTrayMenu();
  return b;
});
ipcMain.on('dlyrics:config', (_e, cfg) => {
  if (!cfg || typeof cfg !== 'object') return;
  lastLyricConfig = cfg;
  if (lyricWin && !lyricWin.isDestroyed() && lyricWin.webContents && !lyricWin.webContents.isDestroyed()) {
    lyricWin.webContents.send('dlyrics:config', { ...cfg, locked: lyricLocked, fullscreen: lyricFullscreen });
  }
});
ipcMain.on('dlyrics:stageMsg', (_e, msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'init') lastStageInit = msg;
  if (lyricWin && !lyricWin.isDestroyed() && lyricWin.webContents && !lyricWin.webContents.isDestroyed()) {
    lyricWin.webContents.send('dlyrics:stageMsg', msg);
  }
});
ipcMain.on('dlyrics:action', (_e, cmd) => {
  if (cmd === 'toggle') sendToPage('media:toggle');
  else if (cmd === 'next') sendToPage('media:next');
  else if (cmd === 'prev') sendToPage('media:prev');
  else if (cmd === 'lock') setDesktopLyricsLocked(true);
  else if (cmd === 'unlock') setDesktopLyricsLocked(false);
  else if (cmd === 'fullscreen') setDesktopLyricsFullscreen(!lyricFullscreen);
  else if (cmd === 'close') setDesktopLyricsOpen(false);
  else if (typeof cmd === 'string' && cmd.startsWith('stage:')) {
    if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.send('dlyrics:action', cmd);
    }
  }
});

/* ------------------------------------------------------------ 媒体键 & SMTC ---- */

const MEDIA_SHORTCUTS = [
  ['MediaPlayPause', 'media:toggle'],
  ['MediaNextTrack', 'media:next'],
  ['MediaPreviousTrack', 'media:prev'],
  ['MediaStop', 'media:stop'],
];

function registerFallbackMediaKeys() {
  for (const [key, ch] of MEDIA_SHORTCUTS) {
    try {
      if (globalShortcut.isRegistered(key)) continue;
      const ok = globalShortcut.register(key, () => sendToPage(ch));
      if (!ok) log('媒体键被占用：', key);
    } catch { /* ignore */ }
  }
}

function unregisterFallbackMediaKeys() {
  for (const [key] of MEDIA_SHORTCUTS) {
    try {
      if (globalShortcut.isRegistered(key)) globalShortcut.unregister(key);
    } catch { /* ignore */ }
  }
}

function bindMediaKeys() {
  /* Windows 上开启 SMTC 时，硬件多媒体键交给 Windows 原生 SMTC -> MediaSession 路由，
     避免 globalShortcut 抢键导致双触发或覆盖系统其它媒体的焦点切换；关闭 SMTC 或非 Windows 时回退全局快捷键。 */
  if (process.platform === 'win32' && smtcEnabled) {
    unregisterFallbackMediaKeys();
    log('SMTC 已启用：硬件多媒体键由 Windows 系统媒体传输控制原生接管');
  } else {
    registerFallbackMediaKeys();
  }
  /* 桌面歌词一键锁定 / 解锁鼠标穿透（功能启用时才注册全局快捷键） */
  if (DLYRICS_ENABLED) {
    try {
      const ok = globalShortcut.register('Alt+Shift+L', () => {
        if (lyricOpen) setDesktopLyricsLocked(!lyricLocked);
      });
      if (!ok) log('快捷键 Alt+Shift+L 被占用');
    } catch { /* ignore */ }
  }
}

/* ---- Windows 任务栏缩略图工具栏（Thumbar：上一首 / 播放暂停 / 下一首） ----
   零外部依赖：纯 JS 生成 24x24 抗锯齿 PNG（白图标 + 极轻暗边，深/浅色任务栏都清晰）。 */
const thumbarIconCache = new Map();

function pngCrc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 4, 'ascii');
  const body = Buffer.concat([head.subarray(4), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(pngCrc32(body), 0);
  return Buffer.concat([head, data, crc]);
}

function encodeRgbaPng(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', zlib.deflateSync(raw)),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function buildThumbarIcon(kind) {
  if (thumbarIconCache.has(kind)) return thumbarIconCache.get(kind);
  const S = 24;
  const mask = new Float32Array(S * S);

  const inShape = (kindName, x, y) => {
    if (kindName === 'play') {
      if (x < 7.0 || x > 18.6 || y < 5.2 || y > 18.8) return false;
      const t = (x - 7.0) / 11.6;
      const half = 6.8 * (1 - t);
      return Math.abs(y - 12.0) <= half;
    }
    if (kindName === 'pause') {
      const inY = y >= 5.5 && y <= 18.5;
      return inY && ((x >= 6.5 && x <= 10.2) || (x >= 13.8 && x <= 17.5));
    }
    if (kindName === 'prev') {
      if (y < 5.8 || y > 18.2) return false;
      if (x >= 5.5 && x <= 8.2) return true;
      if (x >= 8.8 && x <= 18.5) {
        const t = (x - 8.8) / 9.7;
        const half = 6.2 * t;
        return Math.abs(y - 12.0) <= half;
      }
      return false;
    }
    if (kindName === 'next') {
      if (y < 5.8 || y > 18.2) return false;
      if (x >= 15.8 && x <= 18.5) return true;
      if (x >= 5.5 && x <= 15.2) {
        const t = (x - 5.5) / 9.7;
        const half = 6.2 * (1 - t);
        return Math.abs(y - 12.0) <= half;
      }
      return false;
    }
    return false;
  };

  /* 4x4 超采样抗锯齿 */
  for (let py = 0; py < S; py++) {
    for (let px = 0; px < S; px++) {
      let hits = 0;
      for (let sy = 0; sy < 4; sy++) {
        for (let sx = 0; sx < 4; sx++) {
          if (inShape(kind, px + (sx + 0.5) / 4, py + (sy + 0.5) / 4)) hits++;
        }
      }
      mask[py * S + px] = hits / 16;
    }
  }

  /* 1px 轻暗边（确保 Windows 浅色/深色任务栏均清晰辨认） */
  const rgba = Buffer.alloc(S * S * 4);
  for (let py = 0; py < S; py++) {
    for (let px = 0; px < S; px++) {
      const fg = mask[py * S + px];
      let halo = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = py + dy;
        if (ny < 0 || ny >= S) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = px + dx;
          if (nx < 0 || nx >= S) continue;
          const v = mask[ny * S + nx];
          if (v > halo) halo = v;
        }
      }
      const bgA = halo * (1 - fg) * 0.42;
      const outA = fg + bgA;
      const idx = (py * S + px) * 4;
      if (outA > 0.001) {
        const lum = Math.round((fg / outA) * 255);
        rgba[idx] = lum;
        rgba[idx + 1] = lum;
        rgba[idx + 2] = lum;
        rgba[idx + 3] = Math.min(255, Math.round(outA * 255));
      }
    }
  }

  const img = nativeImage.createFromBuffer(encodeRgbaPng(S, S, rgba));
  thumbarIconCache.set(kind, img);
  return img;
}

function updateThumbar(playing) {
  if (process.platform !== 'win32' || !win || win.isDestroyed()) return;
  try {
    if (!smtcEnabled) {
      win.setThumbarButtons([]);
      return;
    }
    win.setThumbarButtons([
      {
        tooltip: '上一首',
        icon: buildThumbarIcon('prev'),
        click: () => sendToPage('media:prev'),
      },
      {
        tooltip: playing ? '暂停' : '播放',
        icon: buildThumbarIcon(playing ? 'pause' : 'play'),
        click: () => sendToPage('media:toggle'),
      },
      {
        tooltip: '下一首',
        icon: buildThumbarIcon('next'),
        click: () => sendToPage('media:next'),
      },
    ]);
  } catch (err) {
    log('[smtc] 更新任务栏缩略图按钮失败：', err && err.message ? err.message : err);
  }
}

function syncTrayTooltip() {
  if (!tray || downloadingUpdate) return;
  try {
    const tip = (smtcEnabled && smtcTrackTip) ? `${APP_NAME} · ${smtcTrackTip}` : APP_NAME;
    tray.setToolTip(tip.slice(0, 120));
  } catch { /* ignore */ }
}

function saveSmtcEnabled(on) {
  try {
    fs.writeFileSync(smtcConfigFile(), JSON.stringify({ enabled: !!on }), 'utf8');
  } catch (err) {
    log('[smtc] 写入 smtc.json 失败：', err && err.message ? err.message : err);
  }
}

ipcMain.handle('smtc:getState', () => ({
  enabled: smtcEnabled,
  bootEnabled: smtcBootEnabled,
  supported: process.platform === 'win32',
}));

ipcMain.handle('smtc:setEnabled', (_e, on) => {
  smtcEnabled = !!on;
  saveSmtcEnabled(smtcEnabled);
  if (process.platform === 'win32') {
    if (smtcEnabled) {
      unregisterFallbackMediaKeys();
      updateThumbar(smtcPlaying);
    } else {
      registerFallbackMediaKeys();
      updateThumbar(false);
    }
    syncTrayTooltip();
  }
  log('[smtc] 系统媒体控制已' + (smtcEnabled ? '开启' : '关闭'));
  return {
    ok: true,
    enabled: smtcEnabled,
    bootEnabled: smtcBootEnabled,
    restartNeeded: smtcEnabled !== smtcBootEnabled,
  };
});

ipcMain.on('smtc:updateState', (_e, st) => {
  const playing = !!(st && st.playing);
  const title = String((st && st.title) || '').trim();
  const artist = String((st && st.artist) || '').trim();
  const nextTip = title ? (artist ? `${title} - ${artist}` : title) : '';
  const playChanged = playing !== smtcPlaying;
  const tipChanged = nextTip !== smtcTrackTip;
  smtcPlaying = playing;
  smtcTrackTip = nextTip;
  if (playChanged) updateThumbar(smtcPlaying);
  if (tipChanged) syncTrayTooltip();
});

/* ---------------------------------------------------------- 自动更新 ---- */

function openUrl(url) {
  try {
    shell.openExternal(url).catch((err) => log('[update] 打开链接失败', err));
  } catch (err) {
    log('[update] 打开链接失败', err);
  }
}

/* 窗口可见时用它做父级（模态）；藏在托盘/最小化时退回无父级弹窗，否则可能不显示。 */
function showBox(options) {
  const usable = win && !win.isDestroyed() && win.isVisible() && !win.isMinimized();
  if (usable) return dialog.showMessageBox(win, options);
  return dialog.showMessageBox(options);
}

/* 进度同时走任务栏进度条、窗口标题、托盘提示，并实时同步给页面（设置 → 更新 / 右下角提示条）。 */
const updateState = {
  phase: 'idle',          // 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'error'
  version: '',
  percent: 0,
  transferred: 0,
  total: 0,
  bytesPerSecond: 0,
  error: '',
  canDirectDownload: false,
};
let lastUpdateStatePush = 0;

function getPublicUpdateState() {
  return {
    ...updateState,
    currentVersion: app.getVersion(),
    isPackaged: IS_PACKAGED,
    isLite: IS_LITE,
    panQuarkReady: !/PLACEHOLDER/i.test(PAN_QUARK_URL),
    panBaiduReady: !/PLACEHOLDER/i.test(PAN_BAIDU_URL),
  };
}

function broadcastUpdateState(force = true) {
  const now = Date.now();
  if (!force && now - lastUpdateStatePush < 160) return;
  lastUpdateStatePush = now;
  if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) return;
  const payload = getPublicUpdateState();
  const send = () => {
    if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.send('update:state', payload);
    }
  };
  if (win.webContents.isLoadingMainFrame()) win.webContents.once('did-finish-load', send);
  else send();
}

function setDownloadProgress(progress) {
  downloadingUpdate = true;
  const isObj = progress && typeof progress === 'object';
  const rawPct = isObj ? progress.percent : progress;
  const pct = Math.max(0, Math.min(100, Math.round(Number(rawPct) || 0)));
  updateState.phase = 'downloading';
  updateState.percent = pct;
  updateState.error = '';
  if (isObj) {
    if (Number.isFinite(Number(progress.transferred))) updateState.transferred = Number(progress.transferred);
    if (Number.isFinite(Number(progress.total))) updateState.total = Number(progress.total);
    if (Number.isFinite(Number(progress.bytesPerSecond))) updateState.bytesPerSecond = Number(progress.bytesPerSecond);
  }
  if (win && !win.isDestroyed()) {
    win.setProgressBar(pct / 100);
    win.setTitle(`正在下载 ${pct}%`);
  }
  if (tray) tray.setToolTip(`正在下载 ${pct}%`);
  broadcastUpdateState(pct === 0 || pct >= 100);
}

function clearDownloadProgress() {
  downloadingUpdate = false;
  if (win && !win.isDestroyed()) {
    win.setProgressBar(-1);
    win.setTitle(APP_NAME);
  }
  syncTrayTooltip();
}

/** 窗口是否真的看得见（最小化 / 收进托盘都算不可见） */
function windowVisible() {
  return !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized();
}

/** 把新版本推给页面；页面还在加载就等 did-finish-load，
 *  否则这时页面里的监听器还没挂上，消息会丢。 */
function sendUpdateAvailable(version, force = false) {
  if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) return;
  const send = () => {
    if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.send('update:available', { version, force: !!force });
    }
  };
  if (win.webContents.isLoadingMainFrame()) win.webContents.once('did-finish-load', send);
  else send();
}

/** 有新版时：窗口可见 → 页面右下角小提示条；不可见 → 原生对话框兜底，
 *  否则用户把窗口收进托盘后完全看不到提示。 */
function notifyUpdate(info, force = false) {
  if (quitting) return;
  const version = info && info.version ? String(info.version) : '';
  if (!version) return;
  updateState.version = version;
  updateState.canDirectDownload = true;
  if (updateState.phase !== 'downloading' && updateState.phase !== 'downloaded') {
    updateState.phase = 'available';
    updateState.error = '';
  }
  broadcastUpdateState(true);
  if (windowVisible()) {
    sendUpdateAvailable(version, force);
    return;
  }
  askUpdate(info).catch((err) => log('[update] 弹窗失败', err));
}

/** 自动检查和设置页手动检查共用同一次请求：并发时 electron-updater 会拒绝。 */
function checkForUpdatesOnce() {
  if (!updater) return Promise.resolve(null);
  if (!checkingUpdates) {
    try {
      checkingUpdates = Promise.resolve(updater.checkForUpdates())
        .finally(() => { checkingUpdates = null; });
    } catch (err) {
      checkingUpdates = null;
      return Promise.reject(err);
    }
  }
  return checkingUpdates;
}

/* 下载失败要有反馈：把失败状态实时推给设置页与提示条，窗口不可见时再用系统弹窗兜底。 */
let downloadErrorOpen = false;
async function downloadFailed(err) {
  downloading = false;
  clearDownloadProgress();
  const detail = err && err.message ? String(err.message) : '';
  log('[update] 下载失败', detail);
  updateState.phase = 'error';
  updateState.error = '下载失败：可能是网络连不上 GitHub，可直接改用夸克或百度网盘下载。';
  broadcastUpdateState(true);
  if (windowVisible()) return;
  if (downloadErrorOpen || quitting) return;
  downloadErrorOpen = true;
  try {
    const panReady = !/PLACEHOLDER/i.test(PAN_QUARK_URL);
    const buttons = panReady ? ['改用网盘下载', '重试', '关闭'] : ['重试', '关闭'];
    const { response } = await showBox({
      type: 'warning',
      title: 'LIZI 更新',
      message: '下载失败',
      detail: '可能是网络连不上 GitHub。'
        + (panReady ? '网盘里有同一个安装包，可以直接下。' : ''),
      buttons,
      defaultId: 0,
      cancelId: buttons.length - 1,
      noLink: true,
    });
    if (panReady && response === 0) openUrl(PAN_QUARK_URL);
    else if (response === (panReady ? 1 : 0)) startDownload();
  } catch (e) {
    log('[update] 下载失败提示没弹出来', e && e.message ? e.message : e);
  } finally {
    downloadErrorOpen = false;
  }
}

/* 用户选了「立即下载」：走应用内下载并实时同步进度到设置页和右下角提示条。 */
async function startDownload() {
  if (!updater) return { ok: false, reason: 'no-updater' };
  if (updateState.phase === 'downloaded') {
    broadcastUpdateState(true);
    return { ok: true, downloaded: true };
  }
  if (downloading) {
    broadcastUpdateState(true);
    return { ok: true, already: true };
  }
  downloading = true;
  updateState.transferred = 0;
  updateState.total = 0;
  updateState.bytesPerSecond = 0;
  updateState.error = '';
  setDownloadProgress(0);
  try {
    if (!updateState.canDirectDownload) {
      const res = await checkForUpdatesOnce();
      if (!res || !res.isUpdateAvailable) {
        downloading = false;
        clearDownloadProgress();
        updateState.phase = updateState.version ? 'error' : 'idle';
        updateState.error = updateState.version
          ? 'GitHub 直连暂不可用，请直接点击下方夸克或百度网盘下载安装包。'
          : '';
        broadcastUpdateState(true);
        return { ok: false, reason: 'unavailable' };
      }
      if (res.updateInfo && res.updateInfo.version) {
        updateState.version = String(res.updateInfo.version);
      }
      updateState.canDirectDownload = true;
    }
    const p = updater.downloadUpdate();
    if (p && typeof p.catch === 'function') {
      p.catch((err) => downloadFailed(err));
    }
    return { ok: true };
  } catch (err) {
    downloadFailed(err);
    return { ok: false, reason: 'error' };
  }
}

function triggerInstallDownloaded() {
  if (!updater || updateState.phase !== 'downloaded') return false;
  quitting = true;
  setImmediate(() => {
    try { updater.quitAndInstall(); } catch (err) { log('[update] 安装失败', err); }
  });
  return true;
}

async function askUpdate(info) {
  if (updateDialogOpen || quitting) return;
  updateDialogOpen = true;
  try {
    const version = info && info.version ? info.version : '';
    /* 链接若被换回占位符（还没填），别给用户一个点了没用的按钮：
       直接少一个「网盘备用」，文案里那句「网盘里有同一个安装包」也一起去掉。 */
    const panReady = !/PLACEHOLDER/i.test(PAN_QUARK_URL);
    const buttons = panReady
      ? ['立即下载', '打开下载页', '夸克网盘', '百度网盘', '以后再说']
      : ['立即下载', '打开下载页', '以后再说'];
    const { response } = await showBox({
      type: 'info',
      title: 'LIZI 更新',
      message: `有新版本 v${version}`,
      detail: panReady ? 'GitHub 直连不稳的话，可以从夸克或百度网盘下载同一个安装包。' : '',
      buttons,
      defaultId: 0,
      cancelId: buttons.length - 1,
      noLink: true,
    });

    if (response === 0) {
      startDownload();
      return;
    }
    if (response === 1) {
      openUrl(RELEASES_URL);
      return;
    }
    if (panReady && response === 2) {
      openUrl(PAN_QUARK_URL);
      return;
    }
    if (panReady && response === 3) {
      openUrl(PAN_BAIDU_URL);
      return;
    }
    log('[update] 用户选择以后再说');
  } finally {
    updateDialogOpen = false;
  }
}

async function promptRestart(info) {
  downloading = false;
  clearDownloadProgress();
  const version = (info && info.version) ? String(info.version) : updateState.version;
  updateState.phase = 'downloaded';
  if (version) updateState.version = version;
  updateState.percent = 100;
  updateState.error = '';
  broadcastUpdateState(true);
  if (quitting) return;
  try {
    const { response } = await showBox({
      type: 'info',
      title: 'LIZI 更新',
      message: `v${version} 已下载完成`,
      detail: '重启后完成安装，现在重启吗？',
      buttons: ['立即重启', '稍后'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (response === 0) {
      triggerInstallDownloaded();
    }
  } catch (err) {
    log('[update] 重启提示失败', err);
  }
}

/* 只在打包版联网检查；开发环境、配置缺失、网络错误都不影响启动。 */
function initAutoUpdate() {
  if (IS_LITE) {
    log('[update] LIZI Lite 独立版，跳过主版自动更新检查');
    return;
  }
  if (!IS_PACKAGED) {
    log('[update] 开发环境，跳过更新检查');
    return;
  }
  try {
    ({ autoUpdater: updater } = require('electron-updater'));

    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = true;

    updater.on('update-available', (info) => {
      log('[update] 发现新版本', info && info.version);
      notifyUpdate(info, false);
    });
    updater.on('update-not-available', () => {
      log('[update] 已是最新版本');
      if (updateState.phase === 'checking') {
        updateState.phase = 'idle';
        updateState.error = '';
        broadcastUpdateState(true);
      }
    });
    updater.on('download-progress', (p) => {
      if (p && typeof p.percent === 'number') setDownloadProgress(p);
    });
    updater.on('update-downloaded', (info) => {
      promptRestart(info).catch((err) => log('[update] 重启提示失败', err));
    });
    updater.on('error', (err) => {
      /* 只有正在下载时才算「用户可见的失败」——后台自动检查失败照旧静默，
         不影响启动，也不要半夜弹窗吓人。 */
      if (downloading) { downloadFailed(err); return; }
      downloading = false;
      clearDownloadProgress();
      if (updateState.phase === 'checking') {
        updateState.phase = 'idle';
        broadcastUpdateState(true);
      }
      log('[update] 更新失败（已忽略，不影响启动）', err && err.message ? err.message : err);
    });

    /* 延迟几秒再查，别和窗口/服务初始化抢资源。 */
    setTimeout(() => {
      if (quitting) return;
      checkForUpdatesOnce()
        .catch((err) => log('[update] 检查失败（已忽略）', err && err.message ? err.message : err));
    }, 6000);
  } catch (err) {
    log('[update] 初始化失败，跳过（不影响启动）', err && err.message ? err.message : err);
  }
}

/* ---- 更新 IPC：设置页「检查更新」/ 小提示条上的按钮 ---- */

/** 读取当前安装包更新/下载状态（页面刷新或切回设置页时立即恢复进度条与按钮）。 */
ipcMain.handle('update:getState', () => getPublicUpdateState());

/** 手动检查：开发环境返回明确状态，不抛错（页面据此显示「开发环境不检查更新」）。 */
ipcMain.handle('update:check', async () => {
  const currentVersion = app.getVersion();
  if (!IS_PACKAGED) return { status: 'dev', currentVersion };
  if (!updater) return { status: 'error', currentVersion, message: '更新组件未就绪' };
  if (updateState.phase === 'downloading' || updateState.phase === 'downloaded') {
    broadcastUpdateState(true);
    return {
      status: 'available',
      version: updateState.version,
      currentVersion,
      phase: updateState.phase,
    };
  }
  updateState.phase = 'checking';
  updateState.error = '';
  broadcastUpdateState(true);
  try {
    const result = await checkForUpdatesOnce();
    const version = result && result.updateInfo && result.updateInfo.version;
    if (result && result.isUpdateAvailable && version) {
      /* 手动检查强制刷新提示，绝不被「本次已提示过」吞掉 */
      notifyUpdate(result.updateInfo, true);
      return { status: 'available', version, currentVersion, canDirectDownload: true };
    }
    updateState.phase = 'idle';
    updateState.version = '';
    updateState.canDirectDownload = false;
    updateState.error = '';
    broadcastUpdateState(true);
    return { status: 'latest', currentVersion };
  } catch (err) {
    log('[update] 手动检查失败', err && err.message ? err.message : err);
    updateState.phase = 'idle';
    broadcastUpdateState(true);
    return {
      status: 'error',
      currentVersion,
      message: err && err.message ? err.message : String(err),
    };
  }
});

/** 设置页或小提示条上的「立即下载」：复用现有 electron-updater 下载流程并实时推进度。 */
ipcMain.handle('update:download', () => {
  if (!IS_PACKAGED || !updater) return { ok: false, reason: 'dev' };
  return startDownload();
});

/** 已下载完成后，在设置页或提示条点击「立即重启安装」。 */
ipcMain.handle('update:install', () => {
  if (!IS_PACKAGED || !updater) return { ok: false, reason: 'dev' };
  return { ok: triggerInstallDownloaded() };
});

/** 只允许打开固定地址，避免把任意 URL 开成系统浏览器。 */
ipcMain.handle('update:open', (_e, target) => {
  if (target === 'pan') { openUrl(PAN_QUARK_URL); return true; }
  if (target === 'pan-bd') { openUrl(PAN_BAIDU_URL); return true; }
  if (target === 'github') { openUrl(RELEASES_URL); return true; }
  return false;
});

/** 设置页「版本」一栏用真实应用版本（打包后升级会变）。 */
ipcMain.handle('app:version', () => app.getVersion());

/** 本地文件按需引用选择框：
    音频只回真实路径（零字节读取、不复制文件）；
    伴生小文件（歌词 <=2MB / 封面 <=20MB）顺手回字节给前端配对。 */
const LOCAL_AUDIO_RE = /\.(mp3|flac|wav|m4a|m4b|ogg|oga|aac|opus|wma|aiff?)$/i;
const LOCAL_LYRIC_RE = /\.(lrc|yrc|txt)$/i;
const LOCAL_IMAGE_RE = /\.(jpe?g|png|webp)$/i;
ipcMain.handle('local:pickFiles', async () => {
  const usable = win && !win.isDestroyed();
  const opts = {
    title: '选择本地音乐（仅建立索引引用，不复制原文件）',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: '音乐 / 歌词 / 封面', extensions: ['mp3', 'flac', 'wav', 'm4a', 'm4b', 'ogg', 'oga', 'aac', 'opus', 'wma', 'aiff', 'aif', 'lrc', 'yrc', 'txt', 'jpg', 'jpeg', 'png', 'webp'] },
      { name: '音频文件', extensions: ['mp3', 'flac', 'wav', 'm4a', 'm4b', 'ogg', 'oga', 'aac', 'opus', 'wma', 'aiff', 'aif'] },
      { name: '全部文件', extensions: ['*'] },
    ],
  };
  const r = usable ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
  if (!r || r.canceled || !Array.isArray(r.filePaths) || !r.filePaths.length) {
    return { canceled: true, audioPaths: [], lyricFiles: [], coverFiles: [], skipped: [] };
  }
  const audioPaths = [];
  const lyricFiles = [];
  const coverFiles = [];
  const skipped = [];
  for (const fp of r.filePaths) {
    const name = path.basename(fp);
    if (LOCAL_AUDIO_RE.test(name)) {
      audioPaths.push(fp);
    } else if (LOCAL_LYRIC_RE.test(name)) {
      try {
        const st = await fs.promises.stat(fp);
        if (st.isFile() && st.size <= 2 * 1024 * 1024) {
          const buf = await fs.promises.readFile(fp);
          lyricFiles.push({ name, bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) });
        } else {
          skipped.push(name);
        }
      } catch { skipped.push(name); }
    } else if (LOCAL_IMAGE_RE.test(name)) {
      try {
        const st = await fs.promises.stat(fp);
        if (st.isFile() && st.size <= 20 * 1024 * 1024) {
          const buf = await fs.promises.readFile(fp);
          const ext = path.extname(name).toLowerCase();
          const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
          coverFiles.push({ name, mime, bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) });
        } else {
          skipped.push(name);
        }
      } catch { skipped.push(name); }
    } else {
      skipped.push(name);
    }
  }
  return { canceled: false, audioPaths, lyricFiles, coverFiles, skipped };
});

/* ---- 后台离屏视频导出 + 本机 ffmpeg 合成 MP4 ---- */
const videoExporter = videoExporterMod ? videoExporterMod.registerVideoExporter({
  app,
  ipcMain,
  BrowserWindow,
  dialog,
  shell,
  getWin: () => win,
  getServerPort: () => serverPort,
  log,
}) : null;

/* ---- Windows 动态桌面壁纸引擎 ---- */
const wallpaper = wallpaperMod ? wallpaperMod.registerWallpaper({
  app,
  ipcMain,
  BrowserWindow,
  screen,
  getWin: () => win,
  getServerPort: () => serverPort,
  onStateChange: () => rebuildTrayMenu(),
  log,
}) : null;

/* ---- 近期运行日志（供设置页一键复制排障报告，已脱敏） ---- */
ipcMain.handle('logs:getRecent', () => ({
  platform: process.platform,
  arch: process.arch,
  electron: process.versions.electron || '',
  node: process.versions.node || '',
  version: app.getVersion(),
  packaged: IS_PACKAGED,
  lite: IS_LITE,
  lines: MAIN_LOGS.slice(-80),
}));
ipcMain.handle('logs:clear', () => {
  MAIN_LOGS.length = 0;
  return { ok: true };
});

/* ---- AI 实时伴奏/人声分轨引擎（DirectML GPU） ---- */
const vocalSep = vocalSepMod ? vocalSepMod.registerVocalSep({
  app,
  ipcMain,
  getWin: () => win,
  log,
}) : null;

/* ---- AI 换声双引擎（RVC v2 热门音色库 + Seed-VC v2 零样本克隆，DirectML GPU） ---- */
const voiceSwap = voiceSwapMod ? voiceSwapMod.registerVoiceSwap({
  app,
  ipcMain,
  getWin: () => win,
  log,
}) : null;

/* ---- AI 自动对拍混音（Remix / Mashup：自动 BPM/相位/调性对齐 + WSOLA） ---- */
const remixEngine = remixMod ? remixMod.registerRemix({
  app,
  ipcMain,
  getWin: () => win,
  log,
}) : null;

/* ---- 桌面后台迷你播放窗（Bencho Sound 独立置顶小窗） ---- */
const miniPlayer = registerMiniPlayer({
  app,
  ipcMain,
  BrowserWindow,
  Menu,
  screen,
  getWin: () => win,
  getServerPort: () => serverPort,
  onStateChange: () => rebuildTrayMenu(),
  log,
});

/* ------------------------------------------------------------- 生命周期 -- */

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, commandLine) => {
    if (!win) return;
    win.show(); win.focus();
    /* 已经有一个窗口在跑时，再从开发者版快捷方式点一次：
       把窗口切到对应形态版本，而不是只把它抬到前面。 */
    const edition = editionFromArgv(commandLine);
    const rc = rcFromArgv(commandLine);
    if ((commandLine.some(a=>a.startsWith('--edition=')) || rc) && serverPort) win.loadURL(pageUrl(serverPort, edition || 'release', '', rc));
  });

  app.whenReady().then(async () => {
    serverPort = await ensureServer();
    createWindow(serverPort);
    createTray();
    bindMediaKeys();
    initAutoUpdate();

    /* 托盘/媒体键等主进程崩溃不应无声退出 —— 打到日志里 */
    process.on('uncaughtException', (err) => log('uncaught:', err));
    process.on('unhandledRejection', (err) => log('unhandledRejection:', err));
  });

  app.on('window-all-closed', () => { /* 有托盘在，不退出 */ });

  app.on('before-quit', () => {
    quitting = true;
    globalShortcut.unregisterAll();
    if (wallpaper) wallpaper.cleanup();
    if (videoExporter) videoExporter.cleanup();
    if (vocalSep) vocalSep.cleanup();
    if (voiceSwap) voiceSwap.cleanup();
    if (remixEngine) remixEngine.cleanup();
    if (miniPlayer) miniPlayer.cleanup();
    if (lyricWin && !lyricWin.isDestroyed()) { try { lyricWin.destroy(); } catch {} lyricWin = null; }
    if (serverChild) { try { serverChild.kill(); } catch {} }
  });
}

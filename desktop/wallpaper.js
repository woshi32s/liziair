/* ==========================================================================
   desktop/wallpaper.js —— Windows 动态桌面壁纸引擎（零原生依赖）

   原理：创建无边框独立 BrowserWindow 加载 /wallpaper.html，通过
   wallpaper-win32.ps1（纯 C# P/Invoke user32.dll）将窗口挂载到桌面图标
   （SHELLDLL_DefView）之后的 WorkerW / Progman 图层，同时兼容
   Windows 10 (22H2) 与 Windows 11 (23H2 / 24H2)。
   ========================================================================== */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');

const PS_SCRIPT = path.join(__dirname, 'wallpaper-win32.ps1');
const PAUSE_SKIP_TYPES = new Set(['tick', 'beat', 'live', 'kick']);

function readHwndString(bw) {
  if (!bw || bw.isDestroyed()) return '';
  const buf = bw.getNativeWindowHandle();
  if (!Buffer.isBuffer(buf) || buf.length < 4) return '';
  return buf.length >= 8 ? buf.readBigUInt64LE(0).toString() : String(buf.readUInt32LE(0));
}

function parsePsJson(stdout) {
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
      try {
        return JSON.parse(lines[i]);
      } catch { /* continue */ }
    }
  }
  return null;
}

function runWin32Ps(args, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const fullArgs = [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      PS_SCRIPT,
      ...args,
    ];
    execFile('powershell.exe', fullArgs, { windowsHide: true, timeout: timeoutMs }, (err, stdout, stderr) => {
      const parsed = parsePsJson(stdout);
      if (parsed && parsed.ok) {
        resolve(parsed);
        return;
      }
      const msg = (parsed && parsed.error)
        || (stderr && String(stderr).trim())
        || (err && err.message)
        || 'Win32 wallpaper script failed';
      reject(new Error(msg));
    });
  });
}

function runWin32PsSync(args, timeoutMs = 3000) {
  const fullArgs = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    PS_SCRIPT,
    ...args,
  ];
  execFileSync('powershell.exe', fullArgs, { windowsHide: true, timeout: timeoutMs });
}

function registerWallpaper({
  app,
  ipcMain,
  BrowserWindow,
  screen,
  getWin,
  getServerPort,
  onStateChange,
  log = () => {},
}) {
  const isWin = process.platform === 'win32';
  const prefFile = () => path.join(app.getPath('userData'), 'wallpaper.json');

  let displayId = 'primary';
  let autoStart = false;
  let open = false;
  let paused = false;
  let attached = false;
  let attachMode = '';
  let lastError = '';

  let wallpaperWin = null;
  let attachedHwnd = '';
  let lastStageLoad = null;
  let lastInitMsg = null;
  let lastTickMsg = null;
  let screenSyncTimer = 0;
  let opChain = Promise.resolve();

  function enqueue(fn) {
    const next = opChain.then(fn, fn);
    opChain = next.catch(() => {});
    return next;
  }

  function loadPref() {
    try {
      const raw = fs.readFileSync(prefFile(), 'utf8');
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object') {
        if (typeof obj.displayId === 'string' && obj.displayId.trim()) {
          displayId = obj.displayId.trim();
        }
        if (typeof obj.autoStart === 'boolean') {
          autoStart = obj.autoStart;
        }
      }
    } catch { /* 首次运行或配置损坏，使用默认值 */ }
  }

  function savePref() {
    try {
      fs.writeFileSync(prefFile(), JSON.stringify({
        displayId,
        autoStart,
      }, null, 2), 'utf8');
    } catch (e) {
      log('[wallpaper] 保存配置失败', e && e.message ? e.message : e);
    }
  }

  loadPref();

  function getState() {
    return {
      supported: isWin,
      open,
      paused,
      displayId,
      autoStart,
      attached,
      mode: attachMode,
      error: lastError,
    };
  }

  function sendToWindow(bw, channel, payload) {
    if (!bw || bw.isDestroyed() || !bw.webContents || bw.webContents.isDestroyed()) return;
    try {
      bw.webContents.send(channel, payload);
    } catch { /* ignore */ }
  }

  function broadcastState() {
    const st = getState();
    sendToWindow(getWin(), 'wp:state', st);
    sendToWindow(wallpaperWin, 'wp:state', st);
    if (typeof onStateChange === 'function') {
      try { onStateChange(st); } catch { /* ignore */ }
    }
  }

  function setMainWindowThrottling(throttled) {
    try {
      const mw = getWin();
      if (mw && !mw.isDestroyed() && mw.webContents && !mw.webContents.isDestroyed()) {
        mw.webContents.setBackgroundThrottling(!!throttled);
      }
    } catch { /* ignore */ }
  }

  function dipUnionOf(displays) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const d of displays) {
      const b = d.bounds;
      if (b.x < minX) minX = b.x;
      if (b.y < minY) minY = b.y;
      if (b.x + b.width > maxX) maxX = b.x + b.width;
      if (b.y + b.height > maxY) maxY = b.y + b.height;
    }
    if (!Number.isFinite(minX)) return { x: 0, y: 0, width: 1920, height: 1080 };
    return { x: minX, y: minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) };
  }

  function physicalRectForDisplay(d) {
    try {
      if (typeof screen.dipToScreenRect === 'function') {
        const r = screen.dipToScreenRect(null, d.bounds);
        if (r && r.width > 0 && r.height > 0) return r;
      }
    } catch { /* fallback below */ }
    const sf = d.scaleFactor || 1;
    return {
      x: Math.round(d.bounds.x * sf),
      y: Math.round(d.bounds.y * sf),
      width: Math.max(1, Math.round(d.bounds.width * sf)),
      height: Math.max(1, Math.round(d.bounds.height * sf)),
    };
  }

  function getDisplaysInfo() {
    if (!app.isReady()) return [];
    try {
      const primary = screen.getPrimaryDisplay();
      const displays = screen.getAllDisplays();
      const primaryPhys = physicalRectForDisplay(primary);
      const list = [
        {
          id: 'primary',
          label: `主显示器 (${primaryPhys.width}x${primaryPhys.height})`,
          width: primaryPhys.width,
          height: primaryPhys.height,
          primary: true,
        },
      ];

      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;

      displays.forEach((d, idx) => {
        const phys = physicalRectForDisplay(d);
        if (phys.x < minX) minX = phys.x;
        if (phys.y < minY) minY = phys.y;
        if (phys.x + phys.width > maxX) maxX = phys.x + phys.width;
        if (phys.y + phys.height > maxY) maxY = phys.y + phys.height;

        const isPrim = d.id === primary.id;
        list.push({
          id: String(d.id),
          label: `显示器 ${idx + 1}${isPrim ? ' (主)' : ''} (${phys.width}x${phys.height})`,
          width: phys.width,
          height: phys.height,
          primary: isPrim,
        });
      });

      if (displays.length > 1 && Number.isFinite(minX)) {
        const allW = Math.max(1, maxX - minX);
        const allH = Math.max(1, maxY - minY);
        list.push({
          id: 'all',
          label: `跨全部显示器 (${allW}x${allH})`,
          width: allW,
          height: allH,
          primary: false,
        });
      }
      return list;
    } catch (e) {
      log('[wallpaper] 获取显示器列表失败', e && e.message ? e.message : e);
      return [];
    }
  }

  function resolveTargetRect(targetId) {
    const primary = screen.getPrimaryDisplay();
    const displays = screen.getAllDisplays();
    const id = String(targetId || 'primary');

    if (id === 'all' && displays.length > 1) {
      const dip = dipUnionOf(displays);
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const d of displays) {
        const r = physicalRectForDisplay(d);
        if (r.x < minX) minX = r.x;
        if (r.y < minY) minY = r.y;
        if (r.x + r.width > maxX) maxX = r.x + r.width;
        if (r.y + r.height > maxY) maxY = r.y + r.height;
      }
      const physical = Number.isFinite(minX)
        ? { x: minX, y: minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) }
        : screen.dipToScreenRect(null, dip);
      return { dip, physical };
    }

    let matched = primary;
    if (id !== 'primary') {
      const hit = displays.find((d) => String(d.id) === id);
      if (hit) matched = hit;
    }
    const dip = { ...matched.bounds };
    const physical = typeof screen.dipToScreenRect === 'function'
      ? screen.dipToScreenRect(null, dip)
      : physicalRectForDisplay(matched);
    return { dip, physical };
  }

  async function syncWallpaperBounds() {
    if (!isWin || !open || !wallpaperWin || wallpaperWin.isDestroyed()) return;
    const hwnd = attachedHwnd || readHwndString(wallpaperWin);
    if (!hwnd) return;
    const { physical } = resolveTargetRect(displayId);
    try {
      await runWin32Ps([
        '-Action', 'resize',
        '-Hwnd', hwnd,
        '-X', String(Math.round(physical.x)),
        '-Y', String(Math.round(physical.y)),
        '-W', String(Math.max(1, Math.round(physical.width))),
        '-H', String(Math.max(1, Math.round(physical.height))),
      ]);
    } catch (e) {
      log('[wallpaper] 调整壁纸尺寸失败', e && e.message ? e.message : e);
    }
  }

  function replayCachedStageToWallpaper() {
    if (!wallpaperWin || wallpaperWin.isDestroyed()) return;
    sendToWindow(wallpaperWin, 'wp:state', getState());
    if (lastStageLoad) {
      sendToWindow(wallpaperWin, 'wp:stageLoad', lastStageLoad);
    }
    if (lastInitMsg) {
      sendToWindow(wallpaperWin, 'wp:stageMsg', lastInitMsg);
    }
    if (lastTickMsg && !paused) {
      sendToWindow(wallpaperWin, 'wp:stageMsg', lastTickMsg);
    }
  }

  async function openWallpaperInternal() {
    if (!isWin) {
      return {
        supported: false,
        open: false,
        paused: false,
        displayId,
        autoStart,
        error: '当前仅支持 Windows 桌面动态壁纸',
      };
    }

    if (open && wallpaperWin && !wallpaperWin.isDestroyed()) {
      await syncWallpaperBounds();
      broadcastState();
      return getState();
    }

    const port = typeof getServerPort === 'function' ? getServerPort() : 0;
    if (!port) {
      lastError = '本地服务尚未就绪';
      broadcastState();
      return getState();
    }

    lastError = '';
    const { dip, physical } = resolveTargetRect(displayId);

    const bw = new BrowserWindow({
      x: dip.x,
      y: dip.y,
      width: dip.width,
      height: dip.height,
      frame: false,
      transparent: false,
      backgroundColor: '#090b10',
      skipTaskbar: true,
      focusable: false,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        preload: path.join(__dirname, 'preload.js'),
      },
    });
    wallpaperWin = bw;

    bw.on('closed', () => {
      if (wallpaperWin === bw) {
        wallpaperWin = null;
        attachedHwnd = '';
        if (open) {
          open = false;
          attached = false;
          attachMode = '';
          setMainWindowThrottling(true);
          broadcastState();
        }
      }
    });

    try {
      await new Promise((resolve, reject) => {
        let settled = false;
        const done = (err) => {
          if (settled) return;
          settled = true;
          if (err) reject(err);
          else resolve();
        };
        bw.webContents.once('did-finish-load', () => done());
        bw.webContents.once('did-fail-load', (_e, code, desc) => {
          done(new Error(`wallpaper.html 加载失败 (${code}: ${desc})`));
        });
        bw.once('closed', () => done(new Error('壁纸窗口提前关闭')));
        bw.loadURL(`http://127.0.0.1:${port}/wallpaper.html`).catch((err) => done(err));
      });

      if (bw.isDestroyed() || wallpaperWin !== bw) {
        throw new Error('壁纸窗口已销毁');
      }

      bw.setBounds(dip);
      bw.showInactive();
      bw.setIgnoreMouseEvents(true);

      const hwnd = readHwndString(bw);
      if (!hwnd) {
        throw new Error('无法读取壁纸窗口原生句柄 (HWND)');
      }
      attachedHwnd = hwnd;

      const res = await runWin32Ps([
        '-Action', 'attach',
        '-Hwnd', hwnd,
        '-X', String(Math.round(physical.x)),
        '-Y', String(Math.round(physical.y)),
        '-W', String(Math.max(1, Math.round(physical.width))),
        '-H', String(Math.max(1, Math.round(physical.height))),
      ]);

      open = true;
      attached = true;
      attachMode = res.mode || '';
      lastError = '';

      setMainWindowThrottling(false);
      replayCachedStageToWallpaper();
      broadcastState();
      log('[wallpaper] 已挂载桌面壁纸', { mode: attachMode, parent: res.parent, relX: res.relX, relY: res.relY });
      return getState();
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      log('[wallpaper] 启用失败', msg);
      lastError = msg;
      open = false;
      attached = false;
      attachMode = '';
      if (attachedHwnd) {
        try { await runWin32Ps(['-Action', 'detach', '-Hwnd', attachedHwnd], 5000); } catch { /* ignore */ }
      }
      attachedHwnd = '';
      if (bw && !bw.isDestroyed()) {
        try { bw.destroy(); } catch { /* ignore */ }
      }
      if (wallpaperWin === bw) wallpaperWin = null;
      setMainWindowThrottling(true);
      broadcastState();
      return getState();
    }
  }

  async function closeWallpaperInternal() {
    const bw = wallpaperWin;
    const hwnd = attachedHwnd || (bw && !bw.isDestroyed() ? readHwndString(bw) : '');

    open = false;
    attached = false;
    attachMode = '';
    lastError = '';
    wallpaperWin = null;
    attachedHwnd = '';

    if (isWin && hwnd) {
      try {
        await runWin32Ps(['-Action', 'detach', '-Hwnd', hwnd], 6000);
      } catch (e) {
        log('[wallpaper] 分离句柄失败', e && e.message ? e.message : e);
      }
    }

    if (bw && !bw.isDestroyed()) {
      try { bw.destroy(); } catch { /* ignore */ }
    }

    setMainWindowThrottling(true);
    broadcastState();
    log('[wallpaper] 已关闭桌面动态壁纸');
    return getState();
  }

  function setOpen(on) {
    if (!isWin) {
      return Promise.resolve({
        supported: false,
        open: false,
        paused: false,
        displayId,
        autoStart,
        error: '当前仅支持 Windows 桌面动态壁纸',
      });
    }
    return enqueue(() => (on ? openWallpaperInternal() : closeWallpaperInternal()));
  }

  function setDisplay(newDisplayId) {
    const nextId = (typeof newDisplayId === 'string' && newDisplayId.trim()) ? newDisplayId.trim() : 'primary';
    displayId = nextId;
    savePref();
    return enqueue(async () => {
      if (open && wallpaperWin && !wallpaperWin.isDestroyed()) {
        await syncWallpaperBounds();
      }
      broadcastState();
      return getState();
    });
  }

  function setPaused(p) {
    paused = !!p;
    broadcastState();
    return getState();
  }

  function setAutoStart(on) {
    autoStart = !!on;
    savePref();
    broadcastState();
    return getState();
  }

  function maybeAutoStart() {
    if (!isWin || !autoStart || open) return;
    setOpen(true).catch((e) => log('[wallpaper] 自动启动壁纸失败', e && e.message ? e.message : e));
  }

  function cleanup() {
    clearTimeout(screenSyncTimer);
    const bw = wallpaperWin;
    const hwnd = attachedHwnd || (bw && !bw.isDestroyed() ? readHwndString(bw) : '');
    open = false;
    attached = false;
    attachMode = '';
    wallpaperWin = null;
    attachedHwnd = '';

    if (isWin && hwnd) {
      try {
        runWin32PsSync(['-Action', 'detach', '-Hwnd', hwnd], 3000);
      } catch (e) {
        log('[wallpaper] 退出前分离壁纸失败', e && e.message ? e.message : e);
      }
    }
    if (bw && !bw.isDestroyed()) {
      try { bw.destroy(); } catch { /* ignore */ }
    }
  }

  /* ---- 显示器热插拔 / DPI / 分辨率变化自动对齐 ---- */
  function attachScreenListeners() {
    if (!screen || typeof screen.on !== 'function') return;
    const scheduleSync = () => {
      clearTimeout(screenSyncTimer);
      screenSyncTimer = setTimeout(() => {
        if (open && wallpaperWin && !wallpaperWin.isDestroyed()) {
          enqueue(() => syncWallpaperBounds());
        }
        broadcastState();
      }, 260);
    };
    screen.on('display-metrics-changed', scheduleSync);
    screen.on('display-added', scheduleSync);
    screen.on('display-removed', scheduleSync);
  }

  if (app.isReady()) attachScreenListeners();
  else app.whenReady().then(attachScreenListeners).catch(() => {});

  /* ---- IPC 注册 ---- */
  ipcMain.handle('wp:getState', () => getState());
  ipcMain.handle('wp:getDisplays', () => getDisplaysInfo());
  ipcMain.handle('wp:setOpen', (_e, on) => setOpen(!!on));
  ipcMain.handle('wp:setDisplay', (_e, id) => setDisplay(id));
  ipcMain.handle('wp:setPaused', (_e, p) => setPaused(!!p));
  ipcMain.handle('wp:setAutoStart', (_e, on) => setAutoStart(!!on));

  ipcMain.on('wp:stageLoad', (_e, desc) => {
    if (!desc || typeof desc !== 'object') return;
    lastStageLoad = desc;
    if (wallpaperWin && !wallpaperWin.isDestroyed()) {
      sendToWindow(wallpaperWin, 'wp:stageLoad', desc);
    }
  });

  ipcMain.on('wp:stageMsg', (_e, msg) => {
    if (!msg || typeof msg !== 'object' || !msg.type) return;
    if (msg.type === 'init') {
      lastInitMsg = msg;
    } else if (msg.type === 'tick') {
      lastTickMsg = msg;
    } else if (msg.type === 'setting' && msg.payload && typeof msg.payload.key === 'string' && lastStageLoad) {
      lastStageLoad = {
        ...lastStageLoad,
        settings: { ...(lastStageLoad.settings || {}), [msg.payload.key]: msg.payload.value },
      };
    }
    if (paused && PAUSE_SKIP_TYPES.has(msg.type)) return;
    if (wallpaperWin && !wallpaperWin.isDestroyed()) {
      sendToWindow(wallpaperWin, 'wp:stageMsg', msg);
    }
  });

  return {
    getState,
    getDisplays: getDisplaysInfo,
    setOpen,
    setDisplay,
    setPaused,
    setAutoStart,
    maybeAutoStart,
    cleanup,
  };
}

module.exports = { registerWallpaper };

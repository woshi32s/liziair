/* ==========================================================================
   desktop/mini-player.js —— 桌面后台迷你播放窗（Bencho Sound 独立浮窗）
   --------------------------------------------------------------------------
   - 独立无边框透明置顶 BrowserWindow（仅在最小化/藏入托盘自动弹出，或在播控台点击手动唤起）
   - 窗口尺寸恒定 324×232（容纳展开态 300×207 完整卡 + 阴影边），展开/收起永不调用 setBounds
     改尺寸，彻底杜绝 Windows 透明窗 DXGI swapchain 重建导致的单帧黑闪；
     卡片外的透明区域通过 setIgnoreMouseEvents(true, { forward: true }) 实时点击穿透
   - 记忆上次拖放位置与「最小化自动显示」开关至 userData/mini-player.json
   ========================================================================== */
const fs = require('node:fs');
const path = require('node:path');

const WIN_W = 324;
const WIN_H = 232;

function registerMiniPlayer({ app, ipcMain, BrowserWindow, Menu, screen, getWin, getServerPort, onStateChange, log }) {
  let miniWin = null;
  let expanded = false;
  let openedManually = false;
  let autoOnMinimize = false;  // 默认关闭：不主动打扰用户，仅在用户手动打开或设置中开启后才出现
  let locked = true;           // 默认锁定在右下角（右键菜单可随时解锁拖动）
  let alwaysOnTop = true;      // 窗口置顶
  let pinned = false;          // 常驻桌面（还原主窗口时不自动隐藏）
  let opacity = 1;             // 不透明度（0.6 ~ 1.0）
  let savedAnchor = null; // { x, bottom }
  let saveTimer = 0;
  let lastPayload = null;
  let cleaningUp = false;
  let ignoringMouse = true;
  let loaded = false;
  let pendingShow = null;

  const prefFile = () => path.join(app.getPath('userData'), 'mini-player.json');

  const PREF_VERSION = 2;

  function loadPref() {
    try {
      const raw = fs.readFileSync(prefFile(), 'utf8');
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object') {
        /* v2 起默认关闭「最小化自动弹出」：旧版无 prefVersion 时不继承旧默认值 true，
           避免升级用户继续被反复弹出的迷你窗打扰；用户显式开启后会按 v2 持久化。 */
        if (Number(obj.prefVersion) >= PREF_VERSION && typeof obj.autoOnMinimize === 'boolean') {
          autoOnMinimize = obj.autoOnMinimize;
        }
        if (typeof obj.locked === 'boolean') locked = obj.locked;
        if (typeof obj.alwaysOnTop === 'boolean') alwaysOnTop = obj.alwaysOnTop;
        if (typeof obj.pinned === 'boolean') pinned = obj.pinned;
        if (Number.isFinite(obj.opacity)) {
          opacity = Math.min(1, Math.max(0.5, Number(obj.opacity)));
        }
        if (Number.isFinite(obj.x) && Number.isFinite(obj.bottom)) {
          savedAnchor = { x: Math.round(obj.x), bottom: Math.round(obj.bottom) };
        }
      }
    } catch { /* 首次运行走默认 */ }
  }

  function savePrefSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try {
        fs.writeFileSync(prefFile(), JSON.stringify({
          prefVersion: PREF_VERSION,
          autoOnMinimize,
          locked,
          alwaysOnTop,
          pinned,
          opacity,
          x: savedAnchor ? savedAnchor.x : null,
          bottom: savedAnchor ? savedAnchor.bottom : null,
        }), 'utf8');
      } catch { /* ignore */ }
    }, 260);
  }

  function defaultAnchor() {
    const wa = screen.getPrimaryDisplay().workArea;
    return {
      x: Math.round(wa.x + wa.width - WIN_W - 14),
      bottom: Math.round(wa.y + wa.height - 14),
    };
  }

  function clampedBounds() {
    const h = WIN_H;
    const anc = savedAnchor || defaultAnchor();
    let wa = screen.getPrimaryDisplay().workArea;
    try {
      const d = screen.getDisplayNearestPoint({ x: anc.x + WIN_W / 2, y: anc.bottom - h / 2 });
      if (d && d.workArea) wa = d.workArea;
    } catch { /* ignore */ }
    const x = Math.min(wa.x + wa.width - WIN_W, Math.max(wa.x, Math.round(anc.x)));
    const bottom = Math.min(wa.y + wa.height, Math.max(wa.y + h, Math.round(anc.bottom)));
    return { x, y: bottom - h, width: WIN_W, height: h };
  }

  function setMousePassThrough(ignore) {
    const next = !!ignore;
    if (!miniWin || miniWin.isDestroyed()) return;
    if (next === ignoringMouse) return;
    ignoringMouse = next;
    try {
      if (next) miniWin.setIgnoreMouseEvents(true, { forward: true });
      else miniWin.setIgnoreMouseEvents(false);
    } catch { /* ignore */ }
  }

  function isOpen() {
    return !!(miniWin && !miniWin.isDestroyed() && (miniWin.isVisible() || pendingShow));
  }

  function applyWindowPrefs() {
    if (!miniWin || miniWin.isDestroyed()) return;
    try { miniWin.setAlwaysOnTop(alwaysOnTop, alwaysOnTop ? 'floating' : 'normal'); } catch {}
    try { miniWin.setOpacity(opacity); } catch {}
  }

  function snapToCorner(corner) {
    let wa = screen.getPrimaryDisplay().workArea;
    try {
      const ref = (miniWin && !miniWin.isDestroyed()) ? miniWin.getBounds() : clampedBounds();
      const d = screen.getDisplayNearestPoint({ x: ref.x + WIN_W / 2, y: ref.y + WIN_H / 2 });
      if (d && d.workArea) wa = d.workArea;
    } catch { /* ignore */ }
    const pad = 14;
    let x = wa.x + wa.width - WIN_W - pad;
    let bottom = wa.y + wa.height - pad;
    if (corner === 'bottom-left') {
      x = wa.x + pad;
      bottom = wa.y + wa.height - pad;
    } else if (corner === 'top-right') {
      x = wa.x + wa.width - WIN_W - pad;
      bottom = wa.y + WIN_H + pad;
    } else if (corner === 'top-left') {
      x = wa.x + pad;
      bottom = wa.y + WIN_H + pad;
    }
    savedAnchor = { x: Math.round(x), bottom: Math.round(bottom) };
    const b = clampedBounds();
    if (miniWin && !miniWin.isDestroyed()) {
      try { miniWin.setPosition(b.x, b.y, false); } catch {}
    }
    savePrefSoon();
  }

  function getState() {
    return {
      open: isOpen(),
      autoOnMinimize,
      manual: openedManually,
      locked,
      alwaysOnTop,
      pinned,
      opacity,
    };
  }

  function pushState() {
    const st = getState();
    const mainWin = getWin();
    if (mainWin && !mainWin.isDestroyed() && mainWin.webContents && !mainWin.webContents.isDestroyed()) {
      mainWin.webContents.send('mini:state', st);
    }
    if (miniWin && !miniWin.isDestroyed() && miniWin.webContents && !miniWin.webContents.isDestroyed()) {
      miniWin.webContents.send('mini:state', st);
    }
    if (typeof onStateChange === 'function') {
      try { onStateChange(st); } catch { /* ignore */ }
    }
  }

  function pushSyncToMini() {
    if (!lastPayload) return;
    if (miniWin && !miniWin.isDestroyed() && miniWin.webContents && !miniWin.webContents.isDestroyed()) {
      miniWin.webContents.send('mini:sync', lastPayload);
    }
  }

  function ensureMiniWin() {
    if (miniWin && !miniWin.isDestroyed()) return miniWin;
    const port = getServerPort();
    if (!port) return null;
    expanded = false;
    loaded = false;
    pendingShow = null;
    ignoringMouse = true;
    const b = clampedBounds();
    miniWin = new BrowserWindow({
      x: b.x,
      y: b.y,
      width: b.width,
      height: b.height,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      roundedCorners: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      alwaysOnTop,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        preload: path.join(__dirname, 'preload.js'),
      },
    });
    applyWindowPrefs();
    try { miniWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch {}
    try { miniWin.setIgnoreMouseEvents(true, { forward: true }); } catch {}
    miniWin.loadURL(`http://127.0.0.1:${port}/mini-player.html`);
    miniWin.webContents.on('did-finish-load', () => {
      loaded = true;
      applyWindowPrefs();
      pushSyncToMini();
      pushState();
      if (pendingShow && miniWin && !miniWin.isDestroyed()) {
        const { manual } = pendingShow;
        pendingShow = null;
        if (!miniWin.isVisible()) {
          if (manual) miniWin.show();
          else miniWin.showInactive();
        }
        applyWindowPrefs();
        pushState();
      }
    });
    miniWin.on('closed', () => {
      miniWin = null;
      expanded = false;
      openedManually = false;
      loaded = false;
      pendingShow = null;
      ignoringMouse = true;
      pushState();
    });
    return miniWin;
  }

  function open({ manual = false } = {}) {
    if (cleaningUp) return getState();
    if (manual) openedManually = true;
    const w = ensureMiniWin();
    if (!w) return getState();
    const b = clampedBounds();
    try {
      const cur = w.getBounds();
      if (cur.x !== b.x || cur.y !== b.y) w.setPosition(b.x, b.y, false);
    } catch {}
    if (!loaded) {
      pendingShow = { manual: !!(manual || (pendingShow && pendingShow.manual)) };
    } else if (!w.isVisible()) {
      if (manual) w.show();
      else w.showInactive();
    }
    applyWindowPrefs();
    pushSyncToMini();
    pushState();
    return getState();
  }

  function close() {
    openedManually = false;
    expanded = false;
    pendingShow = null;
    if (miniWin && !miniWin.isDestroyed()) {
      try {
        miniWin.webContents.send('mini:collapse');
      } catch {}
      setMousePassThrough(true);
      try { miniWin.hide(); } catch {}
    }
    pushState();
    return getState();
  }

  /* 用户主动点关闭迷你窗：不仅立刻隐藏，还关闭「最小化自动弹出」与「常驻桌面」，
     避免下次最小化又自动弹出来打扰；用户随时可在设置/右键/播控面板重新开启。 */
  function dismissCompletely() {
    let changed = false;
    if (autoOnMinimize) { autoOnMinimize = false; changed = true; }
    if (pinned) { pinned = false; changed = true; }
    if (changed) savePrefSoon();
    return close();
  }

  function toggle() {
    if (isOpen()) return close();
    return open({ manual: true });
  }

  function onMainHidden() {
    if (cleaningUp || !autoOnMinimize) return;
    /* 没有曲目时静默不打扰；有曲目在队列（播放或暂停）即自动弹出桌面迷你窗 */
    if (lastPayload && lastPayload.hasTrack === false) return;
    open({ manual: false });
  }

  function onMainShown() {
    if (cleaningUp) return;
    /* 仅关闭因最小化自动弹出的迷你窗；用户手动另起或开启「常驻桌面」的小窗保持显示 */
    if (isOpen() && !openedManually && !pinned) close();
  }

  function cleanup() {
    cleaningUp = true;
    clearTimeout(saveTimer);
    if (miniWin && !miniWin.isDestroyed()) {
      try { miniWin.destroy(); } catch {}
      miniWin = null;
    }
  }

  loadPref();

  function setAutoOnMinimize(on) {
    autoOnMinimize = !!on;
    savePrefSoon();
    pushState();
    if (log) log('[mini-player] 最小化自动显示迷你窗：' + (autoOnMinimize ? '开' : '关'));
    return getState();
  }

  ipcMain.handle('mini:getState', () => getState());
  ipcMain.handle('mini:setAutoOnMinimize', (_e, on) => setAutoOnMinimize(on));
  ipcMain.handle('mini:toggle', () => toggle());
  ipcMain.handle('mini:setOpen', (_e, on, opts) => (on ? open({ manual: !(opts && opts.manual === false) }) : close()));

  ipcMain.on('mini:setExpanded', (_e, want) => {
    /* 窗口保持恒定 324×232，永不 setBounds 改尺寸（避免 Windows 透明窗黑闪） */
    expanded = !!want;
  });

  ipcMain.on('mini:setHit', (_e, hit) => {
    setMousePassThrough(!hit);
  });

  ipcMain.on('mini:moveBy', (_e, dx, dy) => {
    if (locked || !miniWin || miniWin.isDestroyed()) return;
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    try {
      const cur = miniWin.getBounds();
      const nx = Math.round(cur.x + dx);
      const ny = Math.round(cur.y + dy);
      miniWin.setPosition(nx, ny, false);
      savedAnchor = { x: nx, bottom: ny + WIN_H };
      savePrefSoon();
    } catch {}
  });

  ipcMain.on('mini:contextMenu', () => {
    if (!Menu || !miniWin || miniWin.isDestroyed()) return;
    const setOp = (val) => {
      opacity = val;
      applyWindowPrefs();
      savePrefSoon();
      pushState();
    };
    const isOp = (val) => Math.abs(opacity - val) < 0.02;
    const menu = Menu.buildFromTemplate([
      {
        label: '锁定位置（禁止拖动）',
        type: 'checkbox',
        checked: locked,
        click: (item) => {
          locked = !!item.checked;
          savePrefSoon();
          pushState();
        },
      },
      {
        label: '窗口置顶',
        type: 'checkbox',
        checked: alwaysOnTop,
        click: (item) => {
          alwaysOnTop = !!item.checked;
          applyWindowPrefs();
          savePrefSoon();
          pushState();
        },
      },
      {
        label: '常驻桌面（回主窗不隐藏）',
        type: 'checkbox',
        checked: pinned,
        click: (item) => {
          pinned = !!item.checked;
          savePrefSoon();
          pushState();
        },
      },
      {
        label: '最小化时自动弹出',
        type: 'checkbox',
        checked: autoOnMinimize,
        click: (item) => {
          autoOnMinimize = !!item.checked;
          savePrefSoon();
          pushState();
        },
      },
      { type: 'separator' },
      {
        label: '吸附到屏幕角落',
        submenu: [
          { label: '右下角（默认）', click: () => snapToCorner('bottom-right') },
          { label: '左下角', click: () => snapToCorner('bottom-left') },
          { label: '右上角', click: () => snapToCorner('top-right') },
          { label: '左上角', click: () => snapToCorner('top-left') },
        ],
      },
      {
        label: '不透明度',
        submenu: [
          { label: '100%（不透明）', type: 'radio', checked: isOp(1), click: () => setOp(1) },
          { label: '90%', type: 'radio', checked: isOp(0.9), click: () => setOp(0.9) },
          { label: '75%', type: 'radio', checked: isOp(0.75), click: () => setOp(0.75) },
          { label: '60%', type: 'radio', checked: isOp(0.6), click: () => setOp(0.6) },
        ],
      },
      { type: 'separator' },
      {
        label: '返回 LIZI 主窗口',
        click: () => {
          const mainWin = getWin();
          if (mainWin && !mainWin.isDestroyed()) {
            if (mainWin.isMinimized()) mainWin.restore();
            mainWin.show();
            mainWin.focus();
          }
          if (!openedManually && !pinned) close();
        },
      },
      {
        label: '关闭迷你窗（不再自动弹出）',
        click: () => dismissCompletely(),
      },
    ]);
    try {
      menu.popup({ window: miniWin });
    } catch {}
  });

  ipcMain.on('mini:sync', (_e, payload) => {
    if (!payload || typeof payload !== 'object') return;
    lastPayload = payload;
    pushSyncToMini();
  });

  ipcMain.on('mini:action', (_e, cmd) => {
    if (!cmd) return;
    if (cmd === 'close') {
      dismissCompletely();
      return;
    }
    if (cmd === 'restoreMain') {
      const mainWin = getWin();
      if (mainWin && !mainWin.isDestroyed()) {
        if (mainWin.isMinimized()) mainWin.restore();
        mainWin.show();
        mainWin.focus();
      }
      if (!openedManually && !pinned) close();
      return;
    }
    const mainWin = getWin();
    if (mainWin && !mainWin.isDestroyed() && mainWin.webContents && !mainWin.webContents.isDestroyed()) {
      mainWin.webContents.send('mini:action', cmd);
    }
  });

  return {
    open,
    close,
    dismissCompletely,
    setAutoOnMinimize,
    toggle,
    isOpen,
    getState,
    onMainHidden,
    onMainShown,
    cleanup,
  };
}

module.exports = { registerMiniPlayer };

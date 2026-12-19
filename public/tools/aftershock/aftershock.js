/* ==========================================================================
   public/tools/aftershock/aftershock.js —— 《余震 / AFTERSHOCK · 异潮》LIZI 宿主桥接
   --------------------------------------------------------------------------
   功能：
     1. 全屏隔离承载 Codex 制作的 3D 暗夜节奏格斗 / 异潮 PVE 音乐游戏（play.html）
     2. 打开即自动将底部默认曲目替换为 LIZI 当前播放列表歌曲（即使未播放也可一键开打）：
        - 后台静默拉取音频流并喂给游戏内置节拍分析器，主按钮直接切换为「开始游戏」
        - 若点击「开始游戏」时仍在分析，自动等待完成并无缝进入舞池
        - 支持左上角 ‹ / › 直接切换当前播放列表任意曲目
     3. 自动提取当前曲目专辑封面色板注入舞池，随乐句/能量动态变换黄/蓝/紫/青等舞台霓虹（保持主角头盔原色不变）
     4. 打开时暂停 LIZI 背景音乐避免冲突；关闭时彻底卸载 iframe 释放显存与音频
     5. 同源注入顶栏安全下移样式，完美避让桌面窗口三键与左上角控制条
   ========================================================================== */
window.LIZI_AFTERSHOCK = (() => {
  'use strict';

  const PLAY_URL = 'tools/aftershock/play.html';

  let rootEl = null;
  let frameEl = null;
  let prevBtn = null;
  let nextBtn = null;
  let qInfoEl = null;
  let qSepEl = null;
  let statusEl = null;

  let isOpenState = false;
  let wasPlayerPlaying = false;
  let statusTimer = 0;

  const { getPlayer, getQueue, resolveTrackAudioUrl, createQueue, isMobileTouch, notifyOrientation, createRotateButton } = window.LIZI_GAME_BRIDGE;
  const queue = createQueue();
  const { getSelectedTrack } = queue;
  let loadGen = 0;
  let loadingState = 'idle'; // 'idle' | 'fetching' | 'analyzing' | 'ready' | 'error'
  let readyKey = '';
  let pendingStart = false;
  let dialogObserver = null;

  function showStatus(msg, ms = 2600) {
    if (!statusEl) return;
    if (!msg) {
      statusEl.hidden = true;
      return;
    }
    statusEl.textContent = msg;
    statusEl.hidden = false;
    if (statusTimer) clearTimeout(statusTimer);
    if (ms > 0) {
      statusTimer = setTimeout(() => {
        if (statusEl) statusEl.hidden = true;
      }, ms);
    }
  }

  function syncQueueBar() {
    queue.render({ qSepEl, prevBtn, nextBtn, qInfoEl }, loadingState === 'fetching' || loadingState === 'analyzing');
  }

  function disconnectDialogObserver() {
    if (dialogObserver) {
      try { dialogObserver.disconnect(); } catch { /* ignore */ }
      dialogObserver = null;
    }
  }

  function setSilentMask(on) {
    try {
      const doc = frameEl && frameEl.contentDocument;
      if (doc && doc.body) doc.body.classList.toggle('lizi-silent-load', !!on);
    } catch { /* ignore */ }
  }

  function hexToRgbArr(hex) {
    if (typeof hex !== 'string') return null;
    const h = hex.trim().replace(/^#/, '');
    if (!/^[0-9a-f]{6}$/i.test(h)) return null;
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }

  function postPaletteToGame(colors) {
    try {
      if (!frameEl || !frameEl.contentWindow || !isOpenState) return;
      frameEl.contentWindow.postMessage({ type: 'lizi:palette', colors: Array.isArray(colors) ? colors : [] }, '*');
    } catch { /* ignore */ }
  }

  async function syncTrackCoverPalette(track, myGen) {
    if (!track) {
      postPaletteToGame([]);
      return;
    }
    const coverUrl = track.cover || track.pic || track.picUrl || track.artwork || '';
    if (!coverUrl) {
      postPaletteToGame([]);
      return;
    }
    const P = getPlayer();
    if (!P) return;
    try {
      let colors = [];
      if (typeof P.paletteFromCover === 'function') {
        const pal = await P.paletteFromCover(coverUrl);
        if (myGen !== loadGen || !isOpenState) return;
        if (pal) {
          const mainRgb = hexToRgbArr(pal.main || pal.accent);
          if (mainRgb) colors.push(mainRgb);
          if (Array.isArray(pal.colors)) {
            for (const c of pal.colors) {
              if (Array.isArray(c) && c.length >= 3) colors.push(c);
            }
          }
          if (Array.isArray(pal.stops)) {
            for (const s of pal.stops) {
              const rgb = hexToRgbArr(s);
              if (rgb) colors.push(rgb);
            }
          }
        }
      } else if (typeof P.extractColors === 'function') {
        const extracted = await P.extractColors(coverUrl);
        if (myGen !== loadGen || !isOpenState) return;
        if (Array.isArray(extracted)) colors = extracted;
      }
      postPaletteToGame(colors);
    } catch {
      postPaletteToGame([]);
    }
  }

  function setFooterTrackPreview(name, typeText) {
    try {
      const doc = frameEl && frameEl.contentDocument;
      if (!doc) return;
      const tEl = doc.getElementById('track');
      const tyEl = doc.getElementById('type');
      if (tEl && name != null) tEl.textContent = name;
      if (tyEl && typeText != null) tyEl.textContent = typeText;
    } catch { /* ignore */ }
  }

  function patchIframeLayoutAndHooks() {
    if (!frameEl) return;
    try {
      const doc = frameEl.contentDocument;
      if (!doc || !doc.head) return;

      if (!doc.getElementById('lizi-as-fit')) {
        const st = doc.createElement('style');
        st.id = 'lizi-as-fit';
        const mobile = isMobileTouch();
        const isAndroid = !!window.__liziAndroid;
        st.textContent = `
          html, body {
            touch-action: manipulation;
            overscroll-behavior: none;
            -webkit-user-select: none;
            user-select: none;
            -webkit-tap-highlight-color: transparent;
          }
          canvas, #fightkeys button, #controls button { touch-action: none !important; }
          #home header {
            top: calc(env(safe-area-inset-top, 0px) + 52px) !important;
            left: calc(env(safe-area-inset-left, 0px) + 14px) !important;
            right: calc(env(safe-area-inset-right, 0px) + 14px) !important;
          }
          #hud header {
            top: calc(env(safe-area-inset-top, 0px) + 52px) !important;
            left: calc(env(safe-area-inset-left, 0px) + 14px) !important;
            right: calc(env(safe-area-inset-right, 0px) + 14px) !important;
          }
          #hud.duel header { top: calc(env(safe-area-inset-top, 0px) + 48px) !important; }
          body.lizi-silent-load #dialog { opacity: 0 !important; pointer-events: none !important; }
          ${mobile ? `
            #hint { display: none !important; }
            #home footer {
              bottom: calc(env(safe-area-inset-bottom, 0px) + 12px) !important;
              left: calc(env(safe-area-inset-left, 0px) + 16px) !important;
              right: calc(env(safe-area-inset-right, 0px) + 16px) !important;
            }
            /* 参考王者荣耀 / 绝区零动作手游人体工学规范：
               - 左手：宽大连续滑动方向区（◀ 后退 / ▶ 前进），手指按住左右滑动无需抬手，带外扩热区
               - 右手：黄金扇形技能弧——超大主攻键「出拳」(30vh) + 顺手弧位「踢击」(23.5vh) + 上弧「防御」(22.5vh)
               - 全部使用视口相对尺寸 (vh/vw) + 外扩隐形热区，确保真机大小饱满、绝不误触
               - 保留游戏原生 #hud.duel 切换逻辑，两套按键永不重叠 */
            #fightkeys {
              position: fixed !important;
              inset: 0 !important;
              width: auto !important;
              height: auto !important;
              transform: none !important;
              opacity: 1 !important;
              filter: none !important;
              pointer-events: none !important;
              margin: 0 !important;
              padding: 0 !important;
              --as-r-anchor: max(calc(env(safe-area-inset-right, 0px) + 20px), 3.6vw);
              --as-b-anchor: max(calc(env(safe-area-inset-bottom, 0px) + 16px), 4.5vh);
              --as-l-anchor: max(calc(env(safe-area-inset-left, 0px) + 18px), 3.4vw);
              --as-mv-w: clamp(104px, 14.5vw, 152px);
              --as-mv-h: clamp(96px, 26.5vh, 132px);
              --as-mv-gap: clamp(12px, 1.8vw, 18px);
              --as-j-sz: clamp(112px, 30vh, 146px);
              --as-k-sz: clamp(88px, 23.5vh, 114px);
              --as-l-sz: clamp(84px, 22.5vh, 110px);
            }
            #hud:not(.duel) #fightkeys { display: none !important; }
            #hud.duel #controls { display: none !important; }
            .lizi-as-movepad {
              position: fixed !important;
              left: calc(var(--as-l-anchor) - 16px) !important;
              bottom: calc(var(--as-b-anchor) - 14px) !important;
              width: calc(var(--as-mv-w) * 2 + var(--as-mv-gap) + 32px) !important;
              height: calc(var(--as-mv-h) + 28px) !important;
              pointer-events: auto !important;
              touch-action: none !important;
              z-index: 3 !important;
              background: transparent !important;
            }
            #fightkeys button {
              pointer-events: auto !important;
              position: fixed !important;
              display: flex !important;
              align-items: center !important;
              justify-content: center !important;
              padding: 0 !important;
              background: rgba(16, 17, 24, 0.62) !important;
              border: 2.2px solid rgba(255, 255, 255, 0.32) !important;
              color: #ffffff !important;
              font-size: clamp(18px, 4.6vh, 22px) !important;
              font-weight: 700 !important;
              letter-spacing: 0.04em !important;
              backdrop-filter: blur(8px) !important;
              -webkit-backdrop-filter: blur(8px) !important;
              box-shadow: 0 10px 26px rgba(0, 0, 0, 0.44), inset 0 1px 0 rgba(255, 255, 255, 0.2) !important;
              transition: transform 60ms ease, background 85ms ease, border-color 85ms ease !important;
              overflow: visible !important;
              z-index: 2 !important;
            }
            /* 视觉与热区解耦：技能键隐形外扩 14px 触控范围 */
            #fightkeys button::after {
              content: "" !important;
              position: absolute !important;
              inset: -14px !important;
              border-radius: inherit !important;
            }
            #fightkeys button kbd, #controls button kbd { display: none !important; }
            #fightkeys button[data-fight="KeyA"] {
              left: var(--as-l-anchor) !important;
              bottom: var(--as-b-anchor) !important;
              width: var(--as-mv-w) !important;
              height: var(--as-mv-h) !important;
              border-radius: 22px !important;
            }
            #fightkeys button[data-fight="KeyD"] {
              left: calc(var(--as-l-anchor) + var(--as-mv-w) + var(--as-mv-gap)) !important;
              bottom: var(--as-b-anchor) !important;
              width: var(--as-mv-w) !important;
              height: var(--as-mv-h) !important;
              border-radius: 22px !important;
              margin-right: 0 !important;
            }
            #fightkeys button[data-fight="KeyJ"] {
              right: var(--as-r-anchor) !important;
              bottom: var(--as-b-anchor) !important;
              width: var(--as-j-sz) !important;
              height: var(--as-j-sz) !important;
              border-radius: 50% !important;
              font-size: clamp(21px, 5.4vh, 26px) !important;
              background: rgba(210, 38, 38, 0.64) !important;
              border-color: rgba(255, 118, 108, 0.94) !important;
            }
            #fightkeys button[data-fight="KeyK"] {
              right: calc(var(--as-r-anchor) + var(--as-j-sz) + clamp(16px, 2.4vw, 24px)) !important;
              bottom: calc(var(--as-b-anchor) + clamp(14px, 4vh, 24px)) !important;
              width: var(--as-k-sz) !important;
              height: var(--as-k-sz) !important;
              border-radius: 50% !important;
              font-size: clamp(17px, 4.4vh, 21px) !important;
              background: rgba(196, 108, 8, 0.6) !important;
              border-color: rgba(251, 191, 36, 0.9) !important;
            }
            #fightkeys button[data-fight="KeyL"] {
              right: calc(var(--as-r-anchor) + clamp(24px, 3.6vw, 40px)) !important;
              bottom: calc(var(--as-b-anchor) + var(--as-j-sz) + clamp(14px, 3.4vh, 22px)) !important;
              width: var(--as-l-sz) !important;
              height: var(--as-l-sz) !important;
              border-radius: 50% !important;
              font-size: clamp(17px, 4.4vh, 21px) !important;
              background: rgba(14, 132, 196, 0.58) !important;
              border-color: rgba(56, 189, 248, 0.9) !important;
            }
            #fightkeys button.held, #fightkeys button:active,
            #controls button:active, #controls button.lizi-pressed {
              transform: scale(0.91) !important;
              background: rgba(255, 255, 255, 0.36) !important;
              border-color: #ffffff !important;
            }
            /* 节奏模式（#hud:not(.duel)）：大号左右半屏热区 + 清晰拇指圆环 + 底部宽大闪避键 */
            #controls {
              position: fixed !important;
              inset: 0 !important;
              pointer-events: none !important;
            }
            .lizi-as-rzone {
              position: fixed !important;
              bottom: 0 !important;
              width: 39vw !important;
              height: 70vh !important;
              pointer-events: auto !important;
              touch-action: none !important;
              z-index: 1 !important;
            }
            .lizi-as-rzone--0 { left: 0 !important; }
            .lizi-as-rzone--1 { right: 0 !important; }
            #controls button {
              pointer-events: auto !important;
              position: fixed !important;
              font-size: clamp(19px, 5vh, 24px) !important;
              font-weight: 700 !important;
              background: rgba(16, 17, 24, 0.64) !important;
              border: 2.2px solid rgba(255, 255, 255, 0.38) !important;
              backdrop-filter: blur(8px) !important;
              z-index: 2 !important;
            }
            #controls button[data-key="0"] {
              left: max(calc(env(safe-area-inset-left, 0px) + 22px), 4.5vw) !important;
              bottom: max(calc(env(safe-area-inset-bottom, 0px) + 20px), 5.5vh) !important;
              width: clamp(102px, 27.5vh, 140px) !important;
              height: clamp(102px, 27.5vh, 140px) !important;
              border-radius: 50% !important;
            }
            #controls button[data-key="1"] {
              right: max(calc(env(safe-area-inset-right, 0px) + 22px), 4.5vw) !important;
              bottom: max(calc(env(safe-area-inset-bottom, 0px) + 20px), 5.5vh) !important;
              width: clamp(102px, 27.5vh, 140px) !important;
              height: clamp(102px, 27.5vh, 140px) !important;
              border-radius: 50% !important;
            }
            #controls button[data-key="2"] {
              left: 50% !important;
              bottom: max(calc(env(safe-area-inset-bottom, 0px) + 18px), 4.5vh) !important;
              transform: translateX(-50%) !important;
              width: clamp(138px, 20vw, 186px) !important;
              height: clamp(54px, 14.5vh, 72px) !important;
              border-radius: 999px !important;
              z-index: 4 !important;
            }
            #controls button[data-key="2"]:active {
              transform: translateX(-50%) scale(0.92) !important;
            }
            @media (orientation: portrait) {
              #fightkeys {
                --as-r-anchor: max(calc(env(safe-area-inset-right, 0px) + 12px), 3.2vw);
                --as-b-anchor: max(calc(env(safe-area-inset-bottom, 0px) + 32px), 4.2vh);
                --as-l-anchor: max(calc(env(safe-area-inset-left, 0px) + 12px), 3.2vw);
                --as-mv-w: clamp(72px, 19vw, 98px);
                --as-mv-h: clamp(84px, 11.8vh, 108px);
                --as-mv-gap: 8px;
                --as-j-sz: clamp(90px, 23vw, 118px);
                --as-k-sz: clamp(72px, 18.5vw, 94px);
                --as-l-sz: clamp(70px, 18vw, 92px);
              }
              #fightkeys button[data-fight="KeyK"] {
                right: calc(var(--as-r-anchor) + var(--as-j-sz) + 10px) !important;
                bottom: calc(var(--as-b-anchor) + 10px) !important;
              }
              #fightkeys button[data-fight="KeyL"] {
                right: calc(var(--as-r-anchor) + 12px) !important;
                bottom: calc(var(--as-b-anchor) + var(--as-j-sz) + 10px) !important;
              }
              .lizi-as-rzone { width: 42vw !important; height: 42vh !important; }
              #controls button[data-key="0"],
              #controls button[data-key="1"] {
                width: clamp(98px, 25vw, 128px) !important;
                height: clamp(98px, 25vw, 128px) !important;
                bottom: max(calc(env(safe-area-inset-bottom, 0px) + 74px), 9vh) !important;
              }
              #controls button[data-key="2"] {
                height: 50px !important;
                bottom: max(calc(env(safe-area-inset-bottom, 0px) + 16px), 2vh) !important;
              }
            }
            @media (max-height: 440px) and (orientation: landscape) {
              #home header, #hud header { top: calc(env(safe-area-inset-top, 0px) + 44px) !important; }
            }
          ` : `
            /* 桌面端彻底屏蔽游戏内置 @media(pointer:coarse) 触屏格斗键，防止触摸屏电脑误显手机按键 */
            #hud.duel #fightkeys { display: none !important; }
          `}
          ${isAndroid ? '[data-act="screen"] { display: none !important; }' : ''}
        `;
        doc.head.appendChild(st);
      }

      if (!doc.body.dataset.liziHooked) {
        doc.body.dataset.liziHooked = '1';
        const startBtn = doc.getElementById('start');
        if (startBtn) {
          startBtn.addEventListener('click', (e) => {
            const sel = getSelectedTrack();
            if (!sel.track) return;
            if (readyKey === sel.key && loadingState === 'ready') return;
            if (loadingState === 'error') return;
            e.preventDefault();
            e.stopImmediatePropagation();
            pendingStart = true;
            setFooterTrackPreview(sel.track.name || '当前曲目', '当前列表 · 载入完成后自动开打…');
            if (loadingState === 'idle') loadSelectedTrackIntoGame(false);
          }, true);
        }

        const fileEl = doc.getElementById('file');
        if (fileEl) {
          fileEl.addEventListener('change', (e) => {
            if (e && e.isTrusted) {
              loadGen++;
              loadingState = 'ready';
              readyKey = '__manual__';
              pendingStart = false;
              setSilentMask(false);
              disconnectDialogObserver();
              syncQueueBar();
            }
          }, true);
        }

        // 手机端：
        // 1. 格斗模式左手「◀ 后退 / ▶ 前进」支持连续左右滑动切换（按住拖动无需抬手，且阻止冒泡绝不误触出拳）
        // 2. 节奏模式左右大面积半屏盲拍热区
        if (isMobileTouch()) {
          const win = frameEl.contentWindow;
          const fightKeys = doc.getElementById('fightkeys');
          const controlsEl = doc.getElementById('controls');
          const hudEl = doc.getElementById('hud');

          if (win && fightKeys) {
            const btnA = fightKeys.querySelector('button[data-fight="KeyA"]');
            const btnD = fightKeys.querySelector('button[data-fight="KeyD"]');
            if (btnA && btnD) {
              const pad = doc.createElement('div');
              pad.className = 'lizi-as-movepad';
              pad.setAttribute('aria-label', '左右滑动移动区');
              fightKeys.appendChild(pad);

              let movePid = null;
              let moveCur = '';
              const fireFightKey = (code, down) => {
                try {
                  doc.dispatchEvent(new win.KeyboardEvent(down ? 'keydown' : 'keyup', { code, bubbles: true }));
                } catch {
                  doc.dispatchEvent(new KeyboardEvent(down ? 'keydown' : 'keyup', { code, bubbles: true }));
                }
              };
              const applyMove = (clientX) => {
                const rA = btnA.getBoundingClientRect();
                const rD = btnD.getBoundingClientRect();
                const midX = (rA.right + rD.left) * 0.5;
                const next = clientX < midX ? 'KeyA' : 'KeyD';
                if (next === moveCur) return;
                if (moveCur) fireFightKey(moveCur, false);
                moveCur = next;
                fireFightKey(moveCur, true);
              };
              const releaseMove = () => {
                movePid = null;
                if (moveCur) {
                  fireFightKey(moveCur, false);
                  moveCur = '';
                }
              };
              pad.addEventListener('pointerdown', (e) => {
                if (!hudEl || hudEl.hidden || !hudEl.classList.contains('duel')) return;
                e.preventDefault();
                e.stopPropagation();
                movePid = e.pointerId;
                try { pad.setPointerCapture(e.pointerId); } catch { /* ignore */ }
                applyMove(e.clientX);
              });
              pad.addEventListener('pointermove', (e) => {
                if (e.pointerId !== movePid) return;
                e.preventDefault();
                e.stopPropagation();
                applyMove(e.clientX);
              });
              pad.addEventListener('pointerup', (e) => { if (e.pointerId === movePid) { e.stopPropagation(); releaseMove(); } });
              pad.addEventListener('pointercancel', (e) => { if (e.pointerId === movePid) { e.stopPropagation(); releaseMove(); } });
              pad.addEventListener('lostpointercapture', () => { if (movePid !== null) releaseMove(); });
              win.addEventListener('blur', releaseMove);
            }
          }

          if (controlsEl) {
            const b0 = controlsEl.querySelector('button[data-key="0"]');
            const b1 = controlsEl.querySelector('button[data-key="1"]');
            const wireRhythmZone = (cls, btn) => {
              if (!btn) return;
              const z = doc.createElement('div');
              z.className = `lizi-as-rzone ${cls}`;
              controlsEl.insertBefore(z, controlsEl.firstChild);
              z.addEventListener('pointerdown', (e) => {
                if (!hudEl || hudEl.hidden || hudEl.classList.contains('duel')) return;
                e.preventDefault();
                e.stopPropagation();
                btn.classList.add('lizi-pressed');
                clearTimeout(btn._liziPulse);
                btn._liziPulse = setTimeout(() => btn.classList.remove('lizi-pressed'), 110);
                try {
                  btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'touch' }));
                } catch {
                  btn.click();
                }
              });
            };
            wireRhythmZone('lizi-as-rzone--0', b0);
            wireRhythmZone('lizi-as-rzone--1', b1);
          }
        }
      }
    } catch { /* ignore */ }
  }

  function feedFileSilentlyToGame(file, name, myGen, trackKey) {
    return new Promise((resolve, reject) => {
      const doc = frameEl && frameEl.contentDocument;
      const fileInput = doc && doc.getElementById('file');
      const dialogEl = doc && doc.getElementById('dialog');
      const homeEl = doc && doc.getElementById('home');
      if (!doc || !fileInput || !dialogEl) {
        reject(new Error('游戏页面尚未就绪'));
        return;
      }
      if (homeEl && homeEl.hidden) {
        resolve(false);
        return;
      }

      disconnectDialogObserver();
      loadingState = 'analyzing';
      syncQueueBar();
      setFooterTrackPreview(name, '当前列表 · 正在分析节拍…');
      setSilentMask(true);

      let settled = false;
      let sawDialogOpen = false;
      const cleanup = () => {
        disconnectDialogObserver();
        clearTimeout(timeoutId);
      };

      const checkDone = () => {
        if (settled) return;
        if (myGen !== loadGen || !isOpenState) {
          settled = true;
          cleanup();
          setSilentMask(false);
          resolve(false);
          return;
        }
        if (!dialogEl.hidden) {
          sawDialogOpen = true;
          return;
        }
        if (sawDialogOpen && dialogEl.hidden) {
          settled = true;
          cleanup();
          setSilentMask(false);

          const startBtn = doc.getElementById('start');
          const typeEl = doc.getElementById('type');
          const toastEl = doc.getElementById('toast');
          const loadedOk = !!(startBtn && startBtn.textContent && startBtn.textContent.includes('开始游戏'));
          if (!loadedOk) {
            reject(new Error((toastEl && !toastEl.hidden && toastEl.textContent) || '音频分析失败'));
            return;
          }
          if (typeEl && typeEl.textContent) {
            typeEl.textContent = typeEl.textContent.replace(/^本地曲目/, '当前列表');
          }
          loadingState = 'ready';
          readyKey = trackKey;
          syncQueueBar();
          if (pendingStart) {
            pendingStart = false;
            setTimeout(() => startBtn.click(), 30);
          }
          resolve(true);
        }
      };

      dialogObserver = new MutationObserver(checkDone);
      dialogObserver.observe(dialogEl, { attributes: true, attributeFilter: ['hidden'] });

      const timeoutId = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        setSilentMask(false);
        reject(new Error('节拍分析超时'));
      }, 25000);

      try {
        const dt = new DataTransfer();
        dt.items.add(file);
        fileInput.files = dt.files;
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      } catch (err) {
        settled = true;
        cleanup();
        setSilentMask(false);
        reject(err);
      }
    });
  }

  async function loadSelectedTrackIntoGame(silentErrors = true) {
    const sel = getSelectedTrack();
    if (!sel.track) {
      loadingState = 'idle';
      readyKey = '';
      syncQueueBar();
      return;
    }

    const myGen = ++loadGen;
    const track = sel.track;
    const name = track.name || track.title || '当前曲目';
    const safeName = `${String(name).replace(/[<>:"/\\|?*]+/g, '_') || 'LIZI曲目'}.mp3`;

    loadingState = 'fetching';
    readyKey = '';
    syncQueueBar();
    setFooterTrackPreview(name, '当前列表 · 正在载入音频…');
    // 并行提取当前曲目封面配色注入 3D 舞池（失败自动回落默认霓虹轮换）
    syncTrackCoverPalette(track, myGen);

    try {
      const resolved = await resolveTrackAudioUrl(track, sel.index);
      if (myGen !== loadGen || !isOpenState) return;
      if (!resolved.url) {
        const reasonMap = {
          vip: '该曲目需登录或会员权限',
          'local-missing': '本地音频文件缺失',
          network: '网络连接异常',
        };
        throw new Error(reasonMap[resolved.reason] || '该曲目暂无可用播放流');
      }
      const resp = await fetch(resolved.url, { credentials: 'same-origin' });
      if (myGen !== loadGen || !isOpenState) return;
      if (!resp.ok) throw new Error(`拉取音频失败 (HTTP ${resp.status})`);
      const blob = await resp.blob();
      if (myGen !== loadGen || !isOpenState) return;
      if (!blob || blob.size < 4096) throw new Error('音频数据为空');

      const file = new File([blob], safeName, { type: blob.type || 'audio/mpeg' });
      await feedFileSilentlyToGame(file, name, myGen, sel.key);
    } catch (err) {
      if (myGen !== loadGen || !isOpenState) return;
      loadingState = 'error';
      readyKey = '';
      pendingStart = false;
      setSilentMask(false);
      syncQueueBar();
      setFooterTrackPreview('Night Shift', '内置曲目  /  1:01');
      const msg = err && err.message ? err.message : '音频载入失败';
      if (!silentErrors || msg) {
        showStatus(`「${name}」载入失败（${msg}），可试玩示例或切换列表其他歌曲`, 3600);
      }
    }
  }

  function stepQueueTrack(delta) {
    const q = getQueue();
    if (q.length <= 1) return;
    const doc = frameEl && frameEl.contentDocument;
    const homeEl = doc && doc.getElementById('home');
    if (homeEl && homeEl.hidden) {
      showStatus('请先返回主菜单再切换歌曲', 2000);
      return;
    }
    queue.step(delta, q.length);
    pendingStart = false;
    loadSelectedTrackIntoGame(false);
  }

  function ensureDOM() {
    if (rootEl) return rootEl;
    const el = document.createElement('section');
    el.id = 'lizi-aftershock';
    el.hidden = true;
    el.setAttribute('aria-label', '余震 / AFTERSHOCK · 异潮');
    el.innerHTML = `
      <div class="as-drag-strip" aria-hidden="true"></div>
      <div class="as-bar" role="toolbar" aria-label="余震控制栏">
        <button type="button" class="as-btn" id="as-btn-back" title="退出《余震》返回 LIZI">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>
          <span>返回</span>
        </button>
        <span class="as-sep" id="as-sep-q" hidden aria-hidden="true"></span>
        <button type="button" class="as-btn as-btn--ico" id="as-btn-prev" hidden title="切换列表上一首" aria-label="切换列表上一首">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>
        </button>
        <span class="as-qinfo" id="as-qinfo" hidden></span>
        <button type="button" class="as-btn as-btn--ico" id="as-btn-next" hidden title="切换列表下一首" aria-label="切换列表下一首">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>
        </button>
      </div>
      <div class="as-status" id="as-status" hidden></div>
      <iframe class="as-frame" id="as-frame" title="余震 / AFTERSHOCK · 异潮" allow="autoplay; fullscreen"></iframe>
    `;
    document.body.appendChild(el);
    rootEl = el;
    frameEl = el.querySelector('#as-frame');
    prevBtn = el.querySelector('#as-btn-prev');
    nextBtn = el.querySelector('#as-btn-next');
    qInfoEl = el.querySelector('#as-qinfo');
    qSepEl = el.querySelector('#as-sep-q');
    statusEl = el.querySelector('#as-status');

    el.querySelector('#as-btn-back').addEventListener('click', () => close());
    prevBtn.addEventListener('click', () => stepQueueTrack(-1));
    nextBtn.addEventListener('click', () => stepQueueTrack(1));

    const rotBtn = createRotateButton ? createRotateButton('as-btn') : null;
    if (rotBtn) {
      const bar = el.querySelector('.as-bar');
      const sep = document.createElement('span');
      sep.className = 'as-sep';
      sep.setAttribute('aria-hidden', 'true');
      bar.appendChild(sep);
      bar.appendChild(rotBtn);
    }

    frameEl.addEventListener('load', () => {
      if (!isOpenState) return;
      patchIframeLayoutAndHooks();
      try { frameEl.contentWindow && frameEl.contentWindow.focus(); } catch { /* ignore */ }
      if (getSelectedTrack().track) {
        loadSelectedTrackIntoGame(true);
      }
    });

    return el;
  }

  function open() {
    ensureDOM();
    if (isOpenState) return;
    isOpenState = true;

    const P = getPlayer();
    const a = P && P.audio;
    wasPlayerPlaying = !!(a && !a.paused);
    if (wasPlayerPlaying) {
      try { a.pause(); } catch { /* ignore */ }
    }

    queue.selectCurrent(P);
    loadGen++;
    loadingState = 'idle';
    readyKey = '';
    pendingStart = false;
    syncQueueBar();
    showStatus('', 0);

    rootEl.hidden = false;
    document.body.classList.add('is-aftershock-open');
    if (notifyOrientation) notifyOrientation();
    frameEl.src = PLAY_URL;

    requestAnimationFrame(() => {
      if (rootEl && isOpenState) rootEl.classList.add('is-in');
    });
  }

  function close() {
    if (!isOpenState || !rootEl) return;
    isOpenState = false;
    loadGen++;
    loadingState = 'idle';
    readyKey = '';
    pendingStart = false;
    disconnectDialogObserver();
    if (statusTimer) { clearTimeout(statusTimer); statusTimer = 0; }
    showStatus('', 0);

    rootEl.classList.remove('is-in');
    document.body.classList.remove('is-aftershock-open');
    if (notifyOrientation) notifyOrientation();

    try { frameEl.src = 'about:blank'; } catch { /* ignore */ }
    setTimeout(() => {
      if (!isOpenState && rootEl) rootEl.hidden = true;
    }, 180);

    if (wasPlayerPlaying) {
      wasPlayerPlaying = false;
      const P = getPlayer();
      const a = P && P.audio;
      if (a && a.paused && a.src) {
        try { a.play().catch(() => {}); } catch { /* ignore */ }
      }
    }
  }

  return {
    open,
    close,
    isOpen: () => isOpenState,
  };
})();

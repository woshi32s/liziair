/* ==========================================================================
   public/tools/saltline/saltline.js —— 《SALTLINE · 盐境 / 声迹公路》LIZI 宿主桥接
   --------------------------------------------------------------------------
   功能：
     1. 全屏隔离承载 Codex 制作的 3D 盐湖公路音乐驾驶游戏（play.html）
     2. 打开即自动将默认曲目替换为 LIZI 当前播放列表歌曲（即使尚未播放也可一键使用），
        并同步拉取该歌曲的 YRC / LRC 歌词一并送入公路 3D 歌词浮标！
     3. 左上角支持 ‹ / › 切换当前播放列表任意曲目；进入暂停 LIZI 背景音乐、退出彻底释放显存
     4. 同源注入顶栏安全下移样式，彻底避让桌面窗口三键与左上角控制条
   ========================================================================== */
window.LIZI_SALTLINE = (() => {
  'use strict';

  const PLAY_URL = 'tools/saltline/play.html';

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

  const { getPlayer, getQueue, trackKeyOf, resolveTrackAudioUrl, createQueue, isMobileTouch, notifyOrientation, createRotateButton } = window.LIZI_GAME_BRIDGE;
  const queue = createQueue();
  const { getSelectedTrack } = queue;
  let loadGen = 0;
  let loadingState = 'idle'; // 'idle' | 'fetching' | 'ready' | 'error'
  let readyKey = '';
  let pendingAction = ''; // '' | 'cruise' | 'start'

  function getAPI() {
    try { return (typeof API !== 'undefined' && API) || window.API || null; }
    catch { return window.API || null; }
  }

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
    queue.render({ qSepEl, prevBtn, nextBtn, qInfoEl }, loadingState === 'fetching');
  }

  function setMenuText(captionText, durText, hintLabel) {
    try {
      const doc = frameEl && frameEl.contentDocument;
      if (!doc) return;
      const cEl = doc.getElementById('caption');
      const dEl = doc.getElementById('dur');
      const sEl = doc.getElementById('sourceLabel');
      if (cEl && captionText != null) {
        cEl.textContent = captionText;
        cEl.title = captionText;
      }
      if (dEl && durText != null) dEl.textContent = durText;
      if (sEl && hintLabel != null) sEl.textContent = hintLabel;
    } catch { /* ignore */ }
  }

  function formatLrcTime(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const m = Math.floor(s / 60);
    const r = s - m * 60;
    return `${String(m).padStart(2, '0')}:${r < 10 ? '0' : ''}${r.toFixed(2)}`;
  }

  function buildLrcFromParsedLines(lines) {
    if (!Array.isArray(lines) || !lines.length) return '';
    return lines
      .filter((l) => l && Number.isFinite(Number(l.t)) && String(l.text || '').trim())
      .map((l) => `[${formatLrcTime(l.t)}]${String(l.text).trim()}`)
      .join('\n');
  }

  async function resolveTrackLyricFile(track, idx, safeBaseName) {
    const P = getPlayer();
    const A = getAPI();
    // 1. 优先复用当前播放器已加载好的歌词数组
    const q = getQueue();
    const curActiveTrack = (P && P.state && P.state.index >= 0) ? q[P.state.index] : null;
    if (
      P && P.state && Array.isArray(P.state.lyric) && P.state.lyric.length
      && curActiveTrack && trackKeyOf(curActiveTrack, P.state.index) === trackKeyOf(track, idx)
    ) {
      const lrcTxt = buildLrcFromParsedLines(P.state.lyric);
      if (lrcTxt) return new File([lrcTxt], `${safeBaseName}.lrc`, { type: 'text/plain;charset=utf-8' });
    }
    if (!A || !track) return null;

    const src = track.source || 'netease';
    try {
      if (src === 'local') {
        if (window.LIZI_LOCAL && typeof window.LIZI_LOCAL.lyricOf === 'function') {
          const d = await window.LIZI_LOCAL.lyricOf(track.id);
          const raw = d && (d.yrc || d.lrc || (typeof d === 'string' ? d : ''));
          if (raw && raw.trim()) {
            const ext = (d && d.yrc) ? 'yrc' : 'lrc';
            return new File([raw], `${safeBaseName}.${ext}`, { type: 'text/plain;charset=utf-8' });
          }
        }
        return null;
      }
      let d = null;
      if (src === 'qq' && typeof A.qqLyric === 'function') {
        d = await A.qqLyric(track.mid || track.id);
      } else if (src !== 'netease' && typeof A.srcLyric === 'function') {
        d = await A.srcLyric(track);
      } else if (typeof A.lyric === 'function') {
        d = await A.lyric(track.id);
      }
      if (!d) return null;
      const yrc = d.yrc && (typeof d.yrc === 'string' ? d.yrc : d.yrc.lyric);
      const lrc = (d.lrc && (typeof d.lrc === 'string' ? d.lrc : d.lrc.lyric)) || d.lyric || '';
      if (yrc && String(yrc).trim()) {
        return new File([String(yrc)], `${safeBaseName}.yrc`, { type: 'text/plain;charset=utf-8' });
      }
      if (lrc && String(lrc).trim()) {
        return new File([String(lrc)], `${safeBaseName}.lrc`, { type: 'text/plain;charset=utf-8' });
      }
    } catch { /* 歌词非必需，失败静默跳过 */ }
    return null;
  }

  function patchIframeLayoutAndHooks() {
    if (!frameEl) return;
    try {
      const doc = frameEl.contentDocument;
      if (!doc || !doc.head) return;
      if (!doc.getElementById('lizi-sl-fit')) {
        const st = doc.createElement('style');
        st.id = 'lizi-sl-fit';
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
          #world, #touch button { touch-action: none !important; }
          .top {
            top: calc(env(safe-area-inset-top, 0px) + 52px) !important;
            left: calc(env(safe-area-inset-left, 0px) + 14px) !important;
            right: calc(env(safe-area-inset-right, 0px) + 14px) !important;
          }
          #current {
            top: calc(env(safe-area-inset-top, 0px) + 52px) !important;
            left: calc(env(safe-area-inset-left, 0px) + 14px) !important;
          }
          #hero { top: max(22%, calc(env(safe-area-inset-top, 0px) + 112px)) !important; }
          ${mobile ? `
            .playing:not(.paused):not(.done) #touch {
              display: flex !important;
              position: fixed !important;
              inset: 0 !important;
              pointer-events: none !important;
              z-index: 25 !important;
            }
            /* 左手拇指舒适区（QQ飞车 / 巅峰极速标准大热区）：大号油门/刹车（支持上下滑切不抬手）+ 内侧大圆推进键 */
            #touch > div:nth-child(2) {
              position: fixed !important;
              left: max(calc(env(safe-area-inset-left, 0px) + 18px), 3.4vw) !important;
              bottom: max(calc(env(safe-area-inset-bottom, 0px) + 16px), 4.5vh) !important;
              display: grid !important;
              grid-template-columns: clamp(108px, 14.8vw, 154px) clamp(88px, 24vh, 118px) !important;
              grid-template-rows: clamp(72px, 20.5vh, 98px) clamp(68px, 19vh, 94px) !important;
              column-gap: clamp(14px, 2vw, 22px) !important;
              row-gap: clamp(10px, 2.6vh, 16px) !important;
              align-items: center !important;
              justify-items: center !important;
              pointer-events: none !important;
            }
            #touch button {
              position: relative !important;
              pointer-events: auto !important;
              border-radius: 20px !important;
              font-size: clamp(17px, 4.4vh, 22px) !important;
              font-weight: 700 !important;
              letter-spacing: 0.04em !important;
              color: #ffffff !important;
              background: rgba(18, 20, 26, 0.62) !important;
              border: 2px solid rgba(255, 255, 255, 0.32) !important;
              backdrop-filter: blur(8px);
              -webkit-backdrop-filter: blur(8px);
              box-shadow: 0 10px 26px rgba(0, 0, 0, 0.36), inset 0 1px 0 rgba(255, 255, 255, 0.18) !important;
              transition: transform 65ms ease, background 80ms ease, border-color 80ms ease !important;
              overflow: visible !important;
            }
            /* 视觉与热区解耦：所有主操作键向外隐形扩展 12px 触控热区，盲按不易滑脱 */
            #touch button::after {
              content: "" !important;
              position: absolute !important;
              inset: -12px !important;
              border-radius: inherit !important;
            }
            #touch button[data-code="KeyW"] {
              grid-column: 1 !important;
              grid-row: 1 !important;
              width: 100% !important;
              height: 100% !important;
              background: rgba(255, 87, 27, 0.72) !important;
              border-color: rgba(255, 186, 152, 0.88) !important;
            }
            #touch button[data-code="KeyS"] {
              grid-column: 1 !important;
              grid-row: 2 !important;
              width: 100% !important;
              height: 100% !important;
              background: rgba(24, 28, 36, 0.68) !important;
            }
            #touch button[data-code="ShiftLeft"] {
              grid-column: 2 !important;
              grid-row: 1 / span 2 !important;
              width: clamp(88px, 24vh, 118px) !important;
              height: clamp(88px, 24vh, 118px) !important;
              min-width: 0 !important;
              padding: 0 !important;
              border-radius: 50% !important;
              background: rgba(245, 158, 11, 0.74) !important;
              border-color: rgba(254, 240, 138, 0.9) !important;
              font-size: clamp(16px, 4.2vh, 20px) !important;
            }
            /* 右手拇指舒适区：超宽左右转向键（支持连续横向滑动转向，无需抬手） */
            #touch > div:nth-child(1) {
              position: fixed !important;
              right: max(calc(env(safe-area-inset-right, 0px) + 18px), 3.4vw) !important;
              bottom: max(calc(env(safe-area-inset-bottom, 0px) + 18px), 5vh) !important;
              display: flex !important;
              gap: clamp(12px, 1.8vw, 18px) !important;
              align-items: center !important;
              padding: 14px !important;
              margin: -14px !important;
              pointer-events: auto !important;
              touch-action: none !important;
            }
            #touch button[data-code="KeyA"],
            #touch button[data-code="KeyD"] {
              width: clamp(108px, 15vw, 158px) !important;
              height: clamp(98px, 27vh, 134px) !important;
              min-width: 0 !important;
              border-radius: 24px !important;
              font-size: clamp(28px, 7vh, 38px) !important;
              background: rgba(18, 20, 26, 0.6) !important;
            }
            #touch button.on, #touch button:active {
              transform: scale(0.93) !important;
              background: rgba(255, 255, 255, 0.36) !important;
              border-color: #ffffff !important;
              color: #ffffff !important;
            }
            #touch button[data-code="KeyW"].on {
              background: rgba(255, 108, 48, 0.94) !important;
            }
            #touch button[data-code="ShiftLeft"].on {
              background: rgba(251, 191, 36, 0.95) !important;
              color: #1c1304 !important;
            }
            #tip { display: none !important; }
            /* 参考主流赛车手游 HUD：小地图上移左上（避开单圈计时/最佳）、码表上移右上，彻底解放底部双拇指操作区 */
            .playing #mapArea {
              bottom: auto !important;
              top: calc(env(safe-area-inset-top, 0px) + 116px) !important;
              left: max(calc(env(safe-area-inset-left, 0px) + 14px), 2.4vw) !important;
              right: auto !important;
              align-items: flex-start !important;
              transform: scale(0.88);
              transform-origin: top left;
            }
            .playing #speedo {
              bottom: auto !important;
              top: calc(env(safe-area-inset-top, 0px) + 92px) !important;
              right: max(calc(env(safe-area-inset-right, 0px) + 14px), 2.4vw) !important;
              transform: scale(0.9);
              transform-origin: top right;
            }
            .playing #control {
              left: 50% !important;
              transform: translateX(-50%) !important;
              bottom: calc(env(safe-area-inset-bottom, 0px) + clamp(14px, 3.8vh, 22px)) !important;
            }
            @media (orientation: portrait) {
              #touch > div:nth-child(2) {
                left: max(calc(env(safe-area-inset-left, 0px) + 12px), 3vw) !important;
                bottom: max(calc(env(safe-area-inset-bottom, 0px) + 28px), 4vh) !important;
                grid-template-columns: clamp(82px, 21.5vw, 114px) clamp(66px, 17.5vw, 88px) !important;
                grid-template-rows: clamp(64px, 8.8vh, 82px) clamp(60px, 8.4vh, 78px) !important;
                column-gap: 8px !important;
                row-gap: 10px !important;
              }
              #touch button[data-code="ShiftLeft"] {
                width: clamp(66px, 17.5vw, 88px) !important;
                height: clamp(66px, 17.5vw, 88px) !important;
                font-size: 14px !important;
              }
              #touch > div:nth-child(1) {
                right: max(calc(env(safe-area-inset-right, 0px) + 12px), 3vw) !important;
                bottom: max(calc(env(safe-area-inset-bottom, 0px) + 34px), 4.6vh) !important;
                gap: 8px !important;
              }
              #touch button[data-code="KeyA"],
              #touch button[data-code="KeyD"] {
                width: clamp(74px, 19.5vw, 104px) !important;
                height: clamp(88px, 12.5vh, 114px) !important;
                font-size: 26px !important;
              }
              .playing #mapArea {
                top: calc(env(safe-area-inset-top, 0px) + 124px) !important;
              }
              .playing #speedo {
                top: calc(env(safe-area-inset-top, 0px) + 104px) !important;
              }
            }
            @media (max-height: 440px) and (orientation: landscape) {
              .top, #current { top: calc(env(safe-area-inset-top, 0px) + 46px) !important; }
              .playing #mapArea { top: calc(env(safe-area-inset-top, 0px) + 112px) !important; }
              .playing #speedo { top: calc(env(safe-area-inset-top, 0px) + 86px) !important; }
            }
          ` : `
            /* 桌面端彻底屏蔽游戏内置 @media(pointer:coarse) 触屏键，防止触摸屏电脑误显手机按键 */
            #touch { display: none !important; }
          `}
          ${isAndroid ? '#full { display: none !important; }' : ''}
        `;
        doc.head.appendChild(st);
      }

      if (!doc.body.dataset.liziHooked) {
        doc.body.dataset.liziHooked = '1';
        const intercept = (act, ev) => {
          const sel = getSelectedTrack();
          if (!sel.track) return;
          if (readyKey === sel.key && loadingState === 'ready') return;
          if (loadingState === 'error') return;
          ev.preventDefault();
          ev.stopImmediatePropagation();
          pendingAction = act;
          setMenuText(`当前列表　/　${sel.track.name || '曲目'}`, '载入中…');
          if (loadingState === 'idle') loadSelectedTrackIntoGame(false);
        };
        const cruiseBtn = doc.getElementById('cruise');
        const startBtn = doc.getElementById('start');
        if (cruiseBtn) cruiseBtn.addEventListener('click', (e) => intercept('cruise', e), true);
        if (startBtn) startBtn.addEventListener('click', (e) => intercept('start', e), true);

        const fileEl = doc.getElementById('file');
        if (fileEl) {
          fileEl.addEventListener('change', (e) => {
            if (e && e.isTrusted) {
              loadGen++;
              loadingState = 'ready';
              readyKey = '__manual__';
              pendingAction = '';
              syncQueueBar();
            }
          }, true);
        }

        // 手机端：右手左右转向支持「连续横向滑动切换」无需抬手，左手油门/刹车支持「上下滑动无缝切刹」
        if (isMobileTouch()) {
          const win = frameEl.contentWindow;
          const touchRoot = doc.getElementById('touch');
          if (win && touchRoot) {
            const steerWrap = touchRoot.querySelector('div:nth-child(1)');
            const pedalWrap = touchRoot.querySelector('div:nth-child(2)');
            const btnA = touchRoot.querySelector('button[data-code="KeyA"]');
            const btnD = touchRoot.querySelector('button[data-code="KeyD"]');
            const btnW = touchRoot.querySelector('button[data-code="KeyW"]');
            const btnS = touchRoot.querySelector('button[data-code="KeyS"]');

            const setKey = (code, btn, down) => {
              try {
                win.dispatchEvent(new win.KeyboardEvent(down ? 'keydown' : 'keyup', { code, bubbles: true }));
              } catch {
                win.dispatchEvent(new KeyboardEvent(down ? 'keydown' : 'keyup', { code, bubbles: true }));
              }
              if (btn) btn.classList.toggle('on', !!down);
            };
            const isDriving = () => doc.body
              && doc.body.classList.contains('playing')
              && !doc.body.classList.contains('paused')
              && !doc.body.classList.contains('done');

            // 右手连续横向滑动转向（KeyA ↔ KeyD）
            if (steerWrap && btnA && btnD) {
              let steerPid = null;
              let steerCur = '';
              const applySteer = (clientX) => {
                const rA = btnA.getBoundingClientRect();
                const rD = btnD.getBoundingClientRect();
                const midX = (rA.right + rD.left) * 0.5;
                const next = clientX < midX ? 'KeyA' : 'KeyD';
                if (next === steerCur) return;
                if (steerCur) setKey(steerCur, steerCur === 'KeyA' ? btnA : btnD, false);
                steerCur = next;
                setKey(steerCur, steerCur === 'KeyA' ? btnA : btnD, true);
              };
              const releaseSteer = () => {
                steerPid = null;
                if (steerCur) {
                  setKey(steerCur, steerCur === 'KeyA' ? btnA : btnD, false);
                  steerCur = '';
                }
              };
              steerWrap.addEventListener('pointerdown', (e) => {
                if (!isDriving()) return;
                e.preventDefault();
                e.stopImmediatePropagation();
                steerPid = e.pointerId;
                try { steerWrap.setPointerCapture(e.pointerId); } catch { /* ignore */ }
                applySteer(e.clientX);
              }, true);
              steerWrap.addEventListener('pointermove', (e) => {
                if (e.pointerId !== steerPid) return;
                if (!isDriving()) { releaseSteer(); return; }
                e.preventDefault();
                applySteer(e.clientX);
              }, true);
              steerWrap.addEventListener('pointerup', (e) => { if (e.pointerId === steerPid) releaseSteer(); }, true);
              steerWrap.addEventListener('pointercancel', (e) => { if (e.pointerId === steerPid) releaseSteer(); }, true);
              steerWrap.addEventListener('lostpointercapture', () => { if (steerPid !== null) releaseSteer(); }, true);
              win.addEventListener('blur', releaseSteer);
            }

            // 左手油门/刹车连续上下滑切（KeyW ↔ KeyS），推进键独立支持多指同按
            if (pedalWrap && btnW && btnS) {
              let pedalPid = null;
              let pedalCur = '';
              const applyPedal = (clientY) => {
                const rW = btnW.getBoundingClientRect();
                const rS = btnS.getBoundingClientRect();
                const midY = (rW.bottom + rS.top) * 0.5;
                const next = clientY < midY ? 'KeyW' : 'KeyS';
                if (next === pedalCur) return;
                if (pedalCur) setKey(pedalCur, pedalCur === 'KeyW' ? btnW : btnS, false);
                pedalCur = next;
                setKey(pedalCur, pedalCur === 'KeyW' ? btnW : btnS, true);
              };
              const releasePedal = () => {
                pedalPid = null;
                if (pedalCur) {
                  setKey(pedalCur, pedalCur === 'KeyW' ? btnW : btnS, false);
                  pedalCur = '';
                }
              };
              const onPedalDown = (e) => {
                const t = e.target && e.target.closest ? e.target.closest('button') : null;
                if (t && t.dataset.code === 'ShiftLeft') return; // 推进键独立触发
                if (t !== btnW && t !== btnS) return;
                if (!isDriving()) return;
                e.preventDefault();
                e.stopImmediatePropagation();
                pedalPid = e.pointerId;
                applyPedal(e.clientY);
              };
              pedalWrap.addEventListener('pointerdown', onPedalDown, true);
              doc.addEventListener('pointermove', (e) => {
                if (e.pointerId !== pedalPid) return;
                if (!isDriving()) { releasePedal(); return; }
                e.preventDefault();
                applyPedal(e.clientY);
              }, { passive: false, capture: true });
              doc.addEventListener('pointerup', (e) => { if (e.pointerId === pedalPid) releasePedal(); }, true);
              doc.addEventListener('pointercancel', (e) => { if (e.pointerId === pedalPid) releasePedal(); }, true);
              win.addEventListener('blur', releasePedal);
            }
          }
        }
      }
    } catch { /* ignore */ }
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
    const artist = track.artists || track.artist || '';
    const safeBase = String(name).replace(/[<>:"/\\|?*]+/g, '_') || 'LIZI曲目';

    loadingState = 'fetching';
    readyKey = '';
    syncQueueBar();
    setMenuText(`当前列表　/　${name}`, '载入中…');

    try {
      const [resolved, lyricFile] = await Promise.all([
        resolveTrackAudioUrl(track, sel.index),
        resolveTrackLyricFile(track, sel.index, safeBase),
      ]);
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

      const doc = frameEl && frameEl.contentDocument;
      const fileInput = doc && doc.getElementById('file');
      if (!doc || !fileInput) throw new Error('游戏页面尚未就绪');

      const audioFile = new File([blob], `${safeBase}.mp3`, { type: blob.type || 'audio/mpeg' });
      const dt = new DataTransfer();
      dt.items.add(audioFile);
      if (lyricFile) dt.items.add(lyricFile);
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));

      // 等游戏异步 decodeAudioData 完成（监听 caption 切为自定义曲目或 body.custom）
      await new Promise((resolve) => {
        const t0 = Date.now();
        const poll = () => {
          if (myGen !== loadGen || !isOpenState) return resolve();
          if (doc.body && doc.body.classList.contains('custom')) return resolve();
          if (Date.now() - t0 > 12000) return resolve();
          setTimeout(poll, 80);
        };
        poll();
      });
      if (myGen !== loadGen || !isOpenState) return;

      loadingState = 'ready';
      readyKey = sel.key;
      syncQueueBar();
      if (lyricFile) {
        showStatus(`已载入「${name}${artist ? ` - ${artist}` : ''}」与同步歌词`, 2000);
      }

      const act = pendingAction;
      pendingAction = '';
      if (act === 'cruise' || act === 'start') {
        const btn = doc.getElementById(act);
        if (btn) setTimeout(() => btn.click(), 40);
      }
    } catch (err) {
      if (myGen !== loadGen || !isOpenState) return;
      loadingState = 'error';
      readyKey = '';
      pendingAction = '';
      syncQueueBar();
      setMenuText('内置试听　/　HELIOS', '01:36');
      const msg = err && err.message ? err.message : '音频载入失败';
      if (!silentErrors || msg) {
        showStatus(`「${name}」载入失败（${msg}），已保留内置试听曲或可切换列表其他歌曲`, 3600);
      }
    }
  }

  function stepQueueTrack(delta) {
    const q = getQueue();
    if (q.length <= 1) return;
    queue.step(delta, q.length);
    pendingAction = '';
    loadSelectedTrackIntoGame(false);
  }

  function ensureDOM() {
    if (rootEl) return rootEl;
    const el = document.createElement('section');
    el.id = 'lizi-saltline';
    el.hidden = true;
    el.setAttribute('aria-label', 'SALTLINE · 声迹公路');
    el.innerHTML = `
      <div class="sl-drag-strip" aria-hidden="true"></div>
      <div class="sl-bar" role="toolbar" aria-label="声迹公路控制栏">
        <button type="button" class="sl-btn" id="sl-btn-back" title="退出《声迹公路》返回 LIZI">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>
          <span>返回</span>
        </button>
        <span class="sl-sep" id="sl-sep-q" hidden aria-hidden="true"></span>
        <button type="button" class="sl-btn sl-btn--ico" id="sl-btn-prev" hidden title="切换列表上一首" aria-label="切换列表上一首">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>
        </button>
        <span class="sl-qinfo" id="sl-qinfo" hidden></span>
        <button type="button" class="sl-btn sl-btn--ico" id="sl-btn-next" hidden title="切换列表下一首" aria-label="切换列表下一首">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>
        </button>
      </div>
      <div class="sl-status" id="sl-status" hidden></div>
      <iframe class="sl-frame" id="sl-frame" title="SALTLINE · 声迹公路" allow="autoplay; fullscreen"></iframe>
    `;
    document.body.appendChild(el);
    rootEl = el;
    frameEl = el.querySelector('#sl-frame');
    prevBtn = el.querySelector('#sl-btn-prev');
    nextBtn = el.querySelector('#sl-btn-next');
    qInfoEl = el.querySelector('#sl-qinfo');
    qSepEl = el.querySelector('#sl-sep-q');
    statusEl = el.querySelector('#sl-status');

    el.querySelector('#sl-btn-back').addEventListener('click', () => close());
    prevBtn.addEventListener('click', () => stepQueueTrack(-1));
    nextBtn.addEventListener('click', () => stepQueueTrack(1));

    const rotBtn = createRotateButton ? createRotateButton('sl-btn') : null;
    if (rotBtn) {
      const bar = el.querySelector('.sl-bar');
      const sep = document.createElement('span');
      sep.className = 'sl-sep';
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
    pendingAction = '';
    syncQueueBar();
    showStatus('', 0);

    rootEl.hidden = false;
    document.body.classList.add('is-saltline-open');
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
    pendingAction = '';
    if (statusTimer) { clearTimeout(statusTimer); statusTimer = 0; }
    showStatus('', 0);

    rootEl.classList.remove('is-in');
    document.body.classList.remove('is-saltline-open');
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

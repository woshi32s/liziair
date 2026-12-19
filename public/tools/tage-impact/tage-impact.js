/* ==========================================================================
   public/tools/tage-impact/tage-impact.js —— 《踏歌行 · 破阵版》LIZI 宿主桥接
   --------------------------------------------------------------------------
   功能：
     1. 全屏隔离承载 Codex 制作的 3D 水墨节奏格斗音乐游戏（play.html）
     2. 直接将中间默认的「云海惊雷」替换为 LIZI 当前播放列表曲目：
        - 即使当前未点击播放，也自动通过 Player.resolveTrackUrl 拉取当前列表歌曲
        - 后台静默完成解码与 BPM 听音辨拍，不弹遮挡弹窗，点「开始演武」/「▶」一键开玩
        - 若点击「开始演武」/「▶」时仍在加载，自动等待完成并无缝进入
        - 支持在左上角胶囊用 ‹ / › 直接切换当前播放列表中的任意歌曲
     3. 打开时暂停 LIZI 背景曲避免双声道冲突；关闭时卸载 iframe 释放 WebGL 显存与音频
     4. 同源注入桌面窗口三键避让样式，避免 Electron 右上角控制键遮挡游戏静音/暂停键
   ========================================================================== */
window.LIZI_TAGE_IMPACT = (() => {
  'use strict';

  const PLAY_URL = 'tools/tage-impact/play.html';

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

  // 当前选中的 LIZI 列表曲目与自动载入状态
  const { getPlayer, getQueue, trackKeyOf, resolveTrackAudioUrl, createQueue, isMobileTouch, notifyOrientation, createRotateButton } = window.LIZI_GAME_BRIDGE;
  const queue = createQueue();
  const { getSelectedTrack } = queue;
  let loadGen = 0;
  let loadingState = 'idle'; // 'idle' | 'fetching' | 'analyzing' | 'ready' | 'error'
  let readyKey = '';
  let cachedFile = null;
  let cachedFileKey = '';
  let pendingAction = ''; // '' | 'start' | 'preview' | 'adjust' | 'demo' | 'record'
  let dialogObserver = null;

  function getAPI() {
    try { return (typeof API !== 'undefined' && API) || window.API || null; }
    catch { return window.API || null; }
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

  function pushLyricsToGame(data) {
    try {
      const api = frameEl && frameEl.contentWindow && frameEl.contentWindow.__liziTageApi;
      if (api && typeof api.setLyrics === 'function') {
        api.setLyrics(data || { yrc: '', lrc: '' });
      }
    } catch { /* ignore */ }
  }

  async function resolveTrackLyricData(track, idx) {
    const P = getPlayer();
    const A = getAPI();
    if (!track) return { yrc: '', lrc: '' };
    const src = track.source || 'netease';
    try {
      if (src === 'local') {
        if (window.LIZI_LOCAL && typeof window.LIZI_LOCAL.lyricOf === 'function') {
          const d = await window.LIZI_LOCAL.lyricOf(track.id);
          const yrc = (d && typeof d.yrc === 'string') ? d.yrc : '';
          const lrc = (d && typeof d.lrc === 'string') ? d.lrc : (typeof d === 'string' ? d : '');
          if (yrc.trim() || lrc.trim()) return { yrc, lrc };
        }
      } else if (A) {
        let d = null;
        if (src === 'qq' && typeof A.qqLyric === 'function') {
          d = await A.qqLyric(track.mid || track.id);
        } else if (src !== 'netease' && typeof A.srcLyric === 'function') {
          d = await A.srcLyric(track);
        } else if (typeof A.lyric === 'function') {
          d = await A.lyric(track.id);
        }
        if (d) {
          const yrc = d.yrc ? (typeof d.yrc === 'string' ? d.yrc : (d.yrc.lyric || '')) : '';
          const lrc = (d.lrc ? (typeof d.lrc === 'string' ? d.lrc : (d.lrc.lyric || '')) : '') || d.lyric || '';
          if (String(yrc).trim() || String(lrc).trim()) {
            return { yrc: String(yrc || ''), lrc: String(lrc || '') };
          }
        }
      }
      // 兜底复用播放器当前已解析的逐行歌词
      const q = getQueue();
      const curActiveTrack = (P && P.state && P.state.index >= 0) ? q[P.state.index] : null;
      if (
        P && P.state && Array.isArray(P.state.lyric) && P.state.lyric.length
        && curActiveTrack && trackKeyOf(curActiveTrack, P.state.index) === trackKeyOf(track, idx)
      ) {
        const lrcTxt = buildLrcFromParsedLines(P.state.lyric);
        if (lrcTxt) return { yrc: '', lrc: lrcTxt };
      }
    } catch { /* 歌词非必需，失败静默跳过 */ }
    return { yrc: '', lrc: '' };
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
    queue.render({ qSepEl, prevBtn, nextBtn, qInfoEl }, loadingState === 'fetching' || loadingState === 'analyzing');
  }

  function setCenterCardText(title, infoText) {
    try {
      const doc = frameEl && frameEl.contentDocument;
      if (!doc) return;
      const tEl = doc.getElementById('track');
      const iEl = doc.getElementById('info');
      if (tEl && title != null) {
        tEl.textContent = title;
        tEl.title = title;
      }
      if (iEl && infoText != null) {
        iEl.textContent = infoText;
      }
    } catch { /* ignore */ }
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

  function patchIframeLayoutAndHooks() {
    if (!frameEl) return;
    try {
      const doc = frameEl.contentDocument;
      if (!doc || !doc.head) return;

      if (!doc.getElementById('lizi-ti-fit')) {
        const st = doc.createElement('style');
        st.id = 'lizi-ti-fit';
        const isDesktop = document.body.classList.contains('is-desktop');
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
          canvas, #hands button { touch-action: none !important; }
          ${isDesktop ? '#tools { top: 14px !important; right: 158px !important; } #pause { top: 14px !important; right: 158px !important; }' : ''}
          #score { top: calc(env(safe-area-inset-top, 0px) + 56px) !important; }
          #combo { top: calc(env(safe-area-inset-top, 0px) + 116px) !important; }
          body.lizi-silent-load #layer { opacity: 0 !important; pointer-events: none !important; }
          ${mobile ? `
            #tools, #pause {
              top: calc(env(safe-area-inset-top, 0px) + 10px) !important;
              right: calc(env(safe-area-inset-right, 0px) + 12px) !important;
            }
            #hud .top { top: calc(env(safe-area-inset-top, 0px) + 14px) !important; }
            #bottom {
              bottom: calc(env(safe-area-inset-bottom, 0px) + clamp(68px, 16vh, 92px)) !important;
              pointer-events: none !important;
            }
            /* 参考 Muse Dash / 节奏大师双拇指半屏分区：
               - 左右下半屏各覆盖 44vw × 74vh 超大隐形热区，盲拍不看键绝不漏按
               - 视觉保留大号半透明拇指圆环（28vh），定位清晰且不挡中间 3D 打斗画面
               - 破阵蓄满时左右任意位置双指同按即触发破阵，底部胶囊也可直接点按 */
            #hands {
              position: fixed !important;
              inset: 0 !important;
              pointer-events: none !important;
              display: block !important;
              margin: 0 !important;
              padding: 0 !important;
            }
            .lizi-ti-zone {
              position: fixed !important;
              bottom: 0 !important;
              width: 44vw !important;
              height: 74vh !important;
              pointer-events: auto !important;
              touch-action: none !important;
              z-index: 1 !important;
              background: transparent !important;
            }
            .lizi-ti-zone--k { left: 0 !important; }
            .lizi-ti-zone--j { right: 0 !important; }
            #hands button {
              pointer-events: auto !important;
              font-weight: 700 !important;
              letter-spacing: 0.06em !important;
              backdrop-filter: blur(8px) !important;
              -webkit-backdrop-filter: blur(8px) !important;
              transition: transform 60ms ease, box-shadow 85ms ease, background 85ms ease !important;
              z-index: 2 !important;
            }
            #hands button kbd { display: none !important; }
            #hands button[data-move="k"] {
              position: fixed !important;
              left: max(calc(env(safe-area-inset-left, 0px) + 22px), 4.5vw) !important;
              bottom: max(calc(env(safe-area-inset-bottom, 0px) + 20px), 6vh) !important;
              width: clamp(104px, 28vh, 146px) !important;
              height: clamp(104px, 28vh, 146px) !important;
              padding: 0 !important;
              border-radius: 50% !important;
              display: flex !important;
              align-items: center !important;
              justify-content: center !important;
              font-size: clamp(20px, 5.2vh, 26px) !important;
              color: #e6fffb !important;
              background: rgba(10, 74, 68, 0.56) !important;
              border: 2.5px solid rgba(45, 212, 191, 0.88) !important;
              box-shadow: 0 12px 30px rgba(0, 0, 0, 0.38), inset 0 1px 0 rgba(255, 255, 255, 0.24) !important;
            }
            #hands button[data-move="j"] {
              position: fixed !important;
              right: max(calc(env(safe-area-inset-right, 0px) + 22px), 4.5vw) !important;
              bottom: max(calc(env(safe-area-inset-bottom, 0px) + 20px), 6vh) !important;
              width: clamp(104px, 28vh, 146px) !important;
              height: clamp(104px, 28vh, 146px) !important;
              padding: 0 !important;
              border-radius: 50% !important;
              display: flex !important;
              align-items: center !important;
              justify-content: center !important;
              font-size: clamp(20px, 5.2vh, 26px) !important;
              color: #fff5f5 !important;
              background: rgba(164, 30, 22, 0.62) !important;
              border: 2.5px solid rgba(248, 113, 113, 0.92) !important;
              box-shadow: 0 12px 30px rgba(0, 0, 0, 0.38), inset 0 1px 0 rgba(255, 255, 255, 0.24) !important;
            }
            #hands button[data-move="s"] {
              position: fixed !important;
              left: 50% !important;
              bottom: max(calc(env(safe-area-inset-bottom, 0px) + 12px), 3.2vh) !important;
              transform: translateX(-50%) !important;
              height: clamp(46px, 12vh, 58px) !important;
              min-width: clamp(164px, 24vw, 224px) !important;
              padding: 0 20px !important;
              border-radius: 999px !important;
              display: inline-flex !important;
              align-items: center !important;
              justify-content: center !important;
              font-size: clamp(14px, 3.6vh, 17px) !important;
              color: rgba(255, 244, 214, 0.92) !important;
              background: rgba(18, 20, 26, 0.72) !important;
              border: 1.8px solid rgba(232, 178, 76, 0.5) !important;
              overflow: hidden !important;
              z-index: 4 !important;
            }
            #hands button[data-move="s"].ready {
              border-color: #ffca61 !important;
              background: rgba(132, 82, 12, 0.88) !important;
              color: #fff8dc !important;
              box-shadow: 0 0 26px rgba(255, 198, 76, 0.62) !important;
            }
            #hands button[data-move="s"].ready span::after {
              content: " · 双指同按";
              font-size: 0.86em;
              opacity: 0.92;
            }
            #hands button[data-move="k"]:active,
            #hands button[data-move="k"].lizi-pressed {
              transform: scale(0.9) !important;
              background: rgba(20, 148, 136, 0.88) !important;
              border-color: #99f6e4 !important;
              box-shadow: 0 0 28px rgba(45, 212, 191, 0.65) !important;
            }
            #hands button[data-move="j"]:active,
            #hands button[data-move="j"].lizi-pressed {
              transform: scale(0.9) !important;
              background: rgba(220, 46, 36, 0.9) !important;
              border-color: #fecaca !important;
              box-shadow: 0 0 28px rgba(248, 113, 113, 0.7) !important;
            }
            #hands button[data-move="s"]:active {
              transform: translateX(-50%) scale(0.93) !important;
            }
            #hands button.lizi-chord-flash {
              box-shadow: 0 0 36px rgba(255, 202, 97, 0.98) !important;
              border-color: #ffdf80 !important;
            }
            .brush em { display: none !important; }
            @media (orientation: portrait) {
              #hud .top { top: calc(env(safe-area-inset-top, 0px) + 46px) !important; }
              #progress { top: calc(env(safe-area-inset-top, 0px) + 70px) !important; }
              #score { top: calc(env(safe-area-inset-top, 0px) + 82px) !important; }
              #combo { top: calc(env(safe-area-inset-top, 0px) + 132px) !important; }
              .lizi-ti-zone { width: 47vw !important; height: 42vh !important; }
              #bottom { bottom: calc(env(safe-area-inset-bottom, 0px) + clamp(190px, 25vh, 232px)) !important; }
              #hands button[data-move="k"] {
                left: max(calc(env(safe-area-inset-left, 0px) + 20px), 5vw) !important;
                bottom: max(calc(env(safe-area-inset-bottom, 0px) + 74px), 9vh) !important;
                width: clamp(106px, 27vw, 138px) !important;
                height: clamp(106px, 27vw, 138px) !important;
                font-size: 22px !important;
              }
              #hands button[data-move="j"] {
                right: max(calc(env(safe-area-inset-right, 0px) + 20px), 5vw) !important;
                bottom: max(calc(env(safe-area-inset-bottom, 0px) + 74px), 9vh) !important;
                width: clamp(106px, 27vw, 138px) !important;
                height: clamp(106px, 27vw, 138px) !important;
                font-size: 22px !important;
              }
              #hands button[data-move="s"] {
                bottom: max(calc(env(safe-area-inset-bottom, 0px) + 16px), 2vh) !important;
                height: 46px !important;
                font-size: 15px !important;
              }
            }
            @media (max-height: 440px) and (orientation: landscape) {
              #score { top: calc(env(safe-area-inset-top, 0px) + 46px) !important; }
              #combo { top: calc(env(safe-area-inset-top, 0px) + 92px) !important; }
            }
          ` : ''}
          ${isAndroid ? '#full { display: none !important; }' : ''}
        `;
        doc.head.appendChild(st);
      }

      // 捕获期拦截「开始演武 / 试听 / 调整节奏」：
      // 如果当前列表曲目还在载入或因未触发手势尚未解码，点击一下直接自动完成载入并无缝执行！
      if (!doc.body.dataset.liziHooked) {
        doc.body.dataset.liziHooked = '1';
        const interceptAction = (actionName, ev) => {
          const sel = getSelectedTrack();
          if (!sel.track) return; // 无列表曲目时放行内置《云海惊雷》
          if (readyKey === sel.key && loadingState === 'ready') return; // 已就绪，直接走游戏原逻辑
          if (loadingState === 'error') return; // 失败时允许玩内置曲或点重试

          ev.preventDefault();
          ev.stopImmediatePropagation();
          pendingAction = actionName;

          if (loadingState === 'idle') {
            loadSelectedTrackIntoGame(false);
          } else if (loadingState === 'analyzing' && cachedFile && cachedFileKey === sel.key) {
            // 若此前因浏览器手势限制卡在 unlock，本次点击本身即手势，直接推进
            setCenterCardText(sel.track.name || '当前曲目', '当前列表　·　正在完成节拍分析…');
          } else {
            setCenterCardText(sel.track.name || '当前曲目', '当前列表　·　正在载入，完成后自动开始…');
          }
        };

        const startBtn = doc.getElementById('start');
        const previewBtn = doc.getElementById('preview');
        const adjustBtn = doc.getElementById('adjust');
        const demoBtn = doc.getElementById('demo');
        const recordBtn = doc.getElementById('recordBtn');
        if (startBtn) startBtn.addEventListener('click', (e) => interceptAction('start', e), true);
        if (previewBtn) previewBtn.addEventListener('click', (e) => interceptAction('preview', e), true);
        if (adjustBtn) adjustBtn.addEventListener('click', (e) => interceptAction('adjust', e), true);
        if (demoBtn) demoBtn.addEventListener('click', (e) => interceptAction('demo', e), true);
        if (recordBtn) recordBtn.addEventListener('click', (e) => interceptAction('record', e), true);

        // 手机端 Muse Dash 式左右大热区 + 长按拼刀释放 + 双指同按触发「破阵」：
        // 1. 左半屏下方 44vw×74vh = 招架热区，右半屏下方 44vw×74vh = 出招热区，盲拍不看键也能百发百中
        // 2. 支持长按不放进行「长音拼刀」和「长按敲谱」，抬手立刻触发松手收招
        // 3. 破阵蓄满（sBtn.classList.contains('ready')）后，55ms 双指合按窗口内左右同按立刻释放破阵
        if (isMobileTouch()) {
          const win = frameEl.contentWindow;
          const handsEl = doc.getElementById('hands');
          const jBtn = doc.querySelector('#hands button[data-move="j"]');
          const kBtn = doc.querySelector('#hands button[data-move="k"]');
          const sBtn = doc.querySelector('#hands button[data-move="s"]');
          if (handsEl && jBtn && kBtn && sBtn) {
            const makeZone = (cls, label) => {
              const z = doc.createElement('div');
              z.className = `lizi-ti-zone ${cls}`;
              z.setAttribute('aria-label', label);
              handsEl.insertBefore(z, handsEl.firstChild);
              return z;
            };
            const zoneK = makeZone('lizi-ti-zone--k', '左侧招架触控区');
            const zoneJ = makeZone('lizi-ti-zone--j', '右侧出招触控区');

            let chordSide = '';
            let chordTimer = 0;
            const heldPointers = new Map();
            const setBtnPressed = (btn, on) => {
              clearTimeout(btn._liziPulse);
              if (on) {
                btn.classList.add('lizi-pressed');
              } else {
                btn._liziPulse = setTimeout(() => btn.classList.remove('lizi-pressed'), 70);
              }
            };
            const fireBtn = (btn) => {
              try {
                const ev = new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'touch' });
                ev.__liziChordPass = true;
                btn.dispatchEvent(ev);
              } catch {
                if (typeof btn.onpointerdown === 'function') btn.onpointerdown({ preventDefault() {} });
              }
            };
            const fireUp = (side) => {
              try {
                const api = win && win.__liziTageApi;
                if (api && typeof api.triggerUp === 'function') api.triggerUp(side);
              } catch { /* ignore */ }
            };
            const flashChord = () => {
              jBtn.classList.add('lizi-chord-flash');
              kBtn.classList.add('lizi-chord-flash');
              setTimeout(() => {
                jBtn.classList.remove('lizi-chord-flash');
                kBtn.classList.remove('lizi-chord-flash');
              }, 240);
            };
            const onThumbDown = (side, btn, ev, fromZone) => {
              if (ev.__liziChordPass) return;
              if (ev.pointerId != null) heldPointers.set(ev.pointerId, { side, btn });
              setBtnPressed(btn, true);
              const isRecording = handsEl.classList.contains('is-recording');
              if (isRecording || !sBtn.classList.contains('ready')) {
                // 未蓄满或敲谱模式：0ms 零延迟直出
                if (fromZone) {
                  ev.preventDefault();
                  ev.stopImmediatePropagation();
                  fireBtn(btn);
                }
                return;
              }
              ev.preventDefault();
              ev.stopImmediatePropagation();
              if (chordSide && chordSide !== side) {
                clearTimeout(chordTimer);
                chordTimer = 0;
                chordSide = '';
                flashChord();
                fireBtn(sBtn);
                return;
              }
              chordSide = side;
              clearTimeout(chordTimer);
              chordTimer = setTimeout(() => {
                chordTimer = 0;
                chordSide = '';
                fireBtn(btn);
              }, 55);
            };
            const onThumbUp = (ev) => {
              const rec = ev.pointerId != null ? heldPointers.get(ev.pointerId) : null;
              if (!rec) return;
              heldPointers.delete(ev.pointerId);
              setBtnPressed(rec.btn, false);
              fireUp(rec.side);
            };
            jBtn.addEventListener('pointerdown', (e) => onThumbDown('j', jBtn, e, false), true);
            kBtn.addEventListener('pointerdown', (e) => onThumbDown('k', kBtn, e, false), true);
            zoneJ.addEventListener('pointerdown', (e) => onThumbDown('j', jBtn, e, true), true);
            zoneK.addEventListener('pointerdown', (e) => onThumbDown('k', kBtn, e, true), true);
            doc.addEventListener('pointerup', onThumbUp, true);
            doc.addEventListener('pointercancel', onThumbUp, true);
          }
        }

        // 用户手动上传本地文件或点回内置曲后，尊重用户选择，不再强行覆盖
        const fileEl = doc.getElementById('file');
        if (fileEl) {
          fileEl.addEventListener('change', (e) => {
            if (e && e.isTrusted) {
              loadGen++;
              loadingState = 'ready';
              readyKey = '__manual__';
              pendingAction = '';
              setSilentMask(false);
              disconnectDialogObserver();
              pushLyricsToGame({ yrc: '', lrc: '' });
              syncQueueBar();
            }
          }, true);
        }
      }
    } catch { /* ignore */ }
  }

  function feedFileSilentlyToGame(file, trackName, myGen, trackKey) {
    return new Promise((resolve, reject) => {
      const doc = frameEl && frameEl.contentDocument;
      const fileInput = doc && doc.getElementById('file');
      const dialogEl = doc && doc.getElementById('dialog');
      const homeEl = doc && doc.getElementById('home');
      if (!doc || !fileInput || !dialogEl) {
        reject(new Error('游戏页面尚未就绪'));
        return;
      }
      // 若此时用户已进入对局，不打扰
      if (homeEl && homeEl.hidden) {
        resolve(false);
        return;
      }

      disconnectDialogObserver();
      loadingState = 'analyzing';
      syncQueueBar();
      setCenterCardText(trackName, '当前列表　·　正在听音辨拍…');
      setSilentMask(true);

      let settled = false;
      const cleanup = () => {
        disconnectDialogObserver();
        clearTimeout(timeoutId);
      };
      const finishOk = () => {
        if (settled) return;
        settled = true;
        cleanup();
        setSilentMask(false);
        if (myGen !== loadGen || !isOpenState) {
          resolve(false);
          return;
        }
        // 把「本地音乐」标签替换为更贴切的「当前列表」
        const infoEl = doc.getElementById('info');
        if (infoEl && infoEl.textContent) {
          infoEl.textContent = infoEl.textContent.replace(/^本地音乐/, '当前列表');
        }
        loadingState = 'ready';
        readyKey = trackKey;
        syncQueueBar();

        const act = pendingAction;
        pendingAction = '';
        if (act === 'start') {
          const btn = doc.getElementById('start');
          if (btn) setTimeout(() => btn.click(), 30);
        } else if (act === 'preview') {
          const btn = doc.getElementById('preview');
          if (btn) setTimeout(() => btn.click(), 30);
        } else if (act === 'adjust') {
          const btn = doc.getElementById('adjust');
          if (btn) setTimeout(() => btn.click(), 30);
        } else if (act === 'demo') {
          const btn = doc.getElementById('demo');
          if (btn) setTimeout(() => btn.click(), 30);
        } else if (act === 'record') {
          const btn = doc.getElementById('recordBtn');
          if (btn) setTimeout(() => btn.click(), 30);
        }
        resolve(true);
      };

      const checkDialogState = () => {
        if (settled) return;
        if (myGen !== loadGen || !isOpenState) {
          settled = true;
          cleanup();
          setSilentMask(false);
          resolve(false);
          return;
        }
        const acceptBtn = doc.getElementById('accept');
        if (acceptBtn) {
          // 听音辨拍已完成并弹出校准窗：如果是普通自动载入，静默点确认关闭校准窗直接就绪；
          // 如果用户主动点的是「调整节奏」，则保留校准窗给用户看！
          if (pendingAction === 'adjust') {
            pendingAction = '';
            settled = true;
            cleanup();
            setSilentMask(false);
            loadingState = 'ready';
            readyKey = trackKey;
            syncQueueBar();
            resolve(true);
            return;
          }
          acceptBtn.click();
          finishOk();
          return;
        }
        const layerEl = doc.getElementById('layer');
        const toastEl = doc.getElementById('toast');
        if (layerEl && layerEl.hidden && toastEl && !toastEl.hidden) {
          settled = true;
          cleanup();
          setSilentMask(false);
          reject(new Error(toastEl.textContent || '音频解析失败'));
        }
      };

      dialogObserver = new MutationObserver(checkDialogState);
      dialogObserver.observe(dialogEl, { childList: true, subtree: true });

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
    const artist = track.artists || track.artist || '';
    const displayLabel = artist ? `${name} - ${artist}` : name;

    loadingState = 'fetching';
    readyKey = '';
    syncQueueBar();
    setCenterCardText(name, `当前列表${artist ? ` · ${artist}` : ''}　·　正在载入音频…`);

    try {
      let file = (cachedFile && cachedFileKey === sel.key) ? cachedFile : null;
      const lyricPromise = resolveTrackLyricData(track, sel.index);
      if (!file) {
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
        const safeName = `${String(name).replace(/[<>:"/\\|?*]+/g, '_')}.mp3`;
        file = new File([blob], safeName, { type: blob.type || 'audio/mpeg' });
        cachedFile = file;
        cachedFileKey = sel.key;
      }

      const lyricData = await lyricPromise;
      if (myGen !== loadGen || !isOpenState) return;
      pushLyricsToGame(lyricData);
      await feedFileSilentlyToGame(file, name, myGen, sel.key);
    } catch (err) {
      if (myGen !== loadGen || !isOpenState) return;
      loadingState = 'error';
      readyKey = '';
      pendingAction = '';
      setSilentMask(false);
      pushLyricsToGame({ yrc: '', lrc: '' });
      syncQueueBar();
      const msg = err && err.message ? err.message : '音频载入失败';
      // 载入失败时平滑回退到内置曲目《云海惊雷》，确保用户绝不卡死
      setCenterCardText('云海惊雷', '内置曲目　·　120 BPM　·　01:20');
      if (!silentErrors || msg) {
        showStatus(`「${displayLabel}」载入失败（${msg}），已保留内置曲或可切换列表其他歌曲`, 3800);
      }
    }
  }

  function stepQueueTrack(delta) {
    const q = getQueue();
    if (q.length <= 1) return;
    const doc = frameEl && frameEl.contentDocument;
    const homeEl = doc && doc.getElementById('home');
    if (homeEl && homeEl.hidden) {
      showStatus('请先返回选曲界面再切换歌曲', 2000);
      return;
    }
    queue.step(delta, q.length);
    cachedFile = null;
    cachedFileKey = '';
    pendingAction = '';
    loadSelectedTrackIntoGame(false);
  }

  function ensureDOM() {
    if (rootEl) return rootEl;
    const el = document.createElement('section');
    el.id = 'lizi-tage-impact';
    el.hidden = true;
    el.setAttribute('aria-label', '踏歌行 · 破阵版');
    el.innerHTML = `
      <div class="ti-drag-strip" aria-hidden="true"></div>
      <div class="ti-bar" role="toolbar" aria-label="踏歌行控制栏">
        <button type="button" class="ti-btn" id="ti-btn-back" title="退出《踏歌行》返回 LIZI">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>
          <span>返回</span>
        </button>
        <span class="ti-sep" id="ti-sep-q" hidden aria-hidden="true"></span>
        <button type="button" class="ti-btn ti-btn--ico" id="ti-btn-prev" hidden title="切换列表上一首" aria-label="切换列表上一首">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>
        </button>
        <span class="ti-qinfo" id="ti-qinfo" hidden></span>
        <button type="button" class="ti-btn ti-btn--ico" id="ti-btn-next" hidden title="切换列表下一首" aria-label="切换列表下一首">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>
        </button>
      </div>
      <div class="ti-status" id="ti-status" hidden></div>
      <iframe class="ti-frame" id="ti-frame" title="踏歌行 · 破阵版" allow="autoplay; fullscreen"></iframe>
    `;
    document.body.appendChild(el);
    rootEl = el;
    frameEl = el.querySelector('#ti-frame');
    prevBtn = el.querySelector('#ti-btn-prev');
    nextBtn = el.querySelector('#ti-btn-next');
    qInfoEl = el.querySelector('#ti-qinfo');
    qSepEl = el.querySelector('#ti-sep-q');
    statusEl = el.querySelector('#ti-status');

    el.querySelector('#ti-btn-back').addEventListener('click', () => close());
    prevBtn.addEventListener('click', () => stepQueueTrack(-1));
    nextBtn.addEventListener('click', () => stepQueueTrack(1));

    const rotBtn = createRotateButton ? createRotateButton('ti-btn') : null;
    if (rotBtn) {
      const bar = el.querySelector('.ti-bar');
      const sep = document.createElement('span');
      sep.className = 'ti-sep';
      sep.setAttribute('aria-hidden', 'true');
      bar.appendChild(sep);
      bar.appendChild(rotBtn);
    }

    frameEl.addEventListener('load', () => {
      if (!isOpenState) return;
      patchIframeLayoutAndHooks();
      try { frameEl.contentWindow && frameEl.contentWindow.focus(); } catch { /* ignore */ }
      // 进入即自动将中间默认曲替换为当前播放列表歌曲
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

    // 默认锁定当前播放曲目；若尚未播放则自动取播放列表第 1 首
    queue.selectCurrent(P);
    loadGen++;
    loadingState = 'idle';
    readyKey = '';
    cachedFile = null;
    cachedFileKey = '';
    pendingAction = '';
    syncQueueBar();
    showStatus('', 0);

    rootEl.hidden = false;
    document.body.classList.add('is-tage-impact-open');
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
    cachedFile = null;
    cachedFileKey = '';
    disconnectDialogObserver();
    if (statusTimer) { clearTimeout(statusTimer); statusTimer = 0; }
    showStatus('', 0);

    rootEl.classList.remove('is-in');
    document.body.classList.remove('is-tage-impact-open');
    if (notifyOrientation) notifyOrientation();

    // 彻底卸载 iframe，释放 Three.js WebGL 显存与游戏 AudioContext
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

/* ==========================================================================
   bg-sound.js —— 桌面后台迷你播放窗桥接（Electron 独立浮窗 · Bencho Sound）
   --------------------------------------------------------------------------
   不再在主窗口界面内叠加浮框，而是对接主进程独立无边框置顶小窗（mini-player.html）：
     1) 实时把 Player 曲目、封面、播放状态、进度与红心同步到独立小窗
     2) 接收独立小窗发回的切歌 / 播放暂停 / 进度拖动 / 红心动作
     3) 设置页开关（#set-bgpreview）：控制「最小化/藏进托盘时自动显示迷你窗」
     4) 播控台按钮（#imm-play-mini）：点击直接另起 / 关闭独立迷你小窗
   ========================================================================== */
(function () {
  'use strict';

  function getMiniApi() {
    return (window.__desktop && window.__desktop.miniPlayer) ? window.__desktop.miniPlayer : null;
  }

  function getPlayer() {
    return (typeof window !== 'undefined' && window.Player) ? window.Player : null;
  }

  function resolveCoverUrl(raw) {
    const s = String(raw || '').trim();
    if (!s) return '/site/img/00-logo.png';
    if (s.startsWith('data:') || s.startsWith('blob:')) return s;
    try {
      if (typeof window.API !== 'undefined' && window.API && typeof window.API.img === 'function' && /^https?:\/\//i.test(s)) {
        return window.API.img(s, 240);
      }
    } catch { /* ignore */ }
    return s;
  }

  function findLikeBtn() {
    return document.getElementById('now-like') || document.getElementById('imm-play-like');
  }

  function init() {
    const api = getMiniApi();
    const row = document.getElementById('set-bgpreview-row');
    const sw = document.getElementById('set-bgpreview');
    const miniBtn = document.getElementById('imm-play-mini');

    /* 非 Electron 桌面环境（如纯浏览器/手机）：隐藏桌面独立小窗开关与按钮 */
    if (!api) {
      if (row) row.hidden = true;
      if (miniBtn) miniBtn.hidden = true;
      return;
    }

    if (row) row.hidden = false;
    if (miniBtn) miniBtn.hidden = false;

    let lastTimeSync = 0;
    let blobCacheUrl = '';
    let blobCacheData = '';
    let coverSeq = 0;

    function buildPayload(coverOverride) {
      const P = getPlayer();
      const st = P && P.state;
      const track = st && Array.isArray(st.queue) && st.index >= 0 ? st.queue[st.index] : null;
      const a = P && P.audio;
      const likeRef = findLikeBtn();
      let cover = coverOverride !== undefined ? coverOverride : resolveCoverUrl(track && track.cover);
      if (cover && cover.startsWith('blob:') && cover === blobCacheUrl && blobCacheData) {
        cover = blobCacheData;
      }
      return {
        hasTrack: !!track,
        title: track ? (track.name || '未命名曲目') : 'LIZI',
        artist: track ? (track.artists || track.artist || track.album || 'LIZI') : '等待播放',
        cover: cover && !cover.startsWith('blob:') ? cover : '/site/img/00-logo.png',
        playing: !!(a && !a.paused),
        currentTime: a ? (Number(a.currentTime) || 0) : 0,
        duration: a ? (Number(a.duration) || 0) : 0,
        liked: !!(likeRef && likeRef.classList.contains('is-liked')),
      };
    }

    function pushSync(force) {
      const now = Date.now();
      if (!force && now - lastTimeSync < 350) return;
      lastTimeSync = now;
      const P = getPlayer();
      const st = P && P.state;
      const track = st && Array.isArray(st.queue) && st.index >= 0 ? st.queue[st.index] : null;
      const rawCover = resolveCoverUrl(track && track.cover);
      if (rawCover.startsWith('blob:') && rawCover !== blobCacheUrl) {
        const seq = ++coverSeq;
        api.sync(buildPayload('/site/img/00-logo.png'));
        fetch(rawCover)
          .then((r) => (r.ok ? r.blob() : null))
          .then((b) => new Promise((res) => {
            if (!b) return res('');
            const rd = new FileReader();
            rd.onload = () => res(typeof rd.result === 'string' ? rd.result : '');
            rd.onerror = () => res('');
            rd.readAsDataURL(b);
          }))
          .then((dataUrl) => {
            if (!dataUrl || seq !== coverSeq) return;
            blobCacheUrl = rawCover;
            blobCacheData = dataUrl;
            api.sync(buildPayload(dataUrl));
          })
          .catch(() => { /* ignore */ });
        return;
      }
      api.sync(buildPayload());
    }

    function paintMiniState(st) {
      if (!st) return;
      if (sw) sw.setAttribute('aria-checked', String(st.autoOnMinimize !== false));
      if (miniBtn) {
        const open = !!st.open;
        miniBtn.classList.toggle('is-on', open);
        miniBtn.setAttribute('aria-pressed', String(open));
        miniBtn.title = open ? '关闭桌面迷你窗' : '打开桌面迷你窗';
      }
    }

    /* 设置页开关：控制最小化/藏到托盘时自动显示迷你窗 */
    api.getState().then(paintMiniState).catch(() => { /* ignore */ });
    if (typeof api.onState === 'function') {
      api.onState(paintMiniState);
    }

    if (sw) {
      sw.addEventListener('click', () => {
        const next = sw.getAttribute('aria-checked') !== 'true';
        sw.setAttribute('aria-checked', String(next));
        api.setAutoOnMinimize(next).then(paintMiniState).catch(() => { /* ignore */ });
      });
    }

    /* 播控台按钮：点击直接另起 / 关闭独立迷你播放窗 */
    if (miniBtn) {
      miniBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        pushSync(true);
        api.toggle().then(paintMiniState).catch(() => { /* ignore */ });
      });
    }

    /* 接收独立小窗发回的播放控制指令 */
    if (typeof api.onAction === 'function') {
      api.onAction((cmd) => {
        const P = getPlayer();
        if (!P) return;
        if (cmd === 'toggle' && typeof P.toggle === 'function') P.toggle();
        else if (cmd === 'prev' && typeof P.prev === 'function') P.prev();
        else if (cmd === 'next' && typeof P.next === 'function') P.next();
        else if (cmd === 'like') {
          const ref = findLikeBtn();
          if (ref && !ref.hidden) {
            ref.click();
            setTimeout(() => pushSync(true), 80);
          }
        } else if (cmd && typeof cmd === 'object' && cmd.type === 'seek' && Number.isFinite(cmd.time)) {
          if (typeof P.seek === 'function') P.seek(cmd.time);
          else if (P.audio) P.audio.currentTime = Math.max(0, cmd.time);
          pushSync(true);
        }
      });
    }

    function bindPlayer() {
      const P = getPlayer();
      if (!P || typeof P.on !== 'function') return false;
      P.on('trackchange', () => pushSync(true));
      P.on('queuechange', () => pushSync(true));
      P.on('playstate', () => pushSync(true));
      P.on('time', () => pushSync(false));
      pushSync(true);
      return true;
    }
    if (!bindPlayer()) setTimeout(bindPlayer, 500);

    if (typeof MutationObserver !== 'undefined') {
      setTimeout(() => {
        const ref = findLikeBtn();
        if (!ref) return;
        const mo = new MutationObserver(() => pushSync(true));
        mo.observe(ref, { attributes: true, attributeFilter: ['class'] });
      }, 450);
    }

    window.LIZI_BG_SOUND = {
      toggle: () => api.toggle(),
      open: () => api.setOpen(true, { manual: true }),
      close: () => api.setOpen(false),
    };
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();

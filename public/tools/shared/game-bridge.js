/* 音游与播放器之间的公共接口。每个游戏只移动自己的选曲游标，不改播放器队列。 */
window.LIZI_GAME_BRIDGE = (() => {
  'use strict';

  function getPlayer() {
    try { return (typeof Player !== 'undefined' && Player) || window.Player || null; }
    catch { return window.Player || null; }
  }

  function getQueue() {
    const P = getPlayer();
    return (P && P.state && Array.isArray(P.state.queue)) ? P.state.queue : [];
  }

  function trackKeyOf(tr, idx) {
    if (!tr) return '';
    const id = tr.id != null ? tr.id : (tr.mid != null ? tr.mid : tr.hash);
    if (id != null && id !== '') return `${tr.source || 'netease'}:${id}`;
    return `${tr.name || ''}:${idx}`;
  }

  async function resolveTrackAudioUrl(track, idx) {
    const P = getPlayer();
    if (!P) return { url: '', reason: 'no-player' };
    const a = P.audio;
    const q = getQueue();
    const curActiveTrack = (P.state && P.state.index >= 0) ? q[P.state.index] : null;
    if (
      a && (a.src || a.currentSrc)
      && curActiveTrack && trackKeyOf(curActiveTrack, P.state.index) === trackKeyOf(track, idx)
    ) {
      return { url: a.src || a.currentSrc, reason: '' };
    }
    if (typeof P.resolveTrackUrl === 'function') {
      const r = await P.resolveTrackUrl(track);
      if (r && r.url) return { url: r.url, reason: '' };
      return { url: '', reason: (r && r.reason) || 'unavailable' };
    }
    return { url: '', reason: 'unavailable' };
  }

  function createQueue() {
    let queueIndex = -1;

    function selectCurrent(player) {
      const q = getQueue();
      const index = player && player.state ? player.state.index : -1;
      queueIndex = !q.length ? -1 : (index >= 0 && index < q.length ? index : 0);
    }

    function getSelectedTrack() {
      const q = getQueue();
      if (!q.length) return { track: null, index: -1, total: 0, key: '' };
      const idx = (queueIndex >= 0 && queueIndex < q.length) ? queueIndex : 0;
      const tr = q[idx] || null;
      return { track: tr, index: idx, total: q.length, key: trackKeyOf(tr, idx) };
    }

    function step(delta, length) {
      queueIndex = ((queueIndex < 0 ? 0 : queueIndex) + delta + length) % length;
    }

    function render({ qSepEl, prevBtn, nextBtn, qInfoEl }, busy) {
      const { total, index } = getSelectedTrack();
      const hasMulti = total > 1;
      if (qSepEl) qSepEl.hidden = !hasMulti;
      for (const button of [prevBtn, nextBtn]) {
        if (!button) continue;
        button.hidden = !hasMulti;
        button.disabled = busy;
      }
      if (qInfoEl) {
        qInfoEl.hidden = !hasMulti;
        qInfoEl.textContent = hasMulti ? '列表 ' + (index + 1) + '/' + total : '';
      }
    }

    return { selectCurrent, getSelectedTrack, step, render };
  }

  function isMobileTouch() {
    try {
      /* 桌面端（Electron 客户端或任何带鼠标的电脑，即使带触摸屏/数位板）一律走电脑键盘界面，绝不显示手机触控按键 */
      if (window.__desktop || (document.body && document.body.classList.contains('is-desktop'))) {
        return false;
      }
      if (window.__liziAndroid) return true;
      if (location && /^\/m(?:\/|$)/.test(location.pathname)) return true;
      /* 手机/平板纯触屏浏览器（主指针为触屏且无悬停鼠标）才启用手机键位 */
      if (window.matchMedia && window.matchMedia('(pointer: coarse) and (hover: none)').matches) return true;
    } catch { /* ignore */ }
    return false;
  }

  function canToggleNativeOrientation() {
    try {
      return !!(window.__liziNative && typeof window.__liziNative.setOrientation === 'function'
        && typeof window.__liziToggleGameOrientation === 'function');
    } catch { return false; }
  }

  function notifyOrientation() {
    try {
      document.dispatchEvent(new CustomEvent('lizi:game-orientation'));
    } catch { /* ignore */ }
  }

  function createRotateButton(btnCls) {
    if (!canToggleNativeOrientation()) return null;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = btnCls;
    const paint = () => {
      const isPort = window.__liziGameOrientPref === 'portrait';
      btn.textContent = isPort ? '横屏' : '竖屏';
      btn.title = isPort ? '切换为横屏游玩' : '切换为竖屏游玩';
      btn.setAttribute('aria-label', btn.title);
    };
    paint();
    btn.addEventListener('click', () => {
      if (typeof window.__liziToggleGameOrientation === 'function') {
        window.__liziToggleGameOrientation();
        paint();
      }
    });
    btn._refreshOrient = paint;
    return btn;
  }

  return {
    getPlayer, getQueue, trackKeyOf, resolveTrackAudioUrl, createQueue,
    isMobileTouch, canToggleNativeOrientation, notifyOrientation, createRotateButton,
  };
})();

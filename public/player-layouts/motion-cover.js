import { canMatch, resolveCover } from './cover-match.js';

// 每首歌只解析一次、使用同一个静音视频。只持久化两个位置的开关。
// 开发版保留 lizi.dev.*；普通/候选版使用独立稳定键 lizi.motion.*，不读取遗留开发键。
function motionPrefKey(name) {
  if (window.__liziCaps && typeof window.__liziCaps.prefKey === 'function') {
    return window.__liziCaps.prefKey(name);
  }
  return 'lizi.dev.' + name;
}

export function mountCover() {
  const art = document.getElementById('now-art');
  const body = document.body;
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const row = document.createElement('div');
  row.className = 'diy-toggle motion-cover';
  row.innerHTML = `
    <div class="motion-info">
      <span class="diy-toggle__label">动态封面</span>
      <small id="motion-status" role="status"></small>
    </div>
    <button type="button" class="motion-retry" hidden>重试</button>
    <button type="button" class="setpage__switch" role="switch" aria-label="动态封面"
      aria-describedby="motion-status"><span class="setpage__switch-knob"></span></button>`;
  const status = row.querySelector('small');
  const button = row.querySelector('[role="switch"]');
  const retry = row.querySelector('.motion-retry');
  document.getElementById('diy-wrap').prepend(row);

  const hero = document.getElementById('hall-hero');
  const heroCover = document.getElementById('hall-hero-cover');
  const heroArt = document.getElementById('hall-hero-art');
  const switches = [];
  let enabled = true, homeEnabled = true;
  try {
    const coverKey = motionPrefKey('motionCover');
    const heroKey = motionPrefKey('motionHero');
    enabled = localStorage.getItem(coverKey) !== '0';
    // 尊重升级前已经主动关闭动态封面的用户。
    homeEnabled = (localStorage.getItem(heroKey) ?? localStorage.getItem(coverKey)) !== '0';
  } catch { /* 仅本次有效 */ }

  function setting(id, title, hint, home) {
    const box = document.createElement('div');
    box.className = 'setpage__row setpage__row--switch';
    box.innerHTML = `
      <span class="setpage__label-group">
        <span class="setpage__label">${title}</span>
        <span class="setpage__hint" id="${id}-hint">${hint}</span>
      </span>
      <button type="button" id="${id}" class="setpage__switch" role="switch"
        aria-label="${title}" aria-describedby="${id}-hint">
        <span class="setpage__switch-knob" aria-hidden="true"></span>
      </button>`;
    document.getElementById('set-immersive-home-row').before(box);
    const toggle = box.querySelector('button');
    toggle.onclick = () => toggleMotion(home);
    switches.push({ box, toggle, home, hint, description: box.querySelector('.setpage__hint') });
  }
  setting('set-motion-hero', '首页动态海报', '播放时让首页海报随歌曲动起来，暂停时定格。', true);
  setting('set-motion-cover', '播放页动态封面', '优先使用实况封面，找不到时保留专辑图片。', false);
  function reflect() {
    button.setAttribute('aria-checked', String(enabled));
    for (const { toggle, home } of switches) {
      toggle.setAttribute('aria-checked', String(home ? homeEnabled : enabled));
    }
  }
  reflect();

  function current() {
    const { queue, index } = window.Player.state;
    const track = queue?.[index];
    if (!track) return '';
    if (!track.source || track.source === 'netease') return /^\d+$/.test(track.id) ? track : null;
    return canMatch(track) ? track : null;
  }

  let track, origin, request, video, timer, failed = false;
  let inSight = !window.IntersectionObserver;
  function label(text, canRetry = false) {
    for (const { home, description, hint } of switches) {
      const active = home ? homeEnabled : enabled;
      const message = active && (failed || motion.matches || track === null) ? text : hint;
      if (description.textContent !== message) description.textContent = message;
    }
    if (!enabled) { text = '使用静态封面'; canRetry = false; }
    if (status.textContent !== text) status.textContent = text;
    retry.hidden = !canRetry;
  }
  function release() {
    clearTimeout(timer);
    request?.abort();
    request = null;
    if (video) {
      video.onloadeddata = video.onerror = null;
      video.pause();
      video.removeAttribute('src');
      video.load();
      video.remove();
      video = null;
    }
  }
  function fail(text, canRetry = true) {
    release();
    failed = true; // 歌词、播放状态等变化不重复请求同一首失败的歌
    label(text, canRetry);
  }

  function sync() {
    const next = current();
    const isHome = body.dataset.view === 'hall';
    const isNow = body.classList.contains('is-now');
    const playing = body.classList.contains('is-playing');
    if (track !== next || (!enabled && !homeEnabled) || motion.matches) {
      track = next;
      release();
      failed = false;
    }
    if (motion.matches) return label('已根据系统设置减少动态效果');
    if (track === null) return label('当前曲目无法匹配，使用静态封面');
    if (!track) return label('播放时自动匹配同曲封面');
    if (failed) return;
    for (const { description, hint } of switches) {
      if (description.textContent !== hint) description.textContent = hint;
    }

    const showHome = isHome && homeEnabled && inSight && hero.classList.contains('has-art')
      && hero.dataset.song === (track.source || 'netease') + ':' + track.id;
    // 触屏海报没有悬停态。桌面复用原有的缩放层，从宽幅自然收成方形。
    const target = showHome ? (body.classList.contains('phone-single') ? heroArt : heroCover)
      : isNow && enabled ? art.parentElement : null;
    if (!target || document.hidden || (showHome && !playing && !video)) {
      if (video?.readyState >= 2) {
        video.pause();
        if ((!homeEnabled && hero.contains(video)) || (!enabled && art.parentElement.contains(video))) release();
      } else release();
      if (!enabled) label('');
      return;
    }
    if (!video) {
      if (!request) {
        // 快速切歌只请求最后一首
        request = new AbortController();
        label(track.source && track.source !== 'netease' ? '正在跨平台核对歌曲与封面…' : '正在查询网易云封面…');
        timer = setTimeout(() => load(track, request), 220);
      }
      return;
    }
    const nextClass = showHome ? 'hero-motion' : 'disc-motion';
    if (video.parentElement !== target) {
      const ready = video.classList.contains('is-ready');
      video.className = nextClass + (ready ? ' is-ready' : '');
      if (showHome) target.append(video);
      else art.after(video);
    }
    if (video.readyState < 2) return;
    if (!playing) {
      video.pause();
      label('已暂停，跟随音乐继续播放');
    } else if (!video.paused) {
      label(origin + ' · 静音循环播放中');
    } else {
      const active = video;
      video.play().then(() => {
        if (active === video && !active.paused) label(origin + ' · 静音循环播放中');
      }).catch(err => {
        if (active === video && err.name !== 'AbortError') fail('封面播放失败，已显示静态图');
      });
    }
  }

  async function load(song, controller) {
    timer = setTimeout(() => fail('请求超时，已显示静态图'), 18000);
    try {
      const result = await resolveCover(song, controller.signal);
      if (controller.signal.aborted) return;
      if (song !== current()) return sync();
      if (!result.url) return fail(result.error, result.retry !== false);
      origin = result.cross ? '匹配自' + result.name : result.name;
      label('正在载入封面…');
      video = document.createElement('video');
      video.className = 'disc-motion';
      video.muted = video.loop = video.playsInline = true;
      video.preload = 'auto';
      video.disablePictureInPicture = true;
      video.setAttribute('aria-hidden', 'true');
      video.onerror = () => fail('视频不可用，已显示静态图');
      video.onloadeddata = () => {
        clearTimeout(timer);
        video.classList.add('is-ready');
        sync();
      };
      video.src = result.url;
      sync();
    } catch {
      if (!controller.signal.aborted) fail('查询失败，已显示静态图');
    }
  }

  function toggleMotion(home) {
    if (home) homeEnabled = !homeEnabled;
    else enabled = !enabled;
    try {
      localStorage.setItem(motionPrefKey('motionHero'), homeEnabled ? '1' : '0');
      localStorage.setItem(motionPrefKey('motionCover'), enabled ? '1' : '0');
    } catch { /* 仅本次有效 */ }
    reflect();
    failed = false;
    label('播放时自动匹配同曲封面');
    sync();
  }
  button.addEventListener('click', () => toggleMotion(false));
  function refresh() {
    failed = false;
    sync();
  }
  retry.addEventListener('click', refresh);
  function authChanged(e) {
    if (e.detail?.authChanged && failed) refresh();
  }

  const observer = new MutationObserver(sync);
  observer.observe(body, { attributes: true, attributeFilter: ['class', 'data-view'] });
  observer.observe(hero, { attributes: true, attributeFilter: ['data-song', 'class'] });
  const visibility = window.IntersectionObserver && new IntersectionObserver(([entry]) => {
    inSight = entry.isIntersecting && entry.intersectionRect.height > 1;
    sync();
  }, { threshold: [0, .01] });
  visibility?.observe(hero);
  observer.observe(document.getElementById('now-title'), { childList: true });
  motion.addEventListener('change', sync);
  document.addEventListener('visibilitychange', sync);
  document.addEventListener('lizi:platforms', authChanged);
  sync();
  return () => {
    observer.disconnect();
    visibility?.disconnect();
    for (const { box } of switches) box.remove();
    document.removeEventListener('visibilitychange', sync);
    document.removeEventListener('lizi:platforms', authChanged);
    motion.removeEventListener('change', sync);
    release();
    row.remove();
  };
}

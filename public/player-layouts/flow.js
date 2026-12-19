import { mountMotion } from './now-motion.js';
import { mountCover } from './motion-cover.js';

import { palette, paint, paintStill } from './flow-core.js';

function clampByte(n) {
  return Math.max(0, Math.min(255, Math.round(n)));
}
function rgbToHex(r, g, b) {
  return '#' + [r, g, b].map((v) => clampByte(v).toString(16).padStart(2, '0')).join('');
}
function mixHex(c1, c2, t) {
  return rgbToHex(
    c1[0] + (c2[0] - c1[0]) * t,
    c1[1] + (c2[1] - c1[1]) * t,
    c1[2] + (c2[2] - c1[2]) * t
  );
}
function paletteToHex5(colors) {
  const c0 = [colors[0], colors[1], colors[2]];
  const c1 = [colors[3], colors[4], colors[5]];
  const c2 = [colors[6], colors[7], colors[8]];
  return [
    rgbToHex(c0[0] * 0.22, c0[1] * 0.22, c0[2] * 0.26),
    rgbToHex(c0[0] * 0.48, c0[1] * 0.48, c0[2] * 0.52),
    rgbToHex(c1[0] * 0.78, c1[1] * 0.78, c1[2] * 0.82),
    mixHex(c1, c2, 0.55),
    rgbToHex(Math.min(255, c2[0] * 1.15 + 24), Math.min(255, c2[1] * 1.15 + 24), Math.min(255, c2[2] * 1.15 + 24)),
  ];
}
function paletteToToolsTheme(colors) {
  const hex5 = paletteToHex5(colors);
  return {
    bg: hex5[0],
    line: document.body.classList.contains('phone-single') ? mixHex(colors.slice(3,6),[240,245,255],.54) : hex5[1],
    soft: mixHex(colors.slice(3,6),[120,158,203],.48),
    primary: mixHex(colors.slice(3,6),[157,199,255],.56),
    accent: mixHex(colors.slice(6,9),[255,177,219],.62),
    variation: Math.round(colors[0] + colors[4] * 3 + colors[8] * 5) % 997,
    gridShape: 'hexagon',
    pixelVariant: 'square',
    terminalGlyphs: 'blocks',
  };
}

export function mount() {
  const body = document.body;
  const bg = document.getElementById('now-bg');
  const art = document.getElementById('now-art');
  const canvas = document.createElement('canvas');
  // 轻量采样缓冲区（96×58 = 5568 像素，相比 160×96 减少 64% CPU 像素计算），缩放柔化后视觉一致。
  canvas.width = 96;
  canvas.height = 58;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return () => {};
  const frame = ctx.createImageData(canvas.width, canvas.height);
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let current = palette(art), raf = 0, time = 0, last = 0;
  let pending, sweep, timeout, incoming;
  let fxHost = null, fxHandle = null, fxMode = '', fxKind = '', fxRunning = false;
  let unsubKick = null, ambientTimer = 0, lastPulseAt = 0;
  const visibleNow = () => body.classList.contains('is-now') && !document.hidden && !body.classList.contains('is-eqsheet');
  const isExternalMode = (mode) => typeof mode === 'string' && (mode.startsWith('fx:') || mode.startsWith('tb:'));
  const span = 680;

  function triggerFxPulse(strength) {
    if (!fxHandle || fxKind !== 'tb' || !fxRunning || !visibleNow() || reduced.matches) return;
    const now = performance.now();
    // 严格节流（至少间隔 1.05 秒），克制呼应鼓点或轻微随机呼吸，绝不频繁闪烁抢戏。
    if (now - lastPulseAt < 1050) return;
    lastPulseAt = now;
    const nx = 0.22 + Math.random() * 0.56;
    const ny = 0.22 + Math.random() * 0.56;
    fxHandle.pulse && fxHandle.pulse(nx, ny, strength);
  }

  function syncPulseLoop(active) {
    clearInterval(ambientTimer);
    ambientTimer = 0;
    if (unsubKick) { try { unsubKick(); } catch {} unsubKick = null; }
    if (!active || fxKind !== 'tb' || !fxHandle || reduced.matches) return;
    if (window.LIZI_KICK && typeof window.LIZI_KICK.on === 'function') {
      unsubKick = window.LIZI_KICK.on((k) => {
        if (!k || k.level < 0.42) return;
        triggerFxPulse(0.32 + Math.min(0.28, k.level * 0.28));
      });
    }
    // 抒情慢歌没有强鼓点时，每约 3.8 秒给一次极轻的随机律动，让画面有呼吸感。
    ambientTimer = setInterval(() => {
      if (!fxRunning || !visibleNow() || reduced.matches) return;
      if (performance.now() - lastPulseAt >= 3600) {
        triggerFxPulse(0.3);
      }
    }, 1800);
  }

  let freezeTimer=0;
  function freezePreview() {
    clearTimeout(freezeTimer);
    if (!fxHandle || !visibleNow() || (!reduced.matches && body.classList.contains('is-playing'))) return;
    const owner=fxHandle;
    freezeTimer=setTimeout(()=>{
      if(owner!==fxHandle || (!reduced.matches && body.classList.contains('is-playing'))) return;
      fxRunning=false;
      syncPulseLoop(false);
      if(fxKind==='tb') owner.setActive?.(false);
      else owner.setPaused?.(true);
    },reduced.matches ? 160 : 2300);
  }
  function destroyFx() {
    clearTimeout(freezeTimer);
    fxRunning = false;
    syncPulseLoop(false);
    if (fxHandle) {
      try { fxHandle.destroy && fxHandle.destroy(); } catch { /* ignore */ }
      fxHandle = null;
    }
    if (fxHost) {
      fxHost.remove();
      fxHost = null;
    }
    fxMode = '';
    fxKind = '';
  }

  function ensureFx(mode, playing) {
    fxRunning = playing;
    if (fxHandle && fxMode === mode) {
      if (fxKind === 'fx') fxHandle.setPaused && fxHandle.setPaused(!playing);
      else if (fxKind === 'tb') {
        fxHandle.setActive && fxHandle.setActive(playing);
        syncPulseLoop(playing);
      }
      return;
    }
    destroyFx();
    fxHost = document.createElement('div');
    fxHost.className = 'now-fx-host';
    fxHost.setAttribute('aria-hidden', 'true');
    bg.append(fxHost);
    fxMode = mode;
    fxRunning = playing;
    if (mode.startsWith('fx:') && window.LiziBgFx && typeof window.LiziBgFx.mount === 'function') {
      fxKind = 'fx';
      fxHandle = window.LiziBgFx.mount(fxHost, {
        effect: mode.slice(3),
        colors: paletteToHex5(current),
        speed: 0.85,
        paused: !playing,
        dpr: 1,
      });
    } else if (mode.startsWith('tb:') && window.ToolsBg && typeof window.ToolsBg.mountCustom === 'function') {
      fxKind = 'tb';
      fxHandle = window.ToolsBg.mountCustom(
        fxHost,
        mode.slice(3),
        paletteToToolsTheme(current),
        () => fxRunning && visibleNow(),
        { interactive: false, instant: true }
      );
      if (fxHandle && fxHandle.setActive) fxHandle.setActive(playing);
      syncPulseLoop(playing);
    }
  }

  function updateFxColors() {
    if (!fxHandle) return;
    if (fxKind === 'fx' && fxHandle.setColors) {
      try { fxHandle.setColors(paletteToHex5(current)); } catch { /* ignore */ }
    } else if (fxKind === 'tb' && fxMode) {
      const running = fxRunning;
      const savedMode = fxMode;
      destroyFx();
      if (visibleNow()) ensureFx(savedMode, running);
    }
  }

  function resetTransition() {
    clearTimeout(timeout);
    incoming?.cancel();
    pending?.cover?.remove();
    pending?.classic?.remove();
    incoming = pending = sweep = null;
  }

  // 换 src 前保留正在显示的画面。等新图可用再一起过渡，慢网不提前露出空底。
  function capture({ detail }) {
    if (!visibleNow() || reduced.matches) return;
    if (pending && !pending.started) {
      pending.back = detail.back;
      return;
    }
    resetTransition();
    if (!art.complete || !art.naturalWidth) return;
    const mode = body.dataset.nowBackground;
    const video = art.parentElement.querySelector('.disc-motion.is-ready');
    const source = video?.videoWidth ? video : art;
    const cover = document.createElement('canvas');
    const w = source.videoWidth || source.naturalWidth, h = source.videoHeight || source.naturalHeight;
    const scale = Math.min(1, 720 / Math.max(w, h));
    cover.width = Math.max(1, Math.round(w * scale));
    cover.height = Math.max(1, Math.round(h * scale));
    cover.className = 'outgoing-cover';
    cover.setAttribute('aria-hidden', 'true');
    try {
      cover.getContext('2d').drawImage(source, 0, 0, cover.width, cover.height);
      art.after(cover);
    } catch { /* 视频帧已释放时仍保留背景过渡 */ }
    let classic;
    if (mode === 'classic') {
      classic = document.createElement('div');
      classic.className = 'outgoing-bg';
      classic.style.backgroundImage = bg.style.backgroundImage;
      bg.append(classic);
    }
    pending = { cover, classic, mode, back: detail.back };
    timeout = setTimeout(resetTransition, 4000);
  }

  function reveal() {
    const change = pending;
    if (!change || change.started) return;
    if (!visibleNow() || reduced.matches || change.mode !== body.dataset.nowBackground) {
      resetTransition();
      return;
    }
    clearTimeout(timeout);
    change.started = true;
    const dir = change.back ? -1 : 1;
    const timing = { duration: 540, easing: 'cubic-bezier(.22,.62,.27,1)' };
    incoming = art.animate([
      { transform: 'translateX(' + -dir * 2.5 + '%) scale(1.065)' },
      { transform: 'none' }
    ], timing);
    const fade = change.cover.animate([
      { opacity: 1, transform: 'none' },
      { opacity: 0, transform: 'translateX(' + dir * 3 + '%) scale(1.075)' }
    ], { ...timing, fill: 'forwards' });
    fade.onfinish = () => change.cover.remove();
    if (change.classic) {
      // 经典模式复用父级的封面模糊，裁切边缘自然散开。
      change.classic.animate({ clipPath: ['inset(0%)', change.back
        ? 'inset(0% 100% 0% 0%)' : 'inset(0% 0% 0% 100%)'] },
        { duration: span, easing: 'ease-in-out', fill: 'forwards' });
    } else {
      sweep = { old: frame.data.slice(), start: performance.now(), back: change.back };
    }
    timeout = setTimeout(resetTransition, span + 90);
  }

  // 在原有的 96×58 缓冲区混合一条软边，避免额外的全屏滤镜或逐帧读取像素。
  function wipe(now) {
    const t = Math.min(1, Math.max(0, (now - sweep.start) / span));
    if (t >= 1) { sweep = null; return; }
    const { width, height, data } = frame;
    const edge = (1.3 * t * t * (3 - 2 * t) - .15) * width;
    for (let x = 0; x < width; x++) {
      const dist = (sweep.back ? width - x : x) - edge;
      if (dist <= -.15 * width) continue;
      const a = Math.min(1, .5 + dist / (.3 * width));
      const weight = a * a * (3 - 2 * a);
      for (let i = x * 4; i < width * height * 4; i += width * 4) {
        for (let j = i; j < i + 3; j++) data[j] += (sweep.old[j] - data[j]) * weight;
      }
    }
  }

  function draw(now) {
    raf = 0;
    const mode = body.dataset.nowBackground;
    const playing = mode === 'flow' && body.classList.contains('is-playing') && !reduced.matches && visibleNow();
    // 每次屏幕刷新绘制一帧。同步首帧的 performance.now() 可能晚于接下来的帧时间戳。
    const dt = last ? Math.max(0, Math.min(90, now - last)) : 0;
    last = Math.max(last, now);
    if (playing) time += dt * .00032;
    if (mode === 'flow') paint(frame, current, time);
    else paintStill(frame, current, mode === 'solid');
    if (sweep) wipe(now);
    ctx.putImageData(frame, 0, 0);
    if (playing || sweep) raf = requestAnimationFrame(draw);
  }

  let state;
  function sync() {
    const mode = body.dataset.nowBackground;
    const external = isExternalMode(mode);
    const usePalette = !external && mode !== 'classic';
    const isVisible = visibleNow();
    const isPlaying = body.classList.contains('is-playing') && !reduced.matches;

    if (external) {
      if (canvas.parentNode) canvas.remove();
      cancelAnimationFrame(raf);
      raf = 0;
      if (isVisible) {
        ensureFx(mode, isPlaying || body.classList.contains('phone-single'));
        freezePreview();
      }
      else if (fxHandle) {
        fxRunning = false;
        syncPulseLoop(false);
        if (fxKind === 'fx') fxHandle.setPaused && fxHandle.setPaused(true);
        else if (fxKind === 'tb') fxHandle.setActive && fxHandle.setActive(false);
      }
      state = mode + ':' + isVisible + ':' + isPlaying;
      return;
    }

    if (fxHandle || fxHost) destroyFx();
    if (usePalette && !canvas.parentNode) bg.append(canvas);
    if (!usePalette && canvas.parentNode) canvas.remove();
    if (pending && (pending.mode !== mode || !isVisible || reduced.matches)) resetTransition();
    const visible = usePalette && isVisible;
    const next = mode + ':' + visible + ':' + body.classList.contains('is-playing') + ':' + reduced.matches;
    if (next === state) return;
    state = next;
    cancelAnimationFrame(raf);
    last = 0;
    if (visible) draw(performance.now());
  }
  function retint() {
    if (art.hasAttribute('src') && !art.complete) return;
    art.classList.toggle('flow-missing', art.hasAttribute('src') && !art.naturalWidth);
    reveal();
    current = palette(art);
    if (fxHandle) updateFxColors();
    state = null;
    sync();
  }
  function refreshSurface(){
    if (!visibleNow() || !isExternalMode(body.dataset.nowBackground)) return;
    sync();
  }
  window.addEventListener('resize',refreshSurface);
  const viewObserver = new MutationObserver(sync);
  viewObserver.observe(body, { attributes: true, attributeFilter: ['class', 'data-now-background'] });
  const coverObserver = new MutationObserver(retint);
  coverObserver.observe(art, { attributes: true, attributeFilter: ['src'] });
  art.addEventListener('lizi:before-art', capture);
  art.addEventListener('load', retint);
  art.addEventListener('error', retint);
  document.addEventListener('visibilitychange', sync);
  reduced.addEventListener('change', sync);
  const disposeCover = mountCover();
  const disposeMotion = mountMotion();
  if (art.complete && !art.naturalWidth) retint();
  else sync();
  return () => {
    cancelAnimationFrame(raf);
    destroyFx();
    viewObserver.disconnect();
    window.removeEventListener('resize',refreshSurface);
    coverObserver.disconnect();
    resetTransition();
    art.removeEventListener('lizi:before-art', capture);
    art.removeEventListener('load', retint);
    art.removeEventListener('error', retint);
    document.removeEventListener('visibilitychange', sync);
    reduced.removeEventListener('change', sync);
    art.classList.remove('flow-missing');
    disposeMotion();
    disposeCover();
    canvas.remove();
  };
}

// 仅由开发版的 flow 模块挂载。选项在设置页和播放页共用。
const EXTRA_BG_GROUPS = [
  {
    title: '大厅铺色动效',
    items: [
      ['fx:grainient', '流色', '丝绸流色随封面调色板缓慢游动'],
      ['fx:line-waves', '波浪线', '细密线条随封面主色起伏涌动'],
      ['fx:plasma-wave', '等离子', '柔光带沿封面亮色缠绕流动'],
      ['fx:gradient-blinds', '渐变百叶', '光栅渐变百叶随封面色彩铺展'],
      ['fx:beams', '光束', '斜射光束柔和扫过暗色封面底'],
      ['fx:dither', '抖色', '复古像素抖动渐变随封面取色'],
    ],
  },
  {
    title: '更多页动效',
    items: [
      ['tb:shape-waves', '波形场', '水波形态场随封面色系轻盈起伏'],
      ['tb:crt-warp', 'CRT 磁涡', '复古扫描线与柔光磁涡背景'],
      ['tb:pixel-blast', '像素云', '像素云雾与抖动光点背景'],
      ['tb:faulty-terminal', '点阵终端', '点阵像素矩阵暗色律动背景'],
      ['tb:shape-grid', '透视格网', '轻量化透视几何格网背景'],
    ],
  },
];
const EXTRA_BG_MAP = new Map(
  EXTRA_BG_GROUPS.flatMap((g) => g.items.map(([id, label, hint]) => [id, { id, label, hint }]))
);

const hints = {
  nowBackground: ['沿用封面模糊背景', '用封面主色铺满背景', '静态混合封面色板', '让封面色块缓慢流动', '展开大厅与更多页的 11 种动态背景'],
  progressStyle: ['保留原来的整条渐变色带', '等距刻度，拖动时预览时间', '细光轨，拖动时预览时间'],
  lyricMotion: ['短距离快速跟随', '平缓加速，轻柔停稳', '逐行上扬，唱到的这一句在中间展平']
};
const options = [
  { key: 'nowBackground', label: '播放背景', choices: [
    ['classic', '经典'], ['solid', '纯色'], ['blend', '渐变'], ['flow', '流动'], ['__more__', '更多']
  ] },
  { key: 'progressStyle', label: '进度条', choices: [['classic', '原版'], ['ticks', '刻度'], ['glow', '光轨']] },
  { key: 'lyricMotion', label: '歌词动效', choices: [['steady', '平稳'], ['soft', '柔和'], ['wave', '舒展']] }
];

function prefKey(key) {
  if (window.__liziCaps && typeof window.__liziCaps.prefKey === 'function') {
    return window.__liziCaps.prefKey(key);
  }
  return 'lizi.dev.' + key;
}

function read({ key, choices }) {
  let saved;
  try { saved = localStorage.getItem(prefKey(key)); } catch {}
  if (key === 'nowBackground' && EXTRA_BG_MAP.has(saved)) return saved;
  const hit = choices.find(([id]) => id === saved && id !== '__more__')?.[0];
  return hit || (key === 'nowBackground' ? 'flow' : choices.at(-1)[0]);
}

export function mountMotion() {
  const body = document.body;
  const view = document.getElementById('view-now');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const controller = new AbortController();
  const on = (target, event, handler) => target.addEventListener(event, handler, { signal: controller.signal });
  const panels = [];

  let moreOpen = false;
  function setMoreOpen(open) {
    moreOpen = !!open;
    for (const panel of panels) {
      const tray = panel.querySelector('.motion-more');
      if (tray) tray.hidden = !moreOpen;
      const moreBtn = panel.querySelector('[data-choice="nowBackground"] button[data-value="__more__"]');
      if (moreBtn) moreBtn.setAttribute('aria-expanded', String(moreOpen));
    }
  }

  function applyValue(option, value, save = false) {
    const extra = option.key === 'nowBackground' ? EXTRA_BG_MAP.get(value) : null;
    const index = extra
      ? option.choices.findIndex(([id]) => id === '__more__')
      : Math.max(0, option.choices.findIndex(([id]) => id === value));
    const resolved = extra ? extra.id : option.choices[index][0];
    if (resolved === '__more__') {
      setMoreOpen(!moreOpen);
      return;
    }
    body.dataset[option.key] = resolved;
    for (const panel of panels) {
      const group = panel.querySelector('[data-choice="' + option.key + '"]');
      group.style.setProperty('--pos', index);
      const hint = group.parentElement.querySelector('small');
      if (hint) hint.textContent = extra ? (extra.label + ' · ' + extra.hint) : hints[option.key][index];
      Array.from(group.children).forEach((b, i) => b.setAttribute('aria-pressed', String(i === index)));
      if (option.key === 'nowBackground') {
        const moreBtn = group.querySelector('button[data-value="__more__"]');
        if (moreBtn) {
          moreBtn.textContent = '更多';
          if(body.classList.contains('phone-single')) {
            let status=panel.querySelector('.phone-fx-name');
            if(!status){status=document.createElement('div');status.className='phone-fx-name';group.parentElement.after(status);}
            status.textContent=extra ? '当前动效 · '+extra.label : '';
            status.hidden=!extra;
          }
          moreBtn.title = extra ? ('更多动效 · 当前：' + extra.label) : hints.nowBackground[4];
          moreBtn.classList.toggle('has-extra', !!extra);
        }
        panel.querySelectorAll('.motion-more__chip').forEach((chip) => {
          const on = chip.dataset.bgExtra === resolved;
          chip.classList.toggle('is-on', on);
          chip.setAttribute('aria-pressed', String(on));
        });
      }
    }
    if (option.key === 'nowBackground' && !extra && save) setMoreOpen(false);
    if (!save) return;
    try { localStorage.setItem(prefKey(option.key), resolved); } catch {}
  }

  function select(option, index, save = false) {
    const choice = option.choices[index];
    if (!choice) return;
    if (choice[0] === '__more__') {
      setMoreOpen(!moreOpen);
      return;
    }
    applyValue(option, choice[0], save);
  }

  function panel(settings = false) {
    const box = document.createElement('div');
    box.className = 'now-motion-options';
    for (const option of options) {
      const row = document.createElement('div');
      row.className = 'motion-option';
      row.innerHTML = '<span>' + option.label + (settings ? '<small></small>' : '') + '</span>';
      const group = document.createElement('div');
      const count = option.choices.length;
      group.dataset.choice = option.key;
      group.setAttribute('role', 'group');
      group.setAttribute('aria-label', option.label);
      group.style.setProperty('--count', count);
      for (const [id, label] of option.choices) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.dataset.value = id;
        button.title = hints[option.key][group.children.length];
        group.append(button);
      }
      // 保留原生按钮的键盘操作，指针拖动时滑块连续跟手，松开后吸附。
      let drag;
      const position = x => Math.max(0, Math.min(count - 1, (x - drag.left) / drag.width * count - .5));
      group.onpointerdown = e => {
        if (!e.isPrimary || e.button !== 0 || !e.target.matches('button')) return;
        const { left, width } = group.getBoundingClientRect();
        drag = { left, width, id: e.pointerId, start: e.clientX };
        e.target.setPointerCapture(e.pointerId);
      };
      group.onpointermove = e => {
        if (drag?.id !== e.pointerId || (!drag.moved && Math.abs(e.clientX - drag.start) < 4)) return;
        drag.moved = true;
        group.classList.add('dragging');
        group.style.setProperty('--pos', position(e.clientX));
      };
      group.onlostpointercapture = () => {
        group.classList.remove('dragging');
        if (drag) {
          const curVal = body.dataset[option.key];
          const curIdx = (option.key === 'nowBackground' && EXTRA_BG_MAP.has(curVal))
            ? option.choices.findIndex(([id]) => id === '__more__')
            : Math.max(0, option.choices.findIndex(([id]) => id === curVal));
          group.style.setProperty('--pos', curIdx);
        }
        drag = null;
      };
      group.onpointerup = e => {
        if (drag?.id !== e.pointerId) return;
        group.classList.remove('dragging');
        const idx = Math.round(position(e.clientX));
        if (option.choices[idx]?.[0] === '__more__') {
          setMoreOpen(!moreOpen);
          const curVal = body.dataset[option.key];
          const curIdx = EXTRA_BG_MAP.has(curVal)
            ? option.choices.findIndex(([id]) => id === '__more__')
            : Math.max(0, option.choices.findIndex(([id]) => id === curVal));
          group.style.setProperty('--pos', curIdx);
        } else {
          select(option, idx, true);
        }
        drag = null;
      };
      group.onclick = e => {
        if (!e.detail && e.target.matches('button')) select(option, Array.from(group.children).indexOf(e.target), true);
      };
      row.append(group);
      box.append(row);
      if (option.key === 'nowBackground') {
        const tray = document.createElement('div');
        tray.className = 'motion-more';
        tray.hidden = !moreOpen;
        tray.setAttribute('role', 'region');
        tray.setAttribute('aria-label', '更多播放背景动效');
        for (const grp of EXTRA_BG_GROUPS) {
          const sec = document.createElement('div');
          sec.className = 'motion-more__group';
          const titleEl = document.createElement('div');
          titleEl.className = 'motion-more__title';
          titleEl.textContent = grp.title;
          const grid = document.createElement('div');
          grid.className = 'motion-more__grid';
          for (const [id, label, hint] of grp.items) {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'motion-more__chip';
            chip.dataset.bgExtra = id;
            chip.textContent = label;
            chip.title = hint;
            chip.setAttribute('aria-pressed', 'false');
            grid.append(chip);
          }
          sec.append(titleEl, grid);
          tray.append(sec);
        }
        tray.addEventListener('click', (e) => {
          const chip = e.target.closest('.motion-more__chip');
          if (!chip) return;
          applyValue(option, chip.dataset.bgExtra, true);
          if(!settings && body.classList.contains('phone-single')) {
            setMoreOpen(false);
            document.getElementById('drawer-x')?.click();
          }
        });
        box.append(tray);
      }
    }
    panels.push(box);
    return box;
  }
  document.querySelector('#diy-wrap .nld').before(panel());
  document.getElementById('now-layout-picker')?.after(panel(true));
  for (const option of options) {
    const value = read(option);
    applyValue(option, value, false);
  }

  const disposeDock = mountDock(on);
  const disposeIdle = mountNowIdle(view, body, on);
  // 只动图标，按钮热区和原来的点击逻辑都不变。
  const effects = new Map();
  function stopEffects() {
    for (const a of effects.values()) a.cancel();
    effects.clear();
    view.querySelectorAll('.like-burst').forEach(el => el.remove());
  }
  function animate(icon, frames, duration, easing = 'cubic-bezier(.23,.62,.28,1)') {
    if (!icon || reduced.matches || document.hidden || !body.classList.contains('is-now')) return;
    effects.get(icon)?.cancel();
    const a = icon.animate(frames, { duration, easing });
    effects.set(icon, a);
    a.onfinish = a.oncancel = () => {
      if (effects.get(icon) === a) effects.delete(icon);
      if (icon.classList.contains('like-burst')) icon.remove();
    };
  }
  function react(e) {
    const button = e.target.closest('.ntr, #btn-drawer, #btn-back, #drawer-x, .drawer__tiles button');
    if (!button || button.id === 'ntr-like' || reduced.matches) return;
    const id = button.id;
    // 模式键会换图，等原点击处理器完成再找新图标。
    queueMicrotask(() => {
      if (controller.signal.aborted) return;
      const icon = button.querySelector('svg');
      if (id === 'ntr-next' || id === 'ntr-prev') {
        const dir = id === 'ntr-next' ? 1 : -1;
        animate(icon, [
          { transform: 'translateX(0) rotate(0deg) scale(1)' },
          { transform: 'translateX(' + 5 * dir + 'px) rotate(' + 205 * dir + 'deg) scale(.76)', offset: .51 },
          { transform: 'translateX(0) rotate(' + 360 * dir + 'deg) scale(1)' }
        ], 480);
      } else if (id === 'ntr-mode' || id === 'btn-drawer') {
        animate(icon, { transform: ['rotate(-65deg) scale(.7)', 'rotate(0) scale(1)'], opacity: [.55, 1] }, 370);
      } else if (id === 'ntr-queue' || id === 'btn-queue') {
        animate(icon, { transform: ['translateY(0)', 'translateY(-5px)', 'translateY(0)'] }, 350);
      } else {
        animate(icon, { transform: ['scale(1)', 'scale(.78)', 'scale(1.09)', 'scale(1)'] }, 335);
      }
    });
  }
  // 手机队列和红心在自己的处理器里停止冒泡。
  view.addEventListener('click', react, { capture: true, signal: controller.signal });
  on(view, 'lizi:like-reset', ({ target }) => {
    for (const part of target.querySelectorAll('.like-burst, .like-ico')) effects.get(part)?.cancel();
  });
  on(view, 'lizi:like-toggle', e => {
    const button = e.target;
    if (reduced.matches || document.hidden || !body.classList.contains('is-now')) return;
    if (!button.classList.contains('is-liked')) {
      animate(button.querySelector('.like-ico'), { transform: ['scale(1)', 'scale(.78)', 'scale(1)'] }, 260);
      return;
    }
    animate(button.querySelector('.like-ico'), { transform: ['scale(.84)', 'scale(1.45)', 'scale(.96)', 'scale(1)'] }, 520, 'ease-out');
    for (let i = 0; i < 9; i++) {
      const angle = (i * 40 - 90) * Math.PI / 180;
      const x = Math.cos(angle), y = Math.sin(angle);
      const r = i % 3 ? 29 : 38;
      const part = document.createElement('i');
      part.className = i % 3 ? 'like-burst' : 'like-burst tiny-heart';
      part.setAttribute('aria-hidden', 'true');
      button.append(part);
      animate(part, [
        { translate: x * 9 + 'px ' + y * 9 + 'px', opacity: 0, scale: .4 },
        { translate: x * 22 + 'px ' + y * 22 + 'px', opacity: 1, scale: 1, offset: .33 },
        { translate: x * r + 'px ' + (y * r + 4) + 'px', opacity: 0, scale: .2 }
      ], 500 + i % 3 * 40, 'ease-out');
    }
  });
  on(reduced, 'change', stopEffects);
  on(document, 'visibilitychange', stopEffects);
  return () => {
    controller.abort();
    disposeIdle();
    disposeDock();
    stopEffects();
    panels.forEach(el => el.remove());
    for (const { key } of options) delete body.dataset[key];
  };
}

function mountDock(on) {
  const bar = document.getElementById('dock-bar');
  const times = document.createElement('div');
  times.className = 'dock-times';
  times.setAttribute('aria-hidden', 'true');
  times.innerHTML = '<span></span><span></span>';
  const tip = document.createElement('span');
  tip.className = 'dock-tip';
  tip.setAttribute('aria-hidden', 'true');
  bar.append(times, tip);
  function clock(seconds) {
    return Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0');
  }
  function tick() {
    const audio = Player.audio;
    const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
    const now = clock(audio.currentTime || 0);
    const end = duration ? clock(duration) : '–:––';
    if (times.firstChild.textContent !== now) times.firstChild.textContent = now;
    if (times.lastChild.textContent !== end) times.lastChild.textContent = end;
  }
  function preview(e) {
    const audio = Player.audio;
    if (!audio.duration || !Number.isFinite(audio.duration)) return;
    const rect = bar.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    tip.textContent = clock(audio.duration * ratio);
    tip.style.left = 'clamp(32px, ' + ratio * 100 + '%, 100% - 32px)';
  }
  for (const deck of Object.values(Player.decks)) {
    on(deck, 'timeupdate', tick);
    on(deck, 'durationchange', tick);
    on(deck, 'emptied', () => { tip.textContent = ''; tick(); });
  }
  on(bar, 'pointermove', preview);
  on(bar, 'pointerdown', preview);
  on(bar, 'pointerleave', () => { tip.textContent = ''; });
  tick();
  return () => {
    times.remove();
    tip.remove();
    bar.classList.remove('is-scrubbing');
  };
}

// 桌面播放页：鼠标静止约 2.6 秒自动收起左上角返回、右上角控制与底部进度条；鼠标一动立刻出现。
function mountNowIdle(view, body, on) {
  const IDLE_MS = 2600;
  const bar = view?.querySelector('.now__bar');
  const dock = document.getElementById('dock');
  const dockBar = document.getElementById('dock-bar');
  let timer = 0;
  let lastX = -1, lastY = -1;

  const canAutoHide = () =>
    !!view &&
    body.classList.contains('is-now') &&
    (!body.classList.contains('touch-ui') || body.classList.contains('phone-single'));

  const isBusy = () =>
    view.classList.contains('is-drawer-open') ||
    body.classList.contains('is-eqsheet') ||
    !!dockBar?.classList.contains('is-scrubbing') ||
    body.classList.contains('qs-open') || (!body.classList.contains('phone-single') && !!bar?.matches(':hover')) ||
    !!dock?.matches(':hover') ||
    !!bar?.querySelector(':focus-visible') ||
    !!dock?.querySelector(':focus-visible');

  function setIdle(on) {
    if (!view) return;
    const want = !!on;
    if (view.classList.contains('is-now-idle') === want) return;
    view.classList.toggle('is-now-idle', want);
  }

  function clearIdle() {
    clearTimeout(timer);
    timer = 0;
    setIdle(false);
  }

  function arm() {
    clearTimeout(timer);
    timer = 0;
    if (!canAutoHide()) {
      setIdle(false);
      return;
    }
    timer = setTimeout(() => {
      timer = 0;
      if (!canAutoHide()) return;
      if (isBusy()) { arm(); return; }
      setIdle(true);
    }, IDLE_MS);
  }

  function wake() {
    if (!canAutoHide()) { clearIdle(); return; }
    setIdle(false);
    arm();
  }

  on(window, 'pointermove', (e) => {
    if (!canAutoHide()) return;
    if (lastX >= 0 && Math.hypot(e.clientX - lastX, e.clientY - lastY) < 3) return;
    lastX = e.clientX;
    lastY = e.clientY;
    wake();
  });
  on(window, 'pointerdown', wake);
  on(window, 'keydown', wake);
  on(window, 'wheel', wake);
  on(document, 'visibilitychange', () => { if (document.hidden) clearIdle(); else wake(); });

  const obs = new MutationObserver(() => {
    if (!canAutoHide()) clearIdle();
    else if (isBusy()) { setIdle(false); arm(); }
    else if (!timer && !view.classList.contains('is-now-idle')) arm();
  });
  obs.observe(body, { attributes: true, attributeFilter: ['class'] });
  if (view) obs.observe(view, { attributes: true, attributeFilter: ['class'] });
  if (canAutoHide()) arm();

  return () => {
    obs.disconnect();
    clearIdle();
  };
}

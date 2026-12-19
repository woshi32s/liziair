/* ==========================================================================
   播放页排版 · player-layouts.js
   --------------------------------------------------------------------------
   只做四件事：
     1) 在设置页的 #now-layout-picker 里生成 4 张版式卡（默认 + 3 套）；
     2) 在播放页抽屉 #diy-wrap 顶部注入同一组版式 chip（不改抽屉 markup）；
     3) 点击任意一边，给 <body> 挂 .now-layout-NN，并同步两边的高亮；
     4) 记住选择：localStorage['lizi.now.layout']，值 '' / '02' / '04' / '06'。

   桌面开发版额外按需加载 flow.js，通知 app.js 在切版后重新定位当前句。
   ========================================================================== */
(function () {
  'use strict';

  var KEY = 'lizi.now.layout';

  var LAYOUTS = [
    { id: '',   key: 'default', name: '默认',     desc: '现在的两栏' },
    { id: '02', key: '02',      name: '左右对半', desc: '50/50 两列通高' },
    { id: '04', key: '04',      name: '上下分屏', desc: '上半封面 · 下半歌词' },
    { id: '06', key: '06',      name: '极小封面', desc: '96px 封面 · 大留白' }
  ];

  var root = document.getElementById('now-layout-picker');
  var diyWrap = document.getElementById('diy-wrap');
  var drawerBox = null;
  var body = document.body;

  function normalize(id) {
    for (var i = 0; i < LAYOUTS.length; i++) {
      if (LAYOUTS[i].id === id) return id;
    }
    return '';
  }

  function find(id) {
    for (var i = 0; i < LAYOUTS.length; i++) {
      if (LAYOUTS[i].id === id) return LAYOUTS[i];
    }
    return LAYOUTS[0];
  }

  function readSaved() {
    try {
      return normalize(localStorage.getItem(KEY) || '');
    } catch (e) {
      return '';
    }
  }

  function writeSaved(id) {
    try { localStorage.setItem(KEY, id); } catch (e) { /* 隐私模式忽略 */ }
  }

  function syncUI(next) {
    if (root) {
      var cards = root.querySelectorAll('.nl-card');
      for (var i = 0; i < cards.length; i++) {
        var on = cards[i].getAttribute('data-layout') === next;
        cards[i].classList.toggle('is-on', on);
        cards[i].setAttribute('aria-checked', String(on));
      }
      var label = document.getElementById('nl-now');
      if (label) label.textContent = '当前：' + find(next).name;
    }
    if (drawerBox) {
      var chips = drawerBox.querySelectorAll('.nld__b');
      for (var j = 0; j < chips.length; j++) {
        var hit = chips[j].getAttribute('data-layout') === next;
        chips[j].classList.toggle('is-on', hit);
        chips[j].setAttribute('aria-pressed', String(hit));
      }
    }
  }

  var activeLayout = '';
  var flipAnims = [];

  function cancelFlips() {
    for (var i = 0; i < flipAnims.length; i++) {
      try { flipAnims[i].cancel(); } catch (e) { /* ignore */ }
    }
    flipAnims.length = 0;
  }

  function captureFlipActors() {
    var view = document.getElementById('view-now');
    if (!view) return [];
    var specs = [
      { el: view.querySelector('.disc'), scale: true, duration: 500 },
      { el: view.querySelector('.now__meta'), scale: false, duration: 470 },
      { el: view.querySelector('.now__transport'), scale: false, duration: 470 },
      { el: document.getElementById('lyrics'), scale: false, duration: 490, softFade: true }
    ];
    var out = [];
    for (var i = 0; i < specs.length; i++) {
      var sp = specs[i];
      if (!sp.el || sp.el.hidden) continue;
      var rect = sp.el.getBoundingClientRect();
      if (rect.width < 4 || rect.height < 4) continue;
      out.push({
        el: sp.el,
        scale: sp.scale,
        duration: sp.duration,
        softFade: !!sp.softFade,
        first: rect,
        radius: sp.scale ? getComputedStyle(sp.el).borderRadius : ''
      });
    }
    return out;
  }

  function playFlips(actors) {
    var ease = 'cubic-bezier(0.22, 1, 0.36, 1)';
    for (var i = 0; i < actors.length; i++) {
      var item = actors[i];
      var last = item.el.getBoundingClientRect();
      if (last.width < 4 || last.height < 4) continue;
      var frames = null;
      var origOrigin = '';
      if (item.scale) {
        var dx = item.first.left - last.left;
        var dy = item.first.top - last.top;
        var sx = item.first.width / last.width;
        var sy = item.first.height / last.height;
        if (Math.abs(dx) < 1 && Math.abs(dy) < 1 && Math.abs(sx - 1) < 0.01 && Math.abs(sy - 1) < 0.01) continue;
        var lastRadius = getComputedStyle(item.el).borderRadius;
        origOrigin = item.el.style.transformOrigin;
        item.el.style.transformOrigin = 'top left';
        frames = [
          {
            transform: 'translate3d(' + dx.toFixed(1) + 'px,' + dy.toFixed(1) + 'px,0) scale(' + sx.toFixed(4) + ',' + sy.toFixed(4) + ')',
            borderRadius: item.radius || lastRadius
          },
          {
            transform: 'translate3d(0,0,0) scale(1,1)',
            borderRadius: lastRadius
          }
        ];
      } else {
        var cx = (item.first.left + item.first.width * 0.5) - (last.left + last.width * 0.5);
        var cy = (item.first.top + item.first.height * 0.5) - (last.top + last.height * 0.5);
        if (item.softFade) {
          cx = Math.max(-360, Math.min(360, cx));
          cy = Math.max(-260, Math.min(260, cy));
        }
        if (Math.abs(cx) < 1 && Math.abs(cy) < 1) continue;
        frames = item.softFade
          ? [
              { transform: 'translate3d(' + cx.toFixed(1) + 'px,' + cy.toFixed(1) + 'px,0)', opacity: 0.78 },
              { transform: 'translate3d(0,0,0)', opacity: 1 }
            ]
          : [
              { transform: 'translate3d(' + cx.toFixed(1) + 'px,' + cy.toFixed(1) + 'px,0)' },
              { transform: 'translate3d(0,0,0)' }
            ];
      }
      try {
        var anim = item.el.animate(frames, { duration: item.duration, easing: ease });
        flipAnims.push(anim);
        (function (el, a, isScale, prevOrigin) {
          var cleanup = function () {
            if (isScale) el.style.transformOrigin = prevOrigin;
            var idx = flipAnims.indexOf(a);
            if (idx >= 0) flipAnims.splice(idx, 1);
          };
          anim.onfinish = cleanup;
          anim.oncancel = cleanup;
        })(item.el, anim, item.scale, origOrigin);
      } catch (e) { /* 老环境无 WAAPI 时直接落位 */ }
    }
  }

  function apply(id, persist) {
    var next = normalize(id);
    var shouldFlip = persist
      && next !== activeLayout
      && body.classList.contains('is-now')
      && !body.classList.contains('phone-single')
      && !(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

    cancelFlips();
    var actors = shouldFlip ? captureFlipActors() : [];

    /* 连已经不存在的旧版式类一起清掉（例如升级前存过 01/05） */
    var classes = Array.prototype.slice.call(body.classList);
    for (var i = 0; i < classes.length; i++) {
      if (/^now-layout-\d+$/.test(classes[i])) body.classList.remove(classes[i]);
    }
    if (next) body.classList.add('now-layout-' + next);
    activeLayout = next;
    body.dataset.phoneLayout=next || 'default';

    syncUI(next);
    if (persist) writeSaved(next);
    if (persist && usesDevControls() && body.classList.contains('is-now')) {
      document.dispatchEvent(new Event('lizi:now-layout'));
    }
    if (actors.length) playFlips(actors);
  }

  /* ---- 设置页：卡片 + 线框预览 ---- */
  if (root) {
    function previewMarkup() {
      return '<i class="nlw-art"></i><i class="nlw-meta"></i>' +
             '<i class="nlw-ctl"></i><i class="nlw-ly"></i><i class="nlw-dock"></i>';
    }

    var cardsHTML = LAYOUTS.map(function (l) {
      return '<button type="button" class="nl-card" role="radio" aria-checked="false"' +
        ' data-layout="' + l.id + '" title="' + l.name + '">' +
        '<span class="nlw" data-preview="' + l.key + '" aria-hidden="true">' + previewMarkup() + '</span>' +
        '<span class="nl-card__text"><b>' + l.name + '</b><em>' + l.desc + '</em></span>' +
        '</button>';
    }).join('');

    root.innerHTML =
      '<div class="nl-grid" role="radiogroup" aria-label="播放页排版">' + cardsHTML + '</div>' +
      '<div class="nl-foot">' +
        '<span class="nl-foot__now" id="nl-now">当前：默认</span>' +
        '<button type="button" class="nl-foot__go" id="nl-go">去播放页看看</button>' +
      '</div>';

    root.addEventListener('click', function (e) {
      var card = e.target.closest('.nl-card');
      if (card) {
        apply(card.getAttribute('data-layout') || '', true);
        return;
      }
      if (e.target.closest('#nl-go')) {
        /* 和 app.js 的其它入口走同一条路，不自己碰 show() */
        try {
          document.dispatchEvent(new CustomEvent('lizi:show', { detail: { view: 'now' } }));
        } catch (err) {
          location.hash = 'now';
        }
      }
    });
  }

  /* ---- 播放页抽屉：注到 #diy-wrap 最上方，不用 .diy 类 ---- */
  if (diyWrap && !diyWrap.querySelector('.nld')) {
    var chipsHTML = LAYOUTS.map(function (l) {
      return '<button type="button" class="nld__b" aria-pressed="false"' +
        ' data-layout="' + l.id + '">' + l.name + '</button>';
    }).join('');

    diyWrap.insertAdjacentHTML('afterbegin',
      '<div class="nld" role="group" aria-label="播放页版式">' +
        '<div class="nld__t">播放页版式</div>' +
        '<div class="nld__grid">' + chipsHTML + '</div>' +
      '</div>');

    drawerBox = diyWrap.querySelector('.nld');
    drawerBox.addEventListener('click', function (e) {
      var chip = e.target.closest('.nld__b');
      if (chip) apply(chip.getAttribute('data-layout') || '', true);
    });
  }

  /* 初始值：两边一起点亮；顺带把已被淘汰的旧值清成「默认」 */
  function usesDevControls() {
    if (window.__liziCaps && typeof window.__liziCaps.nowFlow === 'function') {
      return window.__liziCaps.nowFlow();
    }
    return body.dataset.liziUi === 'next' && !body.classList.contains('touch-ui');
  }

  // 发行版不请求动效模块。切换版本时同步释放画布和监听器。
  // 展平开发版面板，沿用原来的滑杆、按钮和事件。切回发行版时恢复原结构。
  function mountControls() {
    const drawer = document.getElementById('drawer');
    const title = drawer.querySelector('.drawer__title');
    const oldTitle = title.textContent;
    const wasHidden = diyWrap.hidden;
    const blur = diyWrap.querySelector('.diy-toggle:not(.motion-cover)');
    const grid = diyWrap.querySelector('.diy-grid');
    const sliders = Array.from(grid.querySelectorAll('input[type="range"]'));
    const heading = document.createElement('div');
    heading.className = 'sizes-heading';
    heading.innerHTML = '<span>尺寸与间距</span><button type="button" aria-label="恢复默认尺寸与间距">恢复默认</button>';
    const reset = heading.querySelector('button');
    function paintRange(input) {
      const fraction = (input.valueAsNumber - input.min) / (input.max - input.min);
      // 原生滑块中心的行程比轨道短一个滑块宽度，首尾要留半个滑块。
      input.style.setProperty('--filled', 'calc(' + fraction * 100 + '% + ' + (0.5 - fraction) + ' * var(--thumb))');
    }
    function paintSliders() {
      sliders.forEach(paintRange);
      reset.disabled = sliders.every(input => input.value === input.defaultValue);
    }
    reset.addEventListener('click', () => {
      sliders.forEach(input => {
        if (input.value === input.defaultValue) return;
        input.value = input.defaultValue;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    });
    grid.addEventListener('input', paintSliders);
    paintSliders();

    // 过渡控件由 Glide 创建。沿用原生开关与滑杆，不改音频设置或切歌行为。
    const panel = drawer.querySelector('#drawer-xfade');
    const duration = panel?.querySelector('#xfade-dur');
    const scroller = drawer.querySelector('.drawer__body');
    const help = document.createElement('p');
    help.className = 'transition-help';
    help.textContent = '上一首淡出时，下一首逐渐响起。';
    const transitionObserver = new MutationObserver(changes => {
      if (changes.some(change => change.target === panel && change.attributeName === 'hidden') && !panel.hidden) {
        // 只滚动抽屉，避免 scrollIntoView 把整页歌词一起带走。
        scroller.scrollTo({
          top: scroller.scrollHeight,
          behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'
        });
      }
      paintRange(duration);
    });
    if (duration) {
      panel.append(help);
      paintRange(duration);
      transitionObserver.observe(panel, { attributes: true, attributeFilter: ['hidden'] });
      // 同步从音效页调整的过渡时长。
      transitionObserver.observe(panel.querySelector('#xfade-dur-val'), { childList: true });
    }

    // 版式小样共用当前封面的已加载地址。
    const background = document.getElementById('now-bg');
    function syncPreview() {
      drawerBox.style.setProperty('--artwork', background.style.backgroundImage || 'linear-gradient(140deg, #a7d6ef, #977acc)');
    }
    const observer = new MutationObserver(syncPreview);
    observer.observe(background, { attributes: true, attributeFilter: ['style'] });
    syncPreview();
    drawerBox.querySelectorAll('.nld__b').forEach(chip => {
      chip.insertAdjacentHTML('afterbegin', '<span class="layout-sample" aria-hidden="true"><i></i><b></b></span>');
    });
    title.textContent = '播放控制';
    drawerBox.before(blur);
    grid.before(heading);
    diyWrap.hidden = false;
    drawer.classList.add('dev-controls');

    return function () {
      observer.disconnect();
      transitionObserver.disconnect();
      help.remove();
      duration?.style.removeProperty('--filled');
      grid.removeEventListener('input', paintSliders);
      sliders.forEach(input => input.style.removeProperty('--filled'));
      drawerBox.style.removeProperty('--artwork');
      drawerBox.querySelectorAll('.layout-sample').forEach(sample => sample.remove());
      heading.remove();
      grid.after(blur);
      diyWrap.hidden = wasHidden;
      title.textContent = oldTitle;
      drawer.classList.remove('dev-controls');
    };
  }

  var restoreControls;
  var stopFlow;
  function syncEdition() {
    if (usesDevControls()) {
      if (!restoreControls && drawerBox) restoreControls = mountControls();
      import('./flow.js').then(function (flow) {
        if (usesDevControls() && !stopFlow) stopFlow = flow.mount();
      }).catch(function (err) { console.warn('[now] 背景保持静态', err); });
    } else {
      if (restoreControls) restoreControls();
      restoreControls = null;
      if (stopFlow) stopFlow();
      stopFlow = null;
    }
  }
  document.addEventListener('lizi:phone-layout', syncEdition);
  document.addEventListener('lizi:stage-edition', function () {
    if (!usesDevControls() && !restoreControls && !stopFlow) return;
    syncEdition();
    document.dispatchEvent(new Event('lizi:now-layout'));
  });
  syncEdition();

  var initial = readSaved();
  apply(initial, false);
  writeSaved(initial);
})();

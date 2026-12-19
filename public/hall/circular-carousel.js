/**
 * 大厅「每日推荐」· 捏住卡片 → 整组展开成大环（2026-11-07）
 * 运动手感照 ReactBits CircularCarousel（cylinder 预设）：
 *   https://www.reactbits.dev/components/circular-carousel
 *
 * 原组件的关键数学（源码 src/content/Components/CircularCarousel/CircularCarousel.jsx）：
 *   step      = 360 / count
 *   radius    = 圆柱面弦长/弧长插值，cylinder 预设下 ≈ count*(cardW+gap)/(2π)
 *   perspective = 2500（cylinder）
 *   camera    = translateZ(-R) rotateX(tilt) rotateY(yaw)
 *   ring      = rotateY(angle)
 *   card      = rotateY(i*step) translateZ(R)
 *   拖动      = 每像素 180/(π*R) × 1.45 度；采样最近 110ms 求角速度，松手限幅 ±1400°/s
 *   2026-11-09：开环不再同步补满跑马带（hover / 按下时逐帧预填），入场动画
 *              开环即完成（不在手指底下外扩），松手加方向滞后，HOLD 拉到 1s
 *   惯性      = τ = 0.18 + momentum*1.5（默认 momentum .6 → 1.08s）
 *   吸附      = target = 离 (angle + v*τ*0.55) 最近的真实槽位居中角
 *   弹簧      = SPRING 118，阻尼 2*sqrt(118)
 *   点击命中  = 拖过阈值后置 suppressClick，下一次 click 只吞掉不选歌
 *
 * 松手只认 s.angle（也就是 render 每帧读的那个变量）：
 *   惯性目标 = 从「松手瞬间的 s.angle」加 v*τ*0.55 的行程，再取真实 slot 里
 *   离它最近的那张卡的居中角；绝不使用 p.startAngle / 固定的 0° / 初始 anchor。
 *   收起时把当时正前方的卡片 key（i/coll/malb）记到 lastFrontKey，下次重建/重开从这张卡开始排，
 *   所以不会又回到最初按下的 A。
 *
 * 本文件把它接到跑马带上，并按用户要求只保留「正前方一段」：
 *   卡片尺寸固定（宽屏 236、窄屏 156），不随屏幕宽度或圈上张数变化。
 *   宽屏按「两侧卡不越视口边缘」反解满圈半径：world≈±90° 时投影到屏幕
 *   中心约 0.762R（P≈3.2R），所以 Rview = (vw/2 - 18 - CARD_W/2) / 0.762。
 *   窄屏沿用 0.82vw。
 *   环容量 cap = clamp(round(2πRview/pitch), 7, 64)，槽数 n = min(卡数, cap)。
 *   半径：不管卡多卡少一律用视口反解的 RView（下限 CARD_W*0.8 兜住极窄
 *   视口 / 1–2 张卡时 3D 里互相穿插）。用户要的是「不管卡多卡少，环的
 *   视觉大小一致」：精选 / 电台只有约 6 张，以前未满容量时换成弦长反推
 *   的 R = pitch/(2·sin(step/2)) ≈ 435，比满圈的 RView（1460 宽约 780）
 *   小一半，所以那两个来源的环明显偏小。perPixel / 透视 P / tiltDrop
 *   都跟着 R 走，R 统一后拖动灵敏度和透视自然一致，不需要另外调。
 *   步长：按 R 上的弦长反推 step = 2·asin(pitch/(2R))，让相邻卡在屏幕上
 *   仍保持约 pitch 的间距（1460 宽下约 19.9°）。卡少于容量时卡片只占
 *   正前方一段弧，不会排到背面；旧写法「n<8 封顶 36°」在 3 张时仍是
 *   120° 一步、静止只看得到正前方一张，而新步长本身就远小于 36°，
 *   这个意图由公式自然满足，不再需要单独封顶。卡多到 360/n 小于该角
 *   时仍按 360/n 均分整圈。asin 入参 clamp 到 [-1,1]，极窄视口下
 *   不会算出 NaN / 0。
 *   透视 P ≈ 3.2R，夹在 [1500, 3600]；R 变小时 P 相对变大，侧卡不会被拉糊。
 *   只露前面的卡：facing≤0.06 完全藏掉，0.06–0.30 用 smoothstep 淡出，
 *   ≥0.30 完全不透明；不会再露出后面的半张卡。
 *   克隆卡面的 loading="lazy" 会改 eager，避免 3D 远端图永不加载。
 *
 * 槽位虚拟化（2026-11 修复「大歌单拖不到最后一张」）：
 *   环上永远只有 n 个槽，每个槽显示哪张卡不是固定的：内容 = 正前方那张卡
 *   在 unique 里的下标 + 该槽相对正前方的偏移。可见的那一段在歌单里始终
 *   连续；槽位转到环背面（|world|≈180°、肉眼不可见）时才换上新滚入的那张。
 *   所以 200 首的歌单也能一路拖到最后，而 DOM 槽位数仍然只有 n 个。
 *   换卡时必须重新补 .hcc__card、dataset.key 并调用 prepareCloneImages()，
 *   点击命中 / frontKey / 收起对齐都靠这些读取。
 *
 * 交互边界：
 *   · 只有按在 .marq__card 上、移动超过 8px 才接管；小于阈值原样放行 click。
 *   · 接管后 pointer 监听在 capture 阶段 stopImmediatePropagation + preventDefault，
 *     跑马带自己的拖动完全收不到 move（按下时也已经拦掉它的 pointerdown）。
 *   · 覆盖层是 position:fixed，脱离跑马带的 overflow:hidden；卡片只克隆一次。
 *   · 收起动画一起步就调用 app.js 的 window.__liziMarqueeSeek，把环最后正前方
 *     那张卡对齐到跑马带的同一屏幕 x；入口在跑马带自己的 rAF 里用 easeOutCubic
 *     缓动 marqX（无缝复制份取最近、再取模），和覆盖层淡出重叠，结束后按原速度
 *     继续自动滚动。用户重新移入/拖动跑马带或再次展开环时调用
 *     window.__liziMarqueeSeekCancel 立刻交还交互。
 */
(() => {
  'use strict';

  if (window.__liziHallRing) return;
  window.__liziHallRing = true;

  const SCRIPT = document.currentScript;
  const CSS_HREF = (() => {
    try {
      return SCRIPT && SCRIPT.src
        ? new URL('circular-carousel.css', SCRIPT.src).href
        : 'hall/circular-carousel.css';
    } catch {
      return 'hall/circular-carousel.css';
    }
  })();

  const MARQ_SEL = '#hall-marq';
  const IMM_SEL = '#imm-strip';
  const DRAG_THRESHOLD = 8;        // 跑马带上：超过 8px 才展开
  const OVERLAY_THRESHOLD = 5;     // 环里再拖：5px（和原组件一致）
  /* 2026-11-09：600 → 1000。用户反馈「刚松手环就收回，像被拽回去」；
     留久一点，看清楚停在哪张，再自己决定点选还是等它收。 */
  const HOLD_MS = 1000;            // 松手后环保持多久再收回
  const ENTER_MS = 560;            // 半径从 0.42R 展开到 R（只在非拖动路径使用）
  /* 拖动灵敏度：物理弧长 180/(πR) 是 1:1 跟手的，但 R≈780 时一张卡要拖
     约 270px，手指会觉得「拖了它没怎么动」。乘 1.45 后约 186px 一张，
     快而不飘；吸附仍按真实槽位算，不会错位。 */
  const DRAG_GAIN = 1.45;
  const CLOSE_MS = 430;            // 自动收回
  const QUICK_CLOSE_MS = 220;      // Esc / 点空白
  const MOMENTUM = 0.6;            // ReactBits cylinder 默认 momentum
  const TAU = 0.18 + MOMENTUM * 1.5; // 1.08s
  const SPRING = 118;              // ReactBits 弹簧刚度
  const MAX_V = 1400;              // 松手角速度上限（°/s）
  const SAMPLE_MS = 110;           // 角速度采样窗口
  const TO_RAD = Math.PI / 180;

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const modIndex = (v, m) => ((v % m) + m) % m;
  const wrap = (deg) => ((((deg + 180) % 360) + 360) % 360) - 180;
  const lerp = (a, b, t) => a + (b - a) * t;
  const smoothstep = (e0, e1, v) => {
    const t = clamp((v - e0) / (e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
  };
  const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);
  const easeOutQuint = (t) => 1 - Math.pow(1 - t, 5);
  const easeInCubic = (t) => t * t * t;
  const now = () => performance.now();

  /* ---------------- React Bits Pro「Images & Galleries」52 套全量预设库 ----------------
     涵盖 33 套 Galleries & Carousels + 19 套交互卡片 / 矩阵 / 光影画廊，保留原版 01 经典圆柱。
     cat: 'ring' 环形轨道(13) | 'depth' 纵深丝带(13) | 'stack' 叠牌翻转(13) | 'grid' 矩阵特效(13) */
  const PRESET_KEY = 'lizi.ring.preset.v1';
  const PRESET_CATS = [
    { key: 'all',   name: '全部',     count: 52 },
    { key: 'ring',  name: '环形轨道', count: 13 },
    { key: 'depth', name: '纵深丝带', count: 13 },
    { key: 'stack', name: '叠牌翻转', count: 13 },
    { key: 'grid',  name: '矩阵特效', count: 13 },
  ];
  const PRESETS = [
    /* --- 环形轨道 · Rings & Orbits (01..13) --- */
    { id: 'circular-carousel', num: '01', cat: 'ring',  fx: '',              name: '经典圆柱',   en: 'Circular Carousel',   tilt: -5,  depthFade: 0.55 },
    { id: 'circle-gallery',    num: '02', cat: 'ring',  fx: '',              name: '摩天圆环',   en: 'Circle Gallery',      tilt: 0,   depthFade: 0.42 },
    { id: 'momentum-ring',     num: '03', cat: 'ring',  fx: '',              name: '动量惯性环', en: 'Momentum Ring',       tilt: -4,  depthFade: 0.50 },
    { id: 'orbit-reel',        num: '04', cat: 'ring',  fx: 'constellation', name: '行星轨道带', en: 'Orbit Reel',          tilt: -8,  depthFade: 0.48 },
    { id: 'circles',           num: '05', cat: 'ring',  fx: 'circles',       name: '同心圆环',   en: 'Circles',             tilt: -3,  depthFade: 0.45 },
    { id: 'liquid-circles',    num: '06', cat: 'ring',  fx: 'liquid',        name: '液态圆境',   en: 'Liquid Circles',      tilt: -4,  depthFade: 0.44 },
    { id: 'inverted-dome',     num: '07', cat: 'ring',  fx: '',              name: '穹顶星环',   en: 'Inverted Dome',       tilt: -1,  depthFade: 0.48 },
    { id: 'concave',           num: '08', cat: 'ring',  fx: '',              name: '凹面巨幕',   en: 'Concave Carousel',    tilt: -3,  depthFade: 0.50 },
    { id: 'prism',             num: '09', cat: 'ring',  fx: 'prism',         name: '水晶棱柱',   en: 'Prism Carousel',      tilt: -6,  depthFade: 0.52 },
    { id: 'ferris-arc',        num: '10', cat: 'ring',  fx: '',              name: '天轮垂弧',   en: 'Ferris Wheel',        tilt: 0,   depthFade: 0.42 },
    { id: 'halo-tilt',         num: '11', cat: 'ring',  fx: 'constellation', name: '星环斜轨',   en: 'Tilted Halo',         tilt: -6,  depthFade: 0.48 },
    { id: 'kaleido-ring',      num: '12', cat: 'ring',  fx: 'prism',         name: '万花棱环',   en: 'Kaleido Ring',        tilt: -3,  depthFade: 0.48 },
    { id: 'radial-burst',      num: '13', cat: 'ring',  fx: 'circles',       name: '放射轮盘',   en: 'Radial Dial',         tilt: 0,   depthFade: 0.46 },

    /* --- 纵深丝带 · Rails & Perspective (14..26) --- */
    { id: 'album-rail',        num: '14', cat: 'depth', fx: 'vinyl',         name: '唱片导轨',   en: 'Album Rail',          tilt: -2,  depthFade: 0.44 },
    { id: 'bend-gallery',      num: '15', cat: 'depth', fx: '',              name: '折弯画廊',   en: 'Bend Gallery',        tilt: -2,  depthFade: 0.52 },
    { id: 'depth-ribbon',      num: '16', cat: 'depth', fx: '',              name: '景深丝带',   en: 'Depth Ribbon',        tilt: -2,  depthFade: 0.50 },
    { id: 'dolly',             num: '17', cat: 'depth', fx: '',              name: '推轨变焦',   en: 'Dolly Gallery',       tilt: 0,   depthFade: 0.56 },
    { id: 'helix',             num: '18', cat: 'depth', fx: '',              name: '螺旋星轨',   en: 'Helix Gallery',       tilt: -4,  depthFade: 0.52 },
    { id: 'infinite-spiral',   num: '19', cat: 'depth', fx: '',              name: '无尽螺旋',   en: 'Infinite Spiral',     tilt: -6,  depthFade: 0.54 },
    { id: 'passage',           num: '20', cat: 'depth', fx: '',              name: '光影隧道',   en: 'Passage Gallery',     tilt: 0,   depthFade: 0.58 },
    { id: 'scroll-portal',     num: '21', cat: 'depth', fx: 'iris',          name: '传送门廊',   en: 'Scroll Portal',       tilt: 0,   depthFade: 0.56 },
    { id: 'parallax',          num: '22', cat: 'depth', fx: '',              name: '视差滑轨',   en: 'Parallax Carousel',   tilt: -2,  depthFade: 0.46 },
    { id: 'elastic-reel',      num: '23', cat: 'depth', fx: '',              name: '弹性胶片',   en: 'Elastic Reel',        tilt: -2,  depthFade: 0.46 },
    { id: 'scroll-bend',       num: '24', cat: 'depth', fx: '',              name: '极速弯折',   en: 'Scroll Bend',         tilt: -2,  depthFade: 0.48 },
    { id: 'twisting-gallery',  num: '25', cat: 'depth', fx: '',              name: '扭转画廊',   en: 'Twisting Gallery',    tilt: -3,  depthFade: 0.52 },
    { id: 'infinite-gallery',  num: '26', cat: 'depth', fx: '',              name: '无垠矩阵',   en: 'Infinite Gallery',    tilt: -3,  depthFade: 0.56 },

    /* --- 叠牌翻转 · Stacks, Flips & Accordions (27..39) --- */
    { id: 'circle-stack',      num: '27', cat: 'stack', fx: '',              name: '扇形叠牌',   en: 'Circle Stack',        tilt: -3,  depthFade: 0.50 },
    { id: 'tumble',            num: '28', cat: 'stack', fx: '',              name: '翻滚轮播',   en: 'Tumble Carousel',     tilt: -3,  depthFade: 0.48 },
    { id: 'rotating-cards',    num: '29', cat: 'stack', fx: '',              name: '旋转卡牌',   en: 'Rotating Cards',      tilt: -4,  depthFade: 0.48 },
    { id: 'lenticular',        num: '30', cat: 'stack', fx: 'prism',         name: '光栅变幻',   en: 'Lenticular Carousel', tilt: -2,  depthFade: 0.44 },
    { id: 'skewed',            num: '31', cat: 'stack', fx: '',              name: '斜切动感',   en: 'Skewed Carousel',     tilt: -2,  depthFade: 0.48 },
    { id: 'accordion',         num: '32', cat: 'stack', fx: '',              name: '手风琴幕',   en: 'Accordion Gallery',   tilt: 0,   depthFade: 0.46 },
    { id: 'coverflow',         num: '33', cat: 'stack', fx: 'mirror',        name: '经典封面流', en: 'Coverflow Stage',     tilt: -4,  depthFade: 0.52 },
    { id: 'card-swap',         num: '34', cat: 'stack', fx: '',              name: '抽牌层叠',   en: 'Card Swap Stack',     tilt: -2,  depthFade: 0.54 },
    { id: 'cascade-deck',      num: '35', cat: 'stack', fx: '',              name: '瀑布阶梯',   en: 'Cascade Deck',        tilt: -3,  depthFade: 0.48 },
    { id: 'book-flip',         num: '36', cat: 'stack', fx: '',              name: '书页翻折',   en: 'Book Flip',           tilt: -2,  depthFade: 0.48 },
    { id: 'cube-roller',       num: '37', cat: 'stack', fx: 'prism',         name: '立方滚筒',   en: 'Cube Roller',         tilt: -5,  depthFade: 0.52 },
    { id: 'fan-spread',        num: '38', cat: 'stack', fx: '',              name: '折扇舒展',   en: 'Fan Spread',          tilt: -2,  depthFade: 0.44 },
    { id: 'z-staircase',       num: '39', cat: 'stack', fx: '',              name: '回廊步梯',   en: 'Stepped Z-Rail',      tilt: -4,  depthFade: 0.50 },

    /* --- 矩阵特效 · Grids, Sheets & FX (40..52) --- */
    { id: 'reel-gallery',      num: '40', cat: 'grid',  fx: 'film',          name: '电影胶片',   en: 'Reel Gallery',        tilt: -2,  depthFade: 0.42 },
    { id: 'contact-sheet',     num: '41', cat: 'grid',  fx: 'film',          name: '暗房印样',   en: 'Contact Sheet',       tilt: 0,   depthFade: 0.40 },
    { id: 'constellation',     num: '42', cat: 'grid',  fx: 'constellation', name: '星座图谱',   en: 'Constellation',       tilt: -2,  depthFade: 0.46 },
    { id: 'draggable-grid',    num: '43', cat: 'grid',  fx: '',              name: '自由网格',   en: 'Draggable Grid',      tilt: -1,  depthFade: 0.40 },
    { id: 'expanding-grid',    num: '44', cat: 'grid',  fx: '',              name: '焦点膨胀',   en: 'Expanding Grid',      tilt: 0,   depthFade: 0.44 },
    { id: 'tilted-tiles',      num: '45', cat: 'grid',  fx: '',              name: '倾斜砖墙',   en: 'Tilted Tiles',        tilt: -4,  depthFade: 0.42 },
    { id: 'iris-gallery',      num: '46', cat: 'grid',  fx: 'iris',          name: '虹膜聚焦',   en: 'Iris Gallery',        tilt: 0,   depthFade: 0.62 },
    { id: 'gradient-carousel', num: '47', cat: 'grid',  fx: 'gradient',      name: '霓虹流光',   en: 'Gradient Carousel',   tilt: -3,  depthFade: 0.46 },
    { id: 'vinyl-crate',       num: '48', cat: 'grid',  fx: 'vinyl',         name: '黑胶唱片箱', en: 'Vinyl Crate',         tilt: -9,  depthFade: 0.48 },
    { id: 'mirror-floor',      num: '49', cat: 'grid',  fx: 'mirror',        name: '镜面舞台',   en: 'Mirror Stage',        tilt: -3,  depthFade: 0.48 },
    { id: 'diagonal-wave',     num: '50', cat: 'grid',  fx: '',              name: '对角潮汐',   en: 'Diagonal Wave',       tilt: -2,  depthFade: 0.46 },
    { id: 'floating-scatter',  num: '51', cat: 'grid',  fx: '',              name: '失重散落',   en: 'Floating Scatter',    tilt: -1,  depthFade: 0.44 },
    { id: 'spotlight-stage',   num: '52', cat: 'grid',  fx: 'spotlight',     name: '聚光独奏',   en: 'Spotlight Stage',     tilt: -2,  depthFade: 0.78 },
  ];
  const LEGACY_PRESET_ALIAS = { classic: 'circular-carousel' };
  function loadPresetId() {
    try {
      const raw = localStorage.getItem(PRESET_KEY);
      const v = LEGACY_PRESET_ALIAS[raw] || raw;
      if (v && PRESETS.some((p) => p.id === v)) return v;
    } catch { /* ignore */ }
    return 'circular-carousel';
  }
  function savePresetId(id) {
    try { localStorage.setItem(PRESET_KEY, id); } catch { /* ignore */ }
  }
  function getPresetMeta(id) {
    const key = LEGACY_PRESET_ALIAS[id] || id;
    return PRESETS.find((p) => p.id === key) || PRESETS[0];
  }
  function hasCarouselPresets() { return true; }
  let currentPreset = loadPresetId();

  let active = null;               // 当前展开的环（null = 没展开，零 rAF）
  let press = null;                // 当前这一次按下/拖动
  let marq = null;
  let immStrip = null;
  let reduceMotion = false;
  let cssDone = false;
  let blockMarqLeave = false;      // 展开期间挡住 app.js 的 pointerleave，保持暂停
  let docSuppressClick = false;
  let docSuppressTimer = 0;
  let marqObserver = null;         // 模块级持有，避免被回收后不再观察
  let immObserver = null;
  let immSeekRaf = 0;
  let lastFrontKey = null;         // 上次收起时正前方的卡片 key（i/coll/malb）；重开时用它做 anchor
  const lastPointer = { x: 0, y: 0, type: 'mouse', has: false };

  /* ---------------- 样式注入 / 减少动态 ---------------- */
  function ensureCss() {
    if (cssDone) return;
    cssDone = true;
    if (document.querySelector('link[data-hcc-css]')) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = CSS_HREF;
    link.setAttribute('data-hcc-css', '');
    document.head.appendChild(link);
  }

  const mq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  const readReduce = () => { reduceMotion = !!(mq && mq.matches); };
  readReduce();
  if (mq) {
    if (mq.addEventListener) mq.addEventListener('change', readReduce);
    else if (mq.addListener) mq.addListener(readReduce);
  }

  function getMarq() {
    if (!marq || !marq.isConnected) marq = document.querySelector(MARQ_SEL);
    return marq;
  }

  function getImm() {
    if (!immStrip || !immStrip.isConnected) immStrip = document.querySelector(IMM_SEL);
    return immStrip;
  }

  function cancelImmSeek() {
    if (immSeekRaf) {
      cancelAnimationFrame(immSeekRaf);
      immSeekRaf = 0;
    }
  }

  function seekImmStrip(root, key, seekX, dur) {
    cancelImmSeek();
    if (!root || key == null) return;
    const orig = findOriginal(key, true);
    if (!orig) return;
    const maxScroll = Math.max(0, root.scrollWidth - root.clientWidth);
    if (maxScroll <= 0) return;
    const box = root.getBoundingClientRect();
    const r = orig.getBoundingClientRect();
    const wantX = seekX != null ? seekX : (box.left + box.width / 2);
    const startLeft = root.scrollLeft;
    const targetLeft = clamp(startLeft + (r.left + r.width / 2 - wantX), 0, maxScroll);
    if (Math.abs(targetLeft - startLeft) < 1) return;
    if (reduceMotion || dur <= 1) {
      root.scrollLeft = targetLeft;
      return;
    }
    const t0 = now();
    const step = (t) => {
      if (!root.isConnected) { immSeekRaf = 0; return; }
      const p = clamp((t - t0) / dur, 0, 1);
      const ease = 1 - Math.pow(1 - p, 3);
      root.scrollLeft = startLeft + (targetLeft - startLeft) * ease;
      if (p < 1) immSeekRaf = requestAnimationFrame(step);
      else immSeekRaf = 0;
    };
    immSeekRaf = requestAnimationFrame(step);
  }

  function trackPointer(e) {
    lastPointer.x = e.clientX;
    lastPointer.y = e.clientY;
    lastPointer.type = e.pointerType || 'mouse';
    lastPointer.has = true;
  }

  /* ---------------- 跑马带的暂停 / 恢复（不碰 app.js，只派发它自己监听的指针事件） ---------------- */
  function pauseMarquee(root) {
    if (!root) return;
    blockMarqLeave = true;
    try { root.dispatchEvent(new Event('pointerenter')); } catch { /* 老浏览器忽略 */ }
  }

  function resumeMarquee(root) {
    blockMarqLeave = false;
    if (!root) return;
    try { root.dispatchEvent(new Event('pointerleave')); } catch { /* 老浏览器忽略 */ }
  }

  /* 卡片 key：
     - 大厅跑马带：i:<idx> / coll:<idx> / malb:<idx>
     - 沉浸胶囊抽屉：imm-t:<idx> / imm-p:<idx> */
  function cardKey(el) {
    if (!el || !el.dataset) return null;
    const ds = el.dataset;
    if (ds.i != null) return `i:${ds.i}`;
    if (ds.coll != null) return `coll:${ds.coll}`;
    if (ds.malb != null) return `malb:${ds.malb}`;
    if (ds.immTrack != null) return `imm-t:${ds.immTrack}`;
    if (ds.immPl != null) return `imm-p:${ds.immPl}`;
    return null;
  }

  /* ---------------- 取卡片：按卡片 key 去重（DOM 里有无缝循环复制的那一份） ---------------- */
  function uniqueCards(root, kind, isImm) {
    const seen = new Set();
    const out = [];
    const sel = isImm ? '.imm-card' : '.marq__card';
    root.querySelectorAll(sel).forEach((el) => {
      const key = cardKey(el);
      if (!key) return;
      if (kind && key.slice(0, key.indexOf(':')) !== kind) return;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(el);
    });
    /* 冒号后的数字就是全量数组下标，按它升序。 */
    out.sort((a, b) => Number(cardKey(a).split(':')[1]) - Number(cardKey(b).split(':')[1]));
    return out;
  }

  /* 不再按视口裁卡：跑马带里当前已经渲染出来的、同一 kind（i/coll/malb）的
     唯一卡按顺序取用。一圈槽位数 n 由环容量决定（≤ unique.length）；
     超出的卡通过「槽位虚拟化」在转到背面时轮换进来。
     （旧的窄屏 MIN_SLOT_ARC=280 已删：当时半径只由视口决定、需要靠放大弧长
       保住间距；现在半径会随容量反解，弧长恒为 pitch 就够，156px 卡仍留 14% 余量。） */

  /* 克隆会把原卡 <img loading="lazy"> 原样带过来。覆盖层里的卡会被 3D 变换到
     环的侧面/背面，浏览器可能一直判定它“不在视口”，转到正面就是空白。
     克隆体是独立节点，这里改 eager 不会影响跑马带上的原卡。 */
  function prepareCloneImages(card) {
    const arts = card.querySelectorAll('.marq__art, .imm-card__art');
    arts.forEach((art) => {
      if (!art.querySelector('img')) art.classList.add('hcc__art--empty');
    });
    card.querySelectorAll('img').forEach((img) => {
      /* 去掉 lazy：默认就是 eager，decode() 会立刻开始解码/取图 */
      img.removeAttribute('loading');
      try { img.loading = 'eager'; } catch { /* 旧浏览器忽略 */ }
      img.setAttribute('decoding', 'async');

      const art = img.closest('.marq__art, .imm-card__art');
      const setState = (ok) => {
        if (art) art.classList.toggle('hcc__art--empty', !ok);
        img.classList.toggle('hcc__img--fail', !ok);
      };
      img.addEventListener('load', () => setState(true));
      img.addEventListener('error', () => setState(false));
      if (img.complete) {
        if (img.naturalWidth > 0) setState(true);
        else if (img.src) setState(false);
      }
      if (typeof img.decode === 'function') {
        img.decode().then(() => setState(true), () => setState(false));
      }
    });
  }

  function findOriginal(key, isImm) {
    const root = isImm ? getImm() : getMarq();
    if (!root || key == null) return null;
    const str = String(key);
    const cut = str.indexOf(':');
    const kind = cut >= 0 ? str.slice(0, cut) : 'i';
    const val = cut >= 0 ? str.slice(cut + 1) : str;
    const attr = kind === 'i' ? 'data-i'
      : kind === 'coll' ? 'data-coll'
      : kind === 'malb' ? 'data-malb'
      : kind === 'imm-t' ? 'data-imm-track'
      : kind === 'imm-p' ? 'data-imm-pl'
      : null;
    if (!attr) return null;
    const all = root.querySelectorAll(`${isImm ? '.imm-card' : '.marq__card'}[${attr}="${val}"]`);
    if (!all.length) return null;
    /* 优先拿跑马带可视区里的那一张：原组件的封面飞入动画要用它的位置 */
    const box = root.getBoundingClientRect();
    for (const el of all) {
      const r = el.getBoundingClientRect();
      if (r.right > box.left && r.left < box.right) return el;
    }
    return all[0];
  }

  function ringCard(cards, i) {
    return cards.get ? cards.get(i) : cards[i];
  }
  /* ---------------- 展开大环 ---------------- */
  function openRing(pressedCard) {
    const immRoot = pressedCard && pressedCard.closest ? pressedCard.closest(IMM_SEL) : null;
    const isImm = !!immRoot;
    const root = isImm ? getImm() : getMarq();
    if (!root) return false;
    /* 只把和按下卡同类的卡放进环（i / coll / malb / imm-t / imm-p）。 */
    const pressedKey = cardKey(pressedCard);
    const kind = pressedKey ? pressedKey.slice(0, pressedKey.indexOf(':')) : null;
    const virtual = isImm ? (kind==='imm-t' && window.__liziImmTracks?.()) : (kind==='i' && window.__liziRingTracks?.());
    const unique = virtual || uniqueCards(root, kind, isImm);
    if (!unique.length) return false;

    /* 上次收起的对齐缓动可能还在跑（尤其 Esc/点空白 220ms 先收完）：
       展开环就立刻取消，别让底下的跑马带还在自己滑。 */
    if (isImm) {
      cancelImmSeek();
    } else if (typeof window.__liziMarqueeSeekCancel === 'function') {
      window.__liziMarqueeSeekCancel();
    }

    /* 大厅跑马带优先从「上次收起时正前方」那张开始排；沉浸胶囊跑马带从
       当前手指拖住的那张卡直接展开。slot[0] 始终是 anchor，angle 0 在正前方。 */
    const indexFor = key => {
      if(!virtual)return unique.findIndex(el=>cardKey(el)===key);
      const i=Number(String(key).split(':')[1]);
      return /^(?:i|imm-t):\d+$/.test(key)&&i>=0&&i<unique.length?i:-1;
    };
    let start=(!isImm&&lastFrontKey!=null)?indexFor(lastFrontKey):-1;
    if(start<0)start=indexFor(pressedKey);
    if (start < 0) start = 0;

    const vw = Math.max(1, window.innerWidth);
    const vh = Math.max(1, window.innerHeight);

    /* 卡片尺寸固定：宽屏 236、窄屏 156，不随屏幕宽度或圈上张数变化。
       间距 pitch = 卡宽 × 1.14（1460 宽下约 269px，窄屏 156 → 178px）。 */
    /* 手机竖屏（≤560）要一屏正好三张完整卡：视口 390 时 RView=0.82vw≈320，
       侧卡偏移 R·sin(step)。取卡宽 110 → pitch 125.4 → step≈22.6°，
       三张卡分别落在 17.5–127.5 / 140–250 / 262.5–372.5，都在屏内。 */
    const shortPhone = document.body.classList.contains('phone-single') && vw>vh && vh<=600;
    const CARD_W = shortPhone ? clamp(Math.floor((vh-142)*.69),86,184) : vw >= 760 ? 236 : (vw <= 560 ? 110 : 156);
    const edgePad = 18;
    const pitch = CARD_W * 1.14;

    /* 视口给的「满圈半径」：宽屏按两侧卡不越视口边缘反解
       （world≈±90° 投影到屏幕中心约 0.762R，P≈3.2R），窄屏沿用 0.82vw。 */
    const RView = vw >= 760
      ? (vw / 2 - edgePad - CARD_W / 2) / 0.762
      : vw * 0.82;

    /* 环容量：满圈半径能排下几张卡；下限 7、上限 64（DOM 槽位数封顶）。
       只要有 ≥2 张卡，就用满整圈 cap 个槽位循环平铺（不再截成半弧留大片空洞），
       拖拽向左右任意旋转都能无缝 360° 无限循环。 */
    const cap = clamp(Math.round((2 * Math.PI * RView) / pitch), 7, 64);
    const n = unique.length >= 2 ? cap : 1;

    /* 半径：不管卡多卡少都用视口反解的 RView，保证卡片尺寸与曲率一致。
       下限 CARD_W*0.8 兜住极窄视口 / 单卡时 3D 里互相穿插。 */
    const R = Math.max(RView, CARD_W * 0.8);

    /* 步长：严格等分 360°（n * step === 360），首尾无缝闭合；
       因 cap 由 2πRView/pitch 反推，相邻弦长天然贴近 pitch。 */
    const step = 360 / n;
    /* 透视 ≈ 3.2R：前方 scale=1，侧方 P/(P+R)≈0.76，后方≈0.61。 */
    const P = clamp(R * 3.2, 1500, 3600);
    /* 卡片宽度固定，不再按弧长比例算；cardH 仍是封面 + 歌名两行 + 间距。 */
    const cardW = CARD_W;
    const cardH = cardW + 40;         // 封面(宽) + 歌名两行 + 间距
    /* 每像素多少度：2πR 对应 360°；再乘 DRAG_GAIN 提灵敏度（见文件顶部）。 */
    const perPixel = (180 / (Math.PI * R)) * DRAG_GAIN;

    /* 环心放在跑马带中心；需要较大上下空间的立体预设会在打开后平滑向视口中部借位，
       并给顶部预设切换条和底部操作区留足边距。 */
    const rect = root.getBoundingClientRect();
    const topbar = document.getElementById('topbar');
    const topEdge = topbar ? Math.max(0, topbar.getBoundingClientRect().bottom) : 0;
    const cx = shortPhone ? vw/2 : clamp(rect.left + rect.width / 2, 0, vw);
    const dev = hasCarouselPresets();
    const activePresetId = dev ? currentPreset : 'circular-carousel';
    const baseCy = shortPhone ? (vh+44)/2 : rect.top + rect.height / 2;
    const cy = computeCy(activePresetId, baseCy, vw, vh, R, cardH, topEdge);

    const presetMeta = getPresetMeta(activePresetId);
    const barHtml = '<div class="hcc__bar hcc-end"><button type="button" class="hcc__act hcc__act--x" data-hcc-act="close" aria-label="收起">×</button></div>';

    const overlay = document.createElement('div');
    overlay.className = 'hcc';
    overlay.dataset.preset = presetMeta.id;
    if (dev && presetMeta.fx) overlay.dataset.fx = presetMeta.fx;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', isImm ? '沉浸选歌 · 环形浏览' : '每日推荐 · 环形浏览');
    overlay.tabIndex = -1;
    overlay.style.color = isImm ? '#ffffff' : getComputedStyle(root).color; // 沿用宿主墨色
    overlay.style.setProperty('--hcc-cx', cx + 'px');
    overlay.style.setProperty('--hcc-cy', cy + 'px');
    overlay.style.setProperty('--hcc-persp', P + 'px');
    overlay.style.setProperty('--hcc-card-w', cardW + 'px');
    overlay.style.setProperty('--hcc-card-h', cardH + 'px');
    overlay.innerHTML =
      (dev ? '<div class="hcc__fx" aria-hidden="true"></div>' : '') +
      barHtml +
      '<div class="hcc__view"><div class="hcc__camera"><div class="hcc__ring"></div></div></div>' +
      `<p class="hcc__hint">拖动旋转 · 点击播放</p>`;

    const view = overlay.querySelector('.hcc__view');
    const camera = overlay.querySelector('.hcc__camera');
    const ring = overlay.querySelector('.hcc__ring');
    const barEl = overlay.querySelector('.hcc__bar');
    const drawerEl = overlay.querySelector('.hcc__drawer');

    /* 每个槽位先克隆一张卡；封面仍是原卡片里的真实 <img>（同 src 走缓存）。
       克隆后把 lazy 去掉并接管加载失败，环里不会出现空白卡面。
       初始内容以 anchor（start）为「正前方」向两侧铺开：
       slot k = unique[start + signedSlotOffset(k, 0, n)]，这样一打开时
       左右两张就是 anchor 的前一首/后一首，而不是绕到歌单末尾。 */
    const slots = [];
    for (let k = 0; k < n; k++) {
      const idx = modIndex(start + signedSlotOffset(k, 0, n), unique.length);
      const orig = ringCard(unique,idx);
      const slot = document.createElement('div');
      slot.className = 'hcc__slot';
      const vinyl = document.createElement('span');
      vinyl.className = 'hcc__vinyl';
      vinyl.setAttribute('aria-hidden', 'true');
      vinyl.innerHTML = '<span class="hcc__vinyl-disc"></span>';
      const card = orig.cloneNode(true);
      const key = cardKey(orig);
      card.classList.add('hcc__card');
      card.dataset.key = key;
      prepareCloneImages(card);
      const shade = document.createElement('i');
      shade.className = 'hcc__shade';
      shade.setAttribute('aria-hidden', 'true');
      slot.appendChild(vinyl);
      slot.appendChild(card);
      slot.appendChild(shade);
      ring.appendChild(slot);
      slots.push({ el: slot, vinyl, card, shade, base: k * step, idx, key, pose: null, fromPose: null, isFront: false });
    }

    document.body.appendChild(overlay);

    active = {
      overlay, view, camera, ring, barEl, drawerEl, slots,
      n, R, P, step, cardW, cardH, perPixel, vw, vh,
      baseCy, topEdge, cy, fromCy: cy, targetCy: cy,
      preset: presetMeta.id,
      tilt: presetMeta.tilt,
      fromTilt: presetMeta.tilt,
      targetTilt: presetMeta.tilt,
      depthFade: presetMeta.depthFade,
      morphAt: 0,
      morphMs: 300,
      px: 0, py: 0,
      spinVel: 0,
      lastDragAngle: 0,
      drawerOpen: false,
      pinned: false,
      barHover: false,
      isMarquee: !isImm,
      isImm,
      autoClose: true,
      kind: kind || 'i',           // 后台补卡时按同一类（i/coll/malb）合并
      startIdx: start,             // 固定锚点：angle=0 对应的 unique 下标，快拖绝不丢索引
      lastSyncStep: 0,             // 上次虚拟化同步的逻辑格数
      unique, len: unique.length,   // 虚拟化换卡时从这份原始卡里原地复用更新
      makeCard: (idx) => {
        const orig = active && ringCard(active.unique,idx);
        if (!orig) return null;
        const card = orig.cloneNode(true);
        card.classList.add('hcc__card');
        card.dataset.key = cardKey(orig);
        prepareCloneImages(card);
        return card;
      },
      angle: 0, pitch: 0,       // angle 是 render 每帧读的唯一旋转量
      velocity: 0, target: null, // 松手后的惯性 / 吸附目标（目标由 s.angle 算出）
      pendingClose: false,       // 等待惯性/弹簧停稳后再启动自动收环计时
      /* 俯仰角度按半径缩：R 越大，同样的角度在屏幕上位移越大。
         1500/R 让前排卡的上下浮动恒定在 ~26px 左右（随半径变化不再变夸张），
         只留「微微浮动」的手感；快速斜拖也不会把整排卡甩到屏幕下面。 */
      pitchLimit: clamp(1500 / R, 0.9, 2.6),
      introAt: now() - ENTER_MS,
      dragging: false,
      wheelTimer: 0,
      closeTimer: 0,
      closing: false,
      closeAt: 0,
      closeMs: 0,
      after: null,
      selectedKey: null,
      seekKey: null,            // 收起动画启动时就定下的对齐卡（finishClose 只做持久化）
      stale: false,             // 跑马带重绘导致卡片集不可信
      raf: 0,
      last: 0,
      suppressClick: false,
      prevFocus: document.activeElement,
    };

    root.classList.add('is-hcc-faded');
    if (!isImm) {
      pauseMarquee(root);
      if (typeof window.__liziHallDragGuard === 'function') window.__liziHallDragGuard(true);
    }
    ensureCss();

    const attachUiHover = (el) => {
      if (!el) return;
      el.addEventListener('pointerenter', () => {
        if (!active || active.overlay !== overlay) return;
        active.barHover = true;
        clearCloseTimer();
      });
      el.addEventListener('pointerleave', () => {
        if (!active || active.overlay !== overlay) return;
        const stillIn = !!((barEl && barEl.matches(':hover')) || (drawerEl && !drawerEl.hidden && drawerEl.matches(':hover')));
        active.barHover = stillIn;
        if (!stillIn && !active.pinned && !active.dragging && !active.closing) scheduleClose(HOLD_MS);
      });
    };
    attachUiHover(barEl);
    attachUiHover(drawerEl);

    if (barEl) {
      barEl.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!active || active.overlay !== overlay || active.closing) return;
        const aBtn = e.target && e.target.closest ? e.target.closest('[data-hcc-act]') : null;
        if (!aBtn) return;
        const act = aBtn.getAttribute('data-hcc-act');
        if (act === 'close') closeRing(true);
        else if (act === 'pin') setPinned(!active.pinned);
        else if (act === 'prev') stepPreset(-1);
        else if (act === 'next') stepPreset(1);
        else if (act === 'drawer') setDrawerOpen(!active.drawerOpen);
      });
    }
    if (drawerEl) {
      drawerEl.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!active || active.overlay !== overlay || active.closing) return;
        const cBtn = e.target && e.target.closest ? e.target.closest('[data-hcc-cat]') : null;
        if (cBtn) {
          const cat = cBtn.getAttribute('data-hcc-cat');
          drawerEl.querySelectorAll('[data-hcc-cat]').forEach((b) => {
            b.classList.toggle('is-on', b === cBtn);
          });
          drawerEl.querySelectorAll('.hcc__item').forEach((it) => {
            it.hidden = (cat !== 'all' && it.dataset.cat !== cat);
          });
          return;
        }
        const pBtn = e.target && e.target.closest ? e.target.closest('[data-preset]') : null;
        if (pBtn) {
          setPreset(pBtn.getAttribute('data-preset'), true);
          setDrawerOpen(false);
        }
      });
    }

    overlay.addEventListener('pointerdown', onOverlayDown);
    overlay.addEventListener('pointermove', onOverlayMove, { passive: true });
    overlay.addEventListener('click', onOverlayClick);
    overlay.addEventListener('wheel', onWheel, { passive: false });

    requestAnimationFrame(() => {
      if (active && active.overlay === overlay) overlay.classList.add('is-open');
    });
    try { overlay.focus({ preventScroll: true }); } catch { /* 忽略 */ }

    wake();
    /* 环开着时继续在后台补卡（指针已在按下时开始泵，这里只是兜底续上）。 */
    return true;
  }

  /* 当前/指定角度下，world 最接近 0 的真实槽位。 */
  function frontSlot(s, angle) {
    let best = null;
    let bestAbs = Infinity;
    for (let i = 0; i < s.slots.length; i++) {
      const slot = s.slots[i];
      const w = Math.abs(wrap(slot.base + angle));
      if (w < bestAbs) {
        bestAbs = w;
        best = slot;
      }
    }
    return best;
  }

  /* 让「离 angle 最近的那张卡」精确落在 world=0 的 ring 角度。
     取 -base 的等价角里离 angle 最近的一个，不会为了同一张卡绕整圈。 */
  function cardCenterNear(s, angle) {
    const slot = frontSlot(s, angle);
    if (!slot) return angle;
    let target = -slot.base;
    target += 360 * Math.round((angle - target) / 360);
    return target;
  }

  function frontKey(s) {
    if (s.len > 1 && s.step > 0) {
      const logicalStep = Math.round(-s.angle / s.step);
      const trackIdx = modIndex(s.startIdx + logicalStep, s.len);
      const orig = s.unique && ringCard(s.unique,trackIdx);
      const k = orig ? cardKey(orig) : null;
      if (k) return k;
    }
    const slot = frontSlot(s, s.angle);
    return slot ? slot.key : null;
  }

  /* 槽位相对「正前方槽位」的有符号偏移（单位 = 槽）。n=7 时依次是
     0, 1, 2, 3, -3, -2, -1：以正前方为 0 向两侧展开，±n/2 附近就是
     虚拟化窗口的接缝，固定落在环背面。 */
  function signedSlotOffset(k, f, n) {
    let off = k - f;
    off = ((off % n) + n) % n;
    if (off > n / 2) off -= n;
    return off;
  }

  /* 原地复用槽位 DOM 换卡：只改 key、封面 src、歌名/副标题文本，彻底避免拖拽期间
     反复 cloneNode + replaceChild 造成的重排卡顿；仅当原卡与目标卡结构不一致时兜底克隆。 */
  function patchSlotCard(s, slot, idx) {
    const orig = s.unique && ringCard(s.unique,idx);
    if (!orig) return false;
    const key = cardKey(orig);
    const curCard = slot.card;
    const origImg = orig.querySelector('img');
    const curImg = curCard ? curCard.querySelector('img') : null;
    if (!curCard || (!!origImg !== !!curImg)) {
      return replaceSlotCard(s, slot, idx);
    }
    curCard.dataset.key = key;
    if(orig.dataset.i!=null)curCard.dataset.i=orig.dataset.i;
    if(orig.dataset.immTrack!=null)curCard.dataset.immTrack=orig.dataset.immTrack;
    if(orig.dataset.immPl!=null)curCard.dataset.immPl=orig.dataset.immPl;
    if(s.isImm){
      for(const selector of ['.imm-card__name','.imm-card__sub']){
        const from=orig.querySelector(selector),to=curCard.querySelector(selector);
        if(from&&to)to.textContent=from.textContent;
      }
      curCard.classList.toggle('is-playing',orig.classList.contains('is-playing'));
      curCard.querySelector('.imm-card__badge')?.remove();
      const badge=orig.querySelector('.imm-card__badge');
      if(badge)curCard.querySelector('.imm-card__art')?.append(badge.cloneNode(true));
    }
    if (orig.hasAttribute('aria-label')) curCard.setAttribute('aria-label', orig.getAttribute('aria-label'));
    if (orig.hasAttribute('title')) curCard.setAttribute('title', orig.getAttribute('title'));
    else curCard.removeAttribute('title');

    if (origImg && curImg) {
      const src = origImg.getAttribute('src') || '';
      const srcset = origImg.getAttribute('srcset') || '';
      const sizes = origImg.getAttribute('sizes') || '';
      const curSrc = curImg.getAttribute('src') || '';
      const curSrcset = curImg.getAttribute('srcset') || '';
      if (curSrc !== src || curSrcset !== srcset) {
        curImg.classList.remove('hcc__img--fail');
        const art = curImg.closest('.marq__art, .imm-card__art');
        if (art) art.classList.remove('hcc__art--empty');
        /* 必须同步更新 srcset：Chromium 优先读 srcset，只改 src 会导致永远只显示前 ~20 张旧封面 */
        if (srcset) curImg.setAttribute('srcset', srcset);
        else curImg.removeAttribute('srcset');
        if (sizes) curImg.setAttribute('sizes', sizes);
        else curImg.removeAttribute('sizes');
        curImg.setAttribute('src', src);
      }
      const alt = origImg.getAttribute('alt') || '';
      if (curImg.getAttribute('alt') !== alt) curImg.setAttribute('alt', alt);
    }

    const origTag = orig.querySelector('.marq__tag');
    const curTag = curCard.querySelector('.marq__tag');
    if (origTag && curTag && curTag.textContent !== origTag.textContent) {
      curTag.textContent = origTag.textContent;
    }

    const origB = orig.querySelector('b');
    const curB = curCard.querySelector('b');
    if (origB && curB && curB.textContent !== origB.textContent) {
      curB.textContent = origB.textContent;
    }
    const origEm = orig.querySelector('em');
    const curEm = curCard.querySelector('em');
    if (origEm && curEm && curEm.textContent !== origEm.textContent) {
      curEm.textContent = origEm.textContent;
    }

    slot.idx = idx;
    slot.key = key;
    return true;
  }

  function replaceSlotCard(s, slot, idx) {
    const card = typeof s.makeCard === 'function' ? s.makeCard(idx) : null;
    if (!card) return false;
    slot.el.replaceChild(card, slot.card);   // shade 是兄弟节点，保持不动
    slot.card = card;
    slot.idx = idx;
    slot.key = card.dataset.key || String(idx);
    return true;
  }

  /* 连续逻辑下标虚拟化：
     以 startIdx + round(-angle / step) 作为唯一正前方索引真相，不再从可能陈旧的
     front.idx 倒推，彻底杜绝快速拖动 1→20 首时跳回第 1 首的错位 Bug。 */
  function syncSlotContent(s, force) {
    if (s.len <= 1 || s.n <= 1 || !s.step) return;
    const logicalStep = Math.round(-s.angle / s.step);
    if (!force && logicalStep === s.lastSyncStep) return;
    s.lastSyncStep = logicalStep;
    const f = modIndex(logicalStep, s.n);
    const baseIdx = modIndex(s.startIdx + logicalStep, s.len);
    for (let k = 0; k < s.slots.length; k++) {
      const slot = s.slots[k];
      const want = modIndex(baseIdx + signedSlotOffset(k, f, s.n), s.len);
      if (want === slot.idx) continue;
      patchSlotCard(s, slot, want);
    }
  }

  /* 收起前取「world=0 那张卡」的屏幕中心 x，作为跑马带对齐目标。
     拿不到就返回 null，由 app.js 的入口退回跑马带视口中心。 */
  function frontScreenX(s) {
    const slot = frontSlot(s, s.angle);
    if (!slot || !slot.card) return null;
    const r = slot.card.getBoundingClientRect();
    if (!r || !r.width) return null;
    return r.left + r.width / 2;
  }

  /* ---------------- 多样式几何引擎（Images & Galleries 52 套全量） ---------------- */
  const MID_CENTER_PRESETS = new Set([
    'helix', 'infinite-spiral', 'circle-gallery', 'ferris-arc', 'orbit-reel',
    'depth-ribbon', 'radial-burst', 'twisting-gallery', 'contact-sheet',
    'draggable-grid', 'expanding-grid', 'tilted-tiles', 'constellation',
    'cascade-deck', 'diagonal-wave', 'floating-scatter', 'infinite-gallery',
    'inverted-dome', 'halo-tilt', 'circles', 'liquid-circles',
  ]);

  function computeCy(presetId, baseCy, vw, vh, R, cardH, topEdge) {
    if(document.body.classList.contains('phone-single') && vw>vh && vh<=600)
      return (vh+Math.max(46,topEdge))/2 - Math.min(22,R*.055);
    const tiltDrop = R * Math.sin(5 * TO_RAD);
    let cy = Math.max(baseCy, topEdge + cardH * 0.66 + 22);
    cy = Math.min(cy, vh - cardH * 0.5 - 32 - tiltDrop);
    const barBottom = Math.max(topEdge, vw <= 720 ? 58 : 66);
    if (MID_CENTER_PRESETS.has(presetId)) {
      cy = clamp(vh * 0.50, barBottom + cardH * 0.72, vh - cardH * 0.64 - 34);
    } else {
      cy = Math.max(cy, barBottom + cardH * 0.56);
    }
    if (cy < topEdge + cardH * 0.5) cy = topEdge + cardH * 0.5;
    return cy;
  }

  function setDrawerOpen(on) {
    const s = active;
    if (!s || s.closing || !s.drawerEl) return;
    s.drawerOpen = !!on;
    s.drawerEl.hidden = !s.drawerOpen;
    const curBtn = s.barEl && s.barEl.querySelector('[data-hcc-act="drawer"]');
    if (curBtn) {
      curBtn.classList.toggle('is-open', s.drawerOpen);
      curBtn.setAttribute('aria-expanded', String(s.drawerOpen));
    }
    if (s.drawerOpen) {
      setPinned(true);
      const actItem = s.drawerEl.querySelector('.hcc__item.is-on');
      if (actItem && typeof actItem.scrollIntoView === 'function') {
        try { actItem.scrollIntoView({ block: 'nearest' }); } catch { /* ignore */ }
      }
    }
  }

  function stepPreset(delta) {
    const cur = getPresetMeta(currentPreset);
    const i = PRESETS.indexOf(cur);
    const next = PRESETS[(i + delta + PRESETS.length) % PRESETS.length];
    if (next) setPreset(next.id, true);
  }

  function setPinned(on) {
    const s = active;
    if (!s || s.closing) return;
    s.pinned = !!on;
    const btn = s.barEl && s.barEl.querySelector('[data-hcc-act="pin"]');
    if (btn) {
      btn.classList.toggle('is-on', s.pinned);
      btn.setAttribute('aria-pressed', String(s.pinned));
    }
    if (s.pinned) clearCloseTimer();
    else if (!s.dragging && !s.barHover) scheduleClose(HOLD_MS);
  }

  function setPreset(nextId, fromUser) {
    if (!hasCarouselPresets()) return;
    const meta = getPresetMeta(nextId);
    currentPreset = meta.id;
    savePresetId(meta.id);
    const s = active;
    if (!s || s.closing) return;
    if (fromUser) setPinned(true); // 切换样式对比时自动锁定常驻，方便拖看效果
    if (s.preset === meta.id) return;

    s.overlay.dataset.preset = meta.id;
    if (meta.fx) s.overlay.dataset.fx = meta.fx;
    else s.overlay.removeAttribute('data-fx');

    if (s.barEl) {
      const idxEl = s.barEl.querySelector('#hcc-cur-idx');
      const zhEl = s.barEl.querySelector('#hcc-cur-name');
      const enEl = s.barEl.querySelector('#hcc-cur-en');
      if (idxEl) idxEl.textContent = `${meta.num}/52`;
      if (zhEl) zhEl.textContent = meta.name;
      if (enEl) enEl.textContent = meta.en;
    }
    if (s.drawerEl) {
      s.drawerEl.querySelectorAll('.hcc__item').forEach((b) => {
        const on = b.getAttribute('data-preset') === meta.id;
        b.classList.toggle('is-on', on);
        b.setAttribute('aria-pressed', String(on));
      });
    }

    for (let i = 0; i < s.slots.length; i++) {
      const slot = s.slots[i];
      slot.fromPose = slot.pose ? { ...slot.pose } : null;
    }
    s.fromCy = s.cy;
    s.targetCy = computeCy(meta.id, s.baseCy, s.vw, s.vh, s.R, s.cardH, s.topEdge);
    s.fromTilt = s.tilt;
    s.targetTilt = meta.tilt;
    s.depthFade = meta.depthFade;
    s.morphAt = now();
    s.morphMs = reduceMotion ? 1 : 300;
    s.preset = meta.id;
    wake();
  }

  /** 根据 52 款样式 preset 计算单个槽位在 ring 空间中的 6DoF 位姿 + 倾斜拉伸 */
  function computeSlotPose(presetId, s, world, R, slotIdx) {
    const w = world;
    const rad = w * TO_RAD;
    const facing = Math.cos(rad);
    const u = w / Math.max(1, s.step);
    const absU = Math.abs(u);
    const signU = u === 0 ? 0 : (u > 0 ? 1 : -1);
    const cardW = s.cardW;
    const spNorm = clamp((s.spinVel || 0) / 480, -1, 1);
    const spMag = Math.abs(spNorm);
    const alt = (slotIdx & 1) ? 1 : -1;

    let x = 0, y = 0, z = R, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, skx = 0, sky = 0;
    let op = 1;
    let hidden = Math.abs(w) >= 88;
    let shade = 0;

    switch (presetId) {
      /* === A. 环形与轨道 (01..13) === */
      case 'circle-gallery': {
        const Rw = clamp(s.vw * 0.48, 380, 680);
        const th = clamp(u * 15.5, -78, 78) * TO_RAD;
        x = Rw * Math.sin(th);
        y = Rw * (1 - Math.cos(th)) * 0.60 - 16;
        z = R - absU * 26 + 18;
        rz = (th * 180 / Math.PI) * 0.48;
        ry = -u * 4;
        const sc = clamp(1.06 - absU * 0.06, 0.68, 1.06);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.4;
        if (!hidden && absU > 3.1) op = smoothstep(4.4, 3.1, absU);
        shade = s.depthFade * clamp(absU / 4.2, 0, 1);
        break;
      }
      case 'momentum-ring': {
        const Rm = R * (1 + spMag * 0.14);
        x = Rm * Math.sin(rad);
        y = spMag * 12 * (1 - facing);
        z = Rm * facing;
        ry = w - spNorm * 8 * (1 - Math.exp(-absU));
        rz = -spNorm * 5;
        const sc = 1 + 0.08 * Math.max(0, 1 - absU);
        sx = sc; sy = sc;
        hidden = facing <= 0.06;
        if (!hidden && facing < 0.30) op = smoothstep(0.06, 0.30, facing);
        shade = s.depthFade * Math.pow((1 - facing) / 2, 1.25);
        break;
      }
      case 'orbit-reel': {
        const Ro = Math.min(R * 0.96, s.vw * 0.66);
        const a = clamp(u * 21, -82, 82) * TO_RAD;
        x = Ro * Math.sin(a) * 0.94;
        y = Math.sin(a) * -62 + (1 - Math.cos(a)) * 28;
        z = R + (Math.cos(a) - 1) * Ro * 0.65;
        ry = (a * 180 / Math.PI) * 0.72;
        rz = -8;
        const sc = clamp(1.06 - absU * 0.075, 0.64, 1.06);
        sx = sc; sy = sc;
        hidden = hidden || absU > 3.9;
        if (!hidden && absU > 2.8) op = smoothstep(3.9, 2.8, absU);
        shade = s.depthFade * clamp(absU / 3.9, 0, 1);
        break;
      }
      case 'circles': {
        const Rc = clamp(s.vw * 0.42, 340, 580);
        const th = clamp(u * 17, -80, 80) * TO_RAD;
        x = Rc * Math.sin(th);
        y = Rc * (1 - Math.cos(th)) * 0.56 - 10;
        z = R + 24 * Math.exp(-absU * 1.4) - absU * 38;
        rz = (th * 180 / Math.PI) * 0.35;
        const sc = clamp(1.08 - absU * 0.07, 0.65, 1.08);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.2;
        if (!hidden && absU > 3.0) op = smoothstep(4.2, 3.0, absU);
        shade = s.depthFade * clamp(absU / 4.2, 0, 1);
        break;
      }
      case 'liquid-circles': {
        const Rl = R * 0.88;
        x = Rl * Math.sin(rad);
        y = Math.sin(u * 1.15) * 28;
        z = R + (facing - 1) * Rl * 0.72 + (slotIdx % 2 ? 14 : -14);
        ry = w * 0.78;
        const sc = clamp(1.08 - absU * 0.065, 0.66, 1.08);
        sx = sc; sy = sc;
        hidden = facing <= 0.08 || absU > 4.2;
        if (!hidden && absU > 3.0) op = smoothstep(4.2, 3.0, absU);
        shade = s.depthFade * clamp(absU / 4.0, 0, 1);
        break;
      }
      case 'inverted-dome': {
        const Rd = Math.min(R * 0.96, s.vw * 0.72);
        const a = clamp(w * 0.92, -80, 80) * TO_RAD;
        x = Rd * Math.sin(a);
        y = -110 * (1 - Math.cos(a));
        z = R + 160 * (1 - Math.cos(a)) - 20;
        ry = -w * 0.68;
        rx = 14 * (1 - Math.cos(a)) + 5;
        rz = -Math.sin(a) * 6;
        const sc = 0.95 + 0.10 * Math.max(0, 1 - absU * 0.3);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.4;
        if (!hidden && absU > 3.1) op = smoothstep(4.4, 3.1, absU);
        shade = s.depthFade * clamp(absU / 4.4, 0, 1);
        break;
      }
      case 'concave': {
        const Rarc = Math.min(R * 0.92, s.vw * 0.68);
        const a = clamp(w * 0.90, -76, 76) * TO_RAD;
        x = Rarc * Math.sin(a);
        z = R + 210 * (1 - Math.cos(a)) - 34;
        ry = -w * 0.72;
        const sc = 0.94 + 0.12 * Math.max(0, 1 - absU * 0.35);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.4;
        if (!hidden && absU > 3.1) op = smoothstep(4.4, 3.1, absU);
        shade = s.depthFade * clamp(absU / 4.4, 0, 1);
        break;
      }
      case 'prism': {
        const ang = clamp(u * 36, -86, 86) * TO_RAD;
        const Rp = Math.max(cardW * 1.72, 300);
        x = Rp * Math.sin(ang);
        z = R + Rp * (Math.cos(ang) - 1) + 42;
        ry = ang * 180 / Math.PI;
        sx = 1.04; sy = 1.04;
        hidden = hidden || absU > 2.38;
        if (!hidden && absU > 1.75) op = smoothstep(2.38, 1.75, absU);
        shade = s.depthFade * Math.pow(clamp(absU / 2.2, 0, 1), 1.15);
        break;
      }
      case 'ferris-arc': {
        const Rf = clamp(s.vw * 0.45, 360, 640);
        const th = clamp(u * 16, -78, 78) * TO_RAD;
        x = Rf * Math.sin(th);
        y = Rf * (1 - Math.cos(th)) * 0.58 - 10;
        z = R - absU * 18 + 20;
        rz = 0; // 天轮座舱始终保持水平朝前！
        const sc = clamp(1.06 - absU * 0.06, 0.72, 1.06);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.2;
        if (!hidden && absU > 3.0) op = smoothstep(4.2, 3.0, absU);
        shade = s.depthFade * clamp(absU / 4.2, 0, 1);
        break;
      }
      case 'halo-tilt': {
        const Rh = R * 0.94;
        x = Rh * Math.sin(rad);
        y = Math.sin(rad) * 145 + (1 - facing) * 32;
        z = Rh * facing;
        ry = w * 0.9;
        rz = 14 * facing;
        const sc = clamp(1.04 - absU * 0.04, 0.78, 1.04);
        sx = sc; sy = sc;
        hidden = facing <= 0.08;
        if (!hidden && facing < 0.30) op = smoothstep(0.08, 0.30, facing);
        shade = s.depthFade * Math.pow((1 - facing) / 2, 1.25);
        break;
      }
      case 'kaleido-ring': {
        const Rk = R * 0.90;
        const a = clamp(w * 1.12, -84, 84) * TO_RAD;
        x = Rk * Math.sin(a);
        y = alt * Math.min(34, absU * 14);
        z = R + Rk * (Math.cos(a) - 1) * 0.85;
        ry = (a * 180 / Math.PI);
        rz = alt * clamp(absU * 5, 0, 14);
        const sc = clamp(1.08 - absU * 0.06, 0.72, 1.08);
        sx = sc; sy = sc;
        hidden = hidden || absU > 3.9;
        if (!hidden && absU > 2.8) op = smoothstep(3.9, 2.8, absU);
        shade = s.depthFade * clamp(absU / 3.9, 0, 1);
        break;
      }
      case 'radial-burst': {
        const Rr = clamp(s.vw * 0.44, 340, 560);
        const th = clamp(u * 18, -82, 82) * TO_RAD;
        x = Rr * Math.sin(th);
        y = -Rr * (Math.cos(th) - 1) * 0.50;
        z = R + (Math.cos(th) - 1) * 160;
        rz = -(th * 180 / Math.PI) * 0.62;
        ry = -u * 5;
        const sc = clamp(1.10 - absU * 0.07, 0.68, 1.10);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.1;
        if (!hidden && absU > 3.0) op = smoothstep(4.1, 3.0, absU);
        shade = s.depthFade * clamp(absU / 4.0, 0, 1);
        break;
      }

      /* === B. 唱片与纵深丝带 (14..26) === */
      case 'album-rail': {
        const focus = Math.max(0, 1 - absU);
        x = u * cardW * 0.70 + signU * cardW * 0.18 * Math.min(1, absU);
        y = Math.min(26, absU * 4.5);
        z = R + 28 * focus - absU * 96;
        ry = -clamp(u * 13, -38, 38);
        rz = -clamp(u * 1.4, -5, 5);
        const sc = 1.10 * focus + (1 - focus) * clamp(0.92 - (absU - 1) * 0.06, 0.56, 0.92);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.6;
        if (!hidden && absU > 3.2) op = smoothstep(4.6, 3.2, absU);
        shade = s.depthFade * clamp(absU / 4.2, 0, 1);
        break;
      }
      case 'bend-gallery': {
        const bend = Math.max(0, absU - 0.55);
        x = signU * (Math.min(absU, 1.4) * cardW * 1.08 + Math.max(0, absU - 1.4) * cardW * 0.84);
        y = bend * bend * 13;
        z = R - bend * bend * 52 + 12;
        ry = -signU * Math.min(68, bend * 20);
        rx = Math.min(18, bend * 4.5);
        rz = signU * Math.min(10, bend * 2.5);
        const sc = clamp(1.05 - bend * 0.085, 0.64, 1.05);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.5;
        if (!hidden && absU > 3.2) op = smoothstep(4.5, 3.2, absU);
        shade = s.depthFade * clamp(bend / 3.4, 0, 1);
        break;
      }
      case 'depth-ribbon': {
        const yAmp = clamp(s.vh * 0.095, 36, 68);
        x = u * cardW * 1.02;
        y = Math.sin(u * 0.85) * yAmp;
        z = R + Math.cos(u * 0.85) * 90 - absU * 48 - 66;
        rz = Math.cos(u * 0.85) * 9;
        ry = -u * 10 - Math.sin(u * 0.85) * 8;
        rx = Math.sin(u * 0.85) * 5;
        const sc = clamp(1.04 - absU * 0.055, 0.70, 1.06);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.4;
        if (!hidden && absU > 3.0) op = smoothstep(4.4, 3.0, absU);
        shade = s.depthFade * clamp((1 - Math.cos(u * 0.85)) * 0.35 + absU * 0.14, 0, 1);
        break;
      }
      case 'dolly': {
        x = signU * cardW * (absU * 0.86 + Math.min(1, absU) * 0.24);
        y = Math.min(16, absU * 3);
        z = R + 116 * Math.exp(-absU * 1.15) - absU * 65;
        ry = -clamp(u * 7, -22, 22);
        const sc = 0.72 + 0.42 * Math.exp(-absU * 0.95);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.4;
        if (!hidden && absU > 3.1) op = smoothstep(4.4, 3.1, absU);
        shade = s.depthFade * clamp(1 - Math.exp(-absU * 0.65), 0, 1);
        break;
      }
      case 'helix': {
        const Rh = Math.max(R * 0.82, cardW * 1.8);
        const yStep = clamp(s.vh * 0.06, 24, 46);
        const th = clamp(u * 22, -84, 84) * TO_RAD;
        x = Rh * Math.sin(th);
        y = -u * yStep;
        z = R + Rh * (Math.cos(th) - 1) * 0.72;
        ry = (th * 180 / Math.PI) * 0.92;
        rx = -6;
        rz = -7;
        const sc = clamp(1.02 - absU * 0.055, 0.72, 1.04);
        sx = sc; sy = sc;
        hidden = hidden || absU > 3.85;
        if (!hidden && absU > 2.8) op = smoothstep(3.85, 2.8, absU);
        shade = s.depthFade * clamp(absU / 3.8, 0, 1);
        break;
      }
      case 'infinite-spiral': {
        const Ris = Math.max(R * 0.64, cardW * 1.45);
        const th = clamp(u * 28, -86, 86) * TO_RAD;
        x = Ris * Math.sin(th);
        y = u * clamp(s.vh * 0.075, 28, 56);
        z = R + Ris * (Math.cos(th) - 1) - absU * 24;
        ry = (th * 180 / Math.PI);
        rx = 8;
        rz = 9;
        const sc = clamp(1.06 - absU * 0.08, 0.62, 1.06);
        sx = sc; sy = sc;
        hidden = hidden || absU > 3.4;
        if (!hidden && absU > 2.5) op = smoothstep(3.4, 2.5, absU);
        shade = s.depthFade * clamp(absU / 3.4, 0, 1);
        break;
      }
      case 'passage': {
        const side = u === 0 ? 0 : signU;
        x = side * (cardW * 0.82 + absU * cardW * 0.36);
        y = Math.min(28, absU * 6);
        z = R + 45 - absU * 230;
        ry = -side * clamp(28 + absU * 7, 0, 56);
        const sc = clamp(1.10 - absU * 0.08, 0.56, 1.10);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.2;
        if (!hidden && absU > 3.0) op = smoothstep(4.2, 3.0, absU);
        shade = s.depthFade * clamp(absU / 3.8, 0, 1);
        break;
      }
      case 'scroll-portal': {
        const ang = u * 0.72;
        const tunnelR = absU < 0.35 ? 0 : cardW * (0.48 + absU * 0.34);
        x = tunnelR * Math.cos(ang + (signU > 0 ? 0 : Math.PI));
        y = Math.sin(u * 1.45) * 58 * Math.min(1, absU);
        z = R + 80 - absU * 240;
        ry = -signU * clamp(absU * 14, 0, 38);
        const sc = clamp(1.14 - absU * 0.11, 0.48, 1.14);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.0;
        if (!hidden && absU > 2.8) op = smoothstep(4.0, 2.8, absU);
        shade = s.depthFade * clamp(absU / 3.6, 0, 1);
        break;
      }
      case 'parallax': {
        x = u * cardW * 1.08 - s.px * (34 + absU * 24);
        y = -s.py * (22 + absU * 14) + Math.abs(u) * 6;
        z = R - absU * 72 + 24;
        ry = -s.px * 12 - u * 7;
        rx = s.py * 10;
        const sc = clamp(1.06 - absU * 0.06, 0.68, 1.06);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.4;
        if (!hidden && absU > 3.1) op = smoothstep(4.4, 3.1, absU);
        shade = s.depthFade * clamp(absU / 4.2, 0, 1);
        break;
      }
      case 'elastic-reel': {
        const stretch = 1 + spMag * 0.24;
        x = u * cardW * (1.08 + spMag * 0.18);
        y = 0;
        z = R - absU * 38;
        ry = -spNorm * 14;
        sx = stretch * clamp(1.04 - absU * 0.04, 0.76, 1.04);
        sy = (1 / Math.sqrt(stretch)) * clamp(1.04 - absU * 0.04, 0.76, 1.04);
        skx = -spNorm * 8;
        hidden = hidden || absU > 4.4;
        if (!hidden && absU > 3.1) op = smoothstep(4.4, 3.1, absU);
        shade = s.depthFade * clamp(absU / 4.2, 0, 1);
        break;
      }
      case 'scroll-bend': {
        const dynBend = 0.20 + spMag * 1.15;
        x = u * cardW * 1.08;
        y = absU * absU * 10 * dynBend;
        z = R - absU * absU * 42 * dynBend;
        ry = -u * (8 + spMag * 14);
        rx = Math.min(22, absU * 4 * dynBend);
        const sc = clamp(1.05 - absU * 0.04, 0.72, 1.05);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.4;
        if (!hidden && absU > 3.1) op = smoothstep(4.4, 3.1, absU);
        shade = s.depthFade * clamp(absU / 4.2, 0, 1);
        break;
      }
      case 'twisting-gallery': {
        x = u * cardW * 1.04;
        y = Math.sin(u * 0.9) * 32;
        z = R - absU * 65;
        ry = u * 18 + spNorm * 16;
        rx = u * 8;
        rz = u * 10;
        const sc = clamp(1.06 - absU * 0.06, 0.68, 1.06);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.2;
        if (!hidden && absU > 3.0) op = smoothstep(4.2, 3.0, absU);
        shade = s.depthFade * clamp(absU / 4.0, 0, 1);
        break;
      }
      case 'infinite-gallery': {
        const layer = (slotIdx % 3) - 1; // -1, 0, 1
        x = u * cardW * 0.98 + layer * 16;
        y = u === 0 ? 0 : layer * 54 + Math.sin(u * 1.3) * 18;
        z = R - absU * 95 - Math.abs(layer) * 75 + (absU < 0.6 ? 40 : 0);
        ry = -s.px * 10 - u * 6;
        rx = s.py * 8;
        const sc = clamp(1.08 - absU * 0.07 - Math.abs(layer) * 0.06, 0.58, 1.08);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.6;
        if (!hidden && absU > 3.2) op = smoothstep(4.6, 3.2, absU);
        shade = s.depthFade * clamp(absU / 3.8 + Math.abs(layer) * 0.14, 0, 1);
        break;
      }

      /* === C. 叠牌、翻转与风琴 (27..39) === */
      case 'circle-stack': {
        const fan = 1 - Math.exp(-absU * 2.2);
        x = signU * cardW * (0.28 * Math.min(1, absU) + absU * 0.48);
        y = absU * absU * 5;
        z = R + 58 * Math.exp(-absU * 1.8) - absU * 76;
        ry = -signU * fan * 46;
        rz = signU * fan * 4.5;
        const sc = 1.08 - 0.14 * Math.min(1, absU) - Math.max(0, absU - 1) * 0.05;
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.5;
        if (!hidden && absU > 3.2) op = smoothstep(4.5, 3.2, absU);
        shade = s.depthFade * clamp(absU / 4.2, 0, 1);
        break;
      }
      case 'tumble': {
        const kick = clamp(absU, 0, 3) * (36 + spMag * 34);
        x = u * cardW * 1.06;
        y = Math.min(34, absU * 10);
        z = R - absU * 72;
        rx = -signU * kick;
        ry = -u * 8;
        const sc = clamp(1.06 - absU * 0.06, 0.70, 1.06);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.2;
        if (!hidden && absU > 3.0) op = smoothstep(4.2, 3.0, absU);
        shade = s.depthFade * clamp(absU / 4.0, 0, 1);
        break;
      }
      case 'rotating-cards': {
        const spin = clamp(u * 38, -74, 74);
        x = u * cardW * 0.96;
        y = Math.abs(u) * 8;
        z = R - absU * 60;
        ry = spin;
        rz = -u * 3;
        const sc = clamp(1.08 - absU * 0.07, 0.68, 1.08);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.2;
        if (!hidden && absU > 3.0) op = smoothstep(4.2, 3.0, absU);
        shade = s.depthFade * clamp(absU / 4.0, 0, 1);
        break;
      }
      case 'lenticular': {
        const lens = Math.sin(u * 1.15);
        x = u * cardW * 1.04;
        y = 0;
        z = R - absU * 44;
        ry = lens * 32 + s.px * 12;
        sx = 1.04 - Math.abs(lens) * 0.14;
        sy = 1.04;
        hidden = hidden || absU > 4.4;
        if (!hidden && absU > 3.1) op = smoothstep(4.4, 3.1, absU);
        shade = s.depthFade * clamp(Math.abs(lens) * 0.55 + absU * 0.12, 0, 1);
        break;
      }
      case 'skewed': {
        const focus = Math.max(0, 1 - absU);
        x = u * cardW * 1.06;
        y = u * -26;
        z = R - absU * 52;
        sky = (1 - focus) * 10;
        rz = (1 - focus) * -4;
        const sc = 1.10 * focus + (1 - focus) * clamp(0.92 - absU * 0.04, 0.68, 0.92);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.4;
        if (!hidden && absU > 3.1) op = smoothstep(4.4, 3.1, absU);
        shade = s.depthFade * clamp(absU / 4.2, 0, 1);
        break;
      }
      case 'accordion': {
        const focus = Math.max(0, 1 - absU);
        const fold = 1 - focus;
        x = signU * (cardW * 0.62 * Math.min(1, absU) + Math.max(0, absU - 1) * cardW * 0.52);
        z = R + 32 * focus - absU * 56;
        sx = 0.56 + 0.56 * focus; // 旁卡手风琴窄幅折叠，主卡完全舒展
        sy = 0.92 + 0.16 * focus;
        ry = -signU * fold * 28;
        hidden = hidden || absU > 4.6;
        if (!hidden && absU > 3.3) op = smoothstep(4.6, 3.3, absU);
        shade = s.depthFade * clamp(absU / 4.4, 0, 1);
        break;
      }
      case 'coverflow': {
        const side = 1 - Math.exp(-absU * 3.0);
        x = signU * (cardW * 0.42 * Math.min(1, absU) + absU * cardW * 0.42);
        z = R + 54 * Math.exp(-absU * 2.2) - absU * 68;
        ry = -signU * side * 58;
        const sc = 1.08 - side * 0.14 - Math.max(0, absU - 1) * 0.04;
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.6;
        if (!hidden && absU > 3.3) op = smoothstep(4.6, 3.3, absU);
        shade = s.depthFade * clamp(absU / 4.2, 0, 1);
        break;
      }
      case 'card-swap': {
        x = signU * (absU <= 0.7 ? u * cardW * 0.9 : cardW * 0.24 + absU * cardW * 0.26);
        y = absU * 11;
        z = R + 70 * Math.exp(-absU * 2.0) - absU * 110;
        rz = signU * clamp(absU * 4.5, 0, 14);
        ry = -signU * clamp(absU * 12, 0, 32);
        const sc = clamp(1.10 - absU * 0.08, 0.62, 1.10);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.2;
        if (!hidden && absU > 3.0) op = smoothstep(4.2, 3.0, absU);
        shade = s.depthFade * clamp(absU / 3.8, 0, 1);
        break;
      }
      case 'cascade-deck': {
        x = u * cardW * 0.88;
        y = -u * 34;
        z = R - absU * 88;
        ry = -16;
        rz = 3;
        const sc = clamp(1.08 - absU * 0.07, 0.65, 1.08);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.2;
        if (!hidden && absU > 3.0) op = smoothstep(4.2, 3.0, absU);
        shade = s.depthFade * clamp(absU / 4.0, 0, 1);
        break;
      }
      case 'book-flip': {
        const flip = 1 - Math.exp(-absU * 2.4);
        x = signU * (cardW * 0.65 * Math.min(1, absU) + Math.max(0, absU - 1) * cardW * 0.36);
        z = R + 40 - absU * 120;
        ry = -signU * clamp(flip * 74, 0, 76);
        const sc = clamp(1.06 - absU * 0.06, 0.66, 1.06);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.2;
        if (!hidden && absU > 3.0) op = smoothstep(4.2, 3.0, absU);
        shade = s.depthFade * clamp(absU / 3.8, 0, 1);
        break;
      }
      case 'cube-roller': {
        const ang = clamp(u * 45, -88, 88) * TO_RAD;
        const Rc = Math.max(cardW * 1.38, 250);
        x = Rc * Math.sin(ang);
        z = R + Rc * (Math.cos(ang) - 1) + 52;
        ry = ang * 180 / Math.PI;
        sx = 1.04; sy = 1.04;
        hidden = hidden || absU > 1.96;
        if (!hidden && absU > 1.45) op = smoothstep(1.96, 1.45, absU);
        shade = s.depthFade * clamp(absU / 1.85, 0, 1);
        break;
      }
      case 'fan-spread': {
        const th = clamp(u * 13, -64, 64) * TO_RAD;
        const piv = 520;
        x = piv * Math.sin(th);
        y = piv * (1 - Math.cos(th)) * 0.72;
        z = R - absU * 34;
        rz = th * 180 / Math.PI;
        const sc = clamp(1.06 - absU * 0.05, 0.72, 1.06);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.5;
        if (!hidden && absU > 3.2) op = smoothstep(4.5, 3.2, absU);
        shade = s.depthFade * clamp(absU / 4.4, 0, 1);
        break;
      }
      case 'z-staircase': {
        x = u * cardW * 0.92;
        y = -absU * 20;
        z = R - absU * 115 + 30;
        rx = Math.min(14, absU * 3.5);
        ry = -u * 6;
        const sc = clamp(1.08 - absU * 0.06, 0.68, 1.08);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.2;
        if (!hidden && absU > 3.0) op = smoothstep(4.2, 3.0, absU);
        shade = s.depthFade * clamp(absU / 4.0, 0, 1);
        break;
      }

      /* === D. 画廊矩阵与光影特效 (40..52) === */
      case 'reel-gallery': {
        x = u * cardW * 1.12;
        y = u * -30;
        z = R - absU * 28;
        rz = -11;
        ry = -4;
        const sc = clamp(1.04 - absU * 0.035, 0.78, 1.04);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.4;
        if (!hidden && absU > 3.2) op = smoothstep(4.4, 3.2, absU);
        shade = s.depthFade * clamp(absU / 4.4, 0, 1);
        break;
      }
      case 'contact-sheet': {
        const row = u === 0 ? 0 : (absU < 0.45 ? 0 : alt * 0.52);
        x = u * cardW * 0.94;
        y = row * s.cardH * 0.64;
        z = R + (absU < 0.5 ? 54 : -40 - absU * 24);
        const sc = absU < 0.5 ? 1.12 : 0.78;
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.5;
        if (!hidden && absU > 3.2) op = smoothstep(4.5, 3.2, absU);
        shade = s.depthFade * clamp(absU / 4.4, 0, 1);
        break;
      }
      case 'constellation': {
        const angleStar = slotIdx * 2.39996;
        const spread = absU < 0.45 ? 0 : 1;
        x = u * cardW * 1.06;
        y = spread * Math.sin(angleStar) * clamp(s.vh * 0.14, 48, 86);
        z = R + (absU < 0.45 ? 46 : Math.cos(angleStar) * 65 - absU * 48);
        rz = spread * Math.cos(angleStar) * 8;
        const sc = clamp(1.08 - absU * 0.06, 0.68, 1.08);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.4;
        if (!hidden && absU > 3.1) op = smoothstep(4.4, 3.1, absU);
        shade = s.depthFade * clamp(absU / 4.2, 0, 1);
        break;
      }
      case 'draggable-grid': {
        const focus = Math.max(0, 1 - absU);
        const tier = absU < 0.45 ? 0 : (alt * 0.36);
        x = u * cardW * 1.04;
        y = tier * s.cardH * 0.62;
        z = R + 32 * focus - absU * 26;
        const sc = 0.88 + 0.18 * focus;
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.5;
        if (!hidden && absU > 3.2) op = smoothstep(4.5, 3.2, absU);
        shade = s.depthFade * clamp(absU / 4.4, 0, 1);
        break;
      }
      case 'expanding-grid': {
        const focus = Math.max(0, 1 - absU);
        x = signU * (Math.min(1, absU) * cardW * 1.18 + Math.max(0, absU - 1) * cardW * 0.90);
        y = 0;
        z = R + 60 * focus - absU * 34;
        const sc = 0.80 + 0.36 * focus;
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.4;
        if (!hidden && absU > 3.1) op = smoothstep(4.4, 3.1, absU);
        shade = s.depthFade * clamp(absU / 4.2, 0, 1);
        break;
      }
      case 'tilted-tiles': {
        x = u * cardW * 1.02;
        y = (absU < 0.45 ? 0 : alt * 26);
        z = R - absU * 48;
        rx = -12 + s.py * 8;
        ry = 14 - u * 4 - s.px * 8;
        rz = alt * 3 * Math.min(1, absU);
        const sc = clamp(1.06 - absU * 0.05, 0.72, 1.06);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.4;
        if (!hidden && absU > 3.1) op = smoothstep(4.4, 3.1, absU);
        shade = s.depthFade * clamp(absU / 4.2, 0, 1);
        break;
      }
      case 'iris-gallery': {
        x = u * cardW * 1.02;
        y = 0;
        z = R + 54 * Math.exp(-absU * 1.5) - absU * 88;
        ry = -u * 12;
        const sc = clamp(1.12 - absU * 0.09, 0.60, 1.12);
        sx = sc; sy = sc;
        hidden = hidden || absU > 3.6;
        if (!hidden && absU > 2.2) op = smoothstep(3.6, 2.2, absU);
        shade = s.depthFade * clamp(absU / 3.0, 0, 1);
        break;
      }
      case 'gradient-carousel': {
        x = R * 0.92 * Math.sin(rad);
        y = Math.cos(u * 0.7) * -14 + 14;
        z = R + (facing - 1) * R * 0.72;
        ry = w * 0.85;
        const sc = 1 + 0.08 * Math.max(0, 1 - absU);
        sx = sc; sy = sc;
        hidden = facing <= 0.08;
        if (!hidden && facing < 0.30) op = smoothstep(0.08, 0.30, facing);
        shade = s.depthFade * Math.pow((1 - facing) / 2, 1.25);
        break;
      }
      case 'vinyl-crate': {
        const focus = Math.max(0, 1 - absU);
        x = u * cardW * 0.78 + signU * cardW * 0.16 * Math.min(1, absU);
        y = -absU * 22;
        z = R + 34 * focus - absU * 115;
        rx = 18 * (1 - focus * 0.7); // 唱片箱前倾翻找视角
        ry = -u * 6;
        const sc = 1.08 * focus + (1 - focus) * clamp(0.94 - absU * 0.04, 0.66, 0.94);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.4;
        if (!hidden && absU > 3.1) op = smoothstep(4.4, 3.1, absU);
        shade = s.depthFade * clamp(absU / 4.0, 0, 1);
        break;
      }
      case 'mirror-floor': {
        const focus = Math.max(0, 1 - absU);
        x = u * cardW * 1.04;
        y = -focus * 12;
        z = R + 42 * focus - absU * 76;
        ry = -u * 14;
        const sc = 1.08 * focus + (1 - focus) * clamp(0.94 - absU * 0.05, 0.68, 0.94);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.4;
        if (!hidden && absU > 3.1) op = smoothstep(4.4, 3.1, absU);
        shade = s.depthFade * clamp(absU / 4.0, 0, 1);
        break;
      }
      case 'diagonal-wave': {
        x = u * cardW * 1.02;
        y = u * -24 + Math.sin(u * 1.15) * 34;
        z = R + Math.cos(u * 1.15) * 60 - absU * 52;
        rz = -8 + Math.cos(u * 1.15) * 6;
        ry = -u * 9;
        const sc = clamp(1.06 - absU * 0.055, 0.70, 1.06);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.4;
        if (!hidden && absU > 3.1) op = smoothstep(4.4, 3.1, absU);
        shade = s.depthFade * clamp(absU / 4.2, 0, 1);
        break;
      }
      case 'floating-scatter': {
        const h1 = Math.sin(slotIdx * 12.9898);
        const h2 = Math.cos(slotIdx * 78.233);
        const spread = Math.min(1, absU * 1.1);
        x = u * cardW * 1.06;
        y = spread * h1 * 56;
        z = R + (1 - spread) * 44 - absU * 48 + spread * h2 * 40;
        rz = spread * h2 * 13;
        ry = -u * 6 + spread * h1 * 8;
        const sc = clamp(1.08 - absU * 0.055, 0.68, 1.08);
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.4;
        if (!hidden && absU > 3.1) op = smoothstep(4.4, 3.1, absU);
        shade = s.depthFade * clamp(absU / 4.2, 0, 1);
        break;
      }
      case 'spotlight-stage': {
        const focus = Math.max(0, 1 - absU);
        x = u * cardW * 1.08;
        y = (1 - focus) * 14;
        z = R + 68 * focus - absU * 88;
        ry = -u * 12;
        const sc = 1.12 * focus + (1 - focus) * 0.86;
        sx = sc; sy = sc;
        hidden = hidden || absU > 4.0;
        if (!hidden && absU > 2.4) op = smoothstep(4.0, 2.4, absU);
        shade = s.depthFade * clamp(absU / 2.6, 0, 1);
        break;
      }

      /* === 01. 默认基准：经典圆柱 === */
      case 'circular-carousel':
      case 'classic':
      default: {
        x = R * Math.sin(rad);
        y = 0;
        z = R * facing;
        ry = w;
        sx = 1; sy = 1;
        hidden = facing <= 0.06;
        if (!hidden && facing < 0.30) op = smoothstep(0.06, 0.30, facing);
        shade = s.depthFade * Math.pow((1 - facing) / 2, 1.25);
        break;
      }
    }
    return { x, y, z, rx, ry, rz, sx, sy, skx, sky, op, shade, hidden };
  }

  /* ---------------- 逐帧：展开 / 惯性 / 吸附 / 变形 / 收回 ---------------- */
  function render(t, s = active) {
    if (!s) return;

    const entryRaw = clamp((t - s.introAt) / ENTER_MS, 0, 1);
    const entry = s.dragging ? 1 : easeOutQuint(entryRaw);
    let closeT = 0;
    if (s.closing) {
      closeT = clamp((t - s.closeAt) / Math.max(1, s.closeMs), 0, 1);
      s.overlay.style.opacity = String(1 - easeInCubic(closeT));
    }

    const R = s.R * (0.42 + 0.58 * entry) * (1 - 0.66 * easeInCubic(closeT));
    const camScale = (0.74 + 0.26 * entry) * (1 - 0.55 * easeInCubic(closeT));
    const angle = s.angle;

    const morphRaw = s.morphAt ? clamp((t - s.morphAt) / Math.max(1, s.morphMs), 0, 1) : 1;
    const morphEase = easeOutCubic(morphRaw);
    const isMorphing = morphRaw < 1;

    if (s.cy !== s.targetCy || isMorphing) {
      s.cy = isMorphing ? lerp(s.fromCy, s.targetCy, morphEase) : s.targetCy;
      const cyStr = s.cy.toFixed(1) + 'px';
      if (cyStr !== s.cyStr) {
        s.overlay.style.setProperty('--hcc-cy', cyStr);
        s.cyStr = cyStr;
      }
    }
    if (s.tilt !== s.targetTilt || isMorphing) {
      s.tilt = isMorphing ? lerp(s.fromTilt, s.targetTilt, morphEase) : s.targetTilt;
    }

    if (!s.preview) syncSlotContent(s, false);

    const camTf =
      `translate3d(0,0,${(-R).toFixed(2)}px) scale(${camScale.toFixed(3)}) ` +
      `rotateX(${(s.tilt + s.pitch).toFixed(2)}deg)`;
    if (camTf !== s.camTf) {
      s.camera.style.transform = camTf;
      s.camTf = camTf;
    }
    if (s.ringTf !== 'none') {
      s.ring.style.transform = 'none';
      s.ringTf = 'none';
    }

    const front = frontSlot(s, angle);

    for (let i = 0; i < s.slots.length; i++) {
      const slot = s.slots[i];
      const world = wrap(slot.base + angle);
      const pose = computeSlotPose(s.preset, s, world, R, i);

      if (isMorphing && slot.fromPose) {
        const fp = slot.fromPose;
        pose.x = lerp(fp.x, pose.x, morphEase);
        pose.y = lerp(fp.y, pose.y, morphEase);
        pose.z = lerp(fp.z, pose.z, morphEase);
        pose.rx = lerp(fp.rx, pose.rx, morphEase);
        pose.ry = lerp(fp.ry, pose.ry, morphEase);
        pose.rz = lerp(fp.rz, pose.rz, morphEase);
        pose.sx = lerp(fp.sx, pose.sx, morphEase);
        pose.sy = lerp(fp.sy, pose.sy, morphEase);
        pose.skx = lerp(fp.skx, pose.skx, morphEase);
        pose.sky = lerp(fp.sky, pose.sky, morphEase);
      }
      slot.pose = pose;

      const wantFront = (slot === front) && !pose.hidden;
      if (wantFront !== slot.isFront) {
        slot.el.classList.toggle('is-front', wantFront);
        slot.isFront = wantFront;
      }

      if (pose.hidden) {
        /* 背面不可见槽位直接跳过 3D transform 与阴影写入，节省 >60% 帧内样式开销 */
        if (slot.vis !== 'hidden') {
          slot.el.style.visibility = 'hidden';
          slot.vis = 'hidden';
        }
        if (slot.wc) {
          slot.el.style.willChange = '';
          slot.wc = false;
        }
        if (slot.op !== '0') {
          slot.el.style.opacity = '0';
          slot.op = '0';
        }
        continue;
      }

      const tf =
        `translate3d(${pose.x.toFixed(1)}px,${pose.y.toFixed(1)}px,${pose.z.toFixed(1)}px)` +
        (Math.abs(pose.ry) > 0.05 ? ` rotateY(${pose.ry.toFixed(2)}deg)` : '') +
        (Math.abs(pose.rx) > 0.05 ? ` rotateX(${pose.rx.toFixed(2)}deg)` : '') +
        (Math.abs(pose.rz) > 0.05 ? ` rotateZ(${pose.rz.toFixed(2)}deg)` : '') +
        (Math.abs(pose.skx) > 0.05 || Math.abs(pose.sky) > 0.05 ? ` skew(${pose.skx.toFixed(2)}deg,${pose.sky.toFixed(2)}deg)` : '') +
        (Math.abs(pose.sx - 1) > 0.002 || Math.abs(pose.sy - 1) > 0.002 ? ` scale(${pose.sx.toFixed(3)},${pose.sy.toFixed(3)})` : '');
      if (tf !== slot.tf) {
        slot.el.style.transform = tf;
        slot.tf = tf;
      }

      if (slot.vis !== '') {
        slot.el.style.visibility = '';
        slot.vis = '';
      }
      if (!slot.wc) {
        slot.el.style.willChange = 'transform';
        slot.wc = true;
      }
      const op = pose.op.toFixed(3);
      if (op !== slot.op) {
        slot.el.style.opacity = op;
        slot.op = op;
      }
      const shadeOp = pose.shade.toFixed(3);
      if (shadeOp !== slot.shadeOp) {
        slot.shade.style.opacity = shadeOp;
        slot.shadeOp = shadeOp;
      }
    }
  }

  /* 松手后的角度只由这里的弹簧改，而且只在 target != null 时改。
     target 在 releaseRing() 里由「松手瞬间的 s.angle + 惯性行程」算到真实槽位，
     不使用 0 / p.startAngle / 初始 anchor。 */
  function advance(dt) {
    const s = active;
    if (!s || s.closing || s.dragging) return;

    if (s.target !== null) {
      const target = s.target;
      const prev = s.angle;
      /* 原组件的半隐式弹簧积分：SPRING=118，阻尼=2√SPRING，步长 1/240s。 */
      const damping = 2 * Math.sqrt(SPRING);
      let remaining = dt;
      while (remaining > 0) {
        const h = Math.min(remaining, 1 / 240);
        const accel = SPRING * (target - s.angle) - damping * s.velocity;
        s.velocity += accel * h;
        s.angle += s.velocity * h;
        remaining -= h;
      }
      /* 越位截断：不让弹簧冲过目标，最终 angle === target。 */
      if ((prev - target) * (s.angle - target) <= 0 ||
          (Math.abs(target - s.angle) < 0.004 && Math.abs(s.velocity) < 0.03)) {
        s.angle = target;
        s.velocity = 0;
        s.target = null;
        if (s.pendingClose && !s.closing && !s.dragging && !s.pinned && !s.barHover) {
          s.pendingClose = false;
          scheduleClose(HOLD_MS);
        }
      }
    }

    /* 纵向俯仰 + 速度驱动视觉形变 + 指针视差平滑收敛 */
    s.pitch += (0 - s.pitch) * (1 - Math.exp(-dt / 0.30));
    s.spinVel += (s.velocity - s.spinVel) * (1 - Math.exp(-dt / 0.12));
    if (Math.abs(s.spinVel) < 1 && Math.abs(s.velocity) < 1) s.spinVel = 0;
  }

  function busy(t) {
    const s = active;
    if (!s) return false;
    if (s.closing) return true;
    if (t - s.introAt < ENTER_MS + 30) return true;
    if (s.morphAt && t - s.morphAt < s.morphMs + 30) return true;
    if (s.target !== null) return true;
    if (Math.abs(s.pitch) > 0.02) return true;
    if (Math.abs(s.spinVel) > 4) return true;
    return false;
  }

  function frame(t) {
    const s = active;
    if (!s) return;
    s.raf = 0;
    if (document.hidden) { s.last = 0; return; }

    const dt = s.last ? Math.min((t - s.last) / 1000, 0.05) : 1 / 60;
    s.last = t;

    advance(dt);
    render(t);

    if (s.closing && t - s.closeAt >= s.closeMs) { finishClose(s); return; }
    if (busy(t)) s.raf = requestAnimationFrame(frame);
    else s.last = 0;
  }

  function wake() {
    const s = active;
    if (!s || s.raf || document.hidden) return;
    s.raf = requestAnimationFrame(frame);
  }

  /* ---------------- 收回 ---------------- */
  function clearCloseTimer() {
    if (!active || !active.closeTimer) return;
    clearTimeout(active.closeTimer);
    active.closeTimer = 0;
  }

  function clearWheelTimer() {
    if (!active || !active.wheelTimer) return;
    clearTimeout(active.wheelTimer);
    active.wheelTimer = 0;
  }

  function scheduleClose(ms) {
    const s = active;
    if (!s || s.closing || s.pinned || s.barHover) return;
    clearTimeout(s.closeTimer);
    s.closeTimer = setTimeout(() => {
      s.closeTimer = 0;
      if (!s.pinned && !s.barHover) closeRing(false);
    }, ms);
  }

  function closeRing(immediate, after) {
    const s = active;
    if (!s || s.closing) return;
    clearTimeout(s.closeTimer);
    s.closeTimer = 0;
    clearWheelTimer();

    s.closing = true;
    s.closeAt = now();
    s.closeMs = reduceMotion ? 1 : (immediate ? QUICK_CLOSE_MS : CLOSE_MS);
    s.after = typeof after === 'function' ? after : null;
    s.dragging = false;

    s.seekKey = s.stale ? null : (s.selectedKey || frontKey(s));
    const seekX = s.seekKey != null ? frontScreenX(s) : null;

    s.overlay.classList.add('is-closing');
    s.overlay.classList.remove('is-drag');

    if (s.isMarquee) {
      lastFrontKey = s.seekKey;
      const root = getMarq();
      if (root) root.classList.remove('is-hcc-faded');
      if (s.seekKey != null) {
        if (typeof window.__liziMarqueeSeek === 'function') {
          /* 收环瞬间底层跑马带仍被暗色覆盖层挡住：直接一步对齐到目标卡，
             杜绝淡出期间鼠标轻晃误触发取消、导致跑马带退回起点的问题。 */
          window.__liziMarqueeSeek(s.seekKey, seekX, { immediate: true });
        }
      }
    } else if (s.isImm) {
      const immRoot = getImm();
      if (immRoot) immRoot.classList.remove('is-hcc-faded');
      if(s.seekKey && s.unique.seek && !s.stale){
        s.unique.seek(Number(s.seekKey.split(':')[1]));
      }else if (s.seekKey != null && !s.selectedKey) {
        seekImmStrip(immRoot, s.seekKey, seekX, s.closeMs >= 380 ? 460 : 380);
      }
    }

    wake();
    /* rAF 在后台标签页会被挂起，定时器兜底收尾 */
    setTimeout(() => { if (active === s && s.closing) finishClose(s); }, s.closeMs + 140);
  }

  function finishClose(s) {
    if (active !== s) return;
    active = null;

    if (s.raf) { cancelAnimationFrame(s.raf); s.raf = 0; }
    clearTimeout(s.closeTimer);
    clearTimeout(s.wheelTimer);
    s.wheelTimer = 0;

    s.overlay.removeEventListener('pointerdown', onOverlayDown);
    s.overlay.removeEventListener('pointermove', onOverlayMove);
    s.overlay.removeEventListener('click', onOverlayClick);
    s.overlay.removeEventListener('wheel', onWheel);
    if (s.overlay.parentNode) s.overlay.parentNode.removeChild(s.overlay);

    if (s.isMarquee) {
      lastFrontKey = s.stale ? null : s.seekKey;
      const root = getMarq();
      if (root) root.classList.remove('is-hcc-faded');
      blockMarqLeave = false;
      if (typeof window.__liziHallDragGuard === 'function') window.__liziHallDragGuard(false);
      resumeMarquee(root);
    } else if (s.isImm) {
      const immRoot = getImm();
      if (immRoot) immRoot.classList.remove('is-hcc-faded');
    }

    try {
      if (s.prevFocus && s.prevFocus.isConnected && s.prevFocus.focus) {
        s.prevFocus.focus({ preventScroll: true });
      }
    } catch { /* 忽略 */ }

    if (s.after) setTimeout(s.after, 0);
  }

  /* ---------------- 按下 / 拖动 ---------------- */
  function beginPress(e, card, mode) {
    if (press) detachPress();
    /* 手指/鼠标一落下就停掉还在跑的弹簧和滚轮吸附，避免在手指下面继续转。 */
    if (active) {
      active.target = null;
      active.velocity = 0;
      active.pendingClose = false;
      clearWheelTimer();
    }
    press = {
      id: e.pointerId,
      mode,                                  // 'marquee' | 'overlay'
      card: card || null,
      startX: e.clientX,
      startY: e.clientY,
      originX: e.clientX,
      originY: e.clientY,
      startAngle: active ? active.angle : 0,
      startPitch: active ? active.pitch : 0,
      samples: [{ t: now(), a: active ? active.angle : 0 }],
      moved: false,
      tookOver: false,
    };
    window.addEventListener('pointermove', onPressMove, true);
    window.addEventListener('pointerup', onPressUp, true);
    window.addEventListener('pointercancel', onPressCancel, true);
  }

  function detachPress() {
    window.removeEventListener('pointermove', onPressMove, true);
    window.removeEventListener('pointerup', onPressUp, true);
    window.removeEventListener('pointercancel', onPressCancel, true);
    press = null;
  }

  function onPressMove(e) {
    const p = press;
    if (!p || e.pointerId !== p.id) return;
    trackPointer(e);

    const dxTotal = e.clientX - p.startX;
    const dyTotal = e.clientY - p.startY;
    const dist = Math.hypot(dxTotal, dyTotal);
    const threshold = p.mode === 'marquee' ? DRAG_THRESHOLD : OVERLAY_THRESHOLD;

    if (!p.moved) {
      if (dist < threshold) return;         // 没到阈值：什么都不做，click 原样放行

      if (p.mode === 'marquee') {
        /* 触屏竖向手势优先让页面滚动，不抢（跑马带本来就是 touch-action: pan-y）。 */
        if (e.pointerType !== 'mouse' && Math.abs(dyTotal) > Math.abs(dxTotal) * 1.25) {
          detachPress();
          return;
        }
        if (!openRing(p.card)) { detachPress(); return; }
        p.tookOver = true;
        p.moved = true;
        p.originX = e.clientX;              // 丢掉阈值内的几像素（和原组件一致）
        p.originY = e.clientY;
        p.startAngle = active.angle;
        p.startPitch = active.pitch;
        p.samples = [{ t: now(), a: active.angle }];
        active.dragging = true;
        active.target = null;
        active.velocity = 0;
        clearWheelTimer();
        active.overlay.classList.add('is-drag');
        clearCloseTimer();
      } else {
        p.moved = true;
        p.originX = e.clientX;
        p.originY = e.clientY;
        p.startAngle = active ? active.angle : 0;
        p.startPitch = active ? active.pitch : 0;
        p.samples = active ? [{ t: now(), a: active.angle }] : [];
        if (active) {
          active.dragging = true;
          active.target = null;
          active.velocity = 0;
          clearWheelTimer();
          active.overlay.classList.add('is-drag');
          clearCloseTimer();
        }
      }
    }

    /* capture 阶段截断：跑马带自己的 move 不会再响应 */
    e.stopImmediatePropagation();
    if (e.cancelable) e.preventDefault();

    if (!active || active.closing) return;
    const hx = e.clientX - p.originX;
    const hy = e.clientY - p.originY;
    /* 只有 1 张卡时不转环：否则拖一下那张卡就绕到背面消失了。 */
    if (active.n > 1) active.angle = p.startAngle + hx * active.perPixel;
    const limit = active.pitchLimit;
    /* 0.03°/px：拖 30px 左右就到限位，跟手但不甩；松手后 0.3s 回正。
       2026-11-09：只有纵向主动移动才给俯仰。横向拖动时把 pitch 钉在起始值
       （通常 0），不然斜拖会带出整环上下漂 + 松手回正，用户会读成「发飘」。 */
    const vertical = Math.abs(hy) > Math.abs(hx) * 1.2;
    active.pitch = vertical
      ? clamp(p.startPitch + hy * 0.03, -limit, limit)
      : p.startPitch;

    /* 采样记录的就是 render 用的 active.angle，不是另一个 offset。 */
    const t = now();
    p.samples.push({ t, a: active.angle });
    while (p.samples.length > 2 && t - p.samples[0].t > SAMPLE_MS) p.samples.shift();
    if (p.samples.length >= 2) {
      const f = p.samples[0];
      const dtS = Math.max(0.012, (t - f.t) / 1000);
      active.spinVel = clamp((active.angle - f.a) / dtS, -900, 900);
    }
    active.px = clamp((e.clientX / Math.max(1, active.vw) - 0.5) * 2, -1, 1);
    active.py = clamp((e.clientY / Math.max(1, active.vh) - 0.5) * 2, -1, 1);

    wake();
  }

  function onPressUp(e) {
    const p = press;
    if (!p || e.pointerId !== p.id) return;
    trackPointer(e);
    const moved = p.moved;
    const mode = p.mode;
    detachPress();
    if (!moved) {
      /* 纯点击：不拦，交给原 click；环内如果 click 被吞掉，600ms 后仍按原逻辑收回。 */
      if (mode === 'overlay' && active && !active.closing) scheduleClose(HOLD_MS);
      return;
    }

    e.stopImmediatePropagation();
    /* 这里不 preventDefault：click 还要照常派发，由 suppressClick 决定吞不吞。 */
    if (mode === 'marquee') suppressDocClick();
    if (active && !active.closing) {
      /* 拖完松手时浏览器仍会补一个 click；多吞一会儿，防止触屏延迟 click
         落回跑马带最初按下的 A 卡上。 */
      const ring = active;
      ring.suppressClick = true;
      setTimeout(() => {
        if (active === ring) ring.suppressClick = false;
      }, (mode === 'marquee' || !ring.isMarquee) ? 320 : 80);
      releaseRing(p);
    }
  }

  function onPressCancel(e) {
    const p = press;
    if (!p || e.pointerId !== p.id) return;
    const moved = p.moved;
    detachPress();
    if (!moved || !active || active.closing) return;
    releaseRing(p);
  }

  /**
   * 松手：以「松手瞬间的 s.angle」为唯一基准做惯性 + 吸附。
   *   v        = 最近 110ms 拖动采样算出的角速度（°/s，限幅 ±1400）
   *   projected= s.angle + v * TAU * 0.55        （ReactBits momentum 估法）
   *   target   = 真实 slot 里离 projected 最近那张卡的居中角
   * 绝不使用 p.startAngle / 固定的 0° / 初始 anchor；A→B 松手时 projected
   * 在 B 附近，目标就只会是 B（或用户甩到的后续卡），不会回到 A。
   */
  function releaseRing(p) {
    const s = active;
    if (!s) return;
    s.dragging = false;
    s.overlay.classList.remove('is-drag');
    clearWheelTimer();

    if (s.n <= 1) {
      s.angle = 0;
      s.velocity = 0;
      s.target = null;
      scheduleClose(HOLD_MS);
      wake();
      return;
    }

    const t = now();
    if (p && p.samples && p.samples.length > 1) {
      while (p.samples.length > 2 && t - p.samples[0].t > SAMPLE_MS) p.samples.shift();
      const first = p.samples[0];
      const last = p.samples[p.samples.length - 1];
      const span = (last.t - first.t) / 1000;
      /* 拖到目标后停住再松手，最后一条采样可能已经很旧：此时速度必须归零，
         否则会把「停住前甩的那一下」当成惯性，松手后又转走。 */
      const idle = t - last.t;
      const v = (idle > 80 || span <= 0.008)
        ? 0
        : clamp((last.a - first.a) / span, -MAX_V, MAX_V);

      /* 2026-11-09：慢拖不足半格松手时，纯「最近槽位」必然把卡拉回起点
         （一张卡约 186px，拖 100px 就白拖）。这里加方向滞后：只要拖动
         超过 0.22 格，就朝拖动方向预推 0.28 格，让最近的槽位变成下一张。
         快速甩动保持完整惯性行程，不人为截断，依靠逻辑下标与停稳后收环彻底杜绝弹回。 */
      let projected = s.angle + v * TAU * 0.55;
      const moving = Math.abs(v) >= 1 && idle <= 80;
      if (!moving && p) {
        const moved = s.angle - p.startAngle;
        const stepDeg = s.step || (360 / Math.max(1, s.n));
        if (Math.abs(moved) >= stepDeg * 0.22) {
          projected += Math.sign(moved) * stepDeg * 0.28;
        }
      }
      const target = cardCenterNear(s, projected);
      const dist = target - s.angle;

      /* 速度背着目标时先清零，交给弹簧；朝目标时保留原速度（这才是惯性手感）。 */
      s.velocity = (dist !== 0 && Math.sign(v) !== Math.sign(dist)) ? 0 : v;
      s.target = target;

      /* 已经精确居中且几乎没速度：不动，避免无意义地进 rAF。 */
      if (Math.abs(dist) < 1e-6 && Math.abs(s.velocity) < 1) {
        s.angle = target;
        s.velocity = 0;
        s.target = null;
      }
    } else {
      /* 没有采样（极少见）：只吸到当前正前方那张卡的居中角。 */
      s.velocity = 0;
      s.target = cardCenterNear(s, s.angle);
    }

    syncSlotContent(s, true);
    /* 还在惯性滑行/弹簧吸附时先不启动收环倒计时，等停稳再留足 HOLD_MS，绝不半路抢收 */
    if (s.target !== null) {
      clearCloseTimer();
      s.pendingClose = true;
    } else {
      s.pendingClose = false;
      scheduleClose(HOLD_MS);
    }
    wake();
  }

  /* ---------------- 覆盖层自己的事件 ---------------- */
  function onOverlayDown(e) {
    if (!active || active.closing) return;
    if (!e.isPrimary) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const t = e.target;
    if (t && t.closest && t.closest('.hcc__bar, .hcc__drawer')) return;
    trackPointer(e);
    active.suppressClick = false;
    const card = t && t.closest ? t.closest('.hcc__card') : null;
    clearCloseTimer();
    beginPress(e, card, 'overlay');
  }

  const PARALLAX_PRESETS = new Set(['parallax', 'infinite-gallery', 'lenticular', 'tilted-tiles']);
  function onOverlayMove(e) {
    const s = active;
    if (!s || s.closing || s.dragging) return;
    if (!PARALLAX_PRESETS.has(s.preset)) return;
    s.px = clamp((e.clientX / Math.max(1, s.vw) - 0.5) * 2, -1, 1);
    s.py = clamp((e.clientY / Math.max(1, s.vh) - 0.5) * 2, -1, 1);
    wake();
  }

  function onOverlayClick(e) {
    const s = active;
    if (!s || s.closing) return;
    const t = e.target;
    if (t && t.closest && t.closest('.hcc__bar, .hcc__drawer')) return;

    if (s.suppressClick) {
      s.suppressClick = false;
      e.stopPropagation();
      e.preventDefault();
      return;
    }

    const card = t && t.closest ? t.closest('.hcc__card') : null;
    if (card) selectCard(card.dataset.key);
    else closeRing(true);                    // 点空白：立即收回
  }

  function onWheel(e) {
    const s = active;
    if (!s || s.closing) return;
    if (e.target && e.target.closest && e.target.closest('.hcc__bar, .hcc__drawer')) return;
    e.preventDefault();

    const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (!d) return;

    clearCloseTimer();
    if (s.n <= 1 || (press && press.moved)) { scheduleClose(HOLD_MS); return; }
    /* 滚轮是用户主动输入：直接改 angle，滚轮停下 160ms 后再按真实槽位吸附。 */
    s.dragging = false;
    s.target = null;
    s.velocity = clamp(d * s.perPixel * 30, -MAX_V, MAX_V);
    s.angle += d * s.perPixel;

    clearTimeout(s.wheelTimer);
    s.wheelTimer = setTimeout(() => {
      if (!active || active !== s || s.closing) return;
      s.wheelTimer = 0;
      s.target = cardCenterNear(s, s.angle + s.velocity * TAU * 0.55);
      const dist = s.target - s.angle;
      if (dist !== 0 && Math.sign(s.velocity) !== Math.sign(dist)) s.velocity = 0;
      if (Math.abs(dist) < 0.004) {
        s.angle = s.target;
        s.target = null;
        s.velocity = 0;
      }
      wake();
    }, 160);

    scheduleClose(HOLD_MS);
    wake();
  }

  function selectCard(key) {
    const isImm = !!(active && active.isImm);
    if (active) active.selectedKey = key;
    if (!isImm) lastFrontKey = key;          // 大厅跑马带记住上次选中的卡
    const selected=active;
    closeRing(true, () => {
      if(selected.stale)return;
      const orig=findOriginal(key,isImm);
      /* 直接触发原卡片的 click：复用 app.js 里的跑马带 / 沉浸抽屉点歌逻辑。 */
      if (orig && orig.isConnected) orig.click();
    });
  }

  /* ---------------- 全局拦截 ---------------- */
  function suppressDocClick() {
    docSuppressClick = true;
    clearTimeout(docSuppressTimer);
    /* 覆盖触屏浏览器 300ms 左右的延迟 click；环内点击不受影响
       （onDocClickCapture 对 .hcc 内的 target 直接放行）。 */
    docSuppressTimer = setTimeout(() => { docSuppressClick = false; }, 400);
  }

  function onDocPointerDown(e) {
    if (active || press) return;
    if (reduceMotion) return;                // 减少动态：完全不展开，保留原拖拽/点击
    if (!e.isPrimary) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;

    const t = e.target;
    if (!t || !t.closest) return;
    const card = t.closest('.marq__card, .imm-card');
    if (!card) return;
    const immRoot = card.classList.contains('imm-card') ? card.closest(IMM_SEL) : null;
    const root = immRoot || card.closest(MARQ_SEL);
    if (!root || root.classList.contains('is-empty')) return;
    if (root.classList.contains('is-hcc-faded')) return;

    trackPointer(e);
    if (immRoot) cancelImmSeek();
    /* 拦住宿主跑马带冒泡阶段的 pointerdown：不会进入自己的拖动状态；
       click 仍由浏览器正常合成。 */
    e.stopImmediatePropagation();
    ensureCss();
    /* 大厅跑马带按下就开始逐帧补卡（不阻塞这一帧）。 */

    beginPress(e, card, 'marquee');
  }

  function onDocClickCapture(e) {
    if (!docSuppressClick) return;
    const t = e.target;
    if (t && t.closest && t.closest('.hcc')) return;   // 环里的点击归覆盖层
    docSuppressClick = false;
    clearTimeout(docSuppressTimer);
    e.stopImmediatePropagation();
    e.preventDefault();
  }

  function onKeyDown(e) {
    if (!active || active.closing) return;
    if (e.key === 'Escape' || e.key === 'Esc') {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (active.drawerOpen) setDrawerOpen(false);
      else closeRing(true);
      return;
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      e.stopImmediatePropagation();
      const s = active;
      if (!s || s.n <= 1) return;
      clearCloseTimer();
      const dir = e.key === 'ArrowLeft' ? 1 : -1;
      const baseAngle = s.target !== null ? s.target : s.angle;
      s.target = cardCenterNear(s, baseAngle + dir * s.step);
      scheduleClose(HOLD_MS);
      wake();
      return;
    }
  }

  function onVisibility() {
    if (!document.hidden) wake();
  }

  function onResize() {
    if (active && !active.closing) closeRing(true);
  }

  /* ---------------- 启动 ---------------- */
  function setupRingPicker() {
    const root = document.getElementById('ring-settings');
    if (!root) return;
    const get = sel => root.querySelector(sel);
    const stage = get('.rp-stage'), list = get('.rp-list'), tabs = get('.rp-tabs'), apply = get('.rp-apply');
    let chosen = getPresetMeta(currentPreset), cat='all', drag=null, animation=0;
    const n=18, step=360/n;
    const model={preview:true,overlay:stage,camera:get('.hcc__camera'),ring:get('.hcc__ring'),
      slots:[],n,step,angle:0,pitch:0,px:0,py:0,spinVel:0,introAt:-10000,morphAt:0};
    const titles=['落日航线','蓝色时刻','午夜电台','风的来信','山海之间','星光回声','霓虹街角','海岸公路','晨雾'];
    for(let k=0;k<n;k++){
      const el=document.createElement('div');
      el.className='hcc__slot';
      el.style.setProperty('--tone',String((k*137+13)%360));
      el.innerHTML='<span class="hcc__vinyl"><span class="hcc__vinyl-disc"></span></span>'+
        '<div class="hcc__card"><span class="marq__art"><i></i></span><b>'+titles[k%titles.length]+'</b></div><i class="hcc__shade"></i>';
      model.ring.append(el);
      model.slots.push({el,base:k*step,shade:el.lastElementChild,isFront:false});
    }
    function draw(){render(performance.now(),model);}
    function resize(){
      const vw=stage.clientWidth,vh=stage.clientHeight;
      if(!vw||!vh)return;
      const cardW=Math.min(118,vw*.26,vh*.50);
      Object.assign(model,{vw,vh,cardW,cardH:cardW+22,R:cardW*1.14/(step*TO_RAD)});
      stage.style.setProperty('--hcc-card-w',cardW+'px');
      stage.style.setProperty('--hcc-card-h',model.cardH+'px');
      draw();
    }
    function settle(target){
      cancelAnimationFrame(animation);
      const start=model.angle, t0=performance.now();
      function frame(t){
        const f=reduceMotion?1:clamp((t-t0)/340,0,1);
        model.angle=lerp(start,target,easeOutCubic(f));
        draw();
        if(f<1)animation=requestAnimationFrame(frame);
      }
      animation=requestAnimationFrame(frame);
    }
    tabs.innerHTML=PRESET_CATS.map(c=>'<button type="button" data-cat="'+c.key+'">'+(c.key==='all'?'全部 52':c.name)+'</button>').join('');
    list.innerHTML=PRESETS.map(p=>'<button type="button" data-id="'+p.id+'" data-family="'+p.cat+'"><small>'+p.num+'</small>'+p.name+'</button>').join('');
    function update(p,animate){
      chosen=p;
      stage.dataset.fx=p.fx;
      stage.dataset.preset=p.id;
      Object.assign(model,{preset:p.id,depthFade:p.depthFade,tilt:p.tilt,targetTilt:p.tilt});
      get('.rp-actions strong').textContent=p.num+' · '+p.name;
      apply.disabled=currentPreset===p.id;
      apply.textContent=apply.disabled?'已应用':'应用';
      for(const b of tabs.children)b.setAttribute('aria-pressed',String(cat===b.dataset.cat));
      for(const b of list.children){
        b.hidden=cat!=='all'&&cat!==b.dataset.family;
        b.setAttribute('aria-pressed',String(p.id===b.dataset.id));
        b.classList.toggle('saved',b.dataset.id===currentPreset);
      }
      resize();
      if(animate)settle(Math.round(model.angle/step)*step-step);
    }
    function select(p){
      update(p,true);
      const btn=get('[data-id="'+p.id+'"]');
      const y=btn.getBoundingClientRect().top-list.getBoundingClientRect().top;
      if(y<0||y+btn.offsetHeight>list.clientHeight)list.scrollTop+=y-list.clientHeight/2+btn.offsetHeight/2;
    }
    function cycle(delta){
      const options=PRESETS.filter(p=>cat==='all'||p.cat===cat);
      select(options[modIndex(options.indexOf(chosen)+delta,options.length)]);
    }
    root.addEventListener('click',e=>{
      const b=e.target.closest('button');if(!b)return;
      if(b.dataset.cat){
        cat=b.dataset.cat;list.scrollTop=0;
        select(cat==='all'||chosen.cat===cat?chosen:PRESETS.find(p=>p.cat===cat));
      }else if(b.dataset.id)select(getPresetMeta(b.dataset.id));
      else if(b.dataset.step)cycle(Number(b.dataset.step));
      else if(b===apply){setPreset(chosen.id,false);update(chosen,false);}
    });
    stage.onpointerdown=e=>{
      if(!e.isPrimary||e.button!==0)return;
      cancelAnimationFrame(animation);
      drag={x:e.clientX,angle:model.angle,id:e.pointerId};
      stage.setPointerCapture(e.pointerId);
    };
    stage.onpointermove=e=>{
      if(!drag||drag.id!==e.pointerId)return;
      model.angle=drag.angle+(e.clientX-drag.x)*step/(model.cardW*1.14);
      model.spinVel=clamp(e.movementX*32,-480,480);
      model.px=e.offsetX/stage.clientWidth-.5;
      model.py=e.offsetY/stage.clientHeight-.5;
      draw();
    };
    stage.onlostpointercapture=()=>{
      drag=null;model.spinVel=model.px=model.py=0;
      settle(Math.round(model.angle/step)*step);
    };
    stage.onkeydown=e=>{
      if(!['ArrowLeft','ArrowRight'].includes(e.key))return;
      e.preventDefault();settle(model.angle+(e.key==='ArrowRight'?-step:step));
    };
    update(chosen,false);
    new ResizeObserver(resize).observe(stage);
    new MutationObserver(()=>{
      if(document.body.dataset.view!=='settings'){
        cat='all';update(getPresetMeta(currentPreset),false);list.scrollTop=0;
      }
    }).observe(document.body,{attributes:true,attributeFilter:['data-view']});
  }

  function init() {
    ensureCss();
    setupRingPicker();
    const root = getMarq();
    if (root) {
      /* 平台切换 / 跑马带重绘：app.js 切换歌单或来源时一律替换 #hall-marq 直接子节点（innerHTML）。
         这里绝不能开 subtree: true，否则分批追加卡片（marqAppendBatch 往 .marq__seg 末尾插卡）
         会误触发 observer，直接打断用户正在进行的拖动并强行收环！ */
      marqObserver = new MutationObserver(() => {
        /* 卡片集整体换了：旧的卡片 key 不再是同一首歌，别拿它当重开 anchor。 */
        lastFrontKey = null;
        if (active) active.stale = true;
        if (press) detachPress();
        if (active && !active.closing) closeRing(true);
      });
      marqObserver.observe(root, { childList: true });
    }

    const imm = getImm();
    if (imm) {
      imm.addEventListener('pointerdown', cancelImmSeek, { passive: true });
      imm.addEventListener('wheel', cancelImmSeek, { passive: true });
      immObserver = new MutationObserver(() => {
        if (active && active.isImm && active.closing) return;
        if (active && active.isImm) active.stale = true;
        if (press && press.card && press.card.classList.contains('imm-card')) detachPress();
        if (active && active.isImm && !active.closing) closeRing(true);
      });
      immObserver.observe(imm, { childList: true });
    }

    /* 展开期间 app.js 的真实 pointerleave 会被吞掉，保证 marqPaused 不被它重置
       （覆盖层出现在指针下面时浏览器会补一个 leave）。放在 document 的捕获阶段，
       无论 app.js 何时 bind，都一定先于它挂在 #hall-marq 上的监听执行。 */
    document.addEventListener('pointerleave', (e) => {
      if (!blockMarqLeave || !marq) return;
      if (e.target === marq || marq.contains(e.target)) e.stopImmediatePropagation();
    }, true);

    document.addEventListener('pointerdown', onDocPointerDown, true);
    document.addEventListener('pointermove', trackPointer, { passive: true });
    document.addEventListener('click', onDocClickCapture, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('resize', onResize);
    document.addEventListener('lizi:stage-edition', () => {
      if (active && !active.closing) closeRing(true);
    });

    const baseBack = window.__liziPhoneBack;
    if (typeof baseBack === 'function') {
      window.__liziPhoneBack = function () {
        if (active && !active.closing) {
          closeRing(true);
          return true;
        }
        return baseBack.apply(this, arguments);
      };
    }
  }

  window.LiziCircularRing = {
    presets: PRESETS.slice(),
    getPreset: () => currentPreset,
    setPreset: (id) => setPreset(id, false),
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();

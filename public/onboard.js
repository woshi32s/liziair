/* ==========================================================================
   开场引导（v8 首次配置版）
   --------------------------------------------------------------------------
   专为首次打开 LIZI 的用户设计，逻辑干净、三页走完即生效：
     0 欢迎页 —— 经典 LI/LIZI 变形动画 + 合规声明 +（手机端）画质建议：
                 「开始配置」进第 1 步；「先跳过，直接进」标记看过并保持当前设置。
     1 第 1 / 2 步 · 选平台 ——
                 多选要启用的音乐平台（网易云 / QQ / 酷狗 / 汽水 / 波点 / 本地音乐），
                 支持一键全选与实时查看登录状态；完成后真实写入 PlatVis 白名单
                 （lizi.platforms.v1 + 派发 lizi:platforms），大厅/搜索/选歌即时同步。
     2 第 2 / 2 步 · 选新老交互面板 ——
                 可视化双卡对比：
                   · 经典老面板（铺色大厅 · 传统布局）→ lizi.home.immersive = '0'
                   · 全新沉浸面板（沉浸形态 · 液态交互）→ lizi.home.immersive = '1'
                     并可细选新版入口样式（底部 · 液态三键 / 右上角 · 环形 / 右上角 · 列表）。
                 底部提供两个清晰收尾入口：
                   · 「完成并进入 LIZI」→ 保存全部配置，直接进入所选主界面并弹出轻量操作提示；
                   · 「先登录已选平台」→ 先保存配置，交棒给 LIZI_LOGIN_GUIDE 逐家扫码，
                     登录结束（或点「我已完成」）后自动进入所选主界面。

   状态存 localStorage['lizi.tour.v8']：{ seen:true, step:3, flow:4, ui, immMode }。
   全新用户（以及未经历过新版首次配置向导的用户）启动时自动弹出（?stage= 深链除外）；
   完成后不再打扰，随时可在「设置 → 引导 → 上手引导」重新打开（或地址栏加 ?tour=1）。
   ========================================================================== */

const LIZI_TOUR = (() => {
  const KEY = 'lizi.tour.v8';
  const AUTO_START = true;

  const PLAT_META = [
    { id: 'netease', name: '网易云音乐', logo: 'assets/platforms/netease.svg', color: '#e60026',
      desc: '每日推荐 · 歌单与红心收藏', online: true },
    { id: 'qq', name: 'QQ 音乐', logo: 'assets/platforms/qq.svg', color: '#31c27c',
      desc: '微信 / QQ 扫码同步歌单', online: true },
    { id: 'kugou', name: '酷狗音乐', logo: 'assets/platforms/kugou-mark.svg', color: '#009af3',
      desc: '扫码同步个人歌单与收藏', online: true },
    { id: 'qishui', name: '汽水音乐', logo: 'assets/platforms/qishui.svg', color: '#00d2a0',
      desc: '抖音授权 · 目前仅支持 30 秒试听', online: true },
    { id: 'bodian', name: '波点音乐', logo: 'assets/platforms/bodian.svg', color: '#ff6b4a',
      desc: '扫码登录 · 大陆网络可用', online: true },
    { id: 'local', name: '本地音乐', logo: 'assets/platforms/local.svg', color: '#3a3a3e',
      desc: '导入本机 MP3 / FLAC / 歌词，不上传', online: false },
  ];

  const IMM_MODE_LABEL = {
    'bottom-trio': '正下方',
    'top-list': '右上角',
  };

  let state = readState();

  let root, pages = [];
  let walkBtn, directBtn, pickList, platsAllBtn, back0Btn, nextUiBtn;
  let uiCardsBox, immSubBox, immOptsBox, summaryEl, back1Btn, finishLoginBtn, finishBtn;
  let deviceBox, deviceLine, deviceApply;

  let overlay = false;
  let phase = 0;               // 0 欢迎 | 1 选平台 | 2 选交互面板
  let awaitingLogin = false;
  let entryView = 'hall';
  let fadeTimer = 0;
  let pageTimer = 0;
  let toastTimer = 0;

  let chosenPlats = [];        // 勾选启用的平台 id
  let chosenUi = 'immersive';  // 'classic' | 'immersive'
  let chosenImmMode = 'bottom-trio';

  function readState() {
    try {
      const raw = JSON.parse(localStorage.getItem(KEY) || '{}');
      return {
        seen: !!(raw && raw.seen),
        step: Number.isFinite(Number(raw && raw.step)) ? Number(raw.step) : 0,
        flow: Number(raw && raw.flow) || 0,
        ui: (raw && raw.ui) || '',
        immMode: (raw && raw.immMode) || '',
      };
    } catch {
      return { seen: false, step: 0, flow: 0, ui: '', immMode: '' };
    }
  }

  function writeState() {
    try {
      localStorage.setItem(KEY, JSON.stringify({
        seen: !!state.seen,
        step: state.step,
        flow: 4,
        ui: state.ui || chosenUi,
        immMode: state.immMode || chosenImmMode,
      }));
    } catch { /* 隐私模式只保内存 */ }
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function viewNow() {
    return (document.body && document.body.dataset.view) || 'hall';
  }

  function showView(v) {
    if (!v || viewNow() === v) return;
    try {
      document.dispatchEvent(new CustomEvent('lizi:show', { detail: { view: v } }));
    } catch { /* 老内核 */ }
  }

  function readCurrentChoices() {
    /* 1) 当前已启用平台 */
    let list = null;
    try {
      if (window.LIZI_PLATVIS && typeof window.LIZI_PLATVIS.get === 'function') {
        list = Array.from(window.LIZI_PLATVIS.get());
      } else {
        const raw = localStorage.getItem('lizi.platforms.v1');
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) list = parsed;
        }
      }
    } catch { list = null; }
    const validIds = PLAT_META.map((p) => p.id);
    if (Array.isArray(list) && list.length) {
      chosenPlats = list.filter((id) => validIds.indexOf(id) !== -1);
    }
    if (!chosenPlats.length) {
      chosenPlats = ['netease', 'qq', 'kugou', 'qishui', 'bodian'];
    }

    /* 2) 当前交互面板（全新未设置过时默认高亮「全新沉浸面板」，方便一键体验） */
    let hasImmKey = false;
    let immOn = true;
    try {
      const v = localStorage.getItem('lizi.home.immersive');
      if (v === '0' || v === '1') {
        hasImmKey = true;
        immOn = v === '1';
      }
    } catch { /* ignore */ }
    if (!hasImmKey && window.__liziImmersiveHome && typeof window.__liziImmersiveHome.isOn === 'function' && state.seen) {
      immOn = !!window.__liziImmersiveHome.isOn();
    }
    chosenUi = immOn ? 'immersive' : 'classic';

    let mode = 'bottom-trio';
    try {
      const m = localStorage.getItem('lizi.imm.pickerMode');
      if (m === 'bottom-ring') mode = 'bottom-trio';
      else if (m === 'top-ring') mode = 'top-list';
      else if (m && IMM_MODE_LABEL[m]) mode = m;
    } catch { /* ignore */ }
    if (window.__liziImmersiveHome && typeof window.__liziImmersiveHome.mode === 'function') {
      const m2 = window.__liziImmersiveHome.mode();
      if (m2 && IMM_MODE_LABEL[m2]) mode = m2;
    }
    chosenImmMode = mode;
  }

  function isLoggedIn(id) {
    const G = window.LIZI_LOGIN_GUIDE;
    return !!(G && typeof G.loggedIn === 'function' && G.loggedIn(id));
  }

  function unloggedOnlineSelected() {
    return chosenPlats.filter((id) => {
      const meta = PLAT_META.find((p) => p.id === id);
      return meta && meta.online && !isLoggedIn(id);
    });
  }

  /* --------------------------------------------------------------------------
     页面切换与渲染
     -------------------------------------------------------------------------- */
  function resetWelcomeAnim() {
    const p0 = pages[0];
    if (!p0) return;
    p0.classList.add('is-reset');
    void p0.offsetWidth;
    p0.classList.remove('is-reset');
  }

  function goPage(nextPhase) {
    if (!overlay) return;
    clearTimeout(pageTimer);
    const prev = phase;
    phase = nextPhase;
    root.classList.toggle('is-pick', nextPhase > 0);
    pages.forEach((p, idx) => {
      if (!p) return;
      if (idx === nextPhase) {
        p.hidden = false;
        p.setAttribute('aria-hidden', 'false');
        p.scrollTop = 0;
        p.classList.remove('is-live');
        if (idx === 0) resetWelcomeAnim();
        void p.offsetWidth;
        requestAnimationFrame(() => {
          if (overlay && phase === idx) p.classList.add('is-live');
        });
      } else {
        p.classList.remove('is-live');
        p.setAttribute('aria-hidden', 'true');
        if (idx === prev) {
          pageTimer = setTimeout(() => {
            if (overlay && phase !== idx && p) p.hidden = true;
          }, 240);
        } else {
          p.hidden = true;
        }
      }
    });

    if (nextPhase === 1) {
      buildPlateList();
    } else if (nextPhase === 2) {
      syncUiStep();
    }
  }

  function buildPlateList() {
    if (!pickList) return;
    pickList.innerHTML = PLAT_META.map((p, i) => {
      const on = chosenPlats.indexOf(p.id) !== -1;
      const logged = p.online && isLoggedIn(p.id);
      const sub = logged ? '已登录 · 可直接听歌单与收藏' : p.desc;
      return `<button class="tour__plat" type="button" data-id="${esc(p.id)}"
              aria-pressed="${on ? 'true' : 'false'}" style="--i:${i};--plat-c:${esc(p.color)}">
        <span class="tour__platlogo">${p.logo
          ? `<img src="${esc(p.logo)}" alt="">`
          : `<b>${esc(p.name.slice(0, 1))}</b>`}</span>
        <span class="tour__plattxt">
          <b>${esc(p.name)}${logged ? '<em class="tour__platbadge">已登录</em>' : ''}</b>
          <i>${esc(sub)}</i>
        </span>
        <span class="tour__platcheck" aria-hidden="true">✓</span>
      </button>`;
    }).join('');
    syncPlatStepBtns();
  }

  function syncPlatStepBtns() {
    const n = chosenPlats.length;
    if (nextUiBtn) {
      nextUiBtn.disabled = n === 0;
      nextUiBtn.textContent = n ? `下一步：选交互面板（已选 ${n} 家）` : '请至少选 1 个平台';
    }
    if (platsAllBtn) {
      platsAllBtn.textContent = n >= PLAT_META.length ? '仅保留常用' : '全选';
    }
  }

  function syncUiStep() {
    if (uiCardsBox) {
      uiCardsBox.querySelectorAll('[data-ui]').forEach((card) => {
        const on = card.getAttribute('data-ui') === chosenUi;
        card.setAttribute('aria-checked', String(on));
        card.classList.toggle('is-on', on);
      });
    }
    if (immSubBox) {
      immSubBox.hidden = chosenUi !== 'immersive';
    }
    if (immOptsBox) {
      immOptsBox.querySelectorAll('[data-imm-opt]').forEach((b) => {
        const on = b.getAttribute('data-imm-opt') === chosenImmMode;
        b.setAttribute('aria-checked', String(on));
        b.classList.toggle('is-on', on);
      });
    }
    if (summaryEl) {
      const names = chosenPlats.map((id) => {
        const m = PLAT_META.find((p) => p.id === id);
        return m ? m.name.replace(/音乐$/, '') : id;
      });
      const platTxt = names.length <= 3
        ? names.join(' · ')
        : `${names.slice(0, 3).join(' · ')} 等 ${names.length} 家`;
      const uiTxt = chosenUi === 'immersive'
        ? `全新沉浸面板（${IMM_MODE_LABEL[chosenImmMode] || '底部 · 液态三键'}）`
        : '经典老面板（铺色大厅）';
      summaryEl.textContent = `当前配置：${platTxt}  /  ${uiTxt}`;
    }
    if (finishLoginBtn) {
      const need = unloggedOnlineSelected();
      finishLoginBtn.hidden = need.length === 0;
      if (need.length) {
        finishLoginBtn.textContent = `先扫码登录（${need.length} 家）`;
      }
    }
  }

  /* --------------------------------------------------------------------------
     真实落盘 + 路由进入
     -------------------------------------------------------------------------- */
  function applySelections() {
    /* 1) 平台白名单：若用户之前已开启自定义 HTTP API（custom），保留之 */
    const nextPlats = chosenPlats.slice();
    try {
      if (window.LIZI_PLATVIS && window.LIZI_PLATVIS.has && window.LIZI_PLATVIS.has('custom')) {
        nextPlats.push('custom');
      }
    } catch { /* ignore */ }
    if (window.LIZI_PLATVIS && typeof window.LIZI_PLATVIS.set === 'function') {
      window.LIZI_PLATVIS.set(nextPlats);
    } else {
      try { localStorage.setItem('lizi.platforms.v1', JSON.stringify(nextPlats)); } catch { /* ignore */ }
      try { document.dispatchEvent(new CustomEvent('lizi:platforms', { bubbles: true })); } catch { /* ignore */ }
    }

    /* 2) 新老交互面板 + 沉浸入口模式 */
    const immOn = chosenUi === 'immersive';
    if (window.__liziImmersiveHome && typeof window.__liziImmersiveHome.setConfig === 'function') {
      window.__liziImmersiveHome.setConfig(immOn, chosenImmMode);
    } else {
      try {
        localStorage.setItem('lizi.home.immersive', immOn ? '1' : '0');
        localStorage.setItem('lizi.imm.pickerMode', chosenImmMode);
      } catch { /* ignore */ }
    }

    /* 3) 引导完成标记 */
    state.seen = true;
    state.step = 3;
    state.flow = 4;
    state.ui = chosenUi;
    state.immMode = chosenImmMode;
    writeState();
    paintSettingsRow();
  }

  function showToast(text) {
    if (!text) return;
    clearTimeout(toastTimer);
    let el = document.getElementById('tour-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'tour-toast';
      el.className = 'tour-toast';
      el.setAttribute('role', 'status');
      document.body.appendChild(el);
    }
    el.textContent = text;
    el.hidden = false;
    void el.offsetWidth;
    el.classList.add('is-on');
    toastTimer = setTimeout(() => {
      el.classList.remove('is-on');
      setTimeout(() => { if (!el.classList.contains('is-on')) el.hidden = true; }, 260);
    }, 3400);
  }

  function enterChosenHome(fromLogin) {
    let wantStage = false;
    try { wantStage = localStorage.getItem('lizi.boot.page') === 'stage'; } catch { wantStage = false; }
    if (wantStage && chosenUi === 'immersive' && window.__liziImmersiveHome && typeof window.__liziImmersiveHome.enter === 'function') {
      window.__liziImmersiveHome.enter();
      let isTouch = false;
      try { isTouch = matchMedia('(pointer: coarse)').matches || !!window.__liziAndroid; }
      catch { isTouch = !!window.__liziAndroid; }
      const tip = chosenImmMode === 'bottom-trio'
        ? (isTouch
          ? '已进入全新沉浸模式 · 点击或左右滑动底部三键选歌、播控与换形态'
          : '已进入全新沉浸模式 · 鼠标悬停底部胶囊选歌、播控与换形态，滚轮翻面可进工具箱')
        : '已进入全新沉浸模式 · 点右上角播放卡展开歌单与选歌';
      setTimeout(() => showToast(fromLogin ? '登录完成 · ' + tip : tip), 360);
    } else {
      showView('hall');
      const tip = chosenUi === 'immersive'
        ? '已进入主页 · 点击歌曲进入形态即可体验液态交互，随时可在「设置 → 外观」调整启动默认页'
        : '已进入经典铺色大厅 · 随时可在「设置 → 外观」切换沉浸交互与启动默认页';
      setTimeout(() => showToast(fromLogin ? '登录完成 · ' + tip : tip), 360);
    }
  }

  function closeOverlay(restore) {
    if (!overlay) return;
    overlay = false;
    phase = 0;
    clearTimeout(pageTimer);
    clearTimeout(fadeTimer);
    if (root) root.classList.remove('is-on', 'is-pick');
    fadeTimer = setTimeout(() => {
      if (overlay || !root) return;
      root.hidden = true;
      pages.forEach((p, idx) => {
        if (!p) return;
        p.classList.remove('is-live');
        p.hidden = idx !== 0;
        p.setAttribute('aria-hidden', idx === 0 ? 'false' : 'true');
      });
    }, 300);
    if (restore && viewNow() !== entryView) showView(entryView);
  }

  function enterDirect() {
    if (!overlay) return;
    state.seen = true;
    state.step = 3;
    state.flow = 4;
    writeState();
    paintSettingsRow();
    closeOverlay(false);
  }

  function finishSetup(withLogin) {
    if (!overlay) return;
    if (!chosenPlats.length) {
      goPage(1);
      return;
    }
    applySelections();
    const needLogin = withLogin ? unloggedOnlineSelected() : [];
    closeOverlay(false);

    if (needLogin.length && window.LIZI_LOGIN_GUIDE && typeof window.LIZI_LOGIN_GUIDE.open === 'function') {
      awaitingLogin = true;
      setTimeout(() => {
        if (!awaitingLogin) return;
        const G = window.LIZI_LOGIN_GUIDE;
        if (G.active) { try { G.close(); } catch { /* noop */ } }
        const ok = G.open(true, needLogin, {
          fromTour: true,
          onDone: () => {
            if (!awaitingLogin) return;
            awaitingLogin = false;
            enterChosenHome(true);
          },
        });
        if (ok === false && awaitingLogin) {
          awaitingLogin = false;
          enterChosenHome(false);
        }
      }, 260);
      return;
    }
    setTimeout(() => enterChosenHome(false), 180);
  }

  /* --------------------------------------------------------------------------
     设置页那行 / 打开 / 首次自动弹出
     -------------------------------------------------------------------------- */
  function paintSettingsRow() {
    const val = document.getElementById('set-tour');
    if (!val) return;
    if (!state.seen) {
      val.textContent = '还没配置';
      return;
    }
    let immOn = false;
    try { immOn = localStorage.getItem('lizi.home.immersive') === '1'; } catch { /* ignore */ }
    val.textContent = immOn ? '已配置 · 沉浸面板（可重配）' : '已配置 · 经典大厅（可重配）';
  }

  function open() {
    if (!root || overlay || awaitingLogin) return;
    if (window.LIZI_LOGIN_GUIDE && window.LIZI_LOGIN_GUIDE.active) {
      try { window.LIZI_LOGIN_GUIDE.close(); } catch { /* noop */ }
    }
    state = readState();
    entryView = viewNow();
    readCurrentChoices();

    overlay = true;
    phase = 0;
    root.hidden = false;
    root.classList.remove('is-on', 'is-pick');
    pages.forEach((p, idx) => {
      if (!p) return;
      p.hidden = idx !== 0;
      p.classList.remove('is-live');
      p.setAttribute('aria-hidden', idx === 0 ? 'false' : 'true');
    });
    void root.offsetWidth;
    requestAnimationFrame(() => {
      if (!overlay) return;
      root.classList.add('is-on');
      goPage(0);
    });
    paintSettingsRow();
  }

  function maybeAutoStart() {
    let force = false;
    try {
      const sp = new URLSearchParams(location.search);
      if (sp.get('stage')) return;
      force = sp.get('tour') === '1';
    } catch { /* ignore */ }
    if (state.seen && !force) return;
    let ticks = 0;
    const timer = setInterval(() => {
      const G = window.LIZI_LOGIN_GUIDE;
      if (G && G.active) { ticks = 0; return; }
      ticks++;
      const v = viewNow();
      const ready = v === 'hall' || v === 'stage';
      if (!ready && ticks <= 36) return;
      clearInterval(timer);
      setTimeout(() => {
        if ((!state.seen || force) && !overlay && !awaitingLogin
          && !(window.LIZI_LOGIN_GUIDE && window.LIZI_LOGIN_GUIDE.active)) {
          open();
        }
      }, 550);
    }, 200);
  }

  /* 设备配置推荐（触屏手机专属，保留原能力） */
  function paintDeviceCard() {
    deviceBox = document.getElementById('tour-device');
    deviceLine = document.getElementById('tour-device-line');
    deviceApply = document.getElementById('tour-device-apply');
    if (!deviceBox || !deviceLine || !deviceApply) return;
    let coarse = false;
    try { coarse = matchMedia('(pointer: coarse)').matches; } catch { coarse = false; }
    if (!coarse && !window.__liziAndroid) return;
    try { if (localStorage.getItem('lizi.picture.v1')) return; } catch { /* ignore */ }
    const P = window.LIZI_PICTURE;
    if (!P || typeof P.deviceProfile !== 'function') return;
    let prof = null;
    try { prof = P.deviceProfile(); } catch { prof = null; }
    if (!prof || !prof.rec) return;

    const tierName = prof.tier === 'low' ? '入门' : prof.tier === 'high' ? '旗舰' : '中端';
    const bits = [];
    if (prof.cores) bits.push(prof.cores + ' 核');
    if (prof.mem) bits.push(prof.mem + 'GB 内存');
    if (prof.longSide) bits.push(prof.longSide + 'px');
    deviceLine.textContent = '检测到' + tierName + '机型'
      + (bits.length ? '（' + bits.join(' · ') + '）' : '')
      + '，建议形态渲染 ' + Math.round(prof.rec.scale * 100) + '% · 帧率 '
      + (prof.rec.fps ? prof.rec.fps : '不限')
      + '。只在形态画面生效，之后可在设置 → 画质 里改。';
    deviceBox.hidden = false;
    deviceApply.addEventListener('click', () => {
      try { P.applyGlobal({ scale: prof.rec.scale, fps: prof.rec.fps }); } catch { /* ignore */ }
      deviceApply.textContent = '已应用';
      deviceApply.disabled = true;
    }, { once: true });
  }

  function init() {
    root = document.getElementById('tour');
    if (!root) return;
    pages = [
      root.querySelector('[data-page="0"]'),
      root.querySelector('[data-page="1"]'),
      root.querySelector('[data-page="2"]'),
    ];
    walkBtn = document.getElementById('tour-walk');
    directBtn = document.getElementById('tour-direct');
    pickList = document.getElementById('tour-plats');
    platsAllBtn = document.getElementById('tour-plats-all');
    back0Btn = document.getElementById('tour-back-0');
    nextUiBtn = document.getElementById('tour-next-ui');
    uiCardsBox = document.getElementById('tour-ui-cards');
    immSubBox = document.getElementById('tour-imm-sub');
    immOptsBox = document.getElementById('tour-imm-opts');
    summaryEl = document.getElementById('tour-summary');
    back1Btn = document.getElementById('tour-back-1');
    finishLoginBtn = document.getElementById('tour-finish-login');
    finishBtn = document.getElementById('tour-finish');

    if (!pages[0] || !pages[1] || !pages[2]) return;

    if (walkBtn) walkBtn.addEventListener('click', () => goPage(1));
    if (directBtn) directBtn.addEventListener('click', enterDirect);
    if (back0Btn) back0Btn.addEventListener('click', () => goPage(0));
    if (nextUiBtn) {
      nextUiBtn.addEventListener('click', () => {
        if (!nextUiBtn.disabled) goPage(2);
      });
    }
    if (back1Btn) back1Btn.addEventListener('click', () => goPage(1));
    if (finishBtn) finishBtn.addEventListener('click', () => finishSetup(false));
    if (finishLoginBtn) finishLoginBtn.addEventListener('click', () => finishSetup(true));

    if (platsAllBtn) {
      platsAllBtn.addEventListener('click', () => {
        if (chosenPlats.length >= PLAT_META.length) {
          chosenPlats = ['netease', 'qq'];
        } else {
          chosenPlats = PLAT_META.map((p) => p.id);
        }
        buildPlateList();
      });
    }

    if (pickList) {
      pickList.addEventListener('click', (e) => {
        const b = e.target && e.target.closest ? e.target.closest('[data-id]') : null;
        if (!b || !pickList.contains(b)) return;
        const id = b.dataset.id;
        const i = chosenPlats.indexOf(id);
        if (i >= 0) chosenPlats.splice(i, 1);
        else chosenPlats.push(id);
        b.setAttribute('aria-pressed', i >= 0 ? 'false' : 'true');
        syncPlatStepBtns();
      });
    }

    if (uiCardsBox) {
      uiCardsBox.addEventListener('click', (e) => {
        const c = e.target && e.target.closest ? e.target.closest('[data-ui]') : null;
        if (!c) return;
        const u = c.getAttribute('data-ui');
        if (u !== 'classic' && u !== 'immersive') return;
        chosenUi = u;
        syncUiStep();
      });
    }

    if (immOptsBox) {
      immOptsBox.addEventListener('click', (e) => {
        const b = e.target && e.target.closest ? e.target.closest('[data-imm-opt]') : null;
        if (!b) return;
        const m = b.getAttribute('data-imm-opt');
        if (!m || !IMM_MODE_LABEL[m]) return;
        chosenImmMode = m;
        syncUiStep();
      });
    }

    window.addEventListener('keydown', (e) => {
      if (!overlay) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        if (phase > 0) goPage(phase - 1);
        else enterDirect();
      }
    });

    const row = document.getElementById('row-tour');
    if (row) row.addEventListener('click', () => open());

    paintSettingsRow();
    paintDeviceCard();
    if (AUTO_START) maybeAutoStart();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();

  return {
    open,
    close() {
      if (awaitingLogin) {
        awaitingLogin = false;
        if (window.LIZI_LOGIN_GUIDE && window.LIZI_LOGIN_GUIDE.active) {
          try { window.LIZI_LOGIN_GUIDE.close(); } catch { /* noop */ }
        }
        return;
      }
      if (!overlay) return;
      state.seen = true;
      writeState();
      paintSettingsRow();
      closeOverlay(true);
    },
    get running() { return overlay || awaitingLogin; },
    get step() { return state.step; },
  };
})();

window.LIZI_TOUR = LIZI_TOUR;

/* ==========================================================================
   首次登录引导 —— 选平台 → 切设置页 → 圈出登录行 → 叫出二维码 → 等扫码
   --------------------------------------------------------------------------
   只模拟点击现有按钮（#set-account-login / #qq-login / …），不复制登录逻辑；
   也不改 app.js。只在开场引导、以及设置里的「重看登录引导」主动调用时出现。
   2026-11-22 修：删掉「第一次点登录就拦去选择层」的捕获监听 —— 设置页点
   登录必须直接叫出该平台自己的二维码，不能先弹引导界面。

   open(force, platformId, opts)：开场引导的「选平台 → 登录」会把勾选的平台
   排成队列传进来（platformId 可以是数组）。这时跳过多余的选择层，按顺序
   一家一家走同一个「切设置页 → 圈行 → 二维码」流程；一家完成/跳过就接
   下一家。登录层旁边常驻「我已完成」（#lguide-all），随时能收尾。
   opts.onDone 在队列结束（走完 / 我已完成 / Esc / 离开设置页）时回调一次，
   开场引导据此回大厅继续后面的聚光灯步骤；普通用法不传 opts，行为照旧。
   ========================================================================== */
const LIZI_LOGIN_GUIDE = (() => {
  const KEY = 'lizi.loginGuide.v1';

  const PLATFORMS = [
    { id: 'netease', name: '网易云音乐', logo: 'assets/platforms/netease.svg',
      how: '扫码登录，或粘贴 MUSIC_U Cookie',
      btn: 'set-account-login', state: 'set-account', row: '[data-src-row="netease"]' },
    { id: 'qq', name: 'QQ 音乐', logo: 'assets/platforms/qq.svg',
      how: '扫码登录（QQ 音乐 / QQ / 微信）',
      btn: 'qq-login', state: 'qq-state', row: '[data-src-row="qq"]' },
    { id: 'kugou', name: '酷狗音乐', logo: 'assets/platforms/kugou-mark.svg',
      how: '扫码登录 · 会弹出二维码面板',
      btn: 'kugou-login', state: 'kugou-state', row: '[data-src-row="kugou"]' },
    { id: 'qishui', name: '汽水音乐', logo: 'assets/platforms/qishui.svg',
      how: '扫码登录（抖音授权）· 需本机 Node 24',
      btn: 'qishui-login', state: 'qishui-state', row: '[data-src-row="qishui"]' },
    { id: 'bodian', name: '波点音乐', logo: 'assets/platforms/bodian.svg',
      how: '扫码登录 · 仅大陆网络',
      btn: 'bodian-login', state: 'bodian-state', row: '[data-src-row="bodian"]' },
  ];

  let root, panel, list, ring, tip, tipStep, tipTitle, tipDesc, tipDone, tipSkip, laterBtn, allBtn;
  let active = false, step = 0, chosen = null;
  let queue = [], qi = 0, queueOn = false, onDone = null, didLogin = false;
  let timers = [], poll = 0;

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const after = (ms, fn) => { timers.push(setTimeout(fn, ms)); };
  const clearTimers = () => { for (const t of timers) clearTimeout(t); timers = []; };
  const isShown = (el) => {
    if (!el || el.hidden || !el.getBoundingClientRect) return false;
    const b = el.getBoundingClientRect();
    return b.width > 0.5 && b.height > 0.5;
  };

  const seen = () => { try { return !!localStorage.getItem(KEY); } catch { return false; } };
  const stateText = (id) => {
    const el = document.getElementById(id);
    return el ? String(el.textContent || '').trim() : '';
  };
  /* 只有「确实登录着」才算。等待扫码（登录已在进行）也按已登录跳过引导；
     登录已失效 / 未登录 / 未连接 / 空文本一律算没登录。 */
  const stateLogged = (id) => {
    const t = stateText(id);
    return !!t && t !== '未登录' && t !== '未连接' && t !== '登录已失效';
  };
  const loggedIn = (p) => {
    /* 也可以直接传平台 id（onboard 的选平台行只拿得到 id） */
    if (typeof p === 'string') p = PLATFORMS.find((x) => x.id === p);
    if (!p) return false;
    if (stateLogged(p.state)) return true;
    return p.id === 'kugou' && stateLogged('kugou-lite-state');
  };
  /* 对外：至少有一家登录着（或大厅已在铺色态）。给开场引导判断
     「第 4、5 步有没有必要走」用。 */
  const signedIn = () => anyLoggedIn() || hallPlatActive();
  const anyLoggedIn = () => PLATFORMS.some(loggedIn);
  /* 状态文字在冷启动时可能还没刷出来（先显示「未连接」）。大厅进入铺色态
     本身就是「至少有一家登录过」的可靠信号，补这一条避免给已登录用户弹引导。 */
  const hallPlatActive = () => {
    const rail = document.getElementById('hall-rail');
    return !!(rail && rail.classList.contains('is-plat'));
  };
  const hasSession = () => anyLoggedIn() || hallPlatActive();

  /* 扫码成功要更严格：QQ / 酷狗 / 汽水 / 波点会先显示「等待扫码」，
     不能把等待当成已登录；网易云登录后直接显示昵称，只排掉「未登录」。 */
  const loggedInStrict = (p) => {
    const check = (id) => {
      const t = stateText(id);
      if (!t) return false;
      return p.id === 'netease' ? t !== '未登录' : t.startsWith('已登录');
    };
    if (check(p.state)) return true;
    return p.id === 'kugou' && check('kugou-lite-state');
  };

  function paintRows() {
    const el = document.getElementById('set-login-guide');
    if (el) el.textContent = seen() ? '已看过 · 可重看' : '还没看过';
  }

  function markSeen() {
    try { localStorage.setItem(KEY, '1'); } catch { /* 隐私模式 */ }
    paintRows();
  }

  function renderList() {
    if (!list) return;
    list.innerHTML = PLATFORMS.map((p) => `
      <button class="lguide__plat" type="button" data-plat="${p.id}">
        <span class="lguide__logo"><img src="${p.logo}" alt=""></span>
        <span class="lguide__txt"><b>${p.name}</b><i>${p.how}</i></span>
        <span class="lguide__go" aria-hidden="true">→</span>
      </button>`).join('');
  }

  function paintTip(n, title, desc, doneText, skipText) {
    if (!tip) return;
    tipStep.textContent = n;
    tipTitle.textContent = title;
    tipDesc.textContent = desc;
    tipDone.hidden = !doneText;
    if (doneText) tipDone.textContent = doneText;
    tipSkip.hidden = !skipText;
    if (skipText) tipSkip.textContent = skipText;
  }

  function placeTip(rect) {
    const vw = window.innerWidth, vh = window.innerHeight;
    /* 先露出来再量：hidden 时 offsetHeight 是 0，会落到一个不准的兜底值 */
    tip.hidden = false;
    const tw = tip.offsetWidth || 340;
    const th = tip.offsetHeight || 170;
    const m = 16, gap = 16;
    let left, top;
    if (rect) {
      left = clamp(rect.left, m, vw - tw - m);
      const below = rect.bottom + gap, above = rect.top - th - gap;
      if (below + th <= vh - m) top = below;
      else if (above >= m) top = above;
      else top = clamp(rect.bottom - th, m, vh - th - m);
      const overlapY = top < rect.bottom && top + th > rect.top;
      if (overlapY && left < rect.right && left + tw > rect.left) {
        const right = rect.right + gap, leftSide = rect.left - tw - gap;
        if (right + tw <= vw - m) left = right;
        else if (leftSide >= m) left = leftSide;
      }
    } else {
      left = vw - tw - 24;
      top = vh - th - 24;
    }
    /* 右上角常驻「我已完成」：提示卡别压到它身上，往下让出 130px */
    if (top < 130 && left + tw > vw - 200) top = 130;
    tip.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
    tip.hidden = false;
    tip.classList.add('is-on');
  }

  function locate(el) {
    if (!el || !isShown(el)) {
      ring.hidden = true;
      ring.classList.remove('is-on');
      placeTip(null);
      return;
    }
    const b = el.getBoundingClientRect();
    const pad = 6;
    ring.hidden = false;
    ring.style.width = Math.round(b.width + pad * 2) + 'px';
    ring.style.height = Math.round(b.height + pad * 2) + 'px';
    ring.style.transform = `translate3d(${Math.round(b.left - pad)}px, ${Math.round(b.top - pad)}px, 0)`;
    ring.classList.add('is-on');
    placeTip(b);
  }

  function qrAnchor(p) {
    if (!p) return null;
    let el;
    if (p.id === 'netease') el = document.querySelector('#modal:not(.is-closed)');
    else if (p.id === 'qq') el = document.getElementById('qq-qr');
    else el = document.getElementById('src-qr');
    if (!isShown(el)) return null;
    return p.id === 'netease' ? (el.querySelector('.modal__card') || el) : el;
  }

  function currentAnchor() {
    if (!chosen) return null;
    if (step === 2) return document.querySelector(chosen.row);
    if (step === 3) return qrAnchor(chosen);
    return null;
  }

  function stopPoll() {
    clearInterval(poll);
    poll = 0;
  }

  function close() {
    if (!active) return;
    /* 用户可能在 1.5s 轮询之前就点了「我已完成 / 完成」：状态若已经变成
       已登录，照样要告诉开场引导「这家登录成功了」，别把跑马带/海报两步误跳过。 */
    if (chosen && loggedInStrict(chosen)) didLogin = true;
    active = false;
    step = 0;
    chosen = null;
    stopPoll();
    clearTimers();
    markSeen();
    root.classList.remove('is-on', 'is-coach');
    ring.classList.remove('is-on');
    tip.classList.remove('is-on');
    hideAll();
    after(220, () => {
      if (active) return;
      root.hidden = true;
      panel.hidden = false;
      ring.hidden = true;
      tip.hidden = true;
      if (allBtn) allBtn.hidden = true;
    });
    finishQueue();
  }

  /* 队列收尾：只回调一次。子流程被外层（开场引导 / 另一层）关掉时也走到这里，
     让「我已完成 → 回大厅」不会因为用户没点完成就断在半路。 */
  function finishQueue() {
    const cb = onDone;
    const hadQueue = queueOn;
    onDone = null;
    queueOn = false;
    queue = [];
    qi = 0;
    /* 队列收尾要回大厅：网易云的扫码弹窗是固定层，留在屏幕上会盖住
       后面的跑马带聚光灯，这里顺手点掉它（只点现成的关闭按钮）。 */
    if (hadQueue) {
      const modal = document.querySelector('#modal:not(.is-closed)');
      const closeBtn = document.getElementById('modal-close');
      if (modal && closeBtn) {
        try { closeBtn.click(); } catch { /* noop */ }
      }
    }
    if (typeof cb === 'function') {
      try { cb(didLogin); } catch { /* 回调异常不回头吃掉登录层 */ }
    }
  }

  /* 走下一家：已登录的直接跳（不白圈一家已经「已登录」的行），
     队列空了就收层。 */
  function advance(i) {
    if (!active || !queueOn) return;
    /* 手动点「下一家 / 完成」时可能刚扫完、轮询还没跑到：补记一次成功 */
    if (chosen && loggedInStrict(chosen)) didLogin = true;
    if (!i) i = qi + 1;
    stopPoll();
    clearTimers();
    for (; i < queue.length; i++) {
      const p = PLATFORMS.find((x) => x.id === queue[i]);
      if (!p) continue;
      if (loggedIn(p)) continue;
      qi = i;
      select(p.id, true);
      return;
    }
    qi = queue.length;
    close();
  }

  function rowStep(p) {
    if (!active || chosen !== p || step !== 2) return;
    if (document.body.dataset.view !== 'settings') return close();
    const row = document.querySelector(p.row);
    if (!row) return close();
    const b = row.getBoundingClientRect();
    if (b.top < 84 || b.bottom > window.innerHeight - 64) {
      try {
        row.scrollIntoView({ block: 'center', behavior: reduced.matches ? 'auto' : 'smooth' });
      } catch { /* 老内核 */ }
    }
    locate(row);
    after(480, () => {
      if (!active || step !== 2 || chosen !== p) return;
      locate(row);
      after(420, () => {
        if (!active || step !== 2 || chosen !== p) return;
        const btn = document.getElementById(p.btn);
        /* 用户自己先点了、二维码面板已经出来 → 不再补点一次（会重置换码） */
        if (!btn || btn.hidden || qrAnchor(p)) return scanStep(p);
        try { btn.click(); } catch { /* noop */ }
        after(900, () => scanStep(p));
      });
    });
  }

  function scanStep(p) {
    if (!active || chosen !== p) return;
    step = 3;
    const tipText = '打开 ' + p.name + ' App，扫屏幕上的二维码。登录成功后，这一行的状态会自动变成「已登录」。'
      + (p.id === 'netease' ? '扫码不方便也可以粘贴 MUSIC_U Cookie。' : '');
    paintTip(posText('03 / 03'), '用手机 App 扫码', tipText,
      queueOn ? '下一家' : '完成', '跳过');
    locate(qrAnchor(p));
    after(900, () => { if (active && step === 3) locate(qrAnchor(p)); });
    stopPoll();
    poll = setInterval(() => {
      if (!active || step !== 3) return;
      /* 用户离开设置页（且网易云弹窗也没开着）→ 引导自动收尾，不硬留在屏幕上 */
      if (document.body.dataset.view !== 'settings'
        && !isShown(document.querySelector('#modal:not(.is-closed)'))) {
        return close();
      }
      if (loggedInStrict(p)) {
        stopPoll();
        didLogin = true;
        const more = queueOn && queue.slice(qi + 1).some((id) => {
          const q = PLATFORMS.find((x) => x.id === id);
          return !!q && !loggedIn(q);
        });
        paintTip(posText('03 / 03'), '登录成功',
          '这一行的状态已经变成「已登录」，可以开始听歌了。',
          queueOn ? (more ? '下一家' : '完成') : '完成', '');
        locate(qrAnchor(p));
        /* 队列模式自动接下一家：扫码成功本身就是「这一家完成」，
           停 2.2 秒让用户看见结果，再走下一家（或收层回大厅）。 */
        if (queueOn) {
          after(2200, () => {
            if (!active || chosen !== p || step !== 3) return;
            advance(0);
          });
        }
        return;
      }
      const a = qrAnchor(p);
      if (a) locate(a);
    }, 1500);
  }

  function posText(n) {
    if (!queueOn || queue.length < 1) return n;
    return n + ' · 第 ' + Math.min(qi + 1, queue.length) + ' / ' + queue.length + ' 家';
  }

  function showAll() {
    if (!allBtn) return;
    allBtn.hidden = false;
    requestAnimationFrame(() => {
      if (active && step >= 2) allBtn.classList.add('is-on');
    });
  }

  function hideAll() {
    if (!allBtn) return;
    allBtn.classList.remove('is-on');
  }

  function select(id, keepQueue) {
    if (!active) return;
    const p = PLATFORMS.find((x) => x.id === id);
    if (!p) return;
    if (!keepQueue) {
      queueOn = false;
      queue = [];
      qi = 0;
    }
    chosen = p;
    step = 2;
    markSeen();
    panel.hidden = true;
    root.classList.add('is-coach');
    ring.hidden = false;
    tip.hidden = false;
    paintTip(posText('02 / 03'), '登录 ' + p.name,
      '接下来会切到「设置 → 平台账号」并圈出这一行。点这一行的「登录」，二维码面板这就打开。', '', '跳过');
    /* 「我已完成」从登录界面出现的第一刻就常驻，随时能点 */
    showAll();
    const view = document.body.dataset.view;
    if (view === 'settings') {
      after(60, () => rowStep(p));
    } else if (view === 'hall' && document.getElementById('btn-settings')) {
      /* 大厅里顶栏左键就是「设置」，点它走 openSettings（会顺带刷新登录态） */
      document.getElementById('btn-settings').click();
      after(720, () => rowStep(p));
    } else {
      /* 从形态长廊 / 播放页等处进来：齿轮在这时是「返回大厅」，只能派发视图切换 */
      document.dispatchEvent(new CustomEvent('lizi:show', { detail: { view: 'settings' } }));
      after(720, () => rowStep(p));
    }
  }

  function open(force, platformId, opts) {
    if (active || !root) return false;
    if (!force && (seen() || hasSession())) return false;
    const fromTour = !!(opts && opts.fromTour);
    /* 强制引导正在跑时不要再叠一层独立登录引导，更不能把引导关掉
       （关掉就是「中途退出」了）；要登录由引导自己的队列负责。 */
    if (!fromTour && window.LIZI_TOUR && window.LIZI_TOUR.running) return false;
    active = true;
    step = 1;
    chosen = null;
    queueOn = false;
    queue = [];
    qi = 0;
    didLogin = false;
    onDone = (opts && typeof opts.onDone === 'function') ? opts.onDone : null;
    clearTimers();
    root.hidden = false;
    root.classList.remove('is-coach');
    root.classList.add('is-on');
    panel.hidden = false;
    ring.hidden = true;
    tip.hidden = true;
    ring.classList.remove('is-on');
    tip.classList.remove('is-on');
    if (allBtn) {
      allBtn.classList.remove('is-on');
      allBtn.hidden = true;
    }
    renderList();

    /* 开场引导带着勾选的平台进来（可以是数组）：跳过多余的选择层，
       直接排成队列，按顺序「切设置页 → 圈登录行 → 叫二维码」。
       已经登录的直接过滤掉；全过滤空了就立刻收层回调，不空跑。
       平台 id 不在白名单就退回普通选择层，不因坏参数把整段引导卡住。 */
    const ids = Array.isArray(platformId)
      ? platformId
      : (platformId ? [platformId] : null);
    const wanted = ids
      ? ids.map((id) => PLATFORMS.find((p) => p.id === id)).filter(Boolean)
      : [];
    if (wanted.length) {
      queueOn = true;
      queue = wanted.map((p) => p.id);
      qi = 0;
      const start = queue.findIndex((id) => {
        const q = PLATFORMS.find((x) => x.id === id);
        return !!q && !loggedIn(q);
      });
      if (start < 0) {
        /* 勾的平台全都已登录：没有要扫的码，直接收尾 */
        close();
        return true;
      }
      qi = start;
      select(queue[start], true);
      return true;
    }

    const first = list && list.querySelector('.lguide__plat');
    if (first) {
      setTimeout(() => {
        if (!active || step !== 1) return;
        try { first.focus({ preventScroll: true }); } catch { /* noop */ }
      }, 80);
    }
    return true;
  }

  /* 大厅「我的」还在查询登录态时（登录引导没有按钮），先等一会儿再下结论 */
  function settled() {
    const me = document.getElementById('hall-me');
    if (!me || !me.children.length) return false;
    const cta = me.querySelector('.hall-cta');
    if (!cta) return true;
    return !!cta.querySelector('[data-hall-account]');
  }

  function afterTour() {
    paintRows();
    if (active || seen() || hasSession()) return;
    let tries = 0;
    const tick = () => {
      if (active || seen() || hasSession()) return;
      /* 开场引导又被重开了：等它结束再弹，别两层一起压着 */
      if (window.LIZI_TOUR && window.LIZI_TOUR.running) { after(650, tick); return; }
      if (settled() || tries++ > 8) { open(); return; }
      after(650, tick);
    };
    after(850, tick);
  }

  function init() {
    root = document.getElementById('login-guide');
    if (!root) return;
    panel = root.querySelector('.lguide__panel');
    list = document.getElementById('lguide-list');
    ring = document.getElementById('lguide-ring');
    tip = document.getElementById('lguide-tip');
    tipStep = document.getElementById('lguide-step');
    tipTitle = document.getElementById('lguide-tip-title');
    tipDesc = document.getElementById('lguide-tip-desc');
    tipDone = document.getElementById('lguide-done');
    tipSkip = document.getElementById('lguide-skip');
    laterBtn = document.getElementById('lguide-later');
    allBtn = document.getElementById('lguide-all');
    if (!panel || !list || !ring || !tip || !tipDone || !tipSkip) return;

    list.addEventListener('click', (e) => {
      const b = e.target.closest('[data-plat]');
      if (b) select(b.dataset.plat);
    });
    if (laterBtn) laterBtn.addEventListener('click', close);
    /* 队列模式：完成/跳过 = 这一家结束，接下一家；普通模式照旧收层 */
    tipDone.addEventListener('click', () => {
      if (active && queueOn) advance(0);
      else close();
    });
    tipSkip.addEventListener('click', () => {
      if (active && queueOn) advance(0);
      else close();
    });
    /* 「我已完成」= 整段登录到此为止，立刻收层回大厅 */
    if (allBtn) allBtn.addEventListener('click', close);

    const row = document.getElementById('row-login-guide');
    if (row) row.addEventListener('click', () => open(true));

    window.addEventListener('keydown', (e) => {
      if (!active) return;
      if (e.key === 'Escape') { e.preventDefault(); close(); }
    }, true);

    const pin = () => {
      if (!active || step < 2) return;
      const a = currentAnchor();
      if (a && isShown(a)) locate(a);
      /* 第二步的目标行没了，或已经离开设置页 → 收尾（队列模式下这也会
         把剩下的平台一并跳过，让开场引导回大厅继续走）；第三步二维码
         还没出来时保留右下角提示卡，等它出来再圈。 */
      else if (step === 2 || document.body.dataset.view !== 'settings') close();
    };
    window.addEventListener('resize', pin);
    document.addEventListener('scroll', pin, true);

    paintRows();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();

  return {
    open, close, afterTour, loggedIn, signedIn,
    get active() { return active; },
    get step() { return step; },
    get queued() { return queueOn ? queue.slice(qi) : []; },
    PLATFORMS,
  };
})();

window.LIZI_LOGIN_GUIDE = LIZI_LOGIN_GUIDE;

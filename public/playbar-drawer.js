/* ==========================================================================
   playbar-drawer.js —— 悬浮播放条工具抽屉 & 自定义外露 5 格编辑
   --------------------------------------------------------------------------
   - 保持真实按钮 DOM 节点（绝不克隆），100% 保留 like.js / sing.js /
     sleep-timer.js / wake-volume.js / app.js 全部既有事件监听与状态同步
   - 外露栏最多 5 个（可编辑增减与排序），其余自动收纳至抽屉（.imm-play__tbox）
   - 通过 MutationObserver 自动接管异步注入按钮（#imm-play-like / #imm-play-sing）
   - 存档键：localStorage['lizi.imm.pinnedTools.v1']
   ========================================================================== */
(function () {
  'use strict';

  const STORAGE_KEY = 'lizi.imm.pinnedTools.v1';
  const MAX_PINNED = 5;
  const DEFAULT_PINNED = [
    'imm-play-like',
    'imm-play-audio',
    'imm-play-mode',
    'imm-play-queue',
    'imm-play-mute',
  ];
  const LABELS = {
    'imm-play-like': '喜欢',
    'imm-play-audio': '音质音效',
    'imm-play-mode': '播放模式',
    'imm-play-subbtn': '形态字幕',
    'imm-play-queue': '播放队列',
    'imm-play-timer': '定时播放',
    'imm-play-pitch': '变调变速',
    'imm-play-mini': '迷你窗',
    'imm-play-sing': '人声跟唱',
    'imm-play-mute': '音量',
  };

  function labelFor(id, btn) {
    if (LABELS[id]) return LABELS[id];
    const aria = btn && btn.getAttribute('aria-label');
    if (aria) return aria.replace(/^切换/, '').slice(0, 6);
    return '工具';
  }

  function loadPinned() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return DEFAULT_PINNED.slice();
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        const uniq = [];
        for (const id of arr) {
          if (typeof id === 'string' && id && uniq.indexOf(id) === -1) uniq.push(id);
          if (uniq.length >= MAX_PINNED) break;
        }
        return uniq;
      }
    } catch { /* ignore */ }
    return DEFAULT_PINNED.slice();
  }

  function savePinned(list) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(list.slice(0, MAX_PINNED)));
    } catch { /* ignore */ }
  }

  function init() {
    const pop = document.getElementById('imm-pop-play');
    const toolsRow = pop && pop.querySelector('.imm-play__tools');
    if (!pop || !toolsRow || document.getElementById('imm-play-more')) return;

    /* 1) 在工具栏末尾插入「更多/抽屉」开关 */
    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'imm-play__ic';
    moreBtn.id = 'imm-play-more';
    moreBtn.setAttribute('aria-expanded', 'false');
    moreBtn.setAttribute('aria-controls', 'imm-play-tbox');
    moreBtn.setAttribute('aria-label', '更多工具');
    moreBtn.title = '更多工具与自定义';
    moreBtn.innerHTML =
      '<svg class="ico" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true">' +
      '<circle cx="6.5" cy="12" r="1.65"/><circle cx="12" cy="12" r="1.65"/><circle cx="17.5" cy="12" r="1.65"/>' +
      '</svg>';
    toolsRow.appendChild(moreBtn);

    /* 2) 在 #imm-pop-play 内插入工具抽屉（紧跟在队列抽屉 #imm-play-qbox 之后） */
    const tbox = document.createElement('div');
    tbox.className = 'imm-play__tbox';
    tbox.id = 'imm-play-tbox';
    tbox.hidden = true;
    tbox.innerHTML = `
      <div class="imm-play__thead">
        <b class="imm-play__ttitle" id="imm-play-ttitle">更多工具</b>
        <span class="imm-play__tcount" id="imm-play-tcount"></span>
        <div class="imm-play__tacts">
          <button type="button" class="imm-play__tbtn" id="imm-play-tedit-btn">编辑</button>
          <button type="button" class="imm-play__tbtn" id="imm-play-treset-btn" hidden>重置</button>
          <button type="button" class="imm-play__tbtn imm-play__tbtn--done" id="imm-play-tdone-btn" hidden>完成</button>
          <button type="button" class="imm-play__tx" id="imm-play-tx" aria-label="收起工具抽屉">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>
          </button>
        </div>
      </div>
      <div class="imm-play__tgrid" id="imm-play-tgrid"></div>
      <div class="imm-play__tedit" id="imm-play-tedit" hidden></div>
    `;
    const qbox = document.getElementById('imm-play-qbox');
    if (qbox && qbox.parentNode === pop) pop.insertBefore(tbox, qbox.nextSibling);
    else pop.insertBefore(tbox, pop.firstChild);

    const ttitle = tbox.querySelector('#imm-play-ttitle');
    const tcount = tbox.querySelector('#imm-play-tcount');
    const editBtn = tbox.querySelector('#imm-play-tedit-btn');
    const resetBtn = tbox.querySelector('#imm-play-treset-btn');
    const doneBtn = tbox.querySelector('#imm-play-tdone-btn');
    const closeBtn = tbox.querySelector('#imm-play-tx');
    const tgrid = tbox.querySelector('#imm-play-tgrid');
    const tedit = tbox.querySelector('#imm-play-tedit');

    const registry = new Map(); // id -> HTMLElement
    const orderSeen = [];       // 首次发现顺序（用于稳定排序未固定项）
    let pinned = loadPinned();
    let drawerOpen = false;
    let editMode = false;
    let moTools = null;
    let warnText = '';
    let warnTimer = 0;

    function registerButton(btn) {
      if (!btn || btn.nodeType !== 1 || btn === moreBtn) return false;
      if (!btn.classList.contains('imm-play__ic')) return false;
      const id = btn.id || ('imm-play-auto-' + (orderSeen.length + 1));
      if (!btn.id) btn.id = id;
      const isNew = !registry.has(id);
      if (isNew) {
        registry.set(id, btn);
        orderSeen.push(id);
      }
      btn.setAttribute('data-tool-label', labelFor(id, btn));
      return isNew;
    }

    function scanExisting() {
      const nodes = Array.prototype.slice.call(toolsRow.children);
      nodes.forEach(registerButton);
    }

    function activePinnedIds() {
      return pinned.filter((id) => registry.has(id)).slice(0, MAX_PINNED);
    }

    function unpinnedIds() {
      const pinSet = new Set(activePinnedIds());
      return orderSeen.filter((id) => registry.has(id) && !pinSet.has(id));
    }

    function syncMoreIndicator() {
      const unpins = unpinnedIds();
      let hasActive = false;
      for (const id of unpins) {
        const b = registry.get(id);
        if (b && !b.hidden && (b.classList.contains('is-active') || b.classList.contains('is-on'))) {
          hasActive = true;
          break;
        }
      }
      moreBtn.classList.toggle('has-active', hasActive);
      moreBtn.classList.toggle('is-open', drawerOpen);
      moreBtn.setAttribute('aria-expanded', String(drawerOpen));
    }

    function renderEditPanel() {
      if (!editMode) return;
      const pins = activePinnedIds();
      const pool = unpinnedIds();
      const isFull = pins.length >= MAX_PINNED;

      tedit.textContent = '';

      /* 外露栏位区 */
      const secPin = document.createElement('div');
      secPin.className = 'imm-play__te-sec';
      secPin.innerHTML = `<div class="imm-play__te-label"><span>外露栏位（最多 ${MAX_PINNED} 个，可调顺序）</span><span class="imm-play__te-warn">${warnText}</span></div>`;
      const pinList = document.createElement('div');
      pinList.className = 'imm-play__te-list';
      if (!pins.length) {
        const emp = document.createElement('span');
        emp.className = 'imm-play__tempty';
        emp.textContent = '已全部收进抽屉，点下方项目可移到外露';
        pinList.appendChild(emp);
      } else {
        pins.forEach((id, idx) => {
          const btn = registry.get(id);
          const pill = document.createElement('span');
          pill.className = 'imm-play__te-pill';
          const name = document.createElement('span');
          name.textContent = labelFor(id, btn);
          const leftB = document.createElement('button');
          leftB.type = 'button';
          leftB.className = 'imm-play__te-mv';
          leftB.textContent = '‹';
          leftB.title = '左移';
          leftB.disabled = idx === 0;
          leftB.addEventListener('click', () => {
            if (idx <= 0) return;
            const next = pins.slice();
            [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
            pinned = next;
            savePinned(pinned);
            applyLayout();
          });
          const rightB = document.createElement('button');
          rightB.type = 'button';
          rightB.className = 'imm-play__te-mv';
          rightB.textContent = '›';
          rightB.title = '右移';
          rightB.disabled = idx === pins.length - 1;
          rightB.addEventListener('click', () => {
            if (idx >= pins.length - 1) return;
            const next = pins.slice();
            [next[idx + 1], next[idx]] = [next[idx], next[idx + 1]];
            pinned = next;
            savePinned(pinned);
            applyLayout();
          });
          const rmB = document.createElement('button');
          rmB.type = 'button';
          rmB.className = 'imm-play__te-rm';
          rmB.textContent = '−';
          rmB.title = '移入抽屉';
          rmB.addEventListener('click', () => {
            warnText = '';
            pinned = pins.filter((x) => x !== id);
            savePinned(pinned);
            applyLayout();
          });
          pill.appendChild(name);
          pill.appendChild(leftB);
          pill.appendChild(rightB);
          pill.appendChild(rmB);
          pinList.appendChild(pill);
        });
      }
      secPin.appendChild(pinList);
      tedit.appendChild(secPin);

      /* 抽屉收纳区 */
      const secPool = document.createElement('div');
      secPool.className = 'imm-play__te-sec';
      secPool.innerHTML = '<div class="imm-play__te-label"><span>抽屉内（点击添加到外露栏）</span></div>';
      const poolList = document.createElement('div');
      poolList.className = 'imm-play__te-list';
      if (!pool.length) {
        const emp = document.createElement('span');
        emp.className = 'imm-play__tempty';
        emp.textContent = '暂无更多收纳项';
        poolList.appendChild(emp);
      } else {
        pool.forEach((id) => {
          const btn = registry.get(id);
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'imm-play__te-pill imm-play__te-pill--pool' + (isFull ? ' is-full' : '');
          b.textContent = `+ ${labelFor(id, btn)}`;
          b.addEventListener('click', () => {
            if (pins.length >= MAX_PINNED) {
              warnText = `已满 ${MAX_PINNED} 个，先点上方 − 移出一个`;
              clearTimeout(warnTimer);
              warnTimer = window.setTimeout(() => { warnText = ''; renderEditPanel(); }, 2200);
              renderEditPanel();
              return;
            }
            warnText = '';
            pinned = [...pins, id];
            savePinned(pinned);
            applyLayout();
          });
          poolList.appendChild(b);
        });
      }
      secPool.appendChild(poolList);
      tedit.appendChild(secPool);
    }

    function applyLayout() {
      if (moTools) moTools.disconnect();
      try {
        const pins = activePinnedIds();
        const unpins = unpinnedIds();

        /* 1) 外露按钮按保存顺序放到 moreBtn 之前 */
        pins.forEach((id) => {
          const btn = registry.get(id);
          if (!btn) return;
          btn.classList.remove('is-in-drawer');
          toolsRow.insertBefore(btn, moreBtn);
        });

        /* 2) 其余真实按钮挪进抽屉网格 */
        tgrid.textContent = '';
        if (!unpins.length) {
          const emp = document.createElement('div');
          emp.className = 'imm-play__tempty';
          emp.textContent = '当前全部工具已放在外露栏';
          tgrid.appendChild(emp);
        } else {
          unpins.forEach((id) => {
            const btn = registry.get(id);
            if (!btn) return;
            btn.classList.add('is-in-drawer');
            tgrid.appendChild(btn);
          });
        }

        /* 3) 同步抽屉头部与编辑视图 */
        ttitle.textContent = editMode ? '自定义外露工具' : '更多工具';
        tcount.textContent = editMode
          ? `外露 ${pins.length}/${MAX_PINNED}`
          : (unpins.length ? `${unpins.length} 项` : '');
        editBtn.hidden = editMode;
        resetBtn.hidden = !editMode;
        doneBtn.hidden = !editMode;
        tgrid.hidden = editMode;
        tedit.hidden = !editMode;

        if (editMode) renderEditPanel();
        syncMoreIndicator();
      } finally {
        if (moTools) {
          moTools.takeRecords();
          moTools.observe(toolsRow, { childList: true });
        }
      }
    }

    function setDrawerOpen(open) {
      drawerOpen = !!open;
      if (!drawerOpen) editMode = false;
      tbox.hidden = !drawerOpen;
      if (drawerOpen && qbox && !qbox.hidden) {
        const qx = document.getElementById('imm-play-qx');
        if (qx) qx.click();
        else qbox.hidden = true;
      }
      applyLayout();
    }

    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setDrawerOpen(!drawerOpen);
    });
    closeBtn.addEventListener('click', () => setDrawerOpen(false));
    editBtn.addEventListener('click', () => {
      editMode = true;
      applyLayout();
    });
    doneBtn.addEventListener('click', () => {
      editMode = false;
      applyLayout();
    });
    resetBtn.addEventListener('click', () => {
      warnText = '';
      pinned = DEFAULT_PINNED.slice();
      savePinned(pinned);
      applyLayout();
    });

    /* 点播放队列时自动收起工具抽屉，避免两层抽屉叠加过高 */
    const queueBtn = document.getElementById('imm-play-queue');
    if (queueBtn) {
      queueBtn.addEventListener('click', () => {
        if (drawerOpen) setDrawerOpen(false);
      });
    }

    /* 监听 #imm-pop-play 异步注入的新按钮（如 like.js / sing.js）以及隐藏时自动收起编辑态 */
    if (typeof MutationObserver !== 'undefined') {
      moTools = new MutationObserver((muts) => {
        let added = false;
        for (const m of muts) {
          if (m.type === 'childList' && m.addedNodes && m.addedNodes.length) {
            m.addedNodes.forEach((n) => {
              if (registerButton(n)) added = true;
            });
          }
        }
        if (added) applyLayout();
      });
      moTools.observe(toolsRow, { childList: true });

      const moPop = new MutationObserver(() => {
        if (pop.hidden && drawerOpen) setDrawerOpen(false);
      });
      moPop.observe(pop, { attributes: true, attributeFilter: ['hidden'] });
    }

    document.addEventListener('lizi:timer-change', syncMoreIndicator);

    scanExisting();
    applyLayout();
    /* 兜底再扫一次，确保延迟注入的 like.js / sing.js 按钮第一时间归位 */
    setTimeout(() => { scanExisting(); applyLayout(); }, 180);
    setTimeout(() => { scanExisting(); applyLayout(); }, 700);

    window.LIZI_PLAYBAR_DRAWER = {
      open: () => setDrawerOpen(true),
      close: () => setDrawerOpen(false),
      refresh: () => { scanExisting(); applyLayout(); },
    };
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();

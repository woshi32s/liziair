/* ==========================================================================
   public/forms-labs/js/app.js —— 形态长廊（瑞士接触印相画廊 + 实时剧场）
   --------------------------------------------------------------------------
   - 与父窗口（LIZI Air）同源互通：
     · 读取 __liziStageCatalog.list()（自动遵循 release/dev 版本、自建与扩展形态）
     · 读写 lizi.stage.favs.v1 / history.v1 / useCount.v1（收藏/最近/常用完全同步）
     · 点「使用」或灯箱「使用此形态」直接派发父窗口 lizi:apply-stage 立刻切换播放形态
     · 灯箱实时预览优先喂当前正在听的歌词，无曲目时自动回退示例歌词
   - 脱离父窗口独立打开时自动回退到 window.LIZI_FORMS，依旧完整可用
   ========================================================================== */
const $ = (s, r = document) => r.querySelector(s);

const FAVS_KEY = 'lizi.stage.favs.v1';
const HISTORY_KEY = 'lizi.stage.history.v1';
const USE_COUNT_KEY = 'lizi.stage.useCount.v1';
const COLS_KEY = 'lizi.forms.cols';

const RECOMMENDED_IDS = [
  '504', '519', '681', '660', '620', '581', '570', '664', '665', '666',
  '001', '008', '099', '002', '020', '048', '506', '510', '518', '522',
  '540', '561', '580', '588', '603', '617', '627', '631', '663', '383',
];

const DEMO_LINES = [
  { t: 0.0, dur: 4.0, text: '风把字吹进夜里' },
  { t: 4.0, dur: 3.8, text: '每一种歌词都有形状' },
  { t: 7.8, dur: 4.2, text: '声音落下，长出轮廓' },
  { t: 12.0, dur: 4.2, text: 'LIZI Air · 形态长廊' },
];
const DEMO_LOOP = 16.5;

const plain = (s) => String(s || '').replace(/\*\*/g, '').replace(/`/g, '').trim();
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const collator = (typeof Intl !== 'undefined' && typeof Intl.Collator === 'function')
  ? new Intl.Collator('zh-CN', { sensitivity: 'base', numeric: true })
  : null;

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch { return fallback; }
}
function writeJson(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch { /* ignore */ }
}

function getParentBridge() {
  try {
    if (window.parent && window.parent !== window && window.parent.__liziStageCatalog) {
      return window.parent;
    }
  } catch { /* 跨源时忽略 */ }
  return null;
}

/* 合并父窗口当前版本目录 + LIZI_FORMS 静态预览图元数据 */
function loadItems() {
  const staticData = (window.LIZI_FORMS && Array.isArray(window.LIZI_FORMS.items))
    ? window.LIZI_FORMS.items
    : [];
  const staticMap = new Map(staticData.map((it) => [String(it.id), it]));

  const pw = getParentBridge();
  if (pw && pw.__liziStageCatalog && typeof pw.__liziStageCatalog.list === 'function') {
    try {
      const list = pw.__liziStageCatalog.list() || [];
      return list
        .filter((s) => s && s.id && s.id !== 'classic' && (s.url || s.user))
        .map((s) => {
          const id = String(s.id);
          const meta = staticMap.get(id);
          return {
            id,
            name: plain(s.name || (meta && meta.name) || id),
            desc: plain(s.desc || (meta && meta.desc) || ''),
            img: (meta && meta.img) ? meta.img : (/^\d{3}$/.test(id) ? `previews/${id}.jpg` : ''),
            url: s.url || (meta && meta.url) || '',
            user: !!s.user,
            ext: !!s.ext,
          };
        });
    } catch { /* 回退到静态目录 */ }
  }

  /* 独立打开时：504 / 519 置顶，其余倒序 */
  const fixed = ['504', '519'];
  const head = fixed.map((id) => staticMap.get(id)).filter(Boolean);
  const rest = staticData.filter((it) => it.id !== '504' && it.id !== '519').reverse();
  return head.concat(rest).map((it) => ({
    id: String(it.id),
    name: plain(it.name),
    desc: plain(it.desc),
    img: it.img || '',
    url: it.url || '',
    user: false,
    ext: false,
  }));
}

function getCurrentStageId() {
  const pw = getParentBridge();
  try {
    const cur = pw && pw.__liziStageCatalog && pw.__liziStageCatalog.current && pw.__liziStageCatalog.current();
    return cur && cur.id ? String(cur.id) : '';
  } catch { return ''; }
}

/* DOM 引用 */
const gridEl = $('#fg-grid');
const countEl = $('#fg-count');
const tabsEl = $('#fg-tabs');
const sortEl = $('#fg-sort');
const colsEl = $('#fg-cols');
const qEl = $('#fg-q');
const qClearEl = $('#fg-q-clear');
const emptyEl = $('#fg-empty');
const emptyTextEl = $('#fg-empty-text');
const emptyResetEl = $('#fg-empty-reset');
const sentinelEl = $('#fg-sentinel');

const modalEl = $('#fg-modal');
const mFrameEl = $('#fg-m-frame');
const mLoadingEl = $('#fg-m-loading');
const mErrEl = $('#fg-m-err');
const mNameEl = $('#fg-m-name');
const mIdEl = $('#fg-m-id');
const mDescEl = $('#fg-m-desc');
const mFavBtn = $('#fg-m-fav');
const mApplyBtn = $('#fg-m-apply');
const mPrevBtn = $('#fg-m-prev');
const mNextBtn = $('#fg-m-next');
const mCloseBtn = $('#fg-m-close');

/* 状态 */
let allItems = loadItems();
let favList = Array.isArray(readJson(FAVS_KEY, [])) ? readJson(FAVS_KEY, []).map(String) : [];
let favSet = new Set(favList);
let historyList = Array.isArray(readJson(HISTORY_KEY, [])) ? readJson(HISTORY_KEY, []).map(String) : [];
let useCounts = readJson(USE_COUNT_KEY, {}) || {};
let currentId = getCurrentStageId();

let activeTab = 'all';
let activeSort = 'default';
let query = '';
let cols = 4;
try {
  const c = Number(localStorage.getItem(COLS_KEY));
  if (c === 3 || c === 4 || c === 6) cols = c;
} catch { /* ignore */ }

let filtered = [];
let renderedCount = 0;
const BATCH = 48;

function applyColsUI() {
  gridEl.dataset.cols = String(cols);
  colsEl.querySelectorAll('[data-cols]').forEach((b) => {
    b.classList.toggle('is-on', Number(b.dataset.cols) === cols);
  });
}

function toggleFav(id) {
  const sid = String(id);
  if (favSet.has(sid)) {
    favSet.delete(sid);
    favList = favList.filter((x) => x !== sid);
  } else {
    favSet.add(sid);
    favList = [sid, ...favList.filter((x) => x !== sid)];
  }
  writeJson(FAVS_KEY, favList);
  try {
    const pw = getParentBridge();
    if (pw) pw.document.dispatchEvent(new CustomEvent('lizi:stage-favs-sync'));
  } catch { /* ignore */ }
  /* 同步更新当前 DOM 卡片与灯箱按钮 */
  const cardBtn = gridEl.querySelector(`.fg-card[data-id="${CSS.escape(sid)}"] .fg-card__fav`);
  if (cardBtn) {
    const on = favSet.has(sid);
    cardBtn.classList.toggle('is-on', on);
    cardBtn.setAttribute('aria-pressed', String(on));
    cardBtn.textContent = on ? '★' : '☆';
  }
  if (modalItem && modalItem.id === sid) {
    syncModalFav();
  }
  if (activeTab === 'fav') rebuildList();
}

function applyStageToHost(item) {
  if (!item) return;
  const pw = getParentBridge();
  if (pw) {
    closeModal();
    try {
      pw.document.dispatchEvent(new CustomEvent('lizi:apply-stage', { detail: { id: item.id } }));
      return;
    } catch { /* 回退到灯箱内预览 */ }
  }
  openModal(item);
}

function computeFiltered() {
  let list = allItems.slice();
  if (activeTab === 'rec') {
    const rank = new Map(RECOMMENDED_IDS.map((id, i) => [id, i]));
    list = list.filter((it) => rank.has(it.id))
      .sort((a, b) => rank.get(a.id) - rank.get(b.id));
  } else if (activeTab === 'fav') {
    const rank = new Map(favList.map((id, i) => [id, i]));
    list = list.filter((it) => favSet.has(it.id))
      .sort((a, b) => (rank.get(a.id) ?? 9999) - (rank.get(b.id) ?? 9999));
  } else if (activeTab === 'used') {
    const rank = new Map(historyList.map((id, i) => [id, i]));
    list = list.filter((it) => rank.has(it.id))
      .sort((a, b) => rank.get(a.id) - rank.get(b.id));
  }

  const q = query.trim().toLowerCase();
  if (q) {
    list = list.filter((it) =>
      it.name.toLowerCase().includes(q)
      || it.id.toLowerCase().includes(q)
      || it.desc.toLowerCase().includes(q)
    );
  }

  if (activeSort === 'uses') {
    list.sort((a, b) => (Number(useCounts[b.id]) || 0) - (Number(useCounts[a.id]) || 0));
  } else if (activeSort === 'alpha') {
    list.sort((a, b) => collator ? collator.compare(a.name, b.name) : a.name.localeCompare(b.name, 'zh-CN'));
  }
  return list;
}

function cardHtml(it) {
  const isFav = favSet.has(it.id);
  const isCur = currentId && it.id === currentId;
  const media = it.img
    ? `<img class="fg-card__img" src="${esc(it.img)}" alt="${esc(it.name)}" loading="lazy" decoding="async" onerror="this.remove()">`
    : '';
  return `
    <article class="fg-card${isCur ? ' is-current' : ''}" data-id="${esc(it.id)}" tabindex="0" role="button" aria-label="预览形态 ${esc(it.name)}">
      <div class="fg-card__media">
        <span class="fg-card__ph" aria-hidden="true">${esc(it.name)}</span>
        ${media}
        ${isCur ? '<span class="fg-card__cur">使用中</span>' : ''}
        <button type="button" class="fg-card__fav${isFav ? ' is-on' : ''}" data-act="fav" aria-pressed="${isFav}" aria-label="${isFav ? '取消收藏' : '收藏'}" title="${isFav ? '取消收藏' : '收藏'}">${isFav ? '★' : '☆'}</button>
        <button type="button" class="fg-card__use" data-act="use">使用</button>
      </div>
      <div class="fg-card__foot">
        <span class="fg-card__name" title="${esc(it.desc || it.name)}">${esc(it.name)}</span>
      </div>
    </article>`;
}

function appendBatch() {
  if (renderedCount >= filtered.length) return;
  const slice = filtered.slice(renderedCount, renderedCount + BATCH);
  renderedCount += slice.length;
  gridEl.insertAdjacentHTML('beforeend', slice.map(cardHtml).join(''));
}

function rebuildList() {
  currentId = getCurrentStageId();
  filtered = computeFiltered();
  renderedCount = 0;
  countEl.textContent = String(filtered.length);
  gridEl.innerHTML = '';

  if (!filtered.length) {
    emptyEl.hidden = false;
    if (activeTab === 'fav') emptyTextEl.textContent = '还没有收藏的形态，悬停卡片点 ☆ 即可收藏';
    else if (activeTab === 'used') emptyTextEl.textContent = '最近还没有使用过的形态记录';
    else emptyTextEl.textContent = query ? `没有找到包含「${query}」的形态` : '暂无可展示的形态';
    return;
  }
  emptyEl.hidden = true;
  appendBatch();
}

/* 无限滚动懒渲染 */
if (typeof IntersectionObserver === 'function') {
  const io = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) appendBatch();
  }, { rootMargin: '420px 0px' });
  io.observe(sentinelEl);
} else {
  window.addEventListener('scroll', () => {
    if (window.innerHeight + window.scrollY >= document.body.offsetHeight - 600) appendBatch();
  }, { passive: true });
}

/* ---------------- 实时剧场预览灯箱 ---------------- */
let modalItem = null;
let modalToken = 0;
let demoTimer = 0;
let demoStart = 0;
let demoBeatAt = -1;

function stageIframeUrl(item) {
  if (!item || !item.url) return '';
  if (/^(\/|https?:)/.test(item.url)) return item.url;
  return `../${item.url}`;
}

function stopDemo() {
  if (demoTimer) clearInterval(demoTimer);
  demoTimer = 0;
}

function postPreview(type, payload) {
  if (!modalItem || !mFrameEl.contentWindow) return;
  try {
    mFrameEl.contentWindow.postMessage({ __c100: 1, type, payload }, '*');
  } catch { /* ignore */ }
}

function feedPreviewLoop() {
  stopDemo();
  const pw = getParentBridge();
  let lines = DEMO_LINES;
  let duration = DEMO_LOOP;
  let song = null;
  try {
    const P = pw && pw.Player;
    if (P && P.state && Array.isArray(P.state.lyric) && P.state.lyric.length) {
      lines = P.state.lyric.map((l) => ({
        t: l.t, dur: l.dur, text: l.text, tr: l.tr, chars: l.chars || null,
      }));
      const cur = Array.isArray(P.state.queue) && P.state.index >= 0 ? P.state.queue[P.state.index] : null;
      if (cur) song = { id: cur.id, name: cur.name, artists: cur.artists || cur.artist || '', cover: cur.cover || '' };
      if (P.audio && Number.isFinite(P.audio.duration) && P.audio.duration > 5) duration = P.audio.duration;
    }
  } catch { /* 使用示例歌词 */ }

  const startAt = (() => {
    try {
      const P = pw && pw.Player;
      if (P && P.audio && Number.isFinite(P.audio.currentTime) && lines !== DEMO_LINES) {
        return P.audio.currentTime;
      }
    } catch { /* ignore */ }
    return 0;
  })();

  demoStart = performance.now() - startAt * 1000;
  demoBeatAt = -1;
  postPreview('init', {
    song,
    accent: [120, 156, 255],
    lines,
    duration,
  });

  demoTimer = setInterval(() => {
    if (!modalItem) return;
    let t = (performance.now() - demoStart) / 1000;
    if (t >= duration) {
      demoStart = performance.now();
      t = 0;
    }
    postPreview('tick', { time: +t.toFixed(3), playing: true });
    if (t - demoBeatAt >= 0.58) {
      demoBeatAt = t;
      postPreview('beat', { level: 0.52, bass: 0.48, treble: 0.44 });
      postPreview('live', { bpm: 108, level: 0.45, bass: 0.44, mid: 0.4, treble: 0.36, playing: true });
    }
  }, 80);
}

function syncModalFav() {
  if (!modalItem) return;
  const on = favSet.has(modalItem.id);
  mFavBtn.setAttribute('aria-pressed', String(on));
  mFavBtn.textContent = on ? '★ 已收藏' : '☆ 收藏';
}

function openModal(item) {
  if (!item) return;
  modalItem = item;
  const token = ++modalToken;
  stopDemo();

  mNameEl.textContent = item.name;
  mIdEl.textContent = item.id;
  mDescEl.textContent = item.desc || '点击右侧「使用此形态」应用到当前播放';
  mApplyBtn.hidden = !getParentBridge();
  syncModalFav();

  const idx = filtered.findIndex((x) => x.id === item.id);
  mPrevBtn.hidden = filtered.length <= 1 || idx < 0;
  mNextBtn.hidden = filtered.length <= 1 || idx < 0;

  mLoadingEl.hidden = false;
  mErrEl.hidden = true;
  modalEl.hidden = false;
  requestAnimationFrame(() => modalEl.classList.add('is-open'));

  const url = stageIframeUrl(item);
  if (item.user) {
    try {
      const pw = getParentBridge();
      const S = pw && pw.LIZI_STUDIO;
      const list = pw && pw.__liziStageCatalog && pw.__liziStageCatalog.list();
      const full = list && list.find((x) => String(x.id) === item.id);
      if (full && full.html && S && typeof S.srcdoc === 'function') {
        mFrameEl.setAttribute('sandbox', 'allow-scripts');
        mFrameEl.removeAttribute('src');
        mFrameEl.srcdoc = S.srcdoc(full.html);
        return;
      }
    } catch { /* ignore */ }
  }
  if (!url) {
    mLoadingEl.hidden = true;
    mErrEl.hidden = false;
    return;
  }
  mFrameEl.removeAttribute('srcdoc');
  mFrameEl.removeAttribute('sandbox');
  mFrameEl.src = url;

  setTimeout(() => {
    if (modalItem && token === modalToken && !mLoadingEl.hidden) {
      mLoadingEl.hidden = true;
    }
  }, 4000);
}

function closeModal() {
  if (!modalItem && modalEl.hidden) return;
  modalItem = null;
  modalToken++;
  stopDemo();
  modalEl.classList.remove('is-open');
  setTimeout(() => {
    if (modalItem) return;
    modalEl.hidden = true;
    try {
      mFrameEl.removeAttribute('srcdoc');
      mFrameEl.src = 'about:blank';
    } catch { /* ignore */ }
  }, 180);
}

function stepModal(delta) {
  if (!modalItem || filtered.length <= 1) return;
  const idx = filtered.findIndex((x) => x.id === modalItem.id);
  if (idx < 0) return;
  const next = filtered[(idx + delta + filtered.length) % filtered.length];
  if (next) openModal(next);
}

mFrameEl.addEventListener('load', () => {
  if (!modalItem) return;
  if (mFrameEl.getAttribute('src') === 'about:blank' && !mFrameEl.hasAttribute('srcdoc')) return;
  mLoadingEl.hidden = true;
  feedPreviewLoop();
});
mFrameEl.addEventListener('error', () => {
  if (!modalItem) return;
  mLoadingEl.hidden = true;
  mErrEl.hidden = false;
});

/* ---------------- 事件绑定 ---------------- */
tabsEl.addEventListener('click', (e) => {
  const b = e.target.closest('[data-tab]');
  if (!b) return;
  activeTab = b.dataset.tab;
  tabsEl.querySelectorAll('[data-tab]').forEach((btn) => {
    const on = btn === b;
    btn.classList.toggle('is-on', on);
    btn.setAttribute('aria-selected', String(on));
  });
  rebuildList();
});

sortEl.addEventListener('click', (e) => {
  const b = e.target.closest('[data-sort]');
  if (!b) return;
  activeSort = b.dataset.sort;
  sortEl.querySelectorAll('[data-sort]').forEach((btn) => {
    btn.classList.toggle('is-on', btn === b);
  });
  rebuildList();
});

colsEl.addEventListener('click', (e) => {
  const b = e.target.closest('[data-cols]');
  if (!b) return;
  cols = Number(b.dataset.cols) || 4;
  try { localStorage.setItem(COLS_KEY, String(cols)); } catch { /* ignore */ }
  applyColsUI();
});

let searchTimer = 0;
qEl.addEventListener('input', () => {
  query = qEl.value;
  qClearEl.hidden = !query;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(rebuildList, 120);
});
qClearEl.addEventListener('click', () => {
  qEl.value = '';
  query = '';
  qClearEl.hidden = true;
  rebuildList();
  qEl.focus();
});

emptyResetEl.addEventListener('click', () => {
  activeTab = 'all';
  query = '';
  qEl.value = '';
  qClearEl.hidden = true;
  tabsEl.querySelectorAll('[data-tab]').forEach((btn) => {
    const on = btn.dataset.tab === 'all';
    btn.classList.toggle('is-on', on);
    btn.setAttribute('aria-selected', String(on));
  });
  rebuildList();
});

gridEl.addEventListener('click', (e) => {
  const card = e.target.closest('.fg-card[data-id]');
  if (!card) return;
  const item = filtered.find((x) => x.id === card.dataset.id);
  if (!item) return;

  const actBtn = e.target.closest('[data-act]');
  if (actBtn) {
    e.stopPropagation();
    if (actBtn.dataset.act === 'fav') toggleFav(item.id);
    else if (actBtn.dataset.act === 'use') applyStageToHost(item);
    return;
  }
  openModal(item);
});
gridEl.addEventListener('dblclick', (e) => {
  const card = e.target.closest('.fg-card[data-id]');
  if (!card || e.target.closest('[data-act]')) return;
  const item = filtered.find((x) => x.id === card.dataset.id);
  if (item) applyStageToHost(item);
});
gridEl.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const card = e.target.closest('.fg-card[data-id]');
  if (!card) return;
  e.preventDefault();
  const item = filtered.find((x) => x.id === card.dataset.id);
  if (item) openModal(item);
});

mCloseBtn.addEventListener('click', closeModal);
mPrevBtn.addEventListener('click', () => stepModal(-1));
mNextBtn.addEventListener('click', () => stepModal(1));
mFavBtn.addEventListener('click', () => { if (modalItem) toggleFav(modalItem.id); });
mApplyBtn.addEventListener('click', () => { if (modalItem) applyStageToHost(modalItem); });
modalEl.addEventListener('click', (e) => { if (e.target === modalEl) closeModal(); });

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && modalItem) {
    e.preventDefault();
    closeModal();
    return;
  }
  if (modalItem && e.key === 'ArrowLeft') { e.preventDefault(); stepModal(-1); return; }
  if (modalItem && e.key === 'ArrowRight') { e.preventDefault(); stepModal(1); return; }
  if (e.key === '/' && !modalItem && document.activeElement !== qEl) {
    e.preventDefault();
    qEl.focus();
  }
});

/* 初始化 */
applyColsUI();
rebuildList();

/* ==========================================================================
   public/lite-stages.js —— LIZI Lite 按需形态下载器 + 本地形态存储管理
   --------------------------------------------------------------------------
   - 仅在 window.__LIZI_LITE__ === true 时激活
   - 维护本机已下载形态集合（同步自 /api/lite/stages）
   - 暴露 window.LIZI_LITE_STAGES：
       isLite()
       isDownloaded(stageOrUrl)
       getSummary()
       refresh()
       ensureStage(stageObj)           -> Promise<boolean>（带进度浮层与失败重试）
       ensureAndRun(stageObj, onReady) -> 若已下载直接执行，否则先按需下载再执行
       removeStage(url)                -> 卸载单个已下载形态
       clearAll()                      -> 一键清空已下载形态缓存
       openManager(tab)                -> 打开「已下载 / 全部形态」管理弹窗
       setCatalogProvider(fn)          -> 由 app.js 注入完整 STAGES 目录
   ========================================================================== */
(function () {
  'use strict';

  const IS_LITE = !!window.__LIZI_LITE__;
  if (IS_LITE) {
    const addCls = () => {
      if (document.body) document.body.classList.add('is-lizi-lite');
    };
    if (document.body) addCls();
    else document.addEventListener('DOMContentLoaded', addCls, { once: true });
  }

  let downloadedSet = new Set();
  let cachedItems = [];
  let totalBytes = 0;
  let loadedOnce = false;
  let catalogProvider = null;
  let applyHandler = null;
  let mgrMask = null;
  let mgrTab = 'downloaded'; // 'downloaded' | 'all'
  let mgrQuery = '';
  let activeDlMask = null;

  function normUrl(stageOrUrl) {
    if (!stageOrUrl) return '';
    if (typeof stageOrUrl === 'string') return stageOrUrl.split(/[?#]/, 1)[0].replace(/^\/+/, '');
    if (stageOrUrl.id === 'classic' || !stageOrUrl.url) return '';
    return String(stageOrUrl.url).split(/[?#]/, 1)[0].replace(/^\/+/, '');
  }

  function formatBytes(n) {
    const v = Number(n || 0);
    if (v <= 0) return '0 KB';
    if (v < 1024 * 1024) return `${Math.max(1, Math.round(v / 1024))} KB`;
    return `${(v / (1024 * 1024)).toFixed(1)} MB`;
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  function notifyChanged() {
    document.dispatchEvent(new CustomEvent('lizi:lite-stages-changed', {
      detail: {
        count: cachedItems.length,
        totalBytes,
        downloaded: Array.from(downloadedSet),
      },
    }));
  }

  async function refresh() {
    if (!IS_LITE) return { downloaded: [], items: [], totalBytes: 0 };
    try {
      const r = await fetch('/api/lite/stages', { cache: 'no-store' });
      const d = await r.json();
      if (r.ok && d) {
        cachedItems = Array.isArray(d.items) ? d.items : [];
        downloadedSet = new Set(Array.isArray(d.downloaded) ? d.downloaded : cachedItems.map((x) => x.url));
        totalBytes = Number(d.totalBytes || 0);
        loadedOnce = true;
        notifyChanged();
        if (mgrMask) renderManager();
        return d;
      }
    } catch { /* ignore */ }
    return { downloaded: Array.from(downloadedSet), items: cachedItems, totalBytes };
  }

  function isDownloaded(stageOrUrl) {
    if (!IS_LITE) return true;
    if (stageOrUrl && typeof stageOrUrl === 'object') {
      if (stageOrUrl.id === 'classic' || !stageOrUrl.url || stageOrUrl.user) return true;
    }
    const u = normUrl(stageOrUrl);
    if (!u) return true;
    return downloadedSet.has(u);
  }

  function getSummary() {
    if (!cachedItems.length) return '仅传统播放器';
    return `已下 ${cachedItems.length} 个 · ${formatBytes(totalBytes)}`;
  }

  function closeDlOverlay() {
    if (!activeDlMask) return;
    const m = activeDlMask;
    activeDlMask = null;
    m.classList.remove('is-open');
    setTimeout(() => { try { m.remove(); } catch {} }, 180);
  }

  function ensureStage(stageObj) {
    if (!IS_LITE) return Promise.resolve(true);
    const u = normUrl(stageObj);
    if (!u) return Promise.resolve(true);
    if (!getCatalog().some(s => normUrl(s) === u)) return Promise.resolve(false);
    if (downloadedSet.has(u)) return Promise.resolve(true);

    return new Promise((resolve) => {
      closeDlOverlay();
      const mask = document.createElement('div');
      mask.className = 'lite-dl-mask';
      mask.id = 'lizi-lite-dl';
      const title = (stageObj && stageObj.name) ? stageObj.name : u.replace(/^stages\//, '');
      const idLabel = (stageObj && stageObj.id) ? `形态 #${stageObj.id}` : '按需下载形态';
      mask.innerHTML = `
        <div class="lite-dl-card" role="dialog" aria-modal="true" aria-label="下载形态">
          <div class="lite-dl-card__eyebrow">LIZI LITE · ${esc(idLabel)}</div>
          <h3 class="lite-dl-card__title">正在获取「${esc(title)}」</h3>
          <p class="lite-dl-card__sub" data-role="sub">首次使用需要从远程形态库拉取，下载后自动缓存至本机，下次即点即开。</p>
          <div class="lite-dl-bar"><div class="lite-dl-bar__fill"></div></div>
          <div class="lite-dl-acts">
            <button type="button" class="lite-btn" data-act="cancel">取消</button>
            <button type="button" class="lite-btn lite-btn--primary" data-act="retry" hidden>重试下载</button>
          </div>
        </div>
      `;
      document.body.appendChild(mask);
      activeDlMask = mask;
      requestAnimationFrame(() => mask.classList.add('is-open'));

      const card = mask.querySelector('.lite-dl-card');
      const subEl = mask.querySelector('[data-role="sub"]');
      const retryBtn = mask.querySelector('[data-act="retry"]');
      const cancelBtn = mask.querySelector('[data-act="cancel"]');
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        closeDlOverlay();
        resolve(ok);
      };

      const startFetch = async () => {
        card.classList.remove('is-error');
        retryBtn.hidden = true;
        subEl.textContent = '正在从远程形态库拉取并缓存至本机…';
        try {
          const r = await fetch('/api/lite/stages/ensure', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: u }),
          });
          const d = await r.json().catch(() => ({}));
          if (!r.ok || !d.ok) {
            throw new Error((d && d.error) || `下载失败 (HTTP ${r.status})`);
          }
          if (settled) return;
          downloadedSet.add(u);
          await refresh();
          done(true);
        } catch (err) {
          if (settled) return;
          card.classList.add('is-error');
          subEl.textContent = `下载失败：${err && err.message ? err.message : '网络连接异常'}。可重试或继续使用内置传统播放器。`;
          retryBtn.hidden = false;
        }
      };

      cancelBtn.addEventListener('click', () => done(false));
      retryBtn.addEventListener('click', () => startFetch());
      mask.addEventListener('click', (e) => {
        if (e.target === mask && card.classList.contains('is-error')) done(false);
      });

      startFetch();
    });
  }

  async function ensureAndRun(stageObj, onReady) {
    if (isDownloaded(stageObj)) {
      if (typeof onReady === 'function') onReady();
      return true;
    }
    const ok = await ensureStage(stageObj);
    if (ok && typeof onReady === 'function') onReady();
    return ok;
  }

  async function removeStage(url) {
    const u = normUrl(url);
    if (!u) return false;
    try {
      const r = await fetch('/api/lite/stages/remove', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: u }),
      });
      if (r.ok) {
        downloadedSet.delete(u);
        await refresh();
        return true;
      }
    } catch { /* ignore */ }
    return false;
  }

  async function clearAll() {
    try {
      const r = await fetch('/api/lite/stages/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (r.ok) {
        downloadedSet.clear();
        await refresh();
        return true;
      }
    } catch { /* ignore */ }
    return false;
  }

  function getCatalog() {
    if (typeof catalogProvider === 'function') {
      try { return catalogProvider() || []; } catch { return []; }
    }
    return [];
  }

  function closeManager() {
    if (!mgrMask) return;
    const m = mgrMask;
    mgrMask = null;
    m.classList.remove('is-open');
    setTimeout(() => { try { m.remove(); } catch {} }, 180);
  }

  function renderManager() {
    if (!mgrMask) return;
    const statEl = mgrMask.querySelector('[data-role="stat"]');
    const bodyEl = mgrMask.querySelector('[data-role="body"]');
    const clearBtn = mgrMask.querySelector('[data-act="clear-all"]');
    const tabDl = mgrMask.querySelector('[data-tab="downloaded"]');
    const tabAll = mgrMask.querySelector('[data-tab="all"]');

    const catalog = getCatalog();
    const byUrl = new Map();
    for (const s of catalog) {
      if (s && s.url) byUrl.set(normUrl(s.url), s);
    }

    if (statEl) {
      statEl.textContent = cachedItems.length
        ? `内置传统播放器 + 已下载 ${cachedItems.length} 个形态 · 共占 ${formatBytes(totalBytes)}`
        : '当前仅使用内置传统播放器 · 0 个额外形态缓存';
    }
    if (clearBtn) clearBtn.hidden = cachedItems.length === 0;
    if (tabDl) {
      tabDl.textContent = `已下载 (${cachedItems.length})`;
      tabDl.classList.toggle('is-on', mgrTab === 'downloaded');
    }
    if (tabAll) {
      const totalRemote = catalog.filter((s) => s && s.url).length;
      tabAll.textContent = `按需形态库 (${totalRemote})`;
      tabAll.classList.toggle('is-on', mgrTab === 'all');
    }

    const q = mgrQuery.trim().toLowerCase();
    const rows = [];

    if (mgrTab === 'downloaded') {
      const filtered = cachedItems.filter((it) => {
        const meta = byUrl.get(it.url);
        if (!q) return true;
        const hay = `${meta ? `${meta.id} ${meta.name} ${meta.desc || ''}` : ''} ${it.file}`.toLowerCase();
        return hay.includes(q);
      });
      if (!filtered.length) {
        bodyEl.innerHTML = `<div class="lite-mgr__empty">${
          cachedItems.length
            ? '没有匹配的已下载形态'
            : '还没有下载任何额外形态。<br>默认使用内置「传统播放器」，需要时可切到「按需形态库」随用随下。'
        }</div>`;
        return;
      }
      for (const it of filtered) {
        const meta = byUrl.get(it.url);
        const name = meta ? meta.name : it.file.replace(/\.html$/i, '');
        const id = meta ? meta.id : '';
        const desc = meta ? (meta.desc || it.file) : it.file;
        rows.push(`
          <div class="lite-mgr__row" data-url="${esc(it.url)}" data-id="${esc(id)}">
            <div class="lite-mgr__meta">
              <div class="lite-mgr__name">
                <span>${esc(name)}</span>
                ${id ? `<span class="lite-mgr__id">#${esc(id)}</span>` : ''}
              </div>
              <div class="lite-mgr__desc">${esc(desc)}</div>
            </div>
            <span class="lite-mgr__size">${esc(formatBytes(it.bytes))}</span>
            <div class="lite-mgr__row-acts">
              ${id ? '<button type="button" class="lite-btn lite-btn--primary" data-row-act="use">使用</button>' : ''}
              <button type="button" class="lite-btn lite-btn--danger" data-row-act="remove">卸载</button>
            </div>
          </div>
        `);
      }
    } else {
      const list = catalog.filter((s) => {
        if (!s || (!s.url && s.id !== 'classic')) return false;
        if (!q) return true;
        return `${s.id} ${s.name} ${s.desc || ''}`.toLowerCase().includes(q);
      });
      if (!list.length) {
        bodyEl.innerHTML = '<div class="lite-mgr__empty">没有找到匹配的形态</div>';
        return;
      }
      for (const s of list) {
        const isClassic = s.id === 'classic' || !s.url;
        const u = normUrl(s.url);
        const local = isClassic || downloadedSet.has(u);
        const itemStat = local && !isClassic ? cachedItems.find((x) => x.url === u) : null;
        rows.push(`
          <div class="lite-mgr__row" data-url="${esc(u)}" data-id="${esc(s.id)}">
            <div class="lite-mgr__meta">
              <div class="lite-mgr__name">
                <span>${esc(s.name)}</span>
                ${!isClassic ? `<span class="lite-mgr__id">#${esc(s.id)}</span>` : '<span class="stage-item__lite-tag stage-item__lite-tag--builtin">内置默认</span>'}
                ${!isClassic && local ? '<span class="stage-item__lite-tag stage-item__lite-tag--local">已下载</span>' : ''}
              </div>
              <div class="lite-mgr__desc">${esc(s.desc || '')}</div>
            </div>
            ${itemStat ? `<span class="lite-mgr__size">${esc(formatBytes(itemStat.bytes))}</span>` : ''}
            <div class="lite-mgr__row-acts">
              ${isClassic
                ? '<button type="button" class="lite-btn lite-btn--primary" data-row-act="use">进入</button>'
                : local
                  ? '<button type="button" class="lite-btn lite-btn--primary" data-row-act="use">进入</button><button type="button" class="lite-btn lite-btn--danger" data-row-act="remove">卸载</button>'
                  : '<button type="button" class="lite-btn" data-row-act="download">下载并使用</button>'}
            </div>
          </div>
        `);
      }
    }
    bodyEl.innerHTML = rows.join('');
  }

  function openManager(initialTab) {
    if (initialTab === 'all' || initialTab === 'downloaded') mgrTab = initialTab;
    else mgrTab = cachedItems.length ? 'downloaded' : 'all';

    if (mgrMask) {
      renderManager();
      return;
    }
    const mask = document.createElement('div');
    mask.className = 'lite-mgr-mask';
    mask.id = 'lizi-lite-mgr';
    mask.innerHTML = `
      <section class="lite-mgr" role="dialog" aria-modal="true" aria-label="LIZI Lite 按需形态库">
        <header class="lite-mgr__head">
          <div>
            <h2 class="lite-mgr__title">按需形态库与存储</h2>
            <p class="lite-mgr__stat" data-role="stat">正在读取本地缓存…</p>
          </div>
          <button type="button" class="lite-mgr__close" data-act="close" aria-label="关闭">×</button>
        </header>
        <div class="lite-mgr__bar">
          <div class="lite-mgr__tabs" role="tablist">
            <button type="button" class="lite-mgr__tab" data-tab="downloaded">已下载</button>
            <button type="button" class="lite-mgr__tab" data-tab="all">按需形态库</button>
          </div>
          <input type="search" class="lite-mgr__search" data-role="search" placeholder="搜索形态名或编号…" autocomplete="off" spellcheck="false">
          <button type="button" class="lite-btn lite-btn--danger" data-act="clear-all" hidden>清空缓存</button>
        </div>
        <div class="lite-mgr__body" data-role="body"></div>
      </section>
    `;
    document.body.appendChild(mask);
    mgrMask = mask;
    requestAnimationFrame(() => mask.classList.add('is-open'));

    const searchInput = mask.querySelector('[data-role="search"]');
    searchInput.value = mgrQuery;
    searchInput.addEventListener('input', () => {
      mgrQuery = searchInput.value;
      renderManager();
    });

    mask.addEventListener('click', async (e) => {
      if (e.target === mask || e.target.closest('[data-act="close"]')) {
        closeManager();
        return;
      }
      const tabBtn = e.target.closest('[data-tab]');
      if (tabBtn) {
        mgrTab = tabBtn.getAttribute('data-tab');
        renderManager();
        return;
      }
      if (e.target.closest('[data-act="clear-all"]')) {
        const btn = e.target.closest('[data-act="clear-all"]');
        btn.disabled = true;
        btn.textContent = '清空中…';
        await clearAll();
        btn.disabled = false;
        btn.textContent = '清空缓存';
        return;
      }
      const actBtn = e.target.closest('[data-row-act]');
      if (!actBtn) return;
      const row = actBtn.closest('.lite-mgr__row');
      if (!row) return;
      const act = actBtn.getAttribute('data-row-act');
      const id = row.getAttribute('data-id');
      const url = row.getAttribute('data-url');

      if (act === 'remove') {
        actBtn.disabled = true;
        actBtn.textContent = '卸载中…';
        await removeStage(url);
        return;
      }
      if (act === 'use' || act === 'download') {
        const catalog = getCatalog();
        const s = catalog.find((x) => x && x.id === id);
        if (!s) return;
        if (act === 'download') {
          const ok = await ensureStage(s);
          if (!ok) return;
        }
        closeManager();
        if (typeof applyHandler === 'function') applyHandler(s.id);
        else document.dispatchEvent(new CustomEvent('lizi:apply-stage', { detail: { id: s.id } }));
      }
    });

    const onKey = (e) => {
      if (!mgrMask) {
        document.removeEventListener('keydown', onKey);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closeManager();
      }
    };
    document.addEventListener('keydown', onKey);

    renderManager();
    refresh();
  }

  window.LIZI_LITE_STAGES = {
    isLite: () => IS_LITE,
    isLoaded: () => loadedOnce,
    isDownloaded,
    getSummary,
    getCount: () => cachedItems.length,
    getTotalBytes: () => totalBytes,
    refresh,
    ensureStage,
    ensureAndRun,
    removeStage,
    clearAll,
    openManager,
    setCatalogProvider: (fn) => { catalogProvider = fn; },
    setApplyHandler: (fn) => { applyHandler = fn; },
  };

  if (IS_LITE) {
    refresh();
  }
})();

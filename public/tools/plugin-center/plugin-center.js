/* ==========================================================================
   LIZI Air · 扩展中心与插件运行容器（public/tools/plugin-center/plugin-center.js）
   --------------------------------------------------------------------------
   功能：
     1. 展示「常驻内置」与「按需扩展」分层视图（当前默认走本地预览源，预留 GitHub+镜像配置）
     2. 支持工具插件（联动本地音乐/播放器 vs 无需宿主独立运行）与形态插件的安装/更新/停用/卸载
     3. 支持本地导入 .zip / .html 插件包
     4. 沙箱运行容器（sandbox="allow-scripts"）+ LiziPluginBridge 权限白名单通信
   ========================================================================== */
window.LIZI_PLUGINS = (() => {
  'use strict';

  const TABS = [
    { id: 'all', label: '全部' },
    { id: 'music', label: '音乐联动' },
    { id: 'standalone', label: '独立工具' },
    { id: 'stage', label: '视觉形态' },
    { id: 'installed', label: '已安装' },
  ];

  const PERM_LABELS = {
    'library.read': '读取本地曲库与队列',
    'player.read': '读取当前播放歌曲',
    'player.control': '控制播放/切歌/推入队列',
    'audio.live': '订阅实时节拍与频谱',
    'lyric.read': '读取同步歌词',
    'stage.c100': '接入全屏形态舞台协议',
  };

  /* 仅用于在扩展中心展示“哪些是软件自带常驻、哪些是自己按需装的”，不重复执行逻辑 */
  const BUILTIN_SUMMARY = [
    { id: 'sing', name: '人声跟唱', desc: 'AI 伴奏 · 原唱滑块（常驻内置）' },
    { id: 'wallpaper', name: '电脑壁纸', desc: '动态桌面壁纸（常驻内置）' },
    { id: 'videoexport', name: '视频导出', desc: '形态片段 · MP4（常驻内置）' },
    { id: 'spatial', name: '空间音频', desc: '360° 声场（常驻内置）' },
    { id: 'worldcup', name: '歌单世界杯', desc: '淘汰赛选出最爱（常驻内置）' },
  ];

  let installed = [];
  let registryData = null;
  let activeTab = 'all';
  let drawerOpen = false;
  let busyIds = new Set();

  let modal = null;
  let bodyEl = null;
  let tabsEl = null;
  let summaryEl = null;
  let pillEl = null;
  let noticeEl = null;
  let drawerEl = null;
  let fileIn = null;

  let runner = null;
  let runnerFrame = null;
  let runnerTitle = null;
  let runnerBadge = null;
  let activePlugin = null;
  let bridgeCleanup = [];

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  async function apiGet(path) {
    const res = await fetch(path, { cache: 'no-store' });
    const data = await res.json();
    if (!res.ok || (data && data.code >= 400)) {
      throw new Error((data && data.error) || `HTTP ${res.status}`);
    }
    return data;
  }

  async function apiPost(path, body) {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    const data = await res.json();
    if (!res.ok || (data && data.code >= 400)) {
      throw new Error((data && data.error) || `HTTP ${res.status}`);
    }
    return data;
  }

  function dispatchChange() {
    try {
      document.dispatchEvent(new CustomEvent('lizi:plugins', {
        detail: { installed: installed.slice() },
      }));
    } catch { /* ignore */ }
  }

  async function refreshInstalled() {
    try {
      const d = await apiGet('/api/plugins/installed');
      installed = Array.isArray(d.items) ? d.items : [];
      dispatchChange();
    } catch { /* 服务端未就绪时保持空列表 */ }
    return installed;
  }

  function getActiveToolEntries() {
    return installed
      .filter((x) => x && x.type === 'tool' && x.enabled !== false)
      .map((x) => ({
        id: `ext:${x.id}`,
        pluginId: x.id,
        name: x.name || x.id,
        desc: x.desc || (x.hostMode === 'bridge' ? '联动音乐插件' : '独立插件工具'),
        ext: true,
        hostMode: x.hostMode === 'bridge' ? 'bridge' : 'standalone',
        act: () => openToolPlugin(x),
      }));
  }

  function getStageEntries() {
    return installed
      .filter((x) => x && x.type === 'stage' && x.enabled !== false)
      .map((x) => ({
        id: `ext:${x.id}`,
        pluginId: x.id,
        name: x.name || x.id,
        desc: x.desc || '扩展形态',
        url: `/plugins/stages/${encodeURIComponent(x.id)}/${encodeURIComponent(x.entry || 'index.html')}`,
        ext: true,
      }));
  }

  /* ---------------- 宿主桥接（LiziPluginBridge） ---------------- */
  function clearBridgeSubs() {
    bridgeCleanup.forEach((fn) => { try { fn(); } catch { /* ignore */ } });
    bridgeCleanup = [];
  }

  function snapshotTrack(t) {
    if (!t) return null;
    return {
      id: t.id,
      name: t.name || '',
      artists: t.artists || t.artist || '',
      album: t.album || '',
      cover: t.cover || '',
      duration: t.duration || 0,
      source: t.source || 'netease',
    };
  }

  function hasPerm(plugin, perm) {
    if (!plugin || plugin.hostMode !== 'bridge') return false;
    return Array.isArray(plugin.permissions) && plugin.permissions.includes(perm);
  }

  async function handleBridgeAction(plugin, action, payload) {
    const P = window.Player || null;
    if (action === 'storage.get') {
      const k = `lizi.plugin.data.${plugin.id}.${String((payload && payload.key) || '')}`;
      try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; }
    }
    if (action === 'storage.set') {
      const k = `lizi.plugin.data.${plugin.id}.${String((payload && payload.key) || '')}`;
      try { localStorage.setItem(k, JSON.stringify(payload ? payload.val : null)); return true; } catch { return false; }
    }
    if (action === 'player.state') {
      if (!hasPerm(plugin, 'player.read')) throw new Error('缺少 player.read 权限');
      const st = (P && P.state) || {};
      const cur = Array.isArray(st.queue) && st.index >= 0 ? st.queue[st.index] : null;
      return {
        playing: !!(P && P.audio && !P.audio.paused),
        currentTime: Number((P && P.audio && P.audio.currentTime) || 0),
        duration: Number((P && P.audio && P.audio.duration) || 0),
        track: snapshotTrack(cur),
      };
    }
    if (action === 'player.queue') {
      if (!hasPerm(plugin, 'library.read') && !hasPerm(plugin, 'player.read')) {
        throw new Error('缺少 library.read / player.read 权限');
      }
      const st = (P && P.state) || {};
      return {
        index: Number(st.index || 0),
        queue: (Array.isArray(st.queue) ? st.queue : []).map(snapshotTrack),
      };
    }
    if (action === 'lyric.current') {
      if (!hasPerm(plugin, 'lyric.read')) throw new Error('缺少 lyric.read 权限');
      const st = (P && P.state) || {};
      return {
        lines: Array.isArray(st.lyric) ? st.lyric : [],
        active: Number(st.lyricIndex ?? -1),
      };
    }
    if (action === 'library.local') {
      if (!hasPerm(plugin, 'library.read')) throw new Error('缺少 library.read 权限');
      const L = window.LIZI_LOCAL;
      if (!L || typeof L.list !== 'function') return [];
      const rows = await L.list();
      return (Array.isArray(rows) ? rows : []).map((r) => ({
        id: r.id,
        name: r.name,
        artists: r.artists || r.artist || '',
        album: r.album || '',
        duration: r.duration || 0,
        source: 'local',
      }));
    }
    if (action === 'player.playQueue') {
      if (!hasPerm(plugin, 'player.control')) throw new Error('缺少 player.control 权限');
      if (!P || typeof P.playQueue !== 'function') throw new Error('播放器未就绪');
      const tracks = Array.isArray(payload && payload.tracks) ? payload.tracks : [];
      if (!tracks.length) throw new Error('播放列表为空');
      const idx = Math.max(0, Math.min(tracks.length - 1, Number((payload && payload.index) || 0)));
      await P.playQueue(tracks, idx, true);
      return true;
    }
    if (action === 'player.toggle') {
      if (!hasPerm(plugin, 'player.control')) throw new Error('缺少 player.control 权限');
      if (P && typeof P.toggle === 'function') P.toggle();
      return true;
    }
    if (action === 'player.next') {
      if (!hasPerm(plugin, 'player.control')) throw new Error('缺少 player.control 权限');
      if (P && typeof P.next === 'function') P.next();
      return true;
    }
    if (action === 'player.prev') {
      if (!hasPerm(plugin, 'player.control')) throw new Error('缺少 player.control 权限');
      if (P && typeof P.prev === 'function') P.prev();
      return true;
    }
    if (action === 'player.seek') {
      if (!hasPerm(plugin, 'player.control')) throw new Error('缺少 player.control 权限');
      if (P && typeof P.seek === 'function') P.seek(Number((payload && payload.sec) || 0));
      return true;
    }
    throw new Error('未知或未授权的操作: ' + action);
  }

  function postRunnerEvent(event, payload) {
    if (!runnerFrame || !runnerFrame.contentWindow) return;
    try {
      runnerFrame.contentWindow.postMessage({ __liziPlugin: 1, kind: 'event', event, payload }, '*');
    } catch { /* ignore */ }
  }

  function attachBridgeEvents(plugin) {
    clearBridgeSubs();
    if (!plugin || plugin.hostMode !== 'bridge') return;
    const P = window.Player || null;
    const B = typeof Beat !== 'undefined' ? Beat : window.Beat;

    if (P && typeof P.on === 'function') {
      if (hasPerm(plugin, 'player.read')) {
        const pushTrack = () => {
          const st = P.state || {};
          const cur = Array.isArray(st.queue) && st.index >= 0 ? st.queue[st.index] : null;
          postRunnerEvent('track', {
            playing: !!(P.audio && !P.audio.paused),
            track: snapshotTrack(cur),
          });
        };
        const u1 = P.on('track', pushTrack);
        const u2 = P.on('play', pushTrack);
        const u3 = P.on('pause', pushTrack);
        [u1, u2, u3].forEach((u) => { if (typeof u === 'function') bridgeCleanup.push(u); });
      }
      if (hasPerm(plugin, 'lyric.read')) {
        const u4 = P.on('lyric', (d) => postRunnerEvent('lyric', d));
        if (typeof u4 === 'function') bridgeCleanup.push(u4);
      }
    }

    if (B && typeof B.on === 'function' && hasPerm(plugin, 'audio.live')) {
      const ub = B.on('beat', (b) => postRunnerEvent('beat', b));
      const uf = B.on('frame', (st) => postRunnerEvent('live', st));
      if (typeof ub === 'function') bridgeCleanup.push(ub);
      if (typeof uf === 'function') bridgeCleanup.push(uf);
    }
  }

  let runnerListenerBound = false;
  function ensureRunner() {
    if (runner) return;
    runner = document.createElement('div');
    runner.className = 'lizi-pr-modal';
    runner.id = 'lizi-plugin-runner';
    runner.hidden = true;
    runner.innerHTML = `
      <div class="lizi-pr-sheet" role="dialog" aria-modal="true" aria-labelledby="lizi-pr-title">
        <header class="lizi-pr-head">
          <div class="lizi-pr-meta">
            <b id="lizi-pr-title">插件运行中</b>
            <span class="lizi-pc-badge" id="lizi-pr-badge"></span>
          </div>
          <button class="lizi-pc-btn lizi-pc-btn--close" id="lizi-pr-close" type="button" aria-label="关闭">×</button>
        </header>
        <iframe class="lizi-pr-frame" id="lizi-pr-frame" sandbox="allow-scripts allow-downloads" title="插件运行窗口"></iframe>
      </div>`;
    document.body.appendChild(runner);
    runnerTitle = document.getElementById('lizi-pr-title');
    runnerBadge = document.getElementById('lizi-pr-badge');
    runnerFrame = document.getElementById('lizi-pr-frame');

    const closeBtn = document.getElementById('lizi-pr-close');
    closeBtn.addEventListener('click', closeRunner);
    runner.addEventListener('click', (e) => {
      e.stopPropagation();
      if (e.target === runner) closeRunner();
    });

    if (!runnerListenerBound) {
      runnerListenerBound = true;
      window.addEventListener('message', async (e) => {
        if (!runnerFrame || e.source !== runnerFrame.contentWindow) return;
        const d = e.data;
        if (!d || d.__liziPlugin !== 1 || !activePlugin) return;
        if (d.kind === 'ready') {
          attachBridgeEvents(activePlugin);
          return;
        }
        if (d.kind === 'req' && d.reqId) {
          try {
            const result = await handleBridgeAction(activePlugin, d.action, d.payload);
            e.source.postMessage({ __liziPlugin: 1, kind: 'res', reqId: d.reqId, result }, '*');
          } catch (err) {
            e.source.postMessage({
              __liziPlugin: 1, kind: 'res', reqId: d.reqId,
              error: String((err && err.message) || err),
            }, '*');
          }
        }
      });
    }
  }

  function closeRunner() {
    clearBridgeSubs();
    activePlugin = null;
    if (!runner) return;
    runner.classList.remove('is-open');
    setTimeout(() => {
      if (activePlugin) return;
      if (runnerFrame) runnerFrame.src = 'about:blank';
      runner.hidden = true;
    }, 180);
  }

  function openToolPlugin(plugin) {
    if (!plugin) return;
    ensureRunner();
    activePlugin = plugin;
    if (runnerTitle) runnerTitle.textContent = plugin.name || plugin.id;
    if (runnerBadge) {
      const isBridge = plugin.hostMode === 'bridge';
      runnerBadge.className = 'lizi-pc-badge ' + (isBridge ? 'lizi-pc-badge--bridge' : 'lizi-pc-badge--standalone');
      runnerBadge.textContent = isBridge ? '联动音乐（已授权）' : '独立沙箱（无宿主权限）';
    }
    runner.hidden = false;
    requestAnimationFrame(() => runner.classList.add('is-open'));
    const entry = encodeURIComponent(plugin.entry || 'index.html');
    runnerFrame.src = `/plugins/tools/${encodeURIComponent(plugin.id)}/${entry}`;
  }

  /* ---------------- 扩展中心 UI ---------------- */
  function ensureModal() {
    if (modal) return;
    modal = document.createElement('div');
    modal.className = 'lizi-pc-modal';
    modal.id = 'lizi-plugin-center';
    modal.hidden = true;
    modal.innerHTML = `
      <div class="lizi-pc-sheet" role="dialog" aria-modal="true" aria-labelledby="lizi-pc-title">
        <header class="lizi-pc-head">
          <div>
            <span class="lizi-pc-eyebrow">
              <span>PLUGIN CENTER</span>
              <span class="lizi-pc-source-pill" id="lizi-pc-pill">加载中…</span>
            </span>
            <h2 class="lizi-pc-title" id="lizi-pc-title">扩展中心 · 工具与形态</h2>
            <p class="lizi-pc-sub">核心工具随软件常驻，更多好玩工具与视觉形态可按需安装或卸载</p>
          </div>
          <div class="lizi-pc-head-acts">
            <button class="lizi-pc-btn" id="lizi-pc-import" type="button">本地导入</button>
            <button class="lizi-pc-btn" id="lizi-pc-repo-btn" type="button">仓库源设置</button>
            <button class="lizi-pc-btn" id="lizi-pc-refresh" type="button">刷新目录</button>
            <button class="lizi-pc-btn lizi-pc-btn--close" id="lizi-pc-close" type="button" aria-label="关闭">×</button>
          </div>
        </header>
        <div class="lizi-pc-drawer" id="lizi-pc-drawer" hidden>
          <div class="lizi-pc-drawer-row">
            <input class="lizi-pc-input" id="lizi-pc-repo" type="text" placeholder="GitHub 仓库（默认：woshi32s/liziair-plugins）">
            <input class="lizi-pc-input lizi-pc-input--sm" id="lizi-pc-branch" type="text" placeholder="分支 (main)">
          </div>
          <div class="lizi-pc-drawer-row">
            <input class="lizi-pc-input" id="lizi-pc-mirror" type="text" placeholder="可选：自定义加速代理前缀（例：https://gh-proxy.com）">
            <label class="lizi-pc-chk"><input id="lizi-pc-prefer-mirror" type="checkbox" checked> 优先国内镜像（jsDelivr / Fastly）</label>
            <button class="lizi-pc-btn lizi-pc-btn--primary" id="lizi-pc-save-cfg" type="button">保存并拉取</button>
          </div>
          <p class="lizi-pc-drawer-hint">提示：默认已绑定官方扩展仓库 woshi32s/liziair-plugins（优先走 jsDelivr / Fastly 加速并做 SHA-256 校验），也可随时替换为任意 GitHub 扩展仓库。</p>
        </div>
        <div class="lizi-pc-toolbar">
          <div class="lizi-pc-tabs" id="lizi-pc-tabs" role="tablist"></div>
          <span class="lizi-pc-summary" id="lizi-pc-summary"></span>
        </div>
        <div class="lizi-pc-notice" id="lizi-pc-notice" hidden></div>
        <div class="lizi-pc-body" id="lizi-pc-body"></div>
        <input type="file" id="lizi-pc-file" accept=".html,.htm,.zip" hidden>
      </div>`;
    document.body.appendChild(modal);

    bodyEl = document.getElementById('lizi-pc-body');
    tabsEl = document.getElementById('lizi-pc-tabs');
    summaryEl = document.getElementById('lizi-pc-summary');
    pillEl = document.getElementById('lizi-pc-pill');
    noticeEl = document.getElementById('lizi-pc-notice');
    drawerEl = document.getElementById('lizi-pc-drawer');
    fileIn = document.getElementById('lizi-pc-file');

    modal.addEventListener('click', (e) => {
      e.stopPropagation();
      if (e.target === modal) close();
    });
    document.getElementById('lizi-pc-close').addEventListener('click', close);
    document.getElementById('lizi-pc-refresh').addEventListener('click', () => loadRegistry());
    document.getElementById('lizi-pc-repo-btn').addEventListener('click', () => {
      drawerOpen = !drawerOpen;
      drawerEl.hidden = !drawerOpen;
    });
    document.getElementById('lizi-pc-save-cfg').addEventListener('click', saveRepoConfig);
    document.getElementById('lizi-pc-import').addEventListener('click', () => fileIn && fileIn.click());
    fileIn.addEventListener('change', onImportFile);

    tabsEl.addEventListener('click', (e) => {
      const b = e.target && e.target.closest ? e.target.closest('[data-tab]') : null;
      if (!b) return;
      activeTab = b.dataset.tab;
      renderModal();
    });

    bodyEl.addEventListener('click', onBodyClick);
  }

  let lastError = '';
  let loadingRegistry = false;

  async function saveConfig(cfg) {
    lastError = '';
    const payload = {
      repo: String((cfg && cfg.repo) || '').trim(),
      branch: String((cfg && cfg.branch) || '').trim() || 'main',
      customMirror: String((cfg && cfg.customMirror) || '').trim(),
      preferMirror: !cfg || cfg.preferMirror !== false,
    };
    try {
      await apiPost('/api/plugins/config', payload);
      await loadRegistry();
      return { ok: true };
    } catch (e) {
      lastError = e.message;
      showNotice(e.message);
      dispatchChange();
      return { ok: false, error: e.message };
    }
  }

  async function saveRepoConfig() {
    const res = await saveConfig({
      repo: document.getElementById('lizi-pc-repo').value,
      branch: document.getElementById('lizi-pc-branch').value,
      customMirror: document.getElementById('lizi-pc-mirror').value,
      preferMirror: !!document.getElementById('lizi-pc-prefer-mirror').checked,
    });
    if (res.ok && drawerEl) {
      drawerOpen = false;
      drawerEl.hidden = true;
    }
  }

  async function importFile(file) {
    if (!file) return { ok: false, error: '未选择文件' };
    lastError = '';
    const isZip = /\.zip$/i.test(file.name);
    const isStageGuess = /stage|形态/i.test(file.name);
    const type = isStageGuess ? 'stage' : 'tool';
    try {
      if (isZip) {
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let bin = '';
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        await apiPost('/api/plugins/import', {
          zipBase64: btoa(bin),
          filename: file.name,
          type,
          hostMode: 'bridge',
        });
      } else {
        const rawHtml = await file.text();
        await apiPost('/api/plugins/import', {
          rawHtml,
          filename: file.name,
          name: file.name.replace(/\.(html?|txt)$/i, ''),
          type,
          hostMode: 'bridge',
        });
      }
      await loadRegistry();
      await refreshInstalled();
      return { ok: true };
    } catch (e) {
      lastError = '导入失败：' + e.message;
      showNotice(lastError);
      dispatchChange();
      return { ok: false, error: lastError };
    }
  }

  async function onImportFile() {
    const file = fileIn && fileIn.files && fileIn.files[0];
    if (!file) return;
    fileIn.value = '';
    await importFile(file);
  }

  function showNotice(msg) {
    if (!noticeEl) return;
    noticeEl.textContent = msg || '';
    noticeEl.hidden = !msg;
  }

  async function performAction(act, id, type) {
    const normType = type || 'tool';
    const key = `${normType}:${id}`;
    if (busyIds.has(key)) return { ok: false };

    if (act === 'open') {
      const hit = installed.find((x) => x.id === id && x.type === normType);
      if (!hit) return { ok: false };
      if (normType === 'stage') {
        close();
        document.dispatchEvent(new CustomEvent('lizi:apply-stage', { detail: { id: 'ext:' + id } }));
      } else {
        openToolPlugin(hit);
      }
      return { ok: true };
    }

    lastError = '';
    busyIds.add(key);
    renderModal();
    dispatchChange();
    try {
      if (act === 'install' || act === 'update') {
        const res = await apiPost('/api/plugins/install', { id, type: normType });
        installed = Array.isArray(res.items) ? res.items : installed;
      } else if (act === 'uninstall') {
        const res = await apiPost('/api/plugins/uninstall', { id, type: normType });
        installed = Array.isArray(res.items) ? res.items : installed;
      } else if (act === 'toggle') {
        const cur = installed.find((x) => x.id === id && x.type === normType);
        const nextOn = !(cur && cur.enabled !== false);
        const res = await apiPost('/api/plugins/toggle', { id, type: normType, enabled: nextOn });
        installed = Array.isArray(res.items) ? res.items : installed;
      }
      await loadRegistry();
      return { ok: true };
    } catch (err) {
      lastError = err.message;
      showNotice(err.message);
      return { ok: false, error: err.message };
    } finally {
      busyIds.delete(key);
      renderModal();
      dispatchChange();
    }
  }

  async function onBodyClick(e) {
    const btn = e.target && e.target.closest ? e.target.closest('[data-act]') : null;
    if (!btn) return;
    await performAction(btn.dataset.act, btn.dataset.id, btn.dataset.type || 'tool');
  }

  function permSummary(item) {
    if (item.type === 'stage') return '协议：接入全屏歌词与节拍同步舞台';
    if (item.hostMode !== 'bridge') return '权限：纯沙箱独立运行，不访问歌曲与曲库';
    const names = (Array.isArray(item.permissions) ? item.permissions : [])
      .map((p) => PERM_LABELS[p] || p);
    return '权限：' + (names.length ? names.join(' · ') : '受控宿主联动');
  }

  function cardHtml(item) {
    const key = `${item.type}:${item.id}`;
    const busy = busyIds.has(key);
    const typeBadge = item.type === 'stage'
      ? '<span class="lizi-pc-badge lizi-pc-badge--stage">视觉形态</span>'
      : (item.hostMode === 'bridge'
        ? '<span class="lizi-pc-badge lizi-pc-badge--bridge">工具 · 联动音乐</span>'
        : '<span class="lizi-pc-badge lizi-pc-badge--standalone">工具 · 独立运行</span>');
    const stateBadge = item.installed
      ? (item.enabled !== false
        ? '<span class="lizi-pc-badge lizi-pc-badge--on">已启用</span>'
        : '<span class="lizi-pc-badge lizi-pc-badge--pinned">已停用</span>')
      : '';

    let acts = '';
    if (!item.installed) {
      acts = `<button class="lizi-pc-btn lizi-pc-btn--primary" data-act="install" data-id="${esc(item.id)}" data-type="${esc(item.type)}" ${busy ? 'disabled' : ''}>${busy ? '安装中…' : '安装'}</button>`;
    } else {
      const openText = item.type === 'stage' ? '立即体验' : '打开';
      const toggleText = item.enabled !== false ? '停用' : '启用';
      acts = `
        ${item.enabled !== false ? `<button class="lizi-pc-btn lizi-pc-btn--primary" data-act="open" data-id="${esc(item.id)}" data-type="${esc(item.type)}">${openText}</button>` : ''}
        ${item.hasUpdate ? `<button class="lizi-pc-btn" data-act="update" data-id="${esc(item.id)}" data-type="${esc(item.type)}" ${busy ? 'disabled' : ''}>更新</button>` : ''}
        <button class="lizi-pc-btn" data-act="toggle" data-id="${esc(item.id)}" data-type="${esc(item.type)}" ${busy ? 'disabled' : ''}>${toggleText}</button>
        <button class="lizi-pc-btn lizi-pc-btn--danger" data-act="uninstall" data-id="${esc(item.id)}" data-type="${esc(item.type)}" ${busy ? 'disabled' : ''}>卸载</button>`;
    }

    return `<article class="lizi-pc-card${item.installed && item.enabled === false ? ' is-disabled' : ''}">
      <div class="lizi-pc-card-top">
        <div class="lizi-pc-card-title">
          <b>${esc(item.name)}</b>
          <span class="lizi-pc-ver">v${esc(item.version || '1.0.0')}</span>
        </div>
        <div class="lizi-pc-badges">${typeBadge}${stateBadge}</div>
      </div>
      <p class="lizi-pc-desc">${esc(item.desc || '')}</p>
      <div class="lizi-pc-perms">${esc(permSummary(item))}</div>
      <div class="lizi-pc-card-foot">
        <span class="lizi-pc-author">${esc(item.author || 'LIZI')}</span>
        <div class="lizi-pc-acts">${acts}</div>
      </div>
    </article>`;
  }

  function renderModal() {
    if (!modal || modal.hidden) return;
    tabsEl.innerHTML = TABS.map((t) => `
      <button class="lizi-pc-tab${activeTab === t.id ? ' is-on' : ''}" type="button" role="tab"
        aria-selected="${activeTab === t.id}" data-tab="${esc(t.id)}">${esc(t.label)}</button>
    `).join('');

    const items = (registryData && Array.isArray(registryData.items)) ? registryData.items.slice() : [];
    /* 加上本地导入但不在远程目录里的已安装插件 */
    const knownKeys = new Set(items.map((x) => `${x.type}:${x.id}`));
    installed.forEach((x) => {
      if (!knownKeys.has(`${x.type}:${x.id}`)) {
        items.push({ ...x, installed: true, enabled: x.enabled !== false });
      }
    });

    const instCount = installed.length;
    if (pillEl) {
      pillEl.textContent = (registryData && registryData.via) || '未配置仓库';
    }
    if (summaryEl) {
      summaryEl.textContent = `常驻内置 ${BUILTIN_SUMMARY.length} 项 · 已添扩展 ${instCount} 项`;
    }
    showNotice((registryData && registryData.warning) || '');

    const filtered = items.filter((it) => {
      if (activeTab === 'installed') return !!it.installed;
      if (activeTab === 'music') return it.type === 'tool' && it.hostMode === 'bridge';
      if (activeTab === 'standalone') return it.type === 'tool' && it.hostMode !== 'bridge';
      if (activeTab === 'stage') return it.type === 'stage';
      return true;
    });

    let html = '';
    if (!filtered.length) {
      html += '<div class="lizi-pc-empty">这一分类下暂时还没有扩展，去「全部」安装或右上角「本地导入」试试。</div>';
    } else {
      html += `<h3 class="lizi-pc-sec-title">按需扩展插件（可随时安装 / 停用 / 卸载）</h3>`;
      html += `<div class="lizi-pc-grid">${filtered.map(cardHtml).join('')}</div>`;
    }

    if (activeTab === 'all') {
      html += `<h3 class="lizi-pc-sec-title">软件常驻内置模块（无需下载，随主程序保留）</h3>`;
      html += `<div class="lizi-pc-grid">${BUILTIN_SUMMARY.map((b) => `
        <article class="lizi-pc-card">
          <div class="lizi-pc-card-top">
            <div class="lizi-pc-card-title"><b>${esc(b.name)}</b></div>
            <div class="lizi-pc-badges"><span class="lizi-pc-badge lizi-pc-badge--pinned">常驻内置</span></div>
          </div>
          <p class="lizi-pc-desc">${esc(b.desc)}</p>
        </article>`).join('')}</div>`;
    }

    bodyEl.innerHTML = html;
  }

  async function loadRegistry() {
    loadingRegistry = true;
    lastError = '';
    if (pillEl) pillEl.textContent = '拉取目录中…';
    dispatchChange();
    try {
      const d = await apiGet('/api/plugins/registry');
      registryData = d;
      installed = Array.isArray(d.installed) ? d.installed : installed;
      if (d.config) {
        const repoEl = document.getElementById('lizi-pc-repo');
        const brEl = document.getElementById('lizi-pc-branch');
        const mirEl = document.getElementById('lizi-pc-mirror');
        const prefEl = document.getElementById('lizi-pc-prefer-mirror');
        if (repoEl) repoEl.value = d.config.repo || '';
        if (brEl) brEl.value = d.config.branch || 'main';
        if (mirEl) mirEl.value = d.config.customMirror || '';
        if (prefEl) prefEl.checked = d.config.preferMirror !== false;
      }
    } catch (e) {
      lastError = '读取扩展目录失败：' + e.message;
      showNotice(lastError);
    } finally {
      loadingRegistry = false;
    }
    dispatchChange();
    renderModal();
    return registryData;
  }

  function getSnapshot() {
    return {
      installed: installed.slice(),
      registry: registryData,
      busy: Array.from(busyIds),
      loading: loadingRegistry,
      error: lastError,
    };
  }

  function open() {
    ensureModal();
    modal.hidden = false;
    requestAnimationFrame(() => modal.classList.add('is-open'));
    renderModal();
    loadRegistry();
  }

  function close() {
    if (!modal || modal.hidden) return;
    modal.classList.remove('is-open');
    setTimeout(() => {
      if (!modal.classList.contains('is-open')) modal.hidden = true;
    }, 180);
  }

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (runner && !runner.hidden) closeRunner();
      else if (modal && !modal.hidden) close();
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { refreshInstalled(); }, { once: true });
  } else {
    refreshInstalled();
  }

  return {
    open,
    close,
    refreshInstalled,
    loadRegistry,
    getSnapshot,
    performAction,
    importFile,
    saveConfig,
    permSummary,
    getActiveToolEntries,
    getStageEntries,
    openToolPlugin,
    closeRunner,
  };
})();

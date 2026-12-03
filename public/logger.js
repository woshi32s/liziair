/* ==========================================================================
   public/logger.js —— LIZI Air 轻量前端错误日志收集与报告生成器（零依赖）
   --------------------------------------------------------------------------
   尽早加载于 <head>：
     1. 自动捕获未处理 JS 异常、Promise rejection、console.error / warn、
        失败的 /api/* 请求（status >= 400 或网络错误）与 <script>/<audio> 加载错误
     2. 自动脱敏（绝不泄露 MUSIC_U / cookie / token / authorization / keyst 等凭证）
     3. 环形缓冲（最近 240 条）并轻度缓存到 sessionStorage，刷新页面不丢本次报错
     4. buildReport() 一键汇总「运行环境 + 前端日志 + 桌面主进程日志 + 服务端/边车日志」，
        供「设置 → 关于」一键复制发给开发者排查
   ========================================================================== */
(function initLiziLogger() {
  'use strict';
  if (window.LIZI_LOG) return;

  const STORE_KEY = 'lizi.logs.v1';
  const MAX_ENTRIES = 240;
  const MAX_MSG_LEN = 600;
  const MAX_REPORT_CHARS = 18000;

  /* 敏感字段脱敏：保证用户把日志报告直接发群里/开发者时不会泄露登录凭证 */
  function redact(input) {
    let s = String(input == null ? '' : input);
    if (!s) return '';
    /* 常见 Cookie / Token / Header 键值 */
    s = s.replace(
      /(\b(?:MUSIC_U|__csrf|qm_keyst|p_skey|skey|SESSDATA|bili_jct|sessionid|token|access_token|refresh_token|authorization|cookie|set-cookie|password|passwd|pwd|secret|dfid)\s*[=:]\s*)([^;\s&,"'\n\r]+)/gi,
      '$1***'
    );
    /* URL 查询参数中的敏感字段 */
    s = s.replace(
      /([?&](?:cookie|token|t|key|keyst|sig|sign|auth|secret|pwd|password)=)([^&#\s]+)/gi,
      '$1***'
    );
    /* Bearer Token */
    s = s.replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]{8,}/gi, '$1***');
    /* 过滤本机用户绝对路径中的用户名，保护隐私 */
    s = s.replace(/([A-Za-z]:\\Users\\)([^\\/\s]+)/g, '$1<user>');
    s = s.replace(/(\/Users\/|\/home\/)([^\\/\s]+)/g, '$1<user>');
    return s;
  }

  function formatTime(ms) {
    const d = new Date(ms || Date.now());
    const p2 = (n) => String(n).padStart(2, '0');
    const p3 = (n) => String(n).padStart(3, '0');
    return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}.${p3(d.getMilliseconds())}`;
  }

  function safeStr(val) {
    if (val == null) return '';
    if (typeof val === 'string') return val;
    if (val instanceof Error) {
      const stack = val.stack ? String(val.stack).split('\n').slice(0, 4).join(' | ') : '';
      return stack || `${val.name || 'Error'}: ${val.message || ''}`;
    }
    if (typeof val === 'object') {
      try {
        return JSON.stringify(val);
      } catch {
        return Object.prototype.toString.call(val);
      }
    }
    return String(val);
  }

  function clip(s, max) {
    const clean = redact(s).replace(/\r\n?/g, '\n').trim();
    return clean.length > max ? clean.slice(0, max) + '…' : clean;
  }

  let entries = [];
  try {
    const raw = sessionStorage.getItem(STORE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) entries = parsed.slice(-MAX_ENTRIES);
    }
  } catch { /* 隐私模式或无权限 */ }

  let saveTimer = 0;
  let emitTimer = 0;

  function scheduleSave() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = 0;
      try {
        sessionStorage.setItem(STORE_KEY, JSON.stringify(entries.slice(-MAX_ENTRIES)));
      } catch { /* 配额满时静默忽略 */ }
    }, 350);
  }

  function scheduleEmit() {
    if (emitTimer) return;
    emitTimer = setTimeout(() => {
      emitTimer = 0;
      try {
        document.dispatchEvent(new CustomEvent('lizi:log', { detail: getStats() }));
      } catch { /* ignore */ }
    }, 180);
  }

  function add(level, tag, message, detail) {
    const lvl = (level === 'error' || level === 'warn') ? level : 'info';
    let text = safeStr(message);
    if (detail !== undefined && detail !== null && detail !== '') {
      const extra = safeStr(detail);
      if (extra && !text.includes(extra)) text = text ? `${text} | ${extra}` : extra;
    }
    text = clip(text, MAX_MSG_LEN);
    if (!text) return;

    const item = {
      t: Date.now(),
      level: lvl,
      tag: String(tag || 'app').slice(0, 24),
      msg: text,
    };
    /* 连续完全相同的报错合并计数，避免 rAF 刷爆缓冲区 */
    const prev = entries[entries.length - 1];
    if (prev && prev.level === item.level && prev.tag === item.tag && prev.msg === item.msg && (item.t - prev.t) < 10000) {
      prev.count = (prev.count || 1) + 1;
      prev.t = item.t;
    } else {
      entries.push(item);
      if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
    }
    scheduleSave();
    scheduleEmit();
  }

  function getStats() {
    let errors = 0;
    let warns = 0;
    for (let i = 0; i < entries.length; i++) {
      if (entries[i].level === 'error') errors++;
      else if (entries[i].level === 'warn') warns++;
    }
    return { total: entries.length, errors, warns };
  }

  function getEntries() {
    return entries.slice();
  }

  function clear() {
    entries = [];
    try { sessionStorage.removeItem(STORE_KEY); } catch { /* ignore */ }
    scheduleEmit();
  }

  /* ---- 1. 捕获未处理同步异常与关键资源加载失败 ---- */
  window.addEventListener('error', (ev) => {
    try {
      if (ev && ev.target && ev.target !== window) {
        const tagName = (ev.target.tagName || '').toLowerCase();
        if (tagName === 'script' || tagName === 'audio' || tagName === 'iframe' || tagName === 'link') {
          const src = ev.target.src || ev.target.href || ev.target.currentSrc || '';
          add('error', 'res', `<${tagName}> 加载失败`, src);
        }
        return;
      }
      const loc = ev && ev.filename ? `${ev.filename}:${ev.lineno || 0}:${ev.colno || 0}` : '';
      const msg = (ev && ev.error) ? safeStr(ev.error) : (ev && ev.message) || 'Unknown script error';
      add('error', 'window', msg, loc);
    } catch { /* 日志器自身绝不抛错 */ }
  }, true);

  /* ---- 2. 捕获未处理 Promise rejection ---- */
  window.addEventListener('unhandledrejection', (ev) => {
    try {
      const reason = ev ? ev.reason : 'Unhandled rejection';
      add('error', 'promise', safeStr(reason));
    } catch { /* ignore */ }
  });

  /* ---- 3. 轻量劫持 console.error / console.warn（不影响原生输出） ---- */
  try {
    const rawErr = console.error ? console.error.bind(console) : null;
    const rawWarn = console.warn ? console.warn.bind(console) : null;
    if (rawErr) {
      console.error = function liziConsoleError() {
        try {
          const parts = [];
          for (let i = 0; i < arguments.length; i++) parts.push(safeStr(arguments[i]));
          add('error', 'console', parts.join(' '));
        } catch { /* ignore */ }
        return rawErr.apply(console, arguments);
      };
    }
    if (rawWarn) {
      console.warn = function liziConsoleWarn() {
        try {
          const parts = [];
          for (let i = 0; i < arguments.length; i++) parts.push(safeStr(arguments[i]));
          add('warn', 'console', parts.join(' '));
        } catch { /* ignore */ }
        return rawWarn.apply(console, arguments);
      };
    }
  } catch { /* ignore */ }

  /* ---- 4. 轻量监听失败的 fetch 请求（只记录 >=400 或网络异常，跳过自身） ---- */
  try {
    if (typeof window.fetch === 'function') {
      const rawFetch = window.fetch.bind(window);
      window.fetch = function liziFetch(input, init) {
        const urlStr = typeof input === 'string'
          ? input
          : (input && typeof input.url === 'string' ? input.url : '');
        const method = (init && init.method) || (input && input.method) || 'GET';
        const isSelfLog = urlStr.includes('/api/logs/recent');
        const p = rawFetch(input, init);
        if (isSelfLog) return p;
        return p.then((res) => {
          if (res && res.status >= 400) {
            add('error', 'fetch', `${method} ${urlStr} -> HTTP ${res.status}`);
          }
          return res;
        }, (err) => {
          if (!err || err.name !== 'AbortError') {
            add('error', 'fetch', `${method} ${urlStr} 失败`, safeStr(err));
          }
          throw err;
        });
      };
    }
  } catch { /* ignore */ }

  function formatEntryLine(it) {
    const lvl = it.level === 'error' ? 'ERR' : (it.level === 'warn' ? 'WRN' : 'INF');
    const repeat = it.count > 1 ? ` (×${it.count})` : '';
    return `[${formatTime(it.t)}] [${lvl}] [${it.tag}] ${it.msg}${repeat}`;
  }

  /* ---- 5. 汇总完整排障报告（前端 + 桌面主进程 + 本地服务端/边车） ---- */
  async function buildReport() {
    const verEl = document.getElementById('set-app-version');
    const diagEl = document.getElementById('set-diag-note');
    const ver = (verEl && verEl.textContent) ? verEl.textContent.trim() : '';
    const shell = (window.__desktop && window.__desktop.isDesktop)
      ? 'Electron 桌面端'
      : (window.__liziNative ? 'Android 壳' : '浏览器');
    const curView = (document.body && document.body.dataset && document.body.dataset.view) || '';
    const edition = (document.body && document.body.dataset && document.body.dataset.stageEdition) || '';
    let trackLine = '';
    try {
      const P = window.Player;
      const st = P && P.state;
      const cur = st && Array.isArray(st.queue) && st.index >= 0 ? st.queue[st.index] : null;
      if (cur) {
        trackLine = `${cur.name || '?'} [${cur.source || 'netease'}] (${st.playing ? '播放中' : '暂停'})`;
      }
    } catch { /* ignore */ }

    const stats = getStats();
    const sections = [];
    sections.push([
      '===== LIZI Air 错误日志报告 =====',
      `时间: ${new Date().toLocaleString('zh-CN', { hour12: false })}`,
      `版本: ${ver ? 'v' + ver : '未知'} · ${shell}${edition ? ' (' + edition + ')' : ''}`,
      curView ? `当前视图: ${curView}` : '',
      trackLine ? `当前曲目: ${redact(trackLine)}` : '',
      diagEl && diagEl.textContent ? diagEl.textContent.trim() : '',
      `前端日志统计: 共 ${stats.total} 条（错误 ${stats.errors} / 警告 ${stats.warns}）`,
      `UA: ${navigator.userAgent || ''}`,
    ].filter(Boolean).join('\n'));

    /* 前端日志 */
    const feLines = entries.slice(-80).map(formatEntryLine);
    sections.push(
      '--- [1] 前端近期日志 ---\n' +
      (feLines.length ? feLines.join('\n') : '（本次会话暂无前端报错或警告）')
    );

    /* Electron 主进程日志 */
    if (window.__desktop && window.__desktop.logs && typeof window.__desktop.logs.getRecent === 'function') {
      try {
        const mainData = await window.__desktop.logs.getRecent();
        if (mainData) {
          const meta = `平台=${mainData.platform || '?'} ${mainData.arch || ''} | Electron=${mainData.electron || '?'} | Node=${mainData.node || '?'} | 打包=${mainData.packaged ? '是' : '否'}`;
          const lines = Array.isArray(mainData.lines) ? mainData.lines.slice(-60).map(redact) : [];
          sections.push(
            `--- [2] 桌面主进程日志 (${meta}) ---\n` +
            (lines.length ? lines.join('\n') : '（暂无主进程日志）')
          );
        }
      } catch (e) {
        sections.push(`--- [2] 桌面主进程日志 ---\n读取失败: ${redact(safeStr(e))}`);
      }
    }

    /* 服务端 + 边车日志 */
    try {
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      const t = ctrl ? setTimeout(() => ctrl.abort(), 3000) : 0;
      const res = await fetch('/api/logs/recent', ctrl ? { cache: 'no-store', signal: ctrl.signal } : { cache: 'no-store' });
      if (t) clearTimeout(t);
      if (res && res.ok) {
        const d = await res.json();
        const srvMeta = `Node=${d.node || '?'} | uptime=${d.uptimeSec || 0}s`;
        const srvLines = Array.isArray(d.server) ? d.server.slice(-40).map(redact) : [];
        sections.push(
          `--- [3] 本地服务端日志 (${srvMeta}) ---\n` +
          (srvLines.length ? srvLines.join('\n') : '（暂无服务端报错）')
        );
        if (d.sidecars && typeof d.sidecars === 'object') {
          const scParts = [];
          Object.keys(d.sidecars).forEach((name) => {
            const arr = d.sidecars[name];
            if (Array.isArray(arr) && arr.length) {
              scParts.push(`[${name}]\n` + arr.slice(-12).map(redact).join('\n'));
            }
          });
          if (scParts.length) {
            sections.push('--- [4] 音源与扩展边车尾部日志 ---\n' + scParts.join('\n\n'));
          }
        }
      }
    } catch (e) {
      sections.push(`--- [3] 本地服务端日志 ---\n拉取失败: ${redact(safeStr(e))}`);
    }

    let report = sections.join('\n\n');
    if (report.length > MAX_REPORT_CHARS) {
      report = report.slice(0, MAX_REPORT_CHARS) + '\n\n...（日志过长已自动截断）';
    }
    return report;
  }

  window.LIZI_LOG = {
    add,
    getEntries,
    getStats,
    clear,
    redact,
    formatEntryLine,
    buildReport,
  };
})();

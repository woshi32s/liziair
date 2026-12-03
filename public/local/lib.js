/* ==========================================================================
   LIZI · 本地音乐库（/local/lib.js）
   --------------------------------------------------------------------------
   给「设置 → 平台管理 → 自定义音源」和「本地音乐」页共用的一套最底层存储：

     · IndexedDB「lizi-local」，三个 store：
         tracks  { id, name, artists, album, fileName, mime, size, duration,
                   cover, hasLrc, hasYrc, lyricName, createdAt }
         audio   { id, blob, mime }
         lyric   { id, text, format, name, addedAt }
     · 曲目 id 统一是 'local:<随机串>'，source:'local'，和播放器 / 队列里的
       平台曲目同一个形状，只多一个 source —— player.js 按 source 分支取址。
     · 音频用 blob URL 播放：blob URL 只在本次运行有效，所以**存的是 Blob**，
       每次 urlOf() 现造一个并缓存；刷新 / 重启后按 id 重新取，不会断。
     · 2026-11-17 起安卓壳还能「扫描导入」手机里其它 App 的歌曲。这类曲目
       不复制音频（一百首就上 GB），记录里只有 path + ref:true，播放时
       urlOf() 直接回 /api/local-file?path=… 交给本机服务流式读；删除记录
       不会动手机里的原文件。
     · 封面在导入时就抠成 data URL（ID3v2 APIC / FLAC PICTURE / MP4 covr）
       并缩到 360px，否则整张原图塞进 IndexedDB 会把库撑爆。
       2026-11-16 起也能由用户单独给一张图：setCoverFile 走同一个 shrinkCover。
     · 不上传服务器，不做转码：文件多大就存多大。
   对外：window.LIZI_LOCAL = { addFile, addRef, list, get, remove, urlOf, lyricOf,
                              setLyricFile, setCoverFile, search, onChange, count, uid }
   ========================================================================== */
(function () {
  'use strict';

  var DB_NAME = 'lizi-local';
  var DB_VER = 2;
  var S_TRACK = 'tracks';
  var S_AUDIO = 'audio';
  var S_LYRIC = 'lyric';
  var S_HANDLE = 'handles';
  var AUDIO_EXT = /\.(mp3|flac|wav|m4a|m4b|ogg|oga|aac|opus|wma|aiff?)$/i;
  var SESSION_ID = 's-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
  var URL_CACHE_MAX = 2;
  /** 仅保存轻量 OS File 引用（不把音频字节复制进 IndexedDB / 内存），用于无路径无 Handle 的兜底环境 */
  var sessionFiles = new Map();

  /* ------------------------------------------------------------------ *
   * IndexedDB 小封装
   * ------------------------------------------------------------------ */
  var dbp = null;
  function db() {
    if (dbp) return dbp;
    dbp = new Promise(function (res, rej) {
      if (!window.indexedDB) { rej(new Error('这个环境不支持本地存储')); return; }
      var req;
      try { req = indexedDB.open(DB_NAME, DB_VER); }
      catch (e) { rej(e); return; }
      req.onupgradeneeded = function () {
        var d = req.result;
        if (!d.objectStoreNames.contains(S_TRACK)) d.createObjectStore(S_TRACK, { keyPath: 'id' });
        if (!d.objectStoreNames.contains(S_AUDIO)) d.createObjectStore(S_AUDIO, { keyPath: 'id' });
        if (!d.objectStoreNames.contains(S_LYRIC)) d.createObjectStore(S_LYRIC, { keyPath: 'id' });
        if (!d.objectStoreNames.contains(S_HANDLE)) d.createObjectStore(S_HANDLE, { keyPath: 'id' });
      };
      req.onsuccess = function () { res(req.result); };
      req.onerror = function () { rej(req.error || new Error('本地库打开失败')); };
      req.onblocked = function () { rej(new Error('本地库被另一个页面占用，请关掉其它 LIZI 页面再试')); };
    });
    return dbp;
  }

  /** 在一个事务里跑 fn(store)，等事务 complete 再取请求结果 */
  function run(store, mode, fn) {
    return db().then(function (d) {
      return new Promise(function (res, rej) {
        var t;
        try { t = d.transaction(store, mode); } catch (e) { rej(e); return; }
        var req;
        try { req = fn(t.objectStore(store)); } catch (e) { rej(e); return; }
        t.oncomplete = function () { res(req && 'result' in req ? req.result : undefined); };
        t.onerror = function () { rej(t.error || new Error('本地库读写失败')); };
        t.onabort = function () { rej(t.error || new Error('本地库写入被中断（可能空间不够）')); };
      });
    });
  }

  function isEmpty() {
    return new Promise(function (res) {
      try {
        if (!navigator.storage || !navigator.storage.estimate) { res(false); return; }
        navigator.storage.estimate().then(function (e) {
          res(!e || !e.quota || e.usage / e.quota > 0.9);
        }, function () { res(false); });
      } catch (e) { res(false); }
    });
  }

  /* ------------------------------------------------------------------ *
   * 小工具
   * ------------------------------------------------------------------ */
  function uid() {
    return 'local:' + Date.now().toString(36) + '-' +
      Math.random().toString(36).slice(2, 8);
  }

  function emit() {
    try { document.dispatchEvent(new CustomEvent('lizi-local-change')); } catch (e) { /* 忽略 */ }
    listeners.slice().forEach(function (fn) {
      try { fn(); } catch (e) { /* 单个监听器出错不影响别人 */ }
    });
  }
  var listeners = [];

  /** 音频时长（毫秒）；探不出来记 0，界面会显示 --:--，不影响播放 */
  function probeDuration(blob) {
    return new Promise(function (res) {
      var url;
      try { url = URL.createObjectURL(blob); } catch (e) { res(0); return; }
      var el = document.createElement('audio');
      var done = false;
      var timer = setTimeout(function () { fin(0); }, 8000);
      function fin(v) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { el.removeAttribute('src'); el.load(); } catch (e) { /* 忽略 */ }
        URL.revokeObjectURL(url);
        res(v > 0 && isFinite(v) ? Math.round(v) : 0);
      }
      el.preload = 'metadata';
      el.addEventListener('loadedmetadata', function () {
        fin((el.duration || 0) * 1000);
      });
      el.addEventListener('error', function () { fin(0); });
      el.src = url;
    });
  }

  /** 「歌手 - 歌名.mp3」→ 歌手 / 歌名；「01. 歌名.mp3」只去掉序号 */
  function metaFromName(fileName) {
    var base = String(fileName || '').replace(/\.[^.]+$/, '').trim();
    if (!base) return { name: '未命名', artists: '未知歌手' };
    var m = base.match(/^(.{1,40}?)\s+-\s+(.{1,80})$/);
    if (m) return { artists: m[1].trim(), name: m[2].trim() };
    return { artists: '未知歌手', name: base.replace(/^\d{1,3}\s*[.\-_、)]\s*/, '').trim() || base };
  }

  /* ---- 内嵌封面：ID3v2(APIC) / FLAC(PICTURE) / MP4(covr) ----
     只读文件头 2 MB，够覆盖 99% 的封面（图都在头部）。
     抠出来的图缩到 360px 存 data URL —— blob URL 刷新就失效。 */
  var be32 = function (u8, i) {
    return ((u8[i] << 24) | (u8[i + 1] << 16) | (u8[i + 2] << 8) | u8[i + 3]) >>> 0;
  };
  var syncsafe = function (u8, i) {
    return ((u8[i] & 0x7f) << 21) | ((u8[i + 1] & 0x7f) << 14) |
      ((u8[i + 2] & 0x7f) << 7) | (u8[i + 3] & 0x7f);
  };
  var ascii = function (u8, i, n) {
    var s = '';
    for (var k = 0; k < n; k++) s += String.fromCharCode(u8[i + k] || 0);
    return s;
  };

  function id3Pic(u8) {
    var ver = u8[3];
    var flags = u8[5];
    var end = Math.min(u8.length, 10 + syncsafe(u8, 6));
    var p = 10;
    if (flags & 0x40) p += ver === 4 ? syncsafe(u8, p) : be32(u8, p) + 4;
    while (p + 10 <= end) {
      var id = ascii(u8, p, 4);
      if (!/^[A-Z0-9]{4}$/.test(id)) break;
      var size = ver === 4 ? syncsafe(u8, p + 4) : be32(u8, p + 4);
      var body = p + 10;
      if (id === 'APIC' && size > 32) {
        var q = body + 1;
        while (q < end && u8[q] !== 0) q++;            // mime
        var mime = ascii(u8, body + 1, q - body - 1);
        q += 2;                                         // 0 + picture type
        var enc = u8[body];
        if (enc === 1 || enc === 2) {                   // UTF-16 描述
          while (q + 1 < end && !(u8[q] === 0 && u8[q + 1] === 0)) q++;
          q += 2;
        } else {
          while (q < end && u8[q] !== 0) q++;
          q += 1;
        }
        return { start: q, len: body + size - q, mime: mime };
      }
      p = body + size;
      if (!(size > 0)) break;
    }
    return null;
  }

  function flacPic(u8) {
    var p = 4;
    while (p + 4 <= u8.length) {
      var type = u8[p] & 0x7f;
      var last = (u8[p] & 0x80) !== 0;
      var len = (u8[p + 1] << 16) | (u8[p + 2] << 8) | u8[p + 3];
      if (type === 6) {
        var b = p + 4;
        var mimeLen = be32(u8, b + 4);
        var mime = ascii(u8, b + 8, mimeLen);
        var q = b + 8 + mimeLen;
        var descLen = be32(u8, q);
        q += 4 + descLen + 16;
        var dataLen = be32(u8, q);
        return { start: q + 4, len: dataLen, mime: mime };
      }
      p += 4 + len;
      if (last) break;
    }
    return null;
  }

  function mp4Pic(u8) {
    function find(needle, from, to) {
      var n = needle.length;
      for (var i = from; i + n <= to; i++) {
        var ok = true;
        for (var j = 0; j < n; j++) {
          if (u8[i + j] !== needle.charCodeAt(j)) { ok = false; break; }
        }
        if (ok) return i;
      }
      return -1;
    }
    var covr = find('covr', 0, Math.min(u8.length, 3 << 20));
    if (covr < 0) return null;
    var data = find('data', covr + 4, Math.min(u8.length, covr + 96));
    if (data < 0) return null;
    var atomLen = be32(u8, data - 4);
    return { start: data + 12, len: Math.max(0, atomLen - 16), mime: 'image/jpeg' };
  }

  /** blob → 最长边 360 的 JPEG data URL */
  function shrinkCover(blob) {
    return new Promise(function (res) {
      var url;
      try { url = URL.createObjectURL(blob); } catch (e) { res(''); return; }
      var img = new Image();
      var done = false;
      function fin(v) {
        if (done) return;
        done = true;
        URL.revokeObjectURL(url);
        res(v || '');
      }
      img.onload = function () {
        try {
          var nw = img.naturalWidth || img.width;
          var nh = img.naturalHeight || img.height;
          if (!nw || !nh) { fin(''); return; }
          var scale = Math.min(1, 360 / Math.max(nw, nh));
          var w = Math.max(1, Math.round(nw * scale));
          var h = Math.max(1, Math.round(nh * scale));
          var c = document.createElement('canvas');
          c.width = w;
          c.height = h;
          var g = c.getContext('2d');
          g.drawImage(img, 0, 0, w, h);
          fin(c.toDataURL('image/jpeg', 0.82));
        } catch (e) { fin(''); }
      };
      img.onerror = function () { fin(''); };
      img.src = url;
    });
  }

  async function coverFromFile(file) {
    if (!file || !file.size) return '';
    var u8;
    try {
      u8 = new Uint8Array(await file.slice(0, Math.min(file.size, 2 << 20)).arrayBuffer());
    } catch (e) { return ''; }
    if (u8.length < 16) return '';
    var hit = null;
    if (u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) hit = id3Pic(u8);
    else if (ascii(u8, 0, 4) === 'fLaC') hit = flacPic(u8);
    else if (ascii(u8, 4, 4) === 'ftyp') hit = mp4Pic(u8);
    if (!hit) {
      hit = mp4Pic(u8) || id3Pic(u8) || flacPic(u8);
    }
    if (!hit || !(hit.len > 64) || hit.start + hit.len > u8.length) return '';
    var mime = /^image\//.test(hit.mime || '') ? hit.mime : 'image/jpeg';
    try {
      return await shrinkCover(new Blob([u8.subarray(hit.start, hit.start + hit.len)], { type: mime }));
    } catch (e) { return ''; }
  }

  /* ------------------------------------------------------------------ *
   * blob URL 有界 LRU 缓存（播放用，最多保留 2 条，避免切歌堆积内存）
   * ------------------------------------------------------------------ */
  var urlCache = new Map();
  function dropUrl(id) {
    var u = urlCache.get(id);
    if (u) { try { URL.revokeObjectURL(u); } catch (e) { /* 忽略 */ } urlCache.delete(id); }
  }
  function cacheUrl(id, u) {
    if (!u) return '';
    if (urlCache.has(id)) {
      var prev = urlCache.get(id);
      if (prev && prev !== u) { try { URL.revokeObjectURL(prev); } catch (e) { /* 忽略 */ } }
      urlCache.delete(id);
    }
    while (urlCache.size >= URL_CACHE_MAX) {
      var oldest = urlCache.keys().next().value;
      if (oldest === undefined) break;
      dropUrl(oldest);
    }
    urlCache.set(id, u);
    return u;
  }
  function clearUrls() {
    urlCache.forEach(function (u) {
      try { URL.revokeObjectURL(u); } catch (e) { /* 忽略 */ }
    });
    urlCache.clear();
  }
  try {
    window.addEventListener('pagehide', clearUrls);
    window.addEventListener('beforeunload', clearUrls);
  } catch (e) { /* 忽略 */ }

  /* ------------------------------------------------------------------ *
   * 歌词
   * ------------------------------------------------------------------ */
  function stripBomAndCr(s) {
    return String(s || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  }

  function countReplacement(s) {
    var n = 0;
    for (var i = 0; i < s.length; i++) if (s.charCodeAt(i) === 0xFFFD) n++;
    return n;
  }

  /** YRC 行是 [毫秒,时长](字起点,字时长,0)字（不限位数，0ms 开头也能认）；LRC 是 [mm:ss.xx] */
  function lyricFormat(text) {
    var s = stripBomAndCr(text);
    if (/^[ \t]*\[\d+,\d+\]\(\d+,\d+,\d+\)/m.test(s)) return 'yrc';
    if (/^[ \t]*\[\d{4,},\d+\]/m.test(s) && /\(\d+,\d+,\d+\)/.test(s)) return 'yrc';
    return 'lrc';
  }

  function readText(file) {
    return new Promise(function (res, rej) {
      /* 老内核没有 TextDecoder 时退回原来的 readAsText('utf-8')：行为不变，
         总比整条歌词导入链路报错好。 */
      if (typeof TextDecoder !== 'function') {
        var r0 = new FileReader();
        r0.onload = function () { res(stripBomAndCr(r0.result || '')); };
        r0.onerror = function () { rej(r0.error || new Error('歌词读取失败')); };
        r0.readAsText(file, 'utf-8');
        return;
      }
      /* 完整编码识别：
         1. 先认 BOM（Windows 记事本 / Foobar / QQ 音乐常导出 UTF-16 LE/BE）；
         2. 无 BOM 按 UTF-8 解，若出现 U+FFFD 再试 GB18030 / GBK，取替换字符最少者。 */
      var r = new FileReader();
      r.onload = function () {
        var buf = r.result;
        var u8 = new Uint8Array(buf);
        if (u8.length >= 2 && u8[0] === 0xFF && u8[1] === 0xFE) {
          try { res(stripBomAndCr(new TextDecoder('utf-16le').decode(buf))); return; } catch (e) { /* 继续 */ }
        }
        if (u8.length >= 2 && u8[0] === 0xFE && u8[1] === 0xFF) {
          try { res(stripBomAndCr(new TextDecoder('utf-16be').decode(buf))); return; } catch (e) { /* 继续 */ }
        }
        var best = '';
        var bestBad = Infinity;
        try {
          best = new TextDecoder('utf-8').decode(buf);
          bestBad = countReplacement(best);
        } catch (e) { best = ''; bestBad = Infinity; }
        if (bestBad > 0) {
          var encs = ['gb18030', 'gbk'];
          for (var i = 0; i < encs.length; i++) {
            try {
              var alt = new TextDecoder(encs[i]).decode(buf);
              var bad = countReplacement(alt);
              if (bad < bestBad) { best = alt; bestBad = bad; }
              if (bestBad === 0) break;
            } catch (e) { /* 当前内核不支持该编码 */ }
          }
        }
        res(stripBomAndCr(best));
      };
      r.onerror = function () { rej(r.error || new Error('歌词读取失败')); };
      r.readAsArrayBuffer(file);
    });
  }

  /* ------------------------------------------------------------------ *
   * 对外 API（全按需引用模式：绝不把音频二进制复制进 IndexedDB）
   * ------------------------------------------------------------------ */
  function normPathKey(p) {
    var s = String(p || '');
    return /^[a-zA-Z]:[\\/]/.test(s) ? s.toLowerCase() : s;
  }

  function desktopPathOf(file) {
    try {
      var lf = window.__desktop && window.__desktop.localFiles;
      if (lf && typeof lf.pathForFile === 'function') {
        return String(lf.pathForFile(file) || '');
      }
      if (file && typeof file.path === 'string' && file.path) return file.path;
    } catch (e) { /* 非桌面壳 */ }
    return '';
  }

  /** 桌面路径批量登记：POST /api/local-ref 放行白名单，只存元数据 + path，零音频拷贝。 */
  async function registerPaths(paths) {
    var clean = (Array.isArray(paths) ? paths : []).filter(function (p) { return typeof p === 'string' && p; });
    if (!clean.length) return { added: [], existed: [], skipped: [] };
    var resp = await fetch('/api/local-ref', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: clean }),
    });
    if (!resp.ok) throw new Error('本地路径登记失败（' + resp.status + '）');
    var data = await resp.json();
    var valid = (data && Array.isArray(data.items)) ? data.items : [];
    var existingRows = await list().catch(function () { return []; });
    var byPath = new Map();
    existingRows.forEach(function (r) {
      if (r && r.path) byPath.set(normPathKey(r.path), r);
    });
    var added = [];
    var existed = [];
    for (var i = 0; i < valid.length; i++) {
      var it = valid[i];
      var key = normPathKey(it.path);
      if (byPath.has(key)) {
        existed.push(byPath.get(key));
        continue;
      }
      var rec = await addRef({
        path: it.path,
        fileName: it.fileName,
        folder: it.folder || '',
        size: it.size || 0,
        mime: it.mime || '',
        album: '本地引用',
        hasYrc: !!it.hasYrc,
        hasLrc: !!it.hasLrc,
      }, { silent: true, skipDupCheck: true });
      byPath.set(key, rec);
      added.push(rec);
    }
    if (added.length) emit();
    return { added: added, existed: existed, skipped: (data && data.skipped) || [] };
  }

  /** 现代浏览器 FileSystemFileHandle 引用：只存 ~100B 句柄，不拷贝音频字节，刷新后可续播。 */
  async function addHandle(handle, fileHint, opts) {
    if (!handle || typeof handle.getFile !== 'function') throw new Error('无效的文件句柄');
    var file = fileHint || await handle.getFile();
    if (!file) throw new Error('没有文件');
    if (file.size && file.size > 300 * 1024 * 1024) {
      throw new Error('单个文件超过 300 MB');
    }
    var fileName = file.name || handle.name || '';
    var size = Number(file.size) || 0;
    /* 同名同大小的句柄去重（刷新后重新选同一批歌可原地更新句柄，不丢已配好的歌词/封面） */
    var rows = await list().catch(function () { return []; });
    var dup = rows.find(function (r) {
      return r && r.ref && (r.refKind === 'handle' || r.refKind === 'session') &&
        r.fileName === fileName && Number(r.size || 0) === size;
    });
    if (dup) {
      await run(S_HANDLE, 'readwrite', function (s) { return s.put({ id: dup.id, handle: handle }); });
      dup.refKind = 'handle';
      delete dup.sessionId;
      await run(S_TRACK, 'readwrite', function (s) { return s.put(dup); });
      dropUrl(dup.id);
      if (!opts || !opts.silent) emit();
      return Object.assign({}, dup, { _existed: true });
    }

    var id = uid();
    var meta = metaFromName(fileName);
    var rec = {
      id: id,
      source: 'local',
      kind: 'local',
      name: meta.name,
      artists: meta.artists,
      album: '本地引用',
      fileName: fileName,
      mime: file.type || '',
      size: size,
      duration: 0,
      cover: '',
      ref: true,
      refKind: 'handle',
      hasLrc: false,
      hasYrc: false,
      lyricName: '',
      createdAt: Date.now(),
    };
    await run(S_HANDLE, 'readwrite', function (s) { return s.put({ id: id, handle: handle }); });
    try {
      await run(S_TRACK, 'readwrite', function (s) { return s.put(rec); });
    } catch (e) {
      try { await run(S_HANDLE, 'readwrite', function (s) { return s.delete(id); }); } catch (e2) { /* 忽略 */ }
      throw e;
    }
    dropUrl(id);
    if (!opts || !opts.silent) emit();
    return rec;
  }

  /** 兜底环境（无 Electron 路径、无 FileSystemFileHandle）：
      仅在内存中保留 OS 惰性 File 指针（不读取字节、不写 IndexedDB audio store），播放时按需流式读取。 */
  async function addSessionFile(file, opts) {
    if (!file) throw new Error('没有文件');
    if (file.size && file.size > 300 * 1024 * 1024) {
      throw new Error('单个文件超过 300 MB');
    }
    var fileName = file.name || '';
    var size = Number(file.size) || 0;
    var rows = await list().catch(function () { return []; });
    var dup = rows.find(function (r) {
      return r && r.ref && r.refKind === 'session' &&
        r.fileName === fileName && Number(r.size || 0) === size;
    });
    if (dup) {
      sessionFiles.set(dup.id, file);
      dup.sessionId = SESSION_ID;
      await run(S_TRACK, 'readwrite', function (s) { return s.put(dup); });
      dropUrl(dup.id);
      if (!opts || !opts.silent) emit();
      return Object.assign({}, dup, { _existed: true });
    }

    var id = uid();
    var meta = metaFromName(fileName);
    var rec = {
      id: id,
      source: 'local',
      kind: 'local',
      name: meta.name,
      artists: meta.artists,
      album: '本地引用',
      fileName: fileName,
      mime: file.type || '',
      size: size,
      duration: 0,
      cover: '',
      ref: true,
      refKind: 'session',
      sessionId: SESSION_ID,
      hasLrc: false,
      hasYrc: false,
      lyricName: '',
      createdAt: Date.now(),
    };
    sessionFiles.set(id, file);
    await run(S_TRACK, 'readwrite', function (s) { return s.put(rec); });
    dropUrl(id);
    if (!opts || !opts.silent) emit();
    return rec;
  }

  /** 统一入口：桌面优先登记真实路径（重启不断），否则用惰性会话引用；绝不再把音频复制进 IndexedDB。 */
  async function addFile(file, opts) {
    if (!file) throw new Error('没有文件');
    var p = desktopPathOf(file);
    if (p) {
      var res = await registerPaths([p]);
      if (res.added && res.added.length) return res.added[0];
      if (res.existed && res.existed.length) return Object.assign({}, res.existed[0], { _existed: true });
    }
    return addSessionFile(file, opts);
  }

  /** 路径引用导入（安卓 MediaStore 扫描 & 桌面按需引用共用）：
      只写曲目元数据 + path，不写 audio store，不碰原文件。 */
  async function addRef(ref, opts) {
    if (!ref || !ref.path) throw new Error('没有文件路径');
    var pathStr = String(ref.path);
    if (!opts || !opts.skipDupCheck) {
      var existing = await list().catch(function () { return []; });
      var key = normPathKey(pathStr);
      var hit = existing.find(function (r) { return r && r.path && normPathKey(r.path) === key; });
      if (hit) return Object.assign({}, hit, { _existed: true });
    }
    var fileName = String(ref.fileName || pathStr.split(/[\\/]/).pop() || '');
    var meta = metaFromName(fileName);
    var rec = {
      id: uid(),
      source: 'local',
      kind: 'local',
      name: ref.name || meta.name,
      artists: ref.artists || meta.artists,
      album: ref.album || '本地引用',
      fileName: fileName,
      mime: ref.mime || '',
      size: Number(ref.size) || 0,
      duration: Number(ref.duration) || 0,
      cover: '',
      path: pathStr,
      folder: ref.folder || '',
      ref: true,
      refKind: 'path',
      hasLrc: !!ref.hasLrc,
      hasYrc: !!ref.hasYrc,
      lyricName: '',
      createdAt: Date.now(),
    };
    await run(S_TRACK, 'readwrite', function (s) { return s.put(rec); });
    dropUrl(rec.id);
    if (!opts || !opts.silent) emit();
    return rec;
  }

  async function list() {
    var rows = await run(S_TRACK, 'readonly', function (s) { return s.getAll(); });
    return (rows || []).slice().sort(function (a, b) {
      return (a.createdAt || 0) - (b.createdAt || 0);
    });
  }

  async function get(id) {
    var row = await run(S_TRACK, 'readonly', function (s) { return s.get(id); });
    return row || null;
  }

  async function count() {
    try { return await run(S_TRACK, 'readonly', function (s) { return s.count(); }); }
    catch (e) { return 0; }
  }

  function isPlayable(track) {
    if (!track) return false;
    if (track.refKind === 'session') return sessionFiles.has(track.id);
    return true;
  }

  /** 播放地址（按需读取，绝不常驻全量音频在内存）：
      1. 路径引用（桌面 Electron / 安卓扫描）→ /api/local-file 流式 Range 读取；
      2. FileSystemFileHandle（现代浏览器）→ 校验权限后 handle.getFile() 造短期 blob URL（LRU 最多 2 条）；
      3. 会话 File 指针（兜底浏览器）→ 造短期 blob URL（LRU 最多 2 条）；
      4. 旧版遗留 audio store → 兼容播放（同样走 LRU 最多 2 条）。 */
  async function urlOf(id) {
    if (urlCache.has(id)) {
      var hit = urlCache.get(id);
      urlCache.delete(id);
      urlCache.set(id, hit);
      return hit;
    }
    var t = null;
    try { t = await run(S_TRACK, 'readonly', function (s) { return s.get(id); }); }
    catch (e) { t = null; }
    if (t && t.path) {
      return '/api/local-file?path=' + encodeURIComponent(String(t.path));
    }
    if (t && t.refKind === 'handle') {
      try {
        var hrow = await run(S_HANDLE, 'readonly', function (s) { return s.get(id); });
        var handle = hrow && hrow.handle;
        if (!handle || typeof handle.getFile !== 'function') return null;
        if (typeof handle.queryPermission === 'function') {
          var perm = await handle.queryPermission({ mode: 'read' });
          if (perm !== 'granted' && typeof handle.requestPermission === 'function') {
            perm = await handle.requestPermission({ mode: 'read' });
          }
          if (perm !== 'granted') return null;
        }
        var hf = await handle.getFile();
        if (!hf) return null;
        return cacheUrl(id, URL.createObjectURL(hf));
      } catch (e) {
        return null;
      }
    }
    if (sessionFiles.has(id)) {
      try {
        var sf = sessionFiles.get(id);
        return sf ? cacheUrl(id, URL.createObjectURL(sf)) : null;
      } catch (e) { return null; }
    }
    /* 兼容旧版本完整写入 IndexedDB 的遗留曲目 */
    if (!t || !t.ref) {
      var row = await run(S_AUDIO, 'readonly', function (s) { return s.get(id); });
      if (row && row.blob) return cacheUrl(id, URL.createObjectURL(row.blob));
    }
    return null;
  }

  async function lyricOf(id) {
    var row = await run(S_LYRIC, 'readonly', function (s) { return s.get(id); });
    if (row && row.text) {
      return { text: row.text, format: row.format || lyricFormat(row.text), name: row.name || '' };
    }
    /* 安卓扫描导入的路径引用曲目：未手动补歌词时，自动查同目录同名 .yrc/.lrc */
    try {
      var t = await run(S_TRACK, 'readonly', function (s) { return s.get(id); });
      if (t && t.path && typeof fetch === 'function') {
        var r = await fetch('/api/local-lyric?path=' + encodeURIComponent(String(t.path)));
        if (r && r.ok) {
          var d = await r.json();
          if (d && d.text) {
            var txt = stripBomAndCr(d.text);
            return { text: txt, format: d.format || lyricFormat(txt), name: d.name || '' };
          }
        }
      }
    } catch (e) { /* 没有同目录歌词或非安卓环境，静默返回 null */ }
    return null;
  }

  async function setLyricFile(id, file) {
    if (!file) throw new Error('没有歌词文件');
    var text = await readText(file);
    if (!text.trim()) throw new Error('歌词文件是空的');
    var fmt = lyricFormat(text);
    await run(S_LYRIC, 'readwrite', function (s) {
      return s.put({ id: id, text: text, format: fmt, name: file.name || '', addedAt: Date.now() });
    });
    var t = await get(id);
    if (t) {
      t.hasYrc = fmt === 'yrc';
      t.hasLrc = fmt === 'lrc';
      t.lyricName = file.name || '';
      await run(S_TRACK, 'readwrite', function (s) { return s.put(t); });
    }
    emit();
    return { format: fmt, name: file.name || '' };
  }

  /** 给已有曲目单独换封面（2026-11-16）。
      和导入时抠封面同一套：shrinkCover 缩到最长边 360px 的 JPEG data URL，
      写回曲目的 cover 字段（字段本来就存在，不升 IndexedDB 版本）。
      图片读不出来 / 解码失败直接抛错，调用方把文件名报给用户。 */
  async function setCoverFile(id, file) {
    if (!file) throw new Error('没有封面图片');
    if (!/^image\/(jpeg|png|webp)$/.test(file.type || '') &&
        !/\.(jpe?g|png|webp)$/i.test(file.name || '')) {
      throw new Error('不是图片文件');
    }
    var cover = await shrinkCover(file);
    if (!cover) throw new Error('这张图读不出来，换一张试试');
    var t = await get(id);
    if (!t) throw new Error('没有找到这首歌');
    t.cover = cover;
    await run(S_TRACK, 'readwrite', function (s) { return s.put(t); });
    emit();
    return { cover: cover };
  }

  async function remove(id) {
    if (!id) return false;
    var t = null;
    try { t = await get(id); } catch (e) { t = null; }
    await run(S_TRACK, 'readwrite', function (s) { return s.delete(id); });
    /* 路径 / 句柄引用的曲目没有 audio 记录；绝不删除用户原文件 */
    if (!t || !t.ref) {
      try { await run(S_AUDIO, 'readwrite', function (s) { return s.delete(id); }); } catch (e) { /* 忽略 */ }
    }
    try { await run(S_HANDLE, 'readwrite', function (s) { return s.delete(id); }); } catch (e) { /* 忽略 */ }
    try { await run(S_LYRIC, 'readwrite', function (s) { return s.delete(id); }); } catch (e) { /* 没有歌词 */ }
    sessionFiles.delete(id);
    dropUrl(id);
    /* 桌面白名单清理：确认没有其它曲目共用同一路径后再撤销 */
    if (t && t.path && !/^\/(storage|sdcard)\//.test(String(t.path)) && typeof fetch === 'function') {
      try {
        var rest = await list().catch(function () { return []; });
        var key = normPathKey(t.path);
        var stillUsed = rest.some(function (r) { return r && r.path && normPathKey(r.path) === key; });
        if (!stillUsed) {
          fetch('/api/local-ref', {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: t.path }),
          }).catch(function () {});
        }
      } catch (e) { /* 忽略 */ }
    }
    emit();
    return true;
  }

  /** 统计引用曲目与旧版整曲缓存曲目占用，方便老用户一键释放空间 */
  async function storageStats() {
    var rows = await list().catch(function () { return []; });
    var refCount = 0;
    var legacyCount = 0;
    var legacyBytes = 0;
    rows.forEach(function (t) {
      if (t && t.ref) refCount++;
      else if (t) { legacyCount++; legacyBytes += Number(t.size) || 0; }
    });
    return { total: rows.length, refCount: refCount, legacyCount: legacyCount, legacyBytes: legacyBytes };
  }

  /** 清理旧版复制进 IndexedDB 的完整音频缓存（保留所有按需引用曲目） */
  async function clearLegacyAudio() {
    var rows = await list().catch(function () { return []; });
    var legacyIds = rows.filter(function (t) { return t && !t.ref; }).map(function (t) { return t.id; });
    try { await run(S_AUDIO, 'readwrite', function (s) { return s.clear(); }); } catch (e) { /* 忽略 */ }
    for (var i = 0; i < legacyIds.length; i++) {
      var id = legacyIds[i];
      try { await run(S_TRACK, 'readwrite', function (s) { return s.delete(id); }); } catch (e) { /* 忽略 */ }
      try { await run(S_LYRIC, 'readwrite', function (s) { return s.delete(id); }); } catch (e) { /* 忽略 */ }
      dropUrl(id);
    }
    emit();
    return { removed: legacyIds.length };
  }

  /** 本地搜索：歌名 / 歌手 / 文件名，空关键词返回全部 */
  async function search(q) {
    var kw = String(q == null ? '' : q).trim().toLowerCase();
    var rows = await list();
    if (!kw) return rows;
    return rows.filter(function (t) {
      return (String(t.name || '') + ' ' + String(t.artists || '') + ' ' + String(t.fileName || ''))
        .toLowerCase().indexOf(kw) >= 0;
    });
  }

  function onChange(fn) {
    if (typeof fn !== 'function') return function () {};
    listeners.push(fn);
    return function () {
      var i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    };
  }

  window.LIZI_LOCAL = {
    addFile: addFile,
    addRef: addRef,
    addHandle: addHandle,
    addSessionFile: addSessionFile,
    registerPaths: registerPaths,
    list: list,
    get: get,
    count: count,
    remove: remove,
    urlOf: urlOf,
    lyricOf: lyricOf,
    setLyricFile: setLyricFile,
    setCoverFile: setCoverFile,
    search: search,
    onChange: onChange,
    isPlayable: isPlayable,
    storageStats: storageStats,
    clearLegacyAudio: clearLegacyAudio,
    releaseUrl: dropUrl,
    clearUrls: clearUrls,
    uid: uid,
    metaFromName: metaFromName,
    isAudio: function (file) {
      return !!file && (AUDIO_EXT.test(file.name || '') || /^audio\//.test(file.type || ''));
    },
  };
})();

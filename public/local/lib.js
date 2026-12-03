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

  /* ---- ID3v2（v2.2 / v2.3 / v2.4）完整标签 + 内嵌封面 + 内嵌歌词，以及 FLAC / MP4 封面 ----
     只读文件头 2 MB（通过 File.slice 或 /api/local-file Range），不拷贝完整音频进 IndexedDB。
     抠出来的封面缩到 360px 存 data URL —— blob URL 刷新就失效。 */
  var be16 = function (u8, i) { return ((u8[i] << 8) | u8[i + 1]) >>> 0; };
  var be24 = function (u8, i) { return ((u8[i] << 16) | (u8[i + 1] << 8) | u8[i + 2]) >>> 0; };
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

  function deUnsync(u8) {
    var out = [];
    for (var i = 0; i < u8.length; i++) {
      out.push(u8[i]);
      if (u8[i] === 0xff && i + 1 < u8.length && u8[i + 1] === 0x00) i++;
    }
    return new Uint8Array(out);
  }

  function decodeBytes(u8, enc) {
    if (!u8 || !u8.length) return '';
    if (typeof TextDecoder === 'function') {
      try {
        return new TextDecoder(enc).decode(u8);
      } catch (e) { /* 回退 */ }
    }
    var s = '';
    for (var i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
    return s;
  }

  function decodeId3Text(encByte, raw) {
    if (!raw || !raw.length) return '';
    /* 去掉尾部 NUL 填充 */
    var end = raw.length;
    if (encByte === 1 || encByte === 2) {
      while (end >= 2 && raw[end - 1] === 0 && raw[end - 2] === 0) end -= 2;
    } else {
      while (end >= 1 && raw[end - 1] === 0) end -= 1;
    }
    var slice = raw.subarray(0, end);
    if (!slice.length) return '';

    var txt = '';
    if (encByte === 3) {
      txt = decodeBytes(slice, 'utf-8');
    } else if (encByte === 2) {
      txt = decodeBytes(slice, 'utf-16be');
    } else if (encByte === 1) {
      if (slice.length >= 2 && slice[0] === 0xfe && slice[1] === 0xff) {
        txt = decodeBytes(slice.subarray(2), 'utf-16be');
      } else if (slice.length >= 2 && slice[0] === 0xff && slice[1] === 0xfe) {
        txt = decodeBytes(slice.subarray(2), 'utf-16le');
      } else {
        txt = decodeBytes(slice, 'utf-16le');
      }
    } else {
      /* enc === 0：标准为 ISO-8859-1，但大量中文 MP3 实际写入 GBK/UTF-8 字节 */
      var hasHi = false;
      for (var i = 0; i < slice.length; i++) { if (slice[i] >= 0x80) { hasHi = true; break; } }
      if (!hasHi) {
        txt = decodeBytes(slice, 'utf-8');
      } else {
        var utf = decodeBytes(slice, 'utf-8');
        if (utf && countReplacement(utf) === 0) {
          txt = utf;
        } else {
          var gbk = decodeBytes(slice, 'gb18030') || decodeBytes(slice, 'gbk');
          txt = (gbk && countReplacement(gbk) < countReplacement(utf)) ? gbk : (utf || decodeBytes(slice, 'iso-8859-1'));
        }
      }
    }
    /* ID3v2.4 允许多个值用 NUL 分隔（例如多歌手） */
    return txt.replace(/^\uFEFF/, '').replace(/\u0000+/g, ' / ').trim();
  }

  function findNullEnd(u8, start, end, isUtf16) {
    if (isUtf16) {
      for (var i = start; i + 1 < end; i += 2) {
        if (u8[i] === 0 && u8[i + 1] === 0) return i;
      }
      return end;
    }
    for (var j = start; j < end; j++) {
      if (u8[j] === 0) return j;
    }
    return end;
  }

  function formatLrcTs(ms) {
    var total = Math.max(0, Math.round(Number(ms) || 0));
    var m = Math.floor(total / 60000);
    var s = Math.floor((total % 60000) / 1000);
    var cs = Math.floor((total % 1000) / 10);
    var p2 = function (n) { return (n < 10 ? '0' : '') + n; };
    return '[' + p2(m) + ':' + p2(s) + '.' + p2(cs) + ']';
  }

  function parseSylt(frame) {
    if (!frame || frame.length < 7) return '';
    var enc = frame[0];
    var isUtf16 = enc === 1 || enc === 2;
    var tsFormat = frame[4]; /* 2 = milliseconds */
    if (tsFormat !== 2) return '';
    var descEnd = findNullEnd(frame, 6, frame.length, isUtf16);
    var p = descEnd + (isUtf16 ? 2 : 1);
    var lines = [];
    while (p < frame.length) {
      var textEnd = findNullEnd(frame, p, frame.length, isUtf16);
      var sep = isUtf16 ? 2 : 1;
      var tsPos = textEnd + sep;
      if (tsPos + 4 > frame.length) break;
      var seg = decodeId3Text(enc, frame.subarray(p, textEnd)).replace(/\r?\n/g, ' ').trim();
      var ms = be32(frame, tsPos);
      if (seg) lines.push(formatLrcTs(ms) + seg);
      p = tsPos + 4;
    }
    return lines.join('\n');
  }

  function parseUslt(frame) {
    if (!frame || frame.length < 5) return '';
    var enc = frame[0];
    var isUtf16 = enc === 1 || enc === 2;
    var descEnd = findNullEnd(frame, 4, frame.length, isUtf16);
    var textStart = descEnd + (isUtf16 ? 2 : 1);
    if (textStart >= frame.length) return '';
    return stripBomAndCr(decodeId3Text(enc, frame.subarray(textStart)));
  }

  function parseApic(frame, isV22) {
    if (!frame || frame.length < 16) return null;
    var enc = frame[0];
    var isUtf16 = enc === 1 || enc === 2;
    var mime = 'image/jpeg';
    var picType = 0;
    var q = 1;
    if (isV22) {
      var fmt = ascii(frame, 1, 3).toUpperCase();
      mime = fmt === 'PNG' ? 'image/png' : (fmt === 'GIF' ? 'image/gif' : 'image/jpeg');
      picType = frame[4] || 0;
      q = 5;
    } else {
      var mimeEnd = findNullEnd(frame, 1, frame.length, false);
      mime = ascii(frame, 1, mimeEnd - 1) || 'image/jpeg';
      picType = frame[mimeEnd + 1] || 0;
      q = mimeEnd + 2;
    }
    var descEnd = findNullEnd(frame, q, frame.length, isUtf16);
    var imgStart = descEnd + (isUtf16 ? 2 : 1);
    /* 容错：不少下载站 / 老打标工具的描述字段编码写错（UTF-16 奇偶错位、缺结尾 NUL），
       按规范算出的图片起点会偏几个字节导致解码失败 —— 直接按 JPEG/PNG/WebP 魔数校正起点。 */
    var isMagic = function (i) {
      return (frame[i] === 0xff && frame[i + 1] === 0xd8 && frame[i + 2] === 0xff) ||
        (frame[i] === 0x89 && frame[i + 1] === 0x50 && frame[i + 2] === 0x4e && frame[i + 3] === 0x47) ||
        (frame[i] === 0x52 && frame[i + 1] === 0x49 && frame[i + 2] === 0x46 && frame[i + 3] === 0x46);
    };
    if (!isMagic(imgStart)) {
      var lim = Math.min(frame.length - 4, q + 1024);
      for (var k = q; k < lim; k++) {
        if (isMagic(k)) { imgStart = k; break; }
      }
    }
    if (imgStart >= frame.length || frame.length - imgStart < 64) return null;
    var head0 = frame[imgStart];
    if (head0 === 0x89) mime = 'image/png';
    else if (head0 === 0xff) mime = 'image/jpeg';
    else if (head0 === 0x52) mime = 'image/webp';
    return {
      bytes: frame.subarray(imgStart),
      mime: /^image\//.test(mime) ? mime : 'image/jpeg',
      picType: picType,
    };
  }

  /** 解析 MP3 文件头的 ID3v2（v2.2 / v2.3 / v2.4）：歌名 / 歌手 / 专辑 / 封面 / 内嵌歌词 */
  function parseId3v2(u8) {
    if (!u8 || u8.length < 16) return null;
    if (u8[0] !== 0x49 || u8[1] !== 0x44 || u8[2] !== 0x33) return null;
    var ver = u8[3];
    if (ver < 2 || ver > 4) return null;
    var flags = u8[5];
    var tagLen = syncsafe(u8, 6);
    var rawTagEnd = Math.min(u8.length, 10 + tagLen);
    var tagBytes = u8.subarray(10, rawTagEnd);
    var globalUnsync = (flags & 0x80) !== 0 && ver < 4;
    if (globalUnsync) tagBytes = deUnsync(tagBytes);

    var p = 0;
    var end = tagBytes.length;
    if ((flags & 0x40) && end >= 4) {
      var extSize = ver === 4 ? syncsafe(tagBytes, 0) : (be32(tagBytes, 0) + 4);
      if (extSize > 0 && extSize < end) p = extSize;
    }

    var out = { title: '', artist: '', albumArtist: '', album: '', lyric: '', lyricFormat: '', pic: null };
    var hdrSize = ver === 2 ? 6 : 10;

    while (p + hdrSize <= end) {
      if (tagBytes[p] === 0) break;
      var id = ver === 2 ? ascii(tagBytes, p, 3) : ascii(tagBytes, p, 4);
      if (!(ver === 2 ? /^[A-Z0-9]{3}$/.test(id) : /^[A-Z0-9]{4}$/.test(id))) break;

      var size = 0;
      if (ver === 2) {
        size = be24(tagBytes, p + 3);
      } else if (ver === 4) {
        size = syncsafe(tagBytes, p + 4);
        /* 容错：部分老工具在 v2.4 误写了非 syncsafe 的大端长度 */
        var nextPos = p + 10 + size;
        var beSize = be32(tagBytes, p + 4);
        if (beSize !== size && nextPos < end && tagBytes[nextPos] !== 0 && !/^[A-Z0-9]{4}$/.test(ascii(tagBytes, nextPos, 4))) {
          var altNext = p + 10 + beSize;
          if (altNext <= end && (altNext === end || tagBytes[altNext] === 0 || /^[A-Z0-9]{4}$/.test(ascii(tagBytes, altNext, 4)))) {
            size = beSize;
          }
        }
      } else {
        size = be32(tagBytes, p + 4);
      }

      if (!(size > 0)) break;
      var bodyStart = p + hdrSize;
      var bodyEnd = Math.min(end, bodyStart + size);
      var frame = tagBytes.subarray(bodyStart, bodyEnd);

      if (ver === 4) {
        var f2 = tagBytes[p + 9] || 0;
        var hasDli = (f2 & 0x01) !== 0;
        var frameUnsync = (f2 & 0x02) !== 0 || (flags & 0x80) !== 0;
        if (hasDli && frame.length > 4) frame = frame.subarray(4);
        if (frameUnsync) frame = deUnsync(frame);
      }

      if ((id === 'TIT2' || id === 'TT2') && !out.title && frame.length > 1) {
        out.title = decodeId3Text(frame[0], frame.subarray(1));
      } else if ((id === 'TPE1' || id === 'TP1') && !out.artist && frame.length > 1) {
        out.artist = decodeId3Text(frame[0], frame.subarray(1));
      } else if ((id === 'TPE2' || id === 'TP2') && !out.albumArtist && frame.length > 1) {
        out.albumArtist = decodeId3Text(frame[0], frame.subarray(1));
      } else if ((id === 'TALB' || id === 'TAL') && !out.album && frame.length > 1) {
        out.album = decodeId3Text(frame[0], frame.subarray(1));
      } else if (id === 'SYLT') {
        var sylt = parseSylt(frame);
        if (sylt) { out.lyric = sylt; out.lyricFormat = 'lrc'; }
      } else if ((id === 'USLT' || id === 'ULT') && !out.lyric) {
        var uslt = parseUslt(frame);
        if (uslt) { out.lyric = uslt; out.lyricFormat = lyricFormat(uslt); }
      } else if (id === 'APIC' || id === 'PIC') {
        var pic = parseApic(frame, id === 'PIC');
        if (pic && (!out.pic || (pic.picType === 3 && out.pic.picType !== 3))) {
          out.pic = pic;
        }
      }

      p = bodyStart + size;
    }

    if (!out.artist && out.albumArtist) out.artist = out.albumArtist;
    return out;
  }

  function id3Pic(u8) {
    var parsed = parseId3v2(u8);
    if (!parsed || !parsed.pic) return null;
    return parsed.pic;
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

  async function picHitToDataUrl(u8, hit) {
    if (!hit) return '';
    var bytes = hit.bytes || ((hit.len > 64 && hit.start + hit.len <= u8.length) ? u8.subarray(hit.start, hit.start + hit.len) : null);
    if (!bytes || bytes.length < 64) return '';
    var mime = /^image\//.test(hit.mime || '') ? hit.mime : 'image/jpeg';
    try {
      return await shrinkCover(new Blob([bytes], { type: mime }));
    } catch (e) { return ''; }
  }

  async function parseMetaFromBytes(u8) {
    if (!u8 || u8.length < 16) return null;
    var title = '';
    var artist = '';
    var album = '';
    var lyric = '';
    var lyricFmt = '';
    var picHit = null;

    if (u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) {
      var id3 = parseId3v2(u8);
      if (id3) {
        title = id3.title || '';
        artist = id3.artist || '';
        album = id3.album || '';
        lyric = id3.lyric || '';
        lyricFmt = id3.lyricFormat || '';
        picHit = id3.pic || null;
      }
    } else if (ascii(u8, 0, 4) === 'fLaC') {
      picHit = flacPic(u8);
    } else if (ascii(u8, 4, 4) === 'ftyp') {
      picHit = mp4Pic(u8);
    }
    if (!picHit) {
      picHit = mp4Pic(u8) || id3Pic(u8) || flacPic(u8);
    }
    var cover = picHit ? await picHitToDataUrl(u8, picHit) : '';
    if (!title && !artist && !album && !cover && !lyric) return null;
    return { title: title, artist: artist, album: album, cover: cover, lyric: lyric, lyricFormat: lyricFmt };
  }

  async function readHeadBytes(track, fileHint, maxBytes) {
    var MAX_HEAD = maxBytes || (2 << 20);
    try {
      var f = fileHint || null;
      if (!f && track && track.refKind === 'session' && sessionFiles.has(track.id)) {
        f = sessionFiles.get(track.id);
      }
      if (!f && track && track.refKind === 'handle') {
        var hrow = await run(S_HANDLE, 'readonly', function (s) { return s.get(track.id); }).catch(function () { return null; });
        var handle = hrow && hrow.handle;
        if (handle && typeof handle.getFile === 'function') {
          var perm = typeof handle.queryPermission === 'function'
            ? await handle.queryPermission({ mode: 'read' }).catch(function () { return 'denied'; })
            : 'granted';
          if (perm === 'granted') f = await handle.getFile().catch(function () { return null; });
        }
      }
      if (f && f.size) {
        return new Uint8Array(await f.slice(0, Math.min(f.size, MAX_HEAD)).arrayBuffer());
      }
      if (track && track.path && typeof fetch === 'function') {
        var resp = await fetch('/api/local-file?path=' + encodeURIComponent(String(track.path)), {
          headers: { Range: 'bytes=0-' + (MAX_HEAD - 1) },
          cache: 'no-store',
        });
        if (resp && (resp.ok || resp.status === 206)) {
          return new Uint8Array(await resp.arrayBuffer());
        }
      }
      if (track && !track.ref) {
        var arow = await run(S_AUDIO, 'readonly', function (s) { return s.get(track.id); }).catch(function () { return null; });
        if (arow && arow.blob && arow.blob.size) {
          return new Uint8Array(await arow.blob.slice(0, Math.min(arow.blob.size, MAX_HEAD)).arrayBuffer());
        }
      }
    } catch (e) { /* 静默 */ }
    return null;
  }

  var enrichQueue = [];
  var enrichBusy = 0;
  var enrichSeen = new Set();
  var enrichEmitTimer = 0;

  function scheduleEnrichEmit() {
    if (enrichEmitTimer) return;
    enrichEmitTimer = setTimeout(function () {
      enrichEmitTimer = 0;
      emit();
    }, 220);
  }

  var ENRICH_VER = 3;
  function needsEnrich(t) {
    if (!t || !t.id) return false;
    var v = Number(t.id3Parsed) || 0;
    if (!v) return true;
    return v < ENRICH_VER && !t.cover;
  }

  /* 把补全后的元数据同步到正在播放的队列快照（队列里是导入时的旧对象，不会自己刷新），
     并广播事件让播放页 / 大厅 / 队列立即换上新封面与歌名。 */
  function broadcastMeta(rec) {
    try {
      var P = window.Player;
      var q = P && P.state && Array.isArray(P.state.queue) ? P.state.queue : null;
      if (q) {
        for (var i = 0; i < q.length; i++) {
          var it = q[i];
          if (!it || it.source !== 'local' || it.id !== rec.id) continue;
          if (rec.cover) it.cover = rec.cover;
          if (rec.name) it.name = rec.name;
          if (rec.artists) it.artists = rec.artists;
          if (rec.album) it.album = rec.album;
        }
      }
    } catch (e) { /* 忽略 */ }
    try {
      document.dispatchEvent(new CustomEvent('lizi:local-meta', {
        detail: {
          id: rec.id,
          cover: rec.cover || '',
          name: rec.name || '',
          artists: rec.artists || '',
          album: rec.album || '',
          hasLrc: !!rec.hasLrc,
          hasYrc: !!rec.hasYrc,
        },
      }));
    } catch (e) { /* 忽略 */ }
  }

  async function enrichOne(track, fileHint) {
    if (!track || !track.id) return null;
    /* 两段式极速读取：先仅读 32 KB 文件头，比每首盲读 2 MB 快 10~30 倍；
       若是 ID3v2 且标签声明总长 > 32 KB，再按精确标签长度一次性读完（上限 12 MB）；
       若是 FLAC / MP4 且前 32 KB 里没拿到封面，再补读 2 MB。 */
    var PROBE_BYTES = 32 * 1024;
    var u8 = await readHeadBytes(track, fileHint, PROBE_BYTES);
    if (u8 && u8.length >= 10) {
      if (u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) {
        var need = 10 + syncsafe(u8, 6);
        if (need > u8.length && u8.length >= PROBE_BYTES - 16) {
          var exact = await readHeadBytes(track, fileHint, Math.min(need + 16, 12 << 20));
          if (exact && exact.length > u8.length) u8 = exact;
        }
      } else if ((ascii(u8, 0, 4) === 'fLaC' || ascii(u8, 4, 4) === 'ftyp') && u8.length >= PROBE_BYTES - 16) {
        var hasPicInProbe = ascii(u8, 0, 4) === 'fLaC' ? !!flacPic(u8) : !!mp4Pic(u8);
        if (!hasPicInProbe) {
          var big = await readHeadBytes(track, fileHint, 2 << 20);
          if (big && big.length > u8.length) u8 = big;
        }
      }
    }
    var parsed = u8 ? await parseMetaFromBytes(u8) : null;
    var cur = await get(track.id).catch(function () { return null; });
    if (!cur) return parsed;

    var dirty = false;
    if (parsed) {
      var fromName = metaFromName(cur.fileName || '');
      if (parsed.title && (!cur.name || cur.name === fromName.name || cur.name === '未命名')) {
        cur.name = parsed.title;
        dirty = true;
      }
      if (parsed.artist && (!cur.artists || cur.artists === '未知歌手' || cur.artists === '<unknown>' || cur.artists === fromName.artists)) {
        cur.artists = parsed.artist;
        dirty = true;
      }
      if (parsed.album && (!cur.album || cur.album === '本地引用')) {
        cur.album = parsed.album;
        dirty = true;
      }
      if (parsed.cover && !cur.cover) {
        cur.cover = parsed.cover;
        dirty = true;
      }
      if (parsed.lyric) {
        var exLrc = await run(S_LYRIC, 'readonly', function (s) { return s.get(cur.id); }).catch(function () { return null; });
        if (!exLrc || !exLrc.text) {
          var fmt = parsed.lyricFormat || lyricFormat(parsed.lyric);
          await run(S_LYRIC, 'readwrite', function (s) {
            return s.put({ id: cur.id, text: parsed.lyric, format: fmt, name: 'ID3v2 内嵌歌词', embedded: true, addedAt: Date.now() });
          }).catch(function () {});
          if (!cur.hasYrc && !cur.hasLrc) {
            cur.hasYrc = fmt === 'yrc';
            cur.hasLrc = fmt !== 'yrc';
            cur.lyricName = 'ID3v2 内嵌歌词';
            dirty = true;
          }
        }
      }
    }
    if ((Number(cur.id3Parsed) || 0) < ENRICH_VER) {
      cur.id3Parsed = ENRICH_VER;
      dirty = true;
    }
    if (dirty) {
      await run(S_TRACK, 'readwrite', function (s) { return s.put(cur); }).catch(function () {});
      broadcastMeta(cur);
      scheduleEnrichEmit();
    }
    return parsed;
  }

  function pumpEnrich() {
    while (enrichBusy < 4 && enrichQueue.length) {
      var job = enrichQueue.shift();
      enrichBusy++;
      enrichOne(job.track, job.file).catch(function () {}).finally(function () {
        enrichBusy--;
        pumpEnrich();
      });
    }
  }

  function queueEnrich(track, fileHint, front) {
    if (!needsEnrich(track)) return;
    if (enrichSeen.has(track.id)) {
      if (front) {
        var idx = enrichQueue.findIndex(function (j) { return j && j.track && j.track.id === track.id; });
        if (idx > 0) {
          var hit = enrichQueue.splice(idx, 1)[0];
          enrichQueue.unshift(hit);
        }
      }
      return;
    }
    enrichSeen.add(track.id);
    var job = { track: track, file: fileHint || null };
    if (front) enrichQueue.unshift(job); else enrichQueue.push(job);
    pumpEnrich();
  }

  /** 将指定曲目（如当前可见列表或刚导入的曲目）置顶到后台封面补全队列 */
  async function prioritizeEnrich(ids) {
    var want = Array.isArray(ids) ? ids.filter(Boolean) : [];
    var rows = await list().catch(function () { return []; });
    var byId = new Map((rows || []).map(function (r) { return [r.id, r]; }));
    if (want.length) {
      /* 逆序 unshift，让列表靠前的曲目最先出封面 */
      for (var i = want.length - 1; i >= 0; i--) {
        var t = byId.get(want[i]);
        if (t && needsEnrich(t)) queueEnrich(t, null, true);
      }
    } else {
      (rows || []).forEach(function (t) { if (needsEnrich(t)) queueEnrich(t); });
    }
  }

  /* 启动 1.2 秒后即刻后台极速补全整库封面/标签（4 路并发 + 32KB 首探，200 首歌约 1~3 秒全出） */
  setTimeout(function () {
    list().then(function (rows) {
      (rows || []).forEach(function (t) { queueEnrich(t); });
    }).catch(function () {});
  }, 1200);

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

  /** 按内容自动识别逐字歌词（不依赖文件后缀名）：
      1) 网易云 YRC：[毫秒,时长](字起点,字时长,0)字
      2) 方括号增强逐字 LRC（ESLyric / LDDC / 椒盐等）：[00:37.368]穿[00:37.676]越...[00:44.567]
      3) 尖括号增强逐字 LRC：[00:37.368]<00:37.368>穿<00:37.676>越... */
  function lyricFormat(text) {
    var s = stripBomAndCr(text);
    if (/^[ \t]*\[\d+,\d+\]\(\d+,\d+,-?\d+\)/m.test(s)) return 'yrc';
    if (/^[ \t]*\[\d{4,},\d+\]/m.test(s) && /\(\d+,\d+,-?\d+\)/.test(s)) return 'yrc';
    if (/\[\d+:\d+(?:[.:]\d+)?\][^\[\]\r\n]*\S[^\[\]\r\n]*\[\d+:\d+(?:[.:]\d+)?\]/.test(s)) return 'yrc';
    if (/<\d+:\d+(?:[.:]\d+)?>/.test(s)) return 'yrc';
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
    queueEnrich(rec, file);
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
    queueEnrich(rec, file);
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
    queueEnrich(rec);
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
    if (t && needsEnrich(t)) queueEnrich(t, null, true);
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
    if (row && row.text && !row.embedded) {
      return { text: row.text, format: row.format || lyricFormat(row.text), name: row.name || '' };
    }
    /* 路径引用曲目：未手动补歌词时，优先查同目录同名 .yrc/.lrc（逐字歌词优先于内嵌） */
    var t = null;
    try {
      t = await run(S_TRACK, 'readonly', function (s) { return s.get(id); });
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
    } catch (e) { /* 没有同目录歌词，继续回退到内嵌歌词 */ }
    if (row && row.text) {
      return { text: row.text, format: row.format || lyricFormat(row.text), name: row.name || '' };
    }
    /* 兜底：已导入老曲目首次播放时按需从文件头解析 ID3v2 内嵌歌词（USLT / SYLT） */
    if (t && needsEnrich(t)) {
      try {
        var parsed = await enrichOne(t);
        if (parsed && parsed.lyric) {
          return { text: parsed.lyric, format: parsed.lyricFormat || lyricFormat(parsed.lyric), name: 'ID3v2 内嵌歌词' };
        }
      } catch (e) { /* 静默 */ }
    }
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
    parseId3v2: parseId3v2,
    prioritizeEnrich: prioritizeEnrich,
    isAudio: function (file) {
      return !!file && (AUDIO_EXT.test(file.name || '') || /^audio\//.test(file.type || ''));
    },
  };
})();

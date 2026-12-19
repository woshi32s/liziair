/* Local JS sources. Script text stays in this browser profile, never in the public tree. */
window.LIZI_JS_SOURCES = (() => {
  'use strict';
  const records = new Map(), engines = new Map();
  const platforms = {wy:'netease',tx:'qq',kg:'kugou'};
  const names = {wy:'网易云',tx:'QQ 音乐',kg:'酷狗',kw:'酷我',mg:'咪咕',local:'本地'};
  const tiers = ['128k','320k','flac','flac24bit'];
  const mfTier = { '128k':'low','320k':'standard',flac:'high',flac24bit:'super' };
  const trim = (s,n=100) => String(s ?? '').trim().slice(0,n);
  const http = s => typeof s==='string' && /^https?:\/\/[^\s<>"']+$/i.test(s) && s.length<=8192;
  const safe = (s,n) => trim(s,n).replace(/[<>\x00-\x1f]/g,'');
  const enabled = () => [...records.values()].filter(r=>r.on);
  let selected = '';
  try {selected=localStorage.getItem('lizi.js.active') || '';} catch {}
  function selectedSources() {
    const all = enabled();
    return selected && all.some(r=>r.id===selected) ? all.filter(r=>r.id===selected) : all;
  }
  function refresh() {
    if (!records.get(selected)?.on) selected='';
    try {localStorage.setItem('lizi.js.active',selected);} catch {}
    document.dispatchEvent(new CustomEvent('lizi:js-sources'));
  }
  const database = new Promise((resolve,reject)=>{
    const open=indexedDB.open('lizi-js-sources',1);
    open.onupgradeneeded=()=>open.result.createObjectStore('sources',{keyPath:'id'});
    open.onerror=()=>reject(Error('本机数据库不可用'));
    open.onsuccess=()=>resolve(open.result);
  });
  async function store(op,arg) {
    const db=await database;
    return new Promise((resolve,reject)=>{
      const tx=db.transaction('sources',op==='getAll'?'readonly':'readwrite');
      const st=tx.objectStore('sources');
      const req=op==='getAll'?st.getAll():st[op](arg);
      tx.oncomplete=()=>resolve(req.result);
      tx.onabort=()=>reject(tx.error || Error('保存失败'));
    });
  }
  let storageError='';
  const ready=store('getAll').then(rows=>{
    for(const row of rows) records.set(row.id,row);
    refresh();
  }).catch(e=>{storageError=e.message;refresh();});

  // Workers are lazy, bounded and discarded when idle. Disable/delete stops all pending calls.
  function start(row, online) {
    const worker=new Worker('/js-sources/worker.js');
    const pending=new Map();
    let seq=0, idle, stopped=false;
    function stop(reason='音源已停止') {
      stopped=true;worker.terminate();clearTimeout(idle);
      if(engines.get(row.id)===session)engines.delete(row.id);
      for(const p of pending.values()) {clearTimeout(p.timer);p.reject(Error(reason));}
      pending.clear();
    }
    const session={stop,call};
    worker.onerror=e=>{e.preventDefault();stop('脚本运行组件加载失败');};
    worker.onmessage=({data})=>{
      if(data.fatal)return stop(data.fatal);
      const p=pending.get(data.id);
      if(!p)return;
      clearTimeout(p.timer);pending.delete(data.id);
      if(data.error)p.reject(Error(data.error));else p.resolve(data.result);
      if(!pending.size)idle=setTimeout(stop,45000);
    };
    function call(method,args) {
      if(stopped)return Promise.reject(Error('音源已停止'));
      clearTimeout(idle);
      return new Promise((resolve,reject)=>{
        const id=++seq;
        const timer=setTimeout(()=>stop('脚本运行超时，已终止'),online?20000:6500);
        pending.set(id,{resolve,reject,timer});
        worker.postMessage({id,method,args});
      });
    }
    session.init=call('init',{source:row.source,fileName:row.fileName,allowNetwork:online});
    return session;
  }
  async function invoke(row,method,args) {
    if(!records.get(row.id)?.on)throw Error('请先启用此音源');
    let session=engines.get(row.id);
    if(!session){
      session=start(row,true);engines.set(row.id,session);
      session.init.catch(()=>session.stop());
    }
    await session.init;
    return session.call(method,args);
  }
  function supported(meta) {
    if(meta.protocol==='LX Music')return Object.keys(meta.sources).filter(k=>platforms[k]);
    return meta.search?[]:Object.keys(platforms);
  }
  async function inspect(file) {
    await ready;
    if(storageError)throw Error(storageError);
    if(!/\.js$/i.test(file.name)||!file.size||file.size>2*1024*1024)throw Error('请选择 2 MB 以内的 .js 文件');
    let source;
    try {source=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer());}
    catch {throw Error('文件读取失败，请使用 UTF-8 编码的脚本');}
    const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(source));
    const id=Array.from(new Uint8Array(hash),v=>v.toString(16).padStart(2,'0')).join('');
    if(records.has(id))throw Error('该脚本已经导入');
    if(records.size>=20)throw Error('本机最多保存 20 个脚本');
    const row={id,source,fileName:file.name,on:false,quality:'320k'};
    const session=start(row,false);
    try {row.meta=await session.init;} finally {session.stop();}
    row.meta.name=safe(row.meta.name || file.name,48);
    row.platform=supported(row.meta)[0] || '';
    if(row.meta.protocol==='LX Music'&&!row.platform)throw Error('此脚本只支持 '+Object.keys(row.meta.sources).map(k=>names[k]).join('、')+'，目前没有对应搜索平台');
    row.quality=chooseQuality(row,row.quality);
    await store('put',row);
    records.set(id,row);refresh();
    return row.meta.name;
  }
  async function update(id,changes) {
    const old=records.get(id);
    if(!old)throw Error('未找到音源');
    if(changes?.on && !old.on && enabled().length>=5)throw Error('最多同时启用 5 个音源，请先停用其他音源');
    if(!changes) {
      await store('delete',id);
      records.delete(id);
    } else {
      const next={...old,...changes};
      next.quality=chooseQuality(next,next.quality);
      await store('put',next);records.set(id,next);
    }
    engines.get(id)?.stop();
    refresh();
  }
  function qualities(row) {
    const declared=row.meta.sources?.[row.platform]?.qualities;
    return declared?.length?declared:tiers;
  }
  function chooseQuality(row,want) {
    const list=qualities(row);
    return list.includes(want)?want:list.includes('320k')?'320k':list[0];
  }
  async function relay(items) {
    const response=await fetch('/api/js-source/ticket',{method:'POST',
      headers:{'Content-Type':'application/json','X-Lizi-Source':'1'},body:JSON.stringify({items})});
    const r=await response.json();
    if(!response.ok || !r.urls)throw Error(r.error||'此版本缺少音源转发服务，请重启播放器');
    return r.urls;
  }
  async function nativeSearch(key,q,limit) {
    const source=platforms[key];
    const r=source==='netease'?await API.search(q,limit):source==='qq'?await API.qqSearch(q,limit):await API.srcSearch(source,q,limit);
    if(!Array.isArray(r?.tracks))throw Error(r?.error||'对应平台搜索失败');
    // Only share track metadata with the enabled resolver. Never forward cookies, session data or local paths.
    const fields=['id','mid','hash','name','artists','album','albumId','albumMid','albumIdNum','albumAudioId','duration','cover','songId','songmid','filemid','strMediaMid','mediaMid','artistIds','qualitys','types','_types'];
    return r.tracks.map(t=>Object.fromEntries(fields.filter(k=>t[k]!=null).map(k=>[k,t[k]])));
  }
  function artist(item) {
    const a=item.artist||item.artists||item.singer||item.ar;
    return safe(Array.isArray(a)?a.map(x=>x?.name||x).join(' / '):a?.name||a,200)||'未知歌手';
  }
  async function find(row,q,limit) {
    const list=row.platform?await nativeSearch(row.platform,q,limit):await invoke(row,'search',{keyword:q,limit});
    const songs=[],images=[];
    for(const item of list.slice(0,limit)) {
      if(!item||typeof item!=='object'||JSON.stringify(item).length>32000)continue;
      const name=safe(item.title||item.name||item.songname,240);
      if(!name)continue;
      const id=safe(item.id??item.mid??item.hash??item.songmid??name,150);
      const ms=Number(item.durationMs??item.dt??item.duration??0);
      const seconds=!row.platform && item.dt==null && item.durationMs==null && (row.meta.protocol==='MusicFree'||ms<1000);
      const cover=item.artwork||item.cover||item.picUrl||item.al?.picUrl;
      const t={id:row.id.slice(0,16)+':'+row.platform+':'+encodeURIComponent(id),source:'js',name,
        artists:artist(item),album:safe(item.album?.name||item.album||item.al?.name,200),cover:'',
        duration:Number.isFinite(ms)&&ms>0?Math.round(ms*(seconds?1000:1)):0,
        jsId:row.id,jsPlatform:row.platform,jsName:row.meta.name,jsItem:item};
      if(http(cover))images.push({t,url:cover});
      songs.push(t);
    }
    if(images.length) {
      try {
        const urls=await relay(images.map(im=>({url:im.url,kind:'cover'})));
        images.forEach((im,i)=>{im.t.cover=urls[i];});
      } catch { /* Covers are optional. */ }
    }
    if(!records.get(row.id)?.on)throw Error('此音源已停用');
    return songs;
  }
  async function search(q,limit=20,only) {
    await ready;
    const active=only?[only]:selectedSources();
    if(!active.length)throw Error('请在平台管理中启用 JS 音源');
    const found=await Promise.allSettled(active.map(r=>find(r,q,Math.min(40,limit))));
    const tracks=found.flatMap(r=>r.status==='fulfilled'?r.value:[]);
    const errors=found.map((r,i)=>r.status==='rejected'?active[i].meta.name+' · '+r.reason.message:'').filter(Boolean);
    if(!tracks.length&&errors.length)throw Error(errors.join(' / '));
    return {code:200,tracks,songCount:tracks.length,note:errors.join(' / ')};
  }
  function rowFor(t) {
    const r=records.get(t.jsId);
    if(!r?.on)throw Error('JS 音源已停用或移除，请到平台管理中启用');
    return {...r,platform:t.jsPlatform??r.platform};
  }
  function itemFor(t,row) {
    const s=t.jsItem || {};
    if(!row.platform)return s;
    const id=s.mid??s.songmid??s.id;
    const seconds=Math.floor((Number(t.duration)||0)/1000);
    const interval=Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');
    return {...s,source:row.platform,songmid:id,songId:s.songId??s.id,songname:t.name,title:t.name,
      singer:t.artists,artist:t.artists,albumName:t.album,albumId:s.albumIdNum??s.albumId,albumMid:s.albumMid,
      img:s.cover,interval,strMediaMid:s.strMediaMid||s.mediaMid||s.filemid||id,
      types:s.types||[],_types:s._types||{},meta:{...s,songId:s.id,albumName:t.album,picUrl:s.cover}};
  }
  const mediaOf = v=>typeof v==='string'?v:v?.url||v?.playUrl||v?.src||v?.data?.url||v?.data?.[0]?.url||v?.data;
  async function resolve(t) {
    await ready;
    const row=rowFor(t),item=itemFor(t,row);
    const q=chooseQuality(row,row.quality);
    const quality=row.meta.protocol==='MusicFree'?(mfTier[q]||q):q;
    const v=await invoke(row,'media',{item,quality,platform:row.platform});
    const url=mediaOf(v);
    if(!http(url))throw Error('脚本没有返回可播放的 HTTP 地址，可尝试其他音质');
    const [ticket]=await relay([{kind:'audio',url,headers:v?.headers||v?.data?.headers}]);
    return {code:200,url:ticket,quality:q,proxy:false};
  }
  async function lyric(t) {
    await ready;
    const row=rowFor(t),s=t.jsItem||{};
    if(row.platform&&!row.meta.lyric&&!row.meta.sources?.[row.platform]?.lyric) {
      const src=platforms[row.platform];
      if(src==='netease')return API.lyric(s.id);
      if(src==='qq')return API.qqLyric(s.mid||s.id);
      return API.srcLyric({...s,source:src});
    }
    const r=await invoke(row,'lyric',{item:itemFor(t,row),platform:row.platform});
    const text=v=>typeof v==='string'?v:v?.lyric||'';
    let raw=text(r?.rawLrc||r?.lyric||r?.lrc||r?.data?.lyric||r);
    const remote=r?.url||http(raw)&&raw;
    if(http(remote)) {
      const resp=await fetch('/api/js-source/request',{method:'POST',headers:{'Content-Type':'application/json','X-Lizi-Source':'1'},body:JSON.stringify({url:remote})});
      raw=(await resp.json()).text||'';
    }
    return {lyric:raw,tlyric:text(r?.translation||r?.tlyric),yrc:text(r?.yrc)};
  }
  async function test(id,q) {
    const row=records.get(id);
    if(!row?.on)throw Error('请先启用脚本');
    const r=await search(q,5,row);
    if(!r.tracks.length)throw Error('未找到歌曲，换个关键词试试');
    const t=r.tracks[0],d=await resolve(t);
    const stream=await fetch(d.url,{headers:{Range:'bytes=0-1023'},signal:AbortSignal.timeout(12000)});
    if(!stream.ok||!stream.body)throw Error('已搜到歌曲，但音频流不可用');
    const reader=stream.body.getReader();
    const first=await reader.read();await reader.cancel();
    if(!first.value?.length)throw Error('音频流为空');
    return '已收到音频数据 · '+t.name+' / '+t.artists;
  }
  return {ready,inspect,update,search,resolve,lyric,test,names,tiers,qualities,supported,
    get selected(){return selected;},select(id){selected=id;refresh();},
    get active(){return enabled().length;},get error(){return storageError;},
    list:()=>[...records.values()].map(({source,...info})=>info)};
})();

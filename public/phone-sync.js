// 只把展示所需的字段交给已配对的手机，索引只在对应的列表版本内有效。
export function createSync({player,art,getLibrary,getStages,getStage,switchStage}) {
  const platforms=['netease','qq','kugou','qishui','bodian','local'];
  const label=v=>String(v??'').slice(0,180);
  const song=t=>({name:label(t?.name)||'未知曲目',detail:label(t?.artists)});
  const snapshots=new Map();
  let serial=0,lastTrack,lastLyrics,lastArt,lastQueue,browseId=0,trackRev=0,lyricRev=0,coverRev=0,queueRev=0;
  const changed={error:'列表已更新，请重新打开'};
  player.on('queuechange',()=>queueRev++);
  player.on('trackchange',()=>{trackRev++;lastTrack=null});
  art.addEventListener('load',()=>coverRev++);
  function state(){
    const st=player.state,t=st.queue[st.index],a=player.audio;
    if(lastQueue!==st.queue){lastQueue=st.queue;queueRev++}
    if(t!==lastTrack){lastTrack=t;trackRev++}
    if(lastLyrics!==st.lyric){lastLyrics=st.lyric;lyricRev++}
    const src=art.getAttribute('src');
    if(lastArt!==src){lastArt=src;coverRev++}
    return {title:label(t?.name),artist:label(t?.artists),index:st.index,count:st.queue.length,
      playing:!!st.playing,volume:a.muted?0:player.volume,rate:a.playbackRate||1,
      duration:Number.isFinite(a.duration)?a.duration:0,position:a.currentTime||0,
      offset:(st.clipStartMs||0)/1000,stage:getStage(),trackRev,lyricRev,coverRev,queueRev};
  }
  function picture(){
    const snap=state();
    if(!snap.title||!art.complete||!art.naturalWidth||!art.getAttribute('src'))return {image:''};
    try{
      const canvas=document.createElement('canvas'),size=Math.min(560,art.naturalWidth,art.naturalHeight);
      const side=Math.min(art.naturalWidth,art.naturalHeight);
      canvas.width=canvas.height=size;
      canvas.getContext('2d').drawImage(art,(art.naturalWidth-side)/2,(art.naturalHeight-side)/2,side,side,0,0,size,size);
      return {image:canvas.toDataURL('image/jpeg',.85)};
    }catch{return {image:''}}
  }
  function save(action,items,rows,extra={}){
    const revision=++serial;
    snapshots.set(action,{items,revision,...extra});
    return {revision,action,rows};
  }
  function rememberTracks(items){
    return save('choose',items,items.map(song));
  }
  return async function sync(action,value){
    const lib=getLibrary();
    if(action==='cover')return picture();
    if(action==='lyrics')return {lines:(player.state.lyric||[]).map(l=>[l.t,label(l.text),label(l.tr)])};
    if(action==='queue'){
      state();
      const q=player.state.queue;
      return {...save('play',q.slice(),q.map(song)),index:player.state.index,queueRev};
    }
    if(action==='stages'){
      const items=getStages();
      return {...save('stage',items,items.map(s=>({name:label(s.name),detail:s.id==='classic'?'封面与歌词':'形态 '+s.id}))),index:items.findIndex(s=>s.id===getStage())};
    }
    if(action==='sources'){
      if(!lib)return {error:'电脑歌单尚未就绪'};
      const preferred=platforms.indexOf(player.state.queue[player.state.index]?.source||lib.preferred());
      return {names:platforms.map(p=>lib.names[p]),preferred:Math.max(0,preferred)};
    }
    if(action==='library'){
      const platform=platforms[value];
      if(!lib||!platform)return changed;
      const id=++browseId;
      const data=await lib.fetch(platform,'playlists');
      if(id!==browseId)return changed;
      const items=(data.items||[]).filter(Boolean);
      if(!items.length)return {error:data.empty||'暂无歌单，请在电脑上登录这个平台'};
      if(data.kind==='tracks')return rememberTracks(items);
      return save('list',items,items.map(p=>({name:label(p.name||p.title)||'未命名歌单',
        detail:p.trackCount?Number(p.trackCount)+' 首':''})),{platform});
    }
    if(['list','choose','play','stage'].includes(action)){
      const snap=snapshots.get(action);
      if(!snap||value.revision!==snap.revision||!snap.items[value.index])return changed;
      const item=snap.items[value.index];
      if(action==='list'){
        const id=++browseId;
        const tracks=await lib.tracks(snap.platform,item);
        if(id!==browseId)return changed;
        if(!tracks?.length)return {error:'歌单为空或暂时无法读取'};
        return rememberTracks(tracks);
      }
      if(action==='stage'){
        if(!getStages().some(s=>s.id===item.id))return changed;
        switchStage(item.id);
      }else if(action==='play'){
        if(player.state.queue[value.index]!==item)return changed;
        player.playAt(value.index);
      }else player.playQueue(snap.items.slice(),value.index);
    }
    return state();
  };
}

(() => {
  const ui = document.createElement('dialog');
  ui.id = 'phone-remix';
  const rows = ['A','B'].map((id,i)=>`
    <section><div class="rm-row"><strong>${id} · ${i?'人声':'伴奏'}</strong>
    <button data-select>选择音频</button><input hidden type="file" accept="audio/*"></div>
    <p data-name>从手机选择歌曲或已有分轨</p>
    <div class="rm-row"><select aria-label="${id} 分轨模式"><option value="raw">原轨</option><option value="side">侧声道 · 降人声</option><option value="mid">中置 · 突出人声</option></select>
    <button data-mute aria-pressed="false">静音</button></div>
    <label>音量<input type="range" min="0" max="100" value="75"><output>75%</output></label>
    <label>起点<input type="range" min="0" max="0" step="0.05" value="0"><output>0.00s</output></label>
    <label>速度<input type="range" min="80" max="120" value="100"><output>100%</output></label></section>`).join('');
  ui.innerHTML = `<header class="rm-row"><b>Remix 分轨</b><button data-close>完成</button></header>
    <div class="rm-body"><p>选择一首歌试听分轨，或导入两首歌叠加播放。手机用立体声的中置和侧声道分离，人声和乐器会有残留。单声道请用原轨。</p><div class="rm-grid">${rows}</div></div>
    <div class="rm-row rm-bottom"><span role="status">等待选择音频</span><button data-play>播放</button></div>`;
  document.body.append(ui);
  const status=ui.querySelector('[role=status]'),play=ui.querySelector('[data-play]');
  let ctx,playing=false,master;
  const tracks=Array.from(ui.querySelectorAll('section'),(el,i)=>{
    const audio=new Audio(),file=el.querySelector('input[type=file]'),mode=el.querySelector('select');
    const [vol,start,rate]=el.querySelectorAll('[type=range]'),mute=el.querySelector('[data-mute]');
    mode.value=i?'mid':'side';
    const t={audio,start,vol,mode,mute,rate};
    function levels(){
      if(!t.bus)return;
      const v=vol.value/100, values=mode.value==='raw'?[1,0,0]:mode.value==='mid'?[0,.5,.5]:[0,.5,-.5];
      t.bus.gain.setTargetAtTime(t.muted?0:v,ctx.currentTime,.012);
      t.gains.forEach((g,j)=>g.gain.setTargetAtTime(values[j],ctx.currentTime,.01));
    }
    t.connect=()=>{
      if(t.bus)return;
      const source=ctx.createMediaElementSource(audio),split=ctx.createChannelSplitter(2);
      t.bus=ctx.createGain();t.bus.connect(master);source.connect(split);
      t.gains=[0,1,2].map(j=>{const g=ctx.createGain();g.gain.value=0;
        if(j)split.connect(g,j-1);else source.connect(g);
        g.connect(t.bus);return g});
      levels();
    };
    el.querySelector('[data-select]').onclick=()=>file.click();
    file.onchange=()=>{
      const f=file.files[0];if(!f)return;stop();
      if(t.url)URL.revokeObjectURL(t.url);
      t.ready=false;t.url=URL.createObjectURL(f);audio.src=t.url;file.value='';
      el.querySelector('[data-name]').textContent=f.name;
      start.value=0;start.nextElementSibling.textContent='0.00s';
    };
    audio.onloadedmetadata=()=>{t.ready=true;start.max=Math.max(0,(audio.duration||0)-.1);status.textContent='可以试听';audio.playbackRate=rate.value/100};
    audio.onerror=()=>{t.ready=false;status.textContent='无法读取，请更换音频'};
    audio.onended=()=>{if(!tracks.some(x=>!x.audio.paused))stop()};
    vol.oninput=()=>{vol.nextElementSibling.textContent=vol.value+'%';levels()};
    rate.oninput=()=>{rate.nextElementSibling.textContent=rate.value+'%';audio.playbackRate=rate.value/100};
    start.oninput=()=>{start.nextElementSibling.textContent=Number(start.value).toFixed(2)+'s';if(playing)stop()};
    mode.onchange=levels;
    mute.onclick=()=>{t.muted=!t.muted;mute.setAttribute('aria-pressed',String(t.muted));mute.textContent=t.muted?'取消静音':'静音';levels()};
    return t;
  });
  function stop(){playing=false;tracks.forEach(t=>t.audio.pause());play.textContent='播放';status.textContent='已停止'}
  play.onclick=async()=>{
    if(playing)return stop();
    const active=tracks.filter(t=>t.ready);
    if(!active.length){status.textContent='请先选择音频';return}
    try{
      if(!ctx){ctx=new AudioContext();master=ctx.createDynamicsCompressor();master.connect(ctx.destination)}
      await ctx.resume();if(!ui.open)return;
      if(typeof Player!=='undefined')Player.audio?.pause();
      playing=true;
      await Promise.all(active.map(t=>{t.connect();t.audio.currentTime=Number(t.start.value);return t.audio.play()}));
      if(!ui.open||!playing)return stop();
      status.textContent=active.length===2?'双轨试听中':'单轨试听中';play.textContent='停止';
    }catch{stop();status.textContent='播放失败，请检查音频格式'}
  };
  ui.querySelector('[data-close]').onclick=()=>ui.close();
  ui.onclose=()=>{stop();ctx?.suspend()};
  document.addEventListener('visibilitychange',()=>{if(document.hidden&&playing)stop()});
  window.LIZI_REMIX={open(){if(!ui.open)ui.showModal()},close(){ui.close()}};
})();

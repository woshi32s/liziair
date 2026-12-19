/* Use textContent for all script metadata and errors. No plugin-controlled HTML. */
window.LIZI_JS_SOURCES.mount = function mount(host) {
  const sources=window.LIZI_JS_SOURCES;
  const root=document.createElement('div');
  root.className='jss';
  root.innerHTML='<div class="jss-top"><div><b>本地脚本</b><p>自动识别 LX Music、MusicFree、LIZI 和通用 JS</p></div>'+
    '<input type="file" id="jss-file" multiple accept=".js" hidden><button class="setpage__act setpage__act--primary" type="button" id="jss-import">＋ 导入 .js</button></div>'+
    '<p class="jss-note">导入时离线检查。启用后，脚本可联网，并在搜索或播放时获取关键词和歌曲信息。只启用你信任的脚本。</p>'+
    '<div id="jss-options" hidden><label>搜索范围<select id="jss-filter"></select></label><label>测试关键词<input type="text" id="jss-query" maxlength="80" value="晴天" autocomplete="off"></label></div>'+
    '<p id="jss-status" role="status" aria-live="polite" hidden></p><div id="jss-list"></div>';
  host.appendChild(root);
  const $=id=>root.querySelector('#jss-'+id);
  const status=$('status'), picker=$('file'), list=$('list'), filter=$('filter');
  function say(text,err=false) {
    status.textContent=text;
    status.hidden=!text;
    status.classList.toggle('jss-error',err);
  }
  function node(parent,tag,text,cls) {
    const el=document.createElement(tag);
    if(cls)el.className=cls;
    if(text!=null)el.textContent=text;
    parent.appendChild(el);
    return el;
  }
  const fail=e=>say(e.message||'操作失败',true);
  function createButton(parent,text,onClick,cls='') {
    const b=node(parent,'button',text,'setpage__act '+cls);b.type='button';
    b.onclick=async()=>{
      b.disabled=true;
      try{await onClick(b);}catch(e){fail(e);}finally{b.disabled=false;}
    };
    return b;
  }
  function selector(parent,title,items,key,fn) {
    const label=node(parent,'label',title);
    const select=node(label,'select');
    for(const [k,v] of items)select.add(new Option(v,k));
    select.value=key;
    select.onchange=()=>fn(select.value).catch(e=>{select.value=key;fail(e);});
  }
  function render() {
    const rows=sources.list();
    const sum=host.parentElement.querySelector('.setsub__sum');
    if(sum)sum.textContent=rows.length?'已启用 '+sources.active+' / '+rows.length:'支持多选导入';
    list.replaceChildren();
    $('options').hidden=!rows.length;
    filter.replaceChildren(new Option('全部已启用脚本',''));
    rows.filter(r=>r.on).forEach(r=>filter.add(new Option(r.meta.name,r.id)));
    filter.value=sources.selected;
    filter.disabled=!sources.active;
    for (const r of rows) {
      const card=node(list,'div',null,'jss-card');
      card.dataset.active=String(r.on);
      const top=node(card,'div',null,'jss-top');
      const info=node(top,'div');
      const title=node(info,'b',r.meta.name);
      title.title=r.fileName;
      node(info,'p',[r.meta.protocol,r.meta.version&&'v'+r.meta.version,r.meta.author].filter(Boolean).join('  ·  '));
      const toggle=createButton(top,r.on?'停用':'启用',async()=>{
        await sources.update(r.id,{on:!r.on});
        say(r.on?'已停用，正在播放的歌曲可继续听。':'已启用。搜索时选择「JS 音源」，或用下方按钮测试播放地址。');
      },r.on?'':'setpage__act--primary');
      toggle.setAttribute('role','switch');toggle.setAttribute('aria-checked',String(r.on));
      toggle.setAttribute('aria-label','启用 '+r.meta.name);
      const tools=node(card,'div',null,'jss-tools');
      const keys=sources.supported(r.meta);
      if(keys.length)selector(tools,'搜索平台',keys.map(k=>[k,sources.names[k]]),r.platform,platform=>sources.update(r.id,{platform}));
      else node(tools,'span','脚本搜索');
      selector(tools,'音质',sources.qualities(r).map(k=>[k,({flac:'FLAC',flac24bit:'Hi-Res'})[k]||k]),r.quality,quality=>sources.update(r.id,{quality}));
      const actions=node(tools,'div',null,'jss-actions');
      const test=createButton(actions,'测试',async()=>{
        const keyword=$('query').value.trim();
        if(!keyword)return say('请先填写测试关键词',true);
        say('正在搜索并读取首个结果的音频数据…');
        say(await sources.test(r.id,keyword));
      });
      test.disabled=!r.on;
      createButton(actions,'移除',async b=>{
        if(!b.dataset.confirm){
          b.dataset.confirm='yes';b.textContent='确认移除';
          setTimeout(()=>{delete b.dataset.confirm;b.textContent='移除';},3500);
          return;
        }
        await sources.update(r.id,null);say('已从播放器移除，电脑上的原文件保留。');
      },'jss-delete');
    }
    if(sources.error)say(sources.error,true);
  }
  async function importFiles(files) {
    $('import').disabled=true;
    try {
      const messages=[];
      let errors=0;
      for(const f of Array.from(files).slice(0,20)){
        say('离线识别中 · '+f.name);
        try { messages.push('已导入 '+await sources.inspect(f)+'，待启用'); }
        catch(e){errors++;messages.push(f.name+' · '+(e.message||'无法识别'));}
      }
      if(files.length>20)messages.push('一次最多导入 20 个文件。');
      say(messages.join('\n'),errors>0);
    } finally {picker.value='';$('import').disabled=false;}
  }
  $('import').onclick=()=>picker.click();
  picker.onchange=()=>importFiles(picker.files);
  filter.onchange=()=>sources.select(filter.value);
  document.addEventListener('lizi:js-sources',render);
  sources.ready.then(render);
};

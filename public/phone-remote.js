export async function openRemote(api) {
  if(document.querySelector('#phone-remote')) return;
  const dlg=document.createElement('dialog');
  dlg.id='phone-remote';
  dlg.innerHTML=`<form method="dialog"><strong>手机遥控</strong><button aria-label="关闭">×</button></form>
    <p role="status">正在生成连接码…</p><img hidden alt="手机遥控配对二维码">
    <label hidden>扫码打不开？切换电脑网络</label><select hidden aria-label="电脑网络"></select>
    <small>电脑和手机连接同一局域网，用相机扫码后在浏览器打开。请仅在可信网络使用。</small>
    <footer><button hidden id="remote-stop">断开连接</button><button hidden id="remote-start">生成二维码</button></footer>`;
  document.body.append(dlg);
  const q=sel=>dlg.querySelector(sel),hint=q('p'),qr=q('img'),select=q('select'),start=q('#remote-start'),stop=q('#remote-stop');
  let timer,busy=false,wasPairing=false;
  dlg.addEventListener('close',()=>{clearTimeout(timer);dlg.remove()});
  dlg.showModal();
  function update(s) {
    if(!dlg.open)return;
    clearTimeout(timer);
    if(s.address && select.value!==s.address)select.value=s.address;
    qr.hidden=!s.qr;
    if(s.qr && qr.getAttribute('src')!==s.qr)qr.src=s.qr;
    if(!s.qr)qr.removeAttribute('src');
    stop.hidden=!s.active;
    stop.textContent=s.connected?'断开连接':'停止配对';
    select.hidden=s.connected||select.length<2;
    q('label').hidden=select.hidden;
    start.hidden=s.connected||!select.length;
    start.textContent=s.active?'换一张码':'生成二维码';
    hint.textContent=s.connected?'手机已连接 · 关闭此窗口仍可遥控':s.active?
      '扫码连接 · '+Math.max(0,Math.ceil((s.until-Date.now())/1000))+' 秒内有效':
      select.length?'尚未连接，生成新码即可配对':'未找到局域网，请连接 Wi-Fi 或网线后重新打开';
    if(wasPairing && !s.active) hint.textContent='二维码已过期，请生成新码重新扫码';
    if(s.error)hint.textContent=s.error;
    wasPairing=!!s.qr;
    q('small').textContent=s.connected?'手机可查看封面、歌词、队列和歌单，也能切歌和切换形态。断开后需重新扫码。':
      '请连接同一可信局域网，用手机相机扫码，选择浏览器打开。若一直转圈，请检查 VPN 是否允许访问局域网。';
    if(s.active && !s.connected && s.port) {
      q('small').textContent=s.reached ?
        '电脑已收到访问。若没有连接，请用手机系统相机重新扫码，在浏览器中打开完整链接。' :
        '等待手机访问 · '+s.address+':'+s.port+'。若扫码一直转圈，请在上方切换 WLAN 或以太网，再扫新码。仅限可信网络。配对后可查看歌单并控制播放和形态。';
    }
    if(s.active)timer=setTimeout(()=>run('status'),1000);
  }
  async function run(action){
    if(busy){if(action!=='status')setTimeout(()=>{if(dlg.open)run(action)},100);return;}
    busy=true;
    clearTimeout(timer);
    if(action==='stop')wasPairing=false;
    if(action!=='status')start.disabled=stop.disabled=select.disabled=true;
    try{
      if(action==='init'){
        const nets=await api.manage('networks');
        nets.forEach(n=>select.add(new Option(n.name+' · '+n.address,n.address)));
        const state=await api.manage('status');
        if(state.active||!nets.length||!dlg.open)return update(state);
        action='start';
      }
      update(await api.manage(action,select.value));
    }catch(err){
      hint.textContent=/No handler|仅限主窗口/.test(String(err))?'桌面服务未就绪，请从托盘退出后重新启动 01':'电脑遥控服务连接失败，请退出桌面版后重新打开';
      qr.hidden=true;start.hidden=false;stop.hidden=false;
    }finally{busy=false;start.disabled=stop.disabled=select.disabled=false}
  }
  qr.onerror=()=>{hint.textContent='二维码显示失败，请点击换一张码';};
  select.onchange=start.onclick=()=>run('start');
  stop.onclick=()=>run('stop');
  await run('init');
}

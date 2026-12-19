'use strict';
const http = require('node:http');
const REMOTE_PORT = 24529; // 只在配对或连接期间监听，换码时保持同一端口
const os = require('node:os');
const {randomBytes} = require('node:crypto');
const secret = () => randomBytes(24).toString('base64url');
const privateIP = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;
function priority(name) {
  if (/virtual|vpn|vmware|wsl|veth|hyper-v|隧道/i.test(name)) return 2;
  return /wi-?fi|wlan|无线/i.test(name) ? 0 : 1;
}
function networks() {
  return Object.entries(os.networkInterfaces()).flatMap(([name, list]) =>
    list.filter(n => n.family === 'IPv4' && !n.internal && privateIP.test(n.address))
      .map(n => ({name, address:n.address, mask:n.netmask})))
    .sort((a,b) => priority(a.name)-priority(b.name));
}
function sameLan(ip, net) {
  const peer = ip.split('.'), addr = net.address.split('.');
  return privateIP.test(ip) && net.mask.split('.').every((m,i) => (peer[i]&m)===(addr[i]&m));
}
module.exports = function install({app,ipcMain,windowOf,originOf}) {
  let current, serial=0;
  const pending=new Map();
  function trusted(e) {
    const wc=windowOf()?.webContents;
    return wc && !wc.isDestroyed() && e.sender===wc && e.senderFrame && e.senderFrame.parent === null && new URL(e.senderFrame.url).origin===originOf() &&
      new URL(wc.getURL()).origin===originOf();
  }
  function stop(s=current) {
    if (!s || current!==s) return;
    current=null;
    clearTimeout(s.timer);
    s.server.close();
    s.server.closeAllConnections?.();
    for(const finish of pending.values()) finish(null);
  }
  function renew(s,ms) {
    clearTimeout(s.timer);
    s.until=Date.now()+ms;
    s.timer=setTimeout(()=>stop(s),ms);
  }
  function status() {
    if (!current) return {active:false};
    const {peer,qr,net,until}=current;
    return {active:true,connected:!!peer,qr:peer?'':qr,address:net.address,until,port:REMOTE_PORT,reached:!!current.reached};
  }
  ipcMain.on('phone:result',(e,id,state)=>{
    if(trusted(e)) pending.get(id)?.(state);
  });
  function request(action,value) {
    return new Promise(resolve=>{
      const id=++serial;
      const finish=state=>{clearTimeout(timer);pending.delete(id);resolve(state)};
      const timer=setTimeout(()=>finish(null),['library','list'].includes(action)?18000:4500);
      pending.set(id,finish);
      try { windowOf().webContents.send('phone:control',id,action,value); } catch { finish(null); }
    });
  }
  async function start(address) {
    const net=networks().find(n=>n.address===address);
    if(!net) throw Error('请先连接家庭局域网');
    const read=file=>require('node:fs').readFileSync(require('node:path').join(__dirname,file),'utf8');
    const page=read('phone-remote.html').replace('/* FLOW_CORE */',()=>read('../public/player-layouts/flow-core.js'));
    let QR;
    for(const service of ['bodian-api','kugou-api']) {
      try { QR=require('../services/'+service+'/node_modules/qrcode'); break; } catch {}
    }
    if (!QR) throw Error('QR_MODULE');
    stop();
    const s=current={owner:windowOf().webContents,net,code:secret(),peer:'',key:'',qr:''};
    const server=s.server=http.createServer({maxHeaderSize:4096},async(req,res)=>{
      const ip=req.socket.remoteAddress;
      const reply=(code,body={})=>{
        res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store'});
        res.end(JSON.stringify(body));
      };
      if(s!==current || !sameLan(ip,net) || req.headers.host!==s.host || Date.now()>s.until) return reply(403);
      if(req.method==='GET' && req.url==='/'){
        if (ip!==net.address) s.reached=true;
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store',
          'Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; connect-src 'self'; img-src data:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"});
        return res.end(page);
      }
      if(req.method!=='POST' || req.headers.origin!=='http://'+s.host || req.headers['transfer-encoding'] || Number(req.headers['content-length']||0)>0) return reply(403);
      const auth=req.headers.authorization;
      if(req.url==='/pair' && !s.peer && auth==='Bearer '+s.code) {
        s.code='';s.qr='';s.key=secret();s.peer=ip;
        renew(s,1800000);
        return reply(200,{key:s.key});
      }
      if(!s.key || ip!==s.peer || auth!=='Bearer '+s.key) return reply(403);
      const match=/^\/(state|toggle|prev|next|seek|volume|disconnect)(?:\/(0|1|0\.\d{1,6}))?$/.exec(req.url);
      // 只接受固定操作和数字索引。歌单标识、路径和音源地址始终保留在桌面端。
      const readOnly=/^\/(cover|lyrics|queue|stages|sources)$/.exec(req.url);
      const browse=/^\/library\/(\d{1,2})$/.exec(req.url);
      const pick=/^\/(play|stage|list|choose)\/(\d{1,7})\/(\d{1,9})$/.exec(req.url);
      const route=match||readOnly||browse||pick;
      if(!route || (match && (['seek','volume'].includes(match[1])!==(match[2]!==undefined)))) return reply(400);
      const action=browse?'library':route[1];
      if(action==='disconnect'){reply(200);return setImmediate(()=>stop(s));}
      if(pending.size>=(match?10:6)) return reply(429);
      renew(s,1800000);
      const value=pick?{index:Number(pick[2]),revision:Number(pick[3])}:Number(browse?browse[1]:route[2]||0);
      const state=await request(action,value);
      if(!res.destroyed) reply(state?200:503,state||{});
    });
    server.maxConnections=12;
    server.setTimeout(22000,socket=>socket.destroy());
    try {
      await new Promise((resolve,reject)=>{
        server.on('error',err=>{stop(s);reject(err)});
        server.listen(REMOTE_PORT,net.address,resolve);
      });
      if(current!==s) {server.close();throw Error('已取消');}
      s.host=net.address+':'+server.address().port;
      renew(s,120000);
      s.qr=await QR.toDataURL('http://'+s.host+'/#'+s.code,{scale:8,margin:4,errorCorrectionLevel:'M'});
      return status();
    } catch(err){stop(s);throw err}
  }
  ipcMain.handle('phone:manage',async(e,action,address)=>{
    if(!trusted(e)) throw Error('仅限主窗口');
    if(action==='start') {
      try { return await start(address); }
      catch(err) {
        const reason = err.message==='QR_MODULE' ? '二维码组件缺失，请检查桌面版安装文件' :
          err.code==='EADDRINUSE' ? '遥控端口正在使用，请先断开另一份桌面版的手机遥控' :
          err.code==='EACCES' ? '电脑未允许监听此网络，请切换网卡' :
          err.code==='EADDRNOTAVAIL' ? '网络地址已变化，请重新打开手机遥控' :
          '未能生成二维码，请选择其他网卡重试';
        return {active:false,error:reason};
      }
    }
    if(action==='stop') stop();
    if(action==='networks') return networks().map(({name,address})=>({name,address}));
    return status();
  });
  app.on('before-quit',()=>stop());
  app.on('web-contents-created',(_,wc)=>{
    const close=()=>{if(current?.owner===wc) stop()};
    wc.on('did-start-navigation',(_e,_url,inPlace,main)=>{if(main&&!inPlace)close()});
    wc.on('render-process-gone',close);
    wc.on('destroyed',close);
  });
};

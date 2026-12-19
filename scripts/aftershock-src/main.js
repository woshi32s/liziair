import {Duel} from './combat.js'
import {Stage} from './stage.js'
import {analyze,demo,wave,chart,impact} from './audio.js'
const $=s=>document.querySelector(s),$$=s=>document.querySelectorAll(s)
const home=$('#home'),hud=$('#hud'),dialog=$('#dialog'),panel=$('#panel'),fx=$('#fx'),g=fx.getContext('2d')
const paths={mute:'<path d="M3 9h4l5-4v14l-5-4H3z M16 8q4 4 0 8 M19 5q7 7 0 14"/>',off:'<path d="M3 9h4l5-4v14l-5-4H3zM16 9l6 6m0-6-6 6"/>',screen:'<path d="M3 9V4h6m6 0h6v5m0 6v5h-6m-6 0H3v-5"/>',settings:'<path d="M9.7 3l.4-1h3.8l.7 2.6 2.2 1.2 2.5-.7 1.9 3.3-1.9 2v3.1l1.9 2-1.9 3.3-2.5-.7-2.2 1.2-.7 2.6h-3.8l-.7-2.6-2.2-1.2-2.5.7-1.9-3.3 1.9-2v-3.1l-1.9-2 1.9-3.3 2.5.7 2.2-1.2Z"/><circle cx="12" cy="12" r="3.4"/>',help:'<rect x="1" y="5" width="22" height="14" rx="2"/><path d="M5 9h.1M9 9h.1M13 9h.1M17 9h.1M5 12h.1M9 12h.1M13 12h.1M17 12h.1M8 15h8"/>',pause:'<path stroke-width="4" d="M8 5v14M16 5v14"/>',upload:'<path d="M4 15v5h16v-5M12 15V3m-5 5 5-5 5 5"/>',play:'<path d="M6 4v16l13-8z" fill="currentColor" stroke="none"/>',level:'<path d="M4 19v-4m5 4v-9m5 9V6m5 13V3" stroke-width="3"/>',close:'<path d="m6 6 12 12M18 6 6 18"/>'}
const icon=k=>'<svg viewBox="0 0 24 24">'+paths[k]+'</svg>'
let ctx,out,music,analyser,src,demoSong,song,stage,playing=false,state='home',modal='',token=0,startTime,held,lead,level=1,combo,points,best,perfect,good,miss,idx,notes,beats,feedback,last,particles=[],hitBursts=[],bidx,lock=-2,muted=false,spectrum=new Uint8Array(128),pendingCoverPalette=null
function stageRgb(col,alpha=1){
 if(!col)return alpha<1?`rgba(255,66,54,${alpha})`:'#ff4236'
 const r=Math.round(clamp(col.r)*255),gg=Math.round(clamp(col.g)*255),b=Math.round(clamp(col.b)*255)
 return alpha<1?`rgba(${r},${gg},${b},${alpha})`:`rgb(${r},${gg},${b})`
}
window.addEventListener('message',e=>{
 if(e.data&&e.data.type==='lizi:palette'&&Array.isArray(e.data.colors)){
  pendingCoverPalette=e.data.colors
  if(stage&&stage.setCoverPalette)stage.setCoverPalette(e.data.colors)
 }
})
let opt={volume:76,offset:0,fx:65,soft:false,sway:83,camera:0,close:true}
const levels=['入门','标准','狂热'],modes=['跟随','近景','电影','全景'],keys=['A','D','SPACE'],clamp=(x,a=0,b=1)=>Math.max(a,Math.min(b,x)),clock=x=>Math.floor(Math.max(0,x)/60)+':'+String(Math.floor(Math.max(0,x)%60)).padStart(2,'0')
let toastTimer
function toast(msg){let el=$('#toast');el.textContent=msg;el.hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>el.hidden=true,2600)}
function audio(){
 if(!ctx){ctx=new AudioContext({latencyHint:'interactive'});out=ctx.createGain();music=ctx.createGain();analyser=ctx.createAnalyser();analyser.fftSize=256;analyser.smoothingTimeConstant=.72;music.connect(analyser).connect(out);out.connect(ctx.destination);apply()}
 return ctx.resume()
}
function apply(){
 if(out)out.gain.setTargetAtTime(muted?0:opt.volume/100,ctx.currentTime,.01)
 if(stage)stage.dir.mode=opt.camera
 $$('[data-act=mute]').forEach(o=>{o.innerHTML=icon(muted?'off':'mute');o.title=muted?'开启声音 (M)':'静音 (M)'})
}
let versus=true,duel=null
const mode=$('#mode'),bar=$('#fightkeys')
function setMode(){
 mode.textContent=versus?'无尽来袭　›':'节奏挑战　›'
 mode.title=versus?'切换至原版节奏挑战':'切换至无尽来袭'
 $('#home .eyebrow').textContent=versus?'异潮　/　P V E':'音乐节奏格斗'
}
mode.onclick=()=>{versus=!versus;setMode();toast(versus?'无尽来袭　·　A D 移动，左键出拳':'节奏挑战　·　跟随提示按 A、D 和空格')}
setMode()
function fightSound(kind,m){
 if(!opt.fx)return
 let t=m.scheduled?Math.max(ctx.currentTime,startTime+m.at):ctx.currentTime,hit=kind!=='swing',w=m.w??.4,block=kind==='block',heavy=m.ko||m.finisher,vol=opt.fx/100
 let p=ctx.createStereoPanner(),master=ctx.createGain()
 p.pan.value=kind==='hurt'?-.28:hit?.23:m.hand*.17
 master.gain.value=vol*(kind==='hurt'?.74:1);master.connect(p).connect(out)
 function tone(f,to,time,len,gain,shape='sine'){
  let o=ctx.createOscillator(),a=ctx.createGain();o.type=shape;o.frequency.setValueAtTime(f,time);o.frequency.exponentialRampToValueAtTime(to,time+len*.82)
  a.gain.setValueAtTime(.001,time);a.gain.exponentialRampToValueAtTime(gain,time+.003);a.gain.exponentialRampToValueAtTime(.001,time+len)
  o.connect(a).connect(master);o.start(time);o.stop(time+len+.008)
 }
 function noise(start,len,fc,to,gain){
  let buf=ctx.createBuffer(1,Math.floor(ctx.sampleRate*len),ctx.sampleRate),data=buf.getChannelData(0)
  for(let i=0;i<data.length;i++){let v=i/data.length;data[i]=(Math.random()*2-1)*(hit?Math.exp(-6.4*v):Math.sin(PI2*v*.5)**2)}
  let o=ctx.createBufferSource(),f=ctx.createBiquadFilter(),a=ctx.createGain()
  f.type='bandpass';f.frequency.setValueAtTime(fc,start);f.frequency.exponentialRampToValueAtTime(to,start+len);f.Q.value=.72
  o.buffer=buf;a.gain.value=gain;o.connect(f).connect(a).connect(master);o.start(start)
 }
 if(!hit)noise(t,.077+w*.073,520,2700,.29+w*.09)
 else if(block){
  noise(t,.104,5400,780,.63);tone(630,210,t,.096,.26,'triangle');tone(1250,820,t,.068,.09)
  if(m.perfectGuard){
   // 精准弹反：清脆金属谐波 + 紧致低频冲击
   tone(1320,1760,t,.14,.16,'triangle');tone(1980,2640,t+.005,.18,.11,'sine')
   tone(155,44,t,.14,.42,'sine')
  }
 }
 else{
  let boost=(heavy||m.broken)?1.26:m.sync?1.14:1
  // Dead-as-Disco 扎实低频拳感 + 脆亮中高频拍击
  tone(162-42*w,34-w*6,t,.135+w*.11,.58*boost)
  tone(460,82,t+.002,.065,.30*boost,'triangle');noise(t,.09,4200,880,.82)
  noise(t+.012,.12+w*.09,760,180,.86)
  if(w>.62||m.sync||m.broken){tone(106,36,t+.032,.25,.42);noise(t+.04,.31,1260,190,.35)}
  if(m.sync){
   // 踩拍命中：迪斯科和声闪烁，强化节拍爽感
   tone(587.3,523.2,t+.01,.13,.11,'triangle')
   tone(880,784,t+.014,.15,.085,'sine')
  }
  if(m.broken){tone(740,185,t+.006,.16,.22,'sawtooth');noise(t+.008,.18,2600,420,.46)}
  if(kind==='hit'&&duel){
    const k=duel.e.kind
    tone([319,485,202,134][k],[74,181,67,45][k],t+.006,[.126,.178,.108,.21][k],.131,'triangle');noise(t+.008,.17,840,183,.26)
    if(k===3)tone(83,37,t+.032,.19,.24)
  }
  if(heavy){noise(t+.065,.48,620,140,.54);tone(92,28,t+.055,.40,.44)}
 }
 setTimeout(()=>{master.disconnect();p.disconnect()},900);return ()=>{master.disconnect();p.disconnect()}
}
const {abs,cos}=Math;const PI2=2*Math.PI
function duelHelp(){
 show('help','无尽来袭','<div class="guide"><div><kbd>A</kbd><kbd>D</kbd> 左右移动，双击同方向冲刺</div><div><kbd>J</kbd> 左键出拳，快点连打，慢点重击</div><div><kbd>K</kbd> 侧踢破防，J J K 接连环踢</div><div><kbd>L</kbd> 或按住右键防御</div><p>白衣是你。保持近身，红色尖角亮起时准备防御。异兽扑击前一瞬格挡可以争取反击时间。</p><p>按下即起手，拳脚自动落在拍点上。主动踩拍额外加伤，基础分翻倍。敌人从右侧持续入场，每击倒一人回复 5 点体力。上方红条是歌曲剩余进度，左下方是体力。倒地后自动起身。按 Esc 或移至右上角可暂停。</p><p>Esc 暂停　·　C 切镜头　·　F 全屏　·　M 静音</p></div>'+button('close','知道了',true))
}
function duelEnd(){
 let d=duel,total=d.hits+d.hurts,acc=d.hits/Math.max(1,d.throws),grade=d.wins>d.losses&&acc>.8&&d.perfect>=4?'S':d.wins>d.losses?'A':d.hits>d.hurts?'B':total?'C':'D'
 show('done','曲终结算','<div id="result"><p class="cut" style="margin:15px auto" id="doneName"></p><div id="grade">'+grade+'</div><div id="total">'+d.points.toLocaleString()+'</div><small>击倒 '+d.wins+'　/　倒地 '+d.losses+'　/　最高连击 '+d.best+'</small><div class="stats">'+[['命中',d.hits],['踩拍',d.perfect],['格挡',d.blocks],['受击',d.hurts]].map(([s,v])=>'<div><small>'+s+'</small><strong>'+v+'</strong></div>').join('')+'</div></div>'+button('restart','再来一次',true)+button('home','返回主菜单'),false)
 $('#doneName').textContent=song.name+'　·　无尽来袭　·　'+levels[level]
}
let mouseX=0,mouseY=0,edgeIdle=0
window.addEventListener('pointermove',e=>{
 if(e.pointerType!=='mouse')return
 mouseX=clamp(e.clientX/innerWidth,0,1)-.5;mouseY=clamp(e.clientY/innerHeight,0,1)-.5
 if(state==='game'&&versus&&e.clientY<innerHeight*.16&&e.clientX>innerWidth*.78){
  hud.classList.add('showTools');clearTimeout(edgeIdle);edgeIdle=setTimeout(()=>hud.classList.remove('showTools'),1800)
 }
})
function duelOverlay(t,phase,dt){
 const d=duel,w=innerWidth,h=innerHeight,cx=w*.5,cy=h*.5,small=w<670,u=clamp(Math.min(w/1220,h/690),.74,1.65)
 const {sin,cos,exp,abs}=Math,pulse=exp(-8*(phase-Math.floor(phase))),motion=opt.soft?0:opt.sway/100
 let l=d.inertia??={x:0,y:0,v:0,prev:d.p.x,roll:0,xVel:0,yVel:0,rVel:0}
 let speed=clamp((d.p.x-l.prev)/Math.max(.008,dt),-4,4);l.prev=d.p.x
 l.v+=(speed-l.v)*(1-exp(-19*dt))
 let j=d.jolt*(d.shock?.dir||1),s=Math.min(.048,dt),stride=Math.abs(d.p.walk)
 let driftX=(13*sin(1.68*t)+5.2*sin(2.63*t+.8)-7*l.v+33*j+28*mouseX)*u*motion
 let driftY=(8*sin(2.08*t+.84)+4.6*cos(t*1.3)+7*stride*sin(d.p.step)+29*abs(j)-11*d.close+22*mouseY)*u*motion
 let tilt=(.021*sin(t*1.47+.43)+.009*cos(t*2.6)-l.v*.009+.043*j)*motion
 function spring(pos,key,target,k,damp){
  l[key]+=(target-l[pos])*s*k;l[key]*=exp(-damp*s);l[pos]+=l[key]*s
 }
 spring('x','xVel',driftX,177,13);spring('y','yVel',driftY,224,14);spring('roll','rVel',tilt,163,13)
 let dx=clamp(l.x,-.065*w,.065*w),dy=clamp(l.y,-.042*h,.042*h),r=clamp(l.roll,-.055,.055)
 g.clearRect(0,0,w,h)
 const fog=g.createLinearGradient(0,0,0,h)
 fog.addColorStop(0,'#02070898');fog.addColorStop(.23,'#0f101100');fog.addColorStop(.76,'#0f101100');fog.addColorStop(1,'#06070682')
 g.fillStyle=fog;g.fillRect(0,0,w,h)
 g.save();g.translate(cx+dx*.34,cy+dy*.34);g.rotate(r*.43);g.scale(w*.577,h*.603)
 let rim=g.createRadialGradient(0,0,.49,0,0,1.21)
 rim.addColorStop(0,'#0d141300');rim.addColorStop(.45,'#11191b08');rim.addColorStop(.69,'#26333629');rim.addColorStop(.744,'#64716e21');rim.addColorStop(.78,'#2932343c');rim.addColorStop(.9,'#0a0d0edb');rim.addColorStop(1,'#050607')
 g.fillStyle=rim;g.fillRect(-2,-2,4,4)
 if(d.jolt>.029){
  const grad=g.createRadialGradient(0,0,.32,0,0,1.06);grad.addColorStop(0,'#00000000');grad.addColorStop(1,j>0?'#ffd2b2':'#b52517')
  g.globalAlpha=clamp(d.jolt*.41);g.fillStyle=grad;g.fillRect(-2,-2,4,4)
 }
 if(!opt.soft&&d.beatFlash){
  const bAge=t-d.beatFlash.t
  if(bAge>=0&&bAge<.22){
   const fk=d.beatFlash.kind,fCol=fk==='parry'?'#6ceeff':fk==='ko'?'#fff3be':fk==='break'?'#ff9f45':'#ffd966'
   const grad=g.createRadialGradient(0,0,.46,0,0,1.08);grad.addColorStop(0,'#00000000');grad.addColorStop(1,fCol)
   g.globalAlpha=(1-bAge/.22)*(fk==='ko'?.44:.30);g.fillStyle=grad;g.fillRect(-2,-2,4,4)
  }
 }
 g.restore()
 function waveline(x,y,width,arch,vStart,vEnd,color,sw){
  g.strokeStyle=color;g.lineWidth=sw;g.beginPath()
  for(let i=0;i<=32;i++){
   let ratio=vStart+(vEnd-vStart)*i/32,xx=x+width*ratio,yy=y+arch*(2*ratio-1)**2
   if(!i)g.moveTo(xx,yy);else g.lineTo(xx,yy)
  }g.stroke()
 }
 function script(msg,x,y,size,color,alpha=1){
  g.save();g.globalAlpha=alpha;g.textAlign='center';g.textBaseline='middle';g.font='italic bold '+size+'px Bahnschrift,Microsoft YaHei,sans-serif'
  g.fillStyle=color;g.shadowColor=color;g.shadowBlur=8*u;g.fillText(msg,x,y);g.restore()
 }
 const accentHi=stageRgb(stage?.curCol,1),accentGlow=stageRgb(stage?.curCol,.24)
 const left=w*(small?.146:.247),span=w-2*left,top=h*.083,hp=d.p.hp/100,remain=clamp(1-t/song.buf.duration)
 g.save();g.translate(cx+dx,cy+dy);g.rotate(r);g.translate(-cx,-cy)
 g.globalCompositeOperation='lighter';g.lineCap='round'
 const breathe=.77+.1*sin(t*2.45)+.07*pulse
 const arc=clamp(.013*h,4,15)
 const vitalW=Math.min(w*.265,162*u),x0=w*(small?.11:.132),y0=h-(small?113:.127*h)
 // Deliberately out-of-focus double reflection of the two essential readings.
 for(let i=0;i<2;i++){
  g.save()
  if(!i)g.translate(u*(2.8+1.29*sin(t*2.68)),u*(2.42+.73*cos(t*2.16)))
  g.globalAlpha=breathe*(i?.84:.205)
  let barCol=i?accentHi:stageRgb(stage?.secCol,1),mint=hp<.28?'#f04a31':'#c1d8c7'
  waveline(left,top,span,arc,0,1,'#e3c9ad40',3*u)
  if(remain>0){
   g.shadowBlur=u*(i?7:14);g.shadowColor=accentHi
   waveline(left,top,span,arc,0,remain,barCol,3.39*u)
   waveline(left,top,span,arc,0,remain,accentGlow,9*u)
   circle(left+span*remain,top+arc*(2*remain-1)**2,u*(2.3+1.45*pulse),'#fff3d8')
  }
  g.shadowColor=mint;g.shadowBlur=5*u
  waveline(x0,y0,vitalW,-1.35*u,0,1,'#dfebd847',2.45*u)
  if(hp>.001)waveline(x0,y0,vitalW,-1.35*u,0,hp,mint,3.45*u)
  const xx=x0-14*u,yy=y0-1.62*u
  line(xx-4*u,yy,xx+4*u,yy,mint,2.7*u);line(xx,yy-4*u,xx,yy+4*u,mint,2.7*u)
  g.restore()
 }
 if(d.combo>1&&t-d.lastHit<1.1&&!d.result){
  const cAge=t-d.lastHit,cPop=1+.28*exp(-16*cAge)+.08*pulse,cAlpha=clamp((1.1-cAge)*2.8)*.9
  const cCol=d.combo>=8?'#ffe27a':'#f6ead4'
  script('×'+d.combo,w-x0-18*u,y0-8*u,Math.round((26+Math.min(10,d.combo*.6))*u*cPop),cCol,cAlpha)
  if(d.combo>=8)script('GROOVE ×2',w-x0-18*u,y0+18*u,Math.round(11.5*u),'#ffe27a',cAlpha*.85)
 }
 g.restore()
 let a=d.e
 if(t>=0&&!d.result&&!a.down&&t<song.buf.duration&&d.close<.77){
  let [x,y]=stage.screen(a.x+.16,[1.74,1.82,1.36,1.945][a.kind],a.z)
  x=clamp(x,48*u,w-48*u);y=clamp(y+dy*.29,h*.186,h*.52)
  let age=t-a.hurt
  g.save();g.translate(dx*.23,0)
  if(d.warning){
   let q=clamp((d.warning.at-t)/(d.warning.at-d.warning.t))
   let v=(8+8*q)*u
   g.shadowBlur=8*u;g.shadowColor='#ff4d2b';g.globalAlpha=.72+.19*sin(q*7)
   line(x-v,y-v*.6,x,y+2*u,'#ff8051',3.6*u);line(x,y+2*u,x+v,y-v*.6,'#ff8051',3.6*u)
  }else if(a.guard){script('K 破防',x,y,19*u,'#f8dfad',.92)}
  else if(age>=0&&age<.72){
   let width=66*u;g.globalAlpha=.78*clamp((.72-age)*3.3);g.shadowBlur=u*6;g.shadowColor='#ed361b'
   line(x-width/2,y,x+width/2,y,'#e4cdbf55',2.8*u);line(x-width/2,y,x+width*(a.hp/a.maxHP-.5),y,'#ffad89',3.6*u)
  }
  g.restore()
 }
 // Dead-as-Disco 3D 打击冲击波、星芒爆闪与拳脚斩击弧
 if(d.bursts){
  d.bursts=d.bursts.filter(b=>t-b.t<.42)
  g.save();g.globalCompositeOperation='lighter'
  for(let b of d.bursts){
   const age=t-b.t;if(age<0)continue
   const [bx,by]=stage.screen(b.x,b.y,b.z)
   const q=clamp(age/.36),ease=1-(1-q)**3,fade=clamp(1-age/.38)
   const bCol=b.perfectGuard?'#7ee8ff':b.block?'#a8d4dc':b.ko?'#fff1b2':b.broken?'#ffb048':b.sync?'#ffe27a':accentHi
   const rad=(14+ease*(b.ko?136:b.finisher?118:b.sync?96:72)*Math.max(.75,b.force))*u
   g.shadowBlur=(b.sync||b.ko||b.perfectGuard?18:10)*u;g.shadowColor=bCol
   g.globalAlpha=fade*(b.sync||b.ko?.88:.68)
   circle(bx,by,rad,bCol,(1-q)*(b.ko?7:b.sync?5.2:3.8)*u+.8)
   if(!opt.soft&&age<.24){
    const q2=clamp(age/.24),r2=(6+q2*(b.ko?88:62)*Math.max(.7,b.force))*u
    g.globalAlpha=(1-q2)*.9;circle(bx,by,r2,'#ffffff',(1-q2)*3.2*u+.6)
   }
   // 瞬间四角星芒闪击 (前 135ms)
   if(!opt.soft&&age<.135){
    const p=1-age/.135,len=(28+48*b.force+(b.ko?28:b.sync?16:0))*p*u
    g.save();g.translate(bx,by);g.rotate(b.dir*.32+(b.kick?-.42:.24))
    g.globalAlpha=p*.95;g.fillStyle='#ffffff';g.shadowBlur=16*u;g.shadowColor=bCol
    g.beginPath()
    g.moveTo(0,-len);g.lineTo(len*.14,-len*.14);g.lineTo(len,0);g.lineTo(len*.14,len*.14)
    g.lineTo(0,len);g.lineTo(-len*.14,len*.14);g.lineTo(-len,0);g.lineTo(-len*.14,-len*.14)
    g.closePath();g.fill();g.restore()
   }
   // 拳脚斩击弧光 (非格挡，前 220ms)
   if(!b.block&&age<.22){
    const sp=1-age/.22,arcR=(36+46*b.force+(b.kick?24:0))*u
    const baseA=b.dir>0?-.28:Math.PI+.28,sweep=(b.kick?1.85:1.25)*b.hand
    g.save();g.globalAlpha=sp*.85;g.strokeStyle=b.sync||b.ko?'#fff2b8':bCol;g.lineWidth=(b.kick?6.5:4.5)*sp*u
    g.beginPath();g.arc(bx-b.dir*18*u,by+(b.kick?8:-4)*u,arcR,baseA-sweep*.55,baseA+sweep*.55,sweep<0);g.stroke()
    g.strokeStyle='#ffffff';g.lineWidth=(b.kick?2.6:1.8)*sp*u;g.stroke();g.restore()
   }
  }
  g.restore()
 }
 // 渲染打击招式 / 踩拍 / 弹反 / 破防 / 击倒反馈文案
 if(t<0)script(Math.ceil(-t/lead),cx+dx,h*.427+dy,55*u,'#ebe0c8',.78)
 else if(t>=song.buf.duration)script('曲终',cx,h*.425,27*u,'#ffe2c9',.68)
 else if(d.result)script('起身中',cx+dx,h*.48+dy,23*u,'#f2ba9e',.68)
 else if(d.message){
  const mAge=t-d.message.t
  if(d.message.title==='打空'){
   if(mAge<.5)script('靠近',cx+dx*.3,h*.743+dy*.3,17*u,'#ede5d3',.65)
  }else if(mAge>=0&&mAge<.78){
   const mPop=1+.34*exp(-20*mAge),mAlpha=clamp((.78-mAge)*3.4)
   const my=h*.235+dy*.35-mAge*22*u
   const big=/弹反|破防|连环踢|击倒/.test(d.message.title)
   script(d.message.title,cx+dx*.35,my,Math.round((big?31:24)*u*mPop),d.message.color||'#ffffff',mAlpha)
   if(d.message.sub)script(d.message.sub,cx+dx*.35,my+24*u,Math.round(13.5*u),d.message.color==='#ffe07a'?'#fff3c4':'#f0e8dc',mAlpha*.88)
  }
 }
 // 底部居中 Dead-as-Disco 节拍脉冲引导条（帮助直觉踩拍）
 if(t>=0&&t<song.buf.duration&&!d.result){
  const gy=h-(small?118:36*u),gSpan=Math.min(w*.24,132*u),frac=phase-Math.floor(phase)
  const nearBeat=Math.min(frac,1-frac)<.16
  g.save();g.globalCompositeOperation='lighter'
  g.globalAlpha=.34+.22*pulse
  line(cx-gSpan,gy,cx+gSpan,gy,'rgba(255,255,255,.35)',1.6*u)
  // 左右两颗向心汇合的节拍游标
  const dist=(1-frac)*gSpan
  for(let sgn of [-1,1]){
   const px=cx+sgn*dist
   g.globalAlpha=.42+.52*frac;g.shadowBlur=10*u;g.shadowColor=accentHi
   line(px,gy-7*u,px,gy+7*u,nearBeat?'#ffe78a':accentHi,2.8*u)
  }
  // 中央菱形拍点核心
  const dr=(6.5+5.5*pulse)*u
  g.translate(cx,gy);g.rotate(Math.PI/4)
  g.globalAlpha=.68+.32*pulse;g.shadowBlur=14*u;g.shadowColor=nearBeat?'#ffe47a':accentHi
  g.strokeStyle=nearBeat?'#fff3bd':accentHi;g.lineWidth=2.2*u
  g.strokeRect(-dr*.5,-dr*.5,dr,dr)
  if(pulse>.35){g.fillStyle=nearBeat?'#fff6cc':accentHi;g.globalAlpha=pulse*.78;g.fillRect(-dr*.34,-dr*.34,dr*.68,dr*.68)}
  g.restore()
 }
 d.fx=d.fx.filter(p=>t-p.event.t<p.life)
 g.save();g.globalCompositeOperation='lighter'
 for(let p of d.fx){
  let e=p.event,a=t-e.t,[x,y]=stage.screen(e.x,e.y,e.z)
  let f=h*(1+.36*d.close),vx=f*p.dx,vy=f*p.dy
  x+=vx*a;y+=vy*a+.53*h*a*a;g.globalAlpha=clamp(1-a/p.life)*.86
  const col=e.perfectGuard?'#7ee8ff':e.block?'#b1cbc9':e.ko?'#fff0a6':e.broken?'#ffba5a':e.sync?'#ffe484':'#ffd8be'
  line(x,y,x-vx*.032,y-vy*.032,col,p.width*u*1.25)
  line(x,y,x-vx*.014,y-vy*.014,'#ffffff',p.width*u*.48)
 }
 g.restore()
 g.globalAlpha=1
}


function fightPress(k,on,t){
 if(k==='KeyA'||k==='KeyD')duel.move(k,on,t)
 if(k==='KeyL'||k==='Mouse2')duel.guard(k,on,t)
 if(on&&(k==='KeyJ'||k==='KeyK')&&t<song.buf.duration)duel.click(t,k.slice(-1))
 let el=bar.querySelector('[data-fight="'+(k==='Mouse2'?'KeyL':k)+'"]')
 if(el)el.classList.toggle('held',on)
}
const inDuel=()=>state==='game'&&versus&&duel
function clearInput(){duel?.clear();bar.querySelectorAll('button').forEach(b=>b.classList.remove('held'))}
document.addEventListener('pointerdown',e=>{
 if(!inDuel())return
 const b=e.target.closest('button')
 if(b&&!b.dataset.fight)return
 let k=b?.dataset.fight||(e.button===2?'Mouse2':e.button===0?'KeyJ':null)
 if(!k)return
 e.preventDefault()
 let id=e.pointerId
 fightPress(k,true,now())
 function release(ev){if(ev.pointerId!==id)return
  document.removeEventListener('pointerup',release);document.removeEventListener('pointercancel',release)
  if(inDuel())fightPress(k,false,now())
 }
 document.addEventListener('pointerup',release);document.addEventListener('pointercancel',release)
})
document.addEventListener('contextmenu',e=>{if(inDuel())e.preventDefault()})
document.addEventListener('keyup',e=>{if(inDuel()&&['KeyA','KeyD','KeyJ','KeyK','KeyL'].includes(e.code))fightPress(e.code,false,now())})
window.addEventListener('blur',clearInput)

function refresh(){
 let local=song&&!song.known
 $('#start').innerHTML=icon(local?'play':'upload')+(local?'开始游戏':'导入音乐')
 $('#other').innerHTML=icon(local?'upload':'play')+(local?'换一首':'试玩示例')
 $('#track').textContent=local?song.name:'Night Shift'
 $('#type').textContent=local?'本地曲目  /  '+clock(song.buf.duration):'内置曲目  /  1:01'
 $('#bpm').disabled=!local;$('#bpm').title=local?'点击校准速度':'';$('#bpm').textContent=(local?song.bpm.toFixed(1):125)+' BPM'
 $('#hint').textContent=local?'按 Enter 开始　·　点击下方 BPM 可校准节拍':'拖入本地歌曲也能开打　·　MP3 / WAV / FLAC / M4A'
 $('#level').innerHTML=icon('level')+'难度 · '+levels[level]+'  ›'
 let c=$('#mini').getContext('2d');c.clearRect(0,0,480,66)
 for(let i=0;i<110;i++){let h=local?song.wave[i]:.24+Math.abs(Math.sin(i*113)*Math.cos(i*.098)*.69);c.fillStyle=i<22?'#ff3a31':'#ccc';c.fillRect(i*4.36,33-h*31,2.3,h*62)}
}
function show(id,title,html,close=true){
 modal=id;dialog.hidden=false;panel.innerHTML='<div class="between"><h2>'+title+'</h2>'+(close?'<button aria-label="关闭" data-act="close">'+icon('close')+'</button>':'')+'</div>'+html
}
function hide(){dialog.hidden=true;modal=''}
function close(){if(state==='pause')pauseMenu();else hide()}
const button=(a,s,p=false)=>'<button class="'+(p?'primary':'secondary')+'" data-act="'+a+'">'+s+'</button>'
function tempoMenu(){
 if(!song||song.known)return
 show('tempo','校准节拍','<p>如果自动识别的速度有偏差，输入歌曲的 BPM。游戏会重新寻找重拍。可调范围为 55 至 210。</p><label>每分钟拍数<input id="tempo" type="number" min="55" max="210" step="0.01" value="'+song.bpm+'"></label>'+button('settempo','应用',true)+button('autotempo','恢复自动识别'))
}
function setTempo(reset){
 let bpm=Number($('#tempo').value)
 if(reset){[song.bpm,song.phase]=song.initial}
 else{
  if(!Number.isFinite(bpm)||bpm<55||bpm>210){toast('请输入 55 至 210 之间的数字');return}
  const step=6000/bpm,bins=new Float32Array(72)
  song.peaks.forEach((a,i)=>bins[Math.round(i*72/step)%72]+=a)
  let best=-1
  for(let i=0;i<72;i++){let score=bins[i]+.76*(bins[(i+1)%72]+bins[(i+71)%72])+.43*(bins[(i+2)%72]+bins[(i+70)%72]);if(score>best){best=score;song.phase=i*step/7200}}
  song.bpm=bpm
 }
 hide();refresh()
}
$('#bpm').onclick=tempoMenu
function settings(){
 show('settings','游戏设置',[['volume','主音量',0,100,1,'%'],['fx','打击音量',0,100,1,'%'],['sway','镜片晃动',0,100,1,'%'],['offset','判定偏移',-250,250,5,' ms']].map(([k,s,min,max,step,unit])=>'<label>'+s+'<input type="range" data-param="'+k+'" min="'+min+'" max="'+max+'" step="'+step+'" value="'+opt[k]+'"><output>'+opt[k]+unit+'</output></label>').join('')+'<p>总是偏晚就调高偏移，总是偏早就调低。</p><label>镜头模式 · C<button class="dark" data-act="camera">'+modes[opt.camera]+'　›</button></label><label>重击特写<input type="checkbox" id="zoom" '+(opt.close?'checked':'')+'></label><label>减弱闪光与震动<input type="checkbox" id="soft" '+(opt.soft?'checked':'')+'></label>'+button('close','完成',true))
}
function help(){if(versus)return duelHelp();show('help','操作指南','<div class="guide"><div><kbd>A</kbd> 左击　<kbd>D</kbd> 右击</div><div><kbd>Space</kbd> 两边同时逼近时闪避</div><p>看对手上方的提示。外圈缩到白圈时，跟着鼓点按键。下方节奏条会预告后面的动作。</p><p>越接近重拍，得分越高。连续命中 16 次进入超频，得分翻倍。打空会中断连击，歌曲继续。</p><p>方向键也能出拳，触屏可直接点下方按钮。Esc 暂停，C 切换镜头，M 静音，F 全屏。</p></div>'+button('close','知道了',true))}
function pauseMenu(){show('pause','暂停','<p class="cut" id="pausedName"></p>'+button('resume','继续游戏',true)+button('restart','从头再来')+button('settings','游戏设置')+button('help','操作指南')+button('home','返回主菜单'),false);$('#pausedName').textContent=song.name}
let clicks=[];function stop(){for(let c of clicks){try{c.stop()}catch{}}clicks=[];if(src){try{src.stop()}catch{}src.disconnect();src=null}}
function pause(){if(state!=='game')return;held=now();clearInput();state='pause';stop();pauseMenu()}
function menu(){document.body.classList.remove('activeDuel');clearInput();token++;state='home';stop();hide();home.hidden=false;hud.hidden=true;g.clearRect(0,0,innerWidth,innerHeight);refresh()}
function load(title){state='loading';show('load',title,'<p>正在准备音频与舞池…</p>'+button('home','取消'),false);return ++token}
const paint=()=>new Promise(f=>requestAnimationFrame(()=>requestAnimationFrame(f)))
async function file(f){
 if(!f||state!=='home')return
 let id=load('分析本地歌曲')
 try{await audio();await paint();if(token!==id)return
 if(f.size>200*1024*1024)throw Error('文件过大，请选择 200 MB 以内的音乐。')
 let buf=await ctx.decodeAudioData(await f.arrayBuffer());if(token!==id)return
 if(buf.duration<4)throw Error('请选择至少 4 秒的音乐。')
 let tr=await analyze(buf);if(id!==token)return
 tr.initial=[tr.bpm,tr.phase];tr.name=f.name.replace(/\.[^.]+$/,'');if(!versus&&!chart(tr,level).notes.length)throw Error('没有检测到足够的节奏，请换一首歌。')
 song=tr;menu();toast('分析完成　·　'+song.bpm.toFixed(1)+' BPM')
 }catch(e){if(id===token){menu();toast(e.name==='EncodingError'?'解码失败，请换用 MP3 或 WAV 文件。':e.message)}}
}
function now(){return ctx.currentTime-startTime}
function playFrom(t){
 stop();src=ctx.createBufferSource();src.buffer=song.buf;src.connect(music)
 startTime=ctx.currentTime-t;
 for(let k=4;k>=1;k--){
  let at=startTime-lead*k;if(at<ctx.currentTime-.02)continue
  at=Math.max(at,ctx.currentTime+.005)
  let tone=ctx.createOscillator(),gain=ctx.createGain();tone.frequency.value=k===1?1030:755;gain.gain.setValueAtTime(.09,at);gain.gain.exponentialRampToValueAtTime(.0001,at+.085);tone.connect(gain).connect(out);tone.start(at);tone.stop(at+.1);clicks.push(tone)
 }
 src.start(ctx.currentTime+Math.max(0,-t),Math.max(0,t));state='game';last=performance.now();hide()
}
async function start(useDemo){
 $('#toast').hidden=true;const id=load('进入舞池')
 try{
 await audio();await paint();if(id!==token)return
 if(useDemo&&!demoSong){let tmp=await analyze(demo(ctx),true);tmp.name='Night Shift';demoSong=tmp}
 if(id!==token)return
 if(useDemo)song=demoSong;lock=-3
 if(!stage)stage=new Stage($('#world'))
 if(pendingCoverPalette&&stage.setCoverPalette)stage.setCoverPalette(pendingCoverPalette)
 apply();stage.resize();stage.reset()
 ;({notes,beats}=chart(song,level))
 for(let b of $$('#controls button'))b.classList.remove('hot');idx=bidx=combo=points=best=good=miss=perfect=0;feedback=null;lock=-3;particles=[];hitBursts=[];lead=60/song.bpm
 if(!versus&&!notes.length)throw Error('没有可用的节拍，请尝试其他歌曲。')
 $('#songHud b').textContent=song.name;$('#rankText').textContent='得分';hud.hidden=false;home.hidden=true
 clearInput();resize();duel=stage.duel=versus?new Duel(stage,beats,lead,level,opt,fightSound,song.buf.duration):null;hud.classList.toggle('duel',versus);document.body.classList.toggle('activeDuel',versus);update();stage.draw(-4*lead,1,-4,.2,notes,0,null,opt.soft)
 await paint();if(id!==token)return
 playFrom(-4*lead)
 }catch(e){console.error(e);menu();toast('无法开始游戏。'+e.message)}
}
function update(){
 stage.fever=combo>=16;$('#score').textContent=String(points).padStart(6,'0')
 $('#meter i').style.width=clamp(combo/16)*100+'%'
 $('#rankText').textContent=combo>=16?'超频 × 2':'得分'
 $('#combo').innerHTML=combo>1?combo+' <small>COMBO</small>':''
}
function finish(){
 state='done';stop();hud.hidden=true;g.clearRect(0,0,innerWidth,innerHeight)
 if(versus){clearInput();return duelEnd()}
 let acc=(perfect+good*.65)/notes.length,grade=acc>=.95?'S':acc>=.85?'A':acc>=.7?'B':acc>=.5?'C':'D'
 show('done','曲终结算','<div id="result"><p class="cut" style="margin:15px auto" id="doneName"></p><div id="grade">'+grade+'</div><div id="total">'+points.toLocaleString()+'</div><small>准确率 '+(acc*100).toFixed(1)+'%　 /　最高连击 '+best+'</small><div class="stats">'+[['完美',perfect],['命中',good],['错过',miss]].map(([s,v])=>'<div><small>'+s+'</small><strong>'+v+'</strong></div>').join('')+'</div></div>'+button('restart','再来一次',true)+button('home','返回主菜单'),false)
 $('#doneName').textContent=song.name+'　·　'+levels[level]
}
function missNote(n,t){
 combo=0;miss++;stage.hit(n.side,t,true,0);feedback={t,text:'MISS',sub:'错过',color:'#ff5148',side:n.side};update()
}
function windowSec(){return Math.min(lead*.46,[.197,.162,.132][level])}
function expire(t){while(idx<notes.length&&t-opt.offset/1000-notes[idx].t>windowSec())missNote(notes[idx++],t)}
function press(side){
 if(state!=='game')return
 let t=now();if(t<-.05||t-lock<.079)return
 expire(t);let n=notes[idx];if(!n)return
 lock=t
 let el=$('[data-key="'+side+'"]');el.classList.add('hot');el.until=t+.11
 let diff=t-opt.offset/1000-n.t
 if(diff< -windowSec()){
 combo=0;feedback={t,text:'EARLY',sub:'等外圈重合',side,color:'#ffa498'};update();return
 }
 idx++
 if(side!==n.side){missNote(n,t);feedback.sub='方向错误';return}
 let precise=Math.abs(diff)<[.095,.077,.062][level]
 combo++;best=Math.max(combo,best);if(precise)perfect++;else good++
 points+=(precise?1000:650)*(combo>=16?2:1)
 stage.hit(side,t,false,combo);if(combo%4===0&&side!==2)stage.fighters[0].kind=3
 if(opt.fx){let mix=ctx.createGain();mix.gain.value=opt.fx/100;mix.connect(out);impact(ctx,mix,side,precise);setTimeout(()=>mix.disconnect(),420)}
 feedback={t,text:precise?'PERFECT':'GOOD',sub:Math.abs(diff)<.005?'正中节拍':(diff<0?'早 ':'晚 ')+Math.abs(Math.round(diff*1000))+' ms',side,color:precise?'#fff5cf':'white'}
 let [x,y]=stage.screen(side===2?0:side?1.25:-1.25,side===2?.88:combo%4===0?1.13:1.41,0)
 hitBursts.push({x,y,t,precise,side})
 if(hitBursts.length>6)hitBursts.shift()
 for(let i=0;i<(opt.soft?8:38);i++){
 let a=Math.random()*6.28,v=(.22+Math.random())*innerHeight*.62;particles.push({x,y,vx:v*Math.cos(a),vy:v*Math.sin(a),t,life:.16+Math.random()*.32,precise})}
 update()
}
function line(x,y,x1,y1,col,width){g.strokeStyle=col;g.lineWidth=width;g.beginPath();g.moveTo(x,y);g.lineTo(x1,y1);g.stroke()}
function circle(x,y,r,col,width=0){g.beginPath();g.arc(x,y,r,0,Math.PI*2);if(width){g.strokeStyle=col;g.lineWidth=width;g.stroke()}else{g.fillStyle=col;g.fill()}}
function text(msg,x,y,size,col,font='Impact,Arial',italic=''){g.font=italic+' '+size+'px '+font;g.textAlign='center';g.textBaseline='middle';g.fillStyle=col;g.fillText(msg,x,y)}
function overlay(t,phase){
 let w=innerWidth,h=innerHeight,u=clamp(Math.min(w/1030,h/720),.71,1.62),cx=w/2
 g.clearRect(0,0,w,h)
 if(t<0){
 let count=Math.ceil(-t/lead)
 text(count,cx,h*.41,104*u,'#fff','Impact','italic')
 text('光圈重合时，按提示出招',cx,h*.41+76*u,17*u,'#fff','Microsoft YaHei','bold')
 }
 let n=notes[idx],dt=n?n.t-t+opt.offset/1000:99,advance=clamp(lead*2,.76,1.31)
 if(n&&dt<advance&&t>-.21){
 let side=n.side,enemy=stage.fighters[side+1],x,y
 if(side===2){x=cx;y=h*.34}else{[x,y]=stage.screen(enemy.root.position.x,1.99,-.14);y=Math.max(h*.229,y-16*u)}
 let q=clamp(dt/advance),r=u*(side===2?33:26),col=side===2?'#ffd172':'#ff4236'
 x=clamp(x,r*2,w-r*2)
 g.shadowBlur=16*u;g.shadowColor='#110102';circle(x,y,r,'#120e11e8');circle(x,y,r,'white',2*u)
 g.shadowColor=col;circle(x,y,r+q*35*u,col,4*u);g.shadowBlur=0
 if(dt<.078)circle(x,y,r-2,col)
 text(keys[side],x,y+1,side===2?19*u:31*u,'#fff')
 }
 let y=h-(h<541?68:Math.max(96,h*.165)),span=Math.min(w*.29,276*u),dist=span/3.6
 g.globalAlpha=.76
 line(cx-span,y,cx+span,y,'#fff6',u)
 for(let j=-3;j<=4;j++){let x=cx+(j-(phase-Math.floor(phase)))*dist;line(x,y-4*u,x,y+4*u,'#fff9',1.5*u)}
 g.globalAlpha=1
 for(let i=idx;i<Math.min(notes.length,idx+8);i++){
  let d=(notes[i].t-t+opt.offset/1000)/lead;if(d>3.6)break
  let x=cx+d*dist,s=notes[i].side
  circle(x,y,14*u,s===2?'#ffd477':'#f4f0ef')
  text(s===2?'避':keys[s],x,y+1,16*u,'#161216','Arial','bold')
 }
 const accentHi=stageRgb(stage?.curCol,1)
 circle(cx,y,19*u,accentHi,2.8*u)
 hitBursts=hitBursts.filter(b=>t-b.t<.36)
 g.save();g.globalCompositeOperation='lighter'
 for(let b of hitBursts){
  let age=t-b.t,q=clamp(age/.34),ease=1-(1-q)**3,col=b.precise?'#ffe484':accentHi
  g.globalAlpha=clamp(1-age/.35)*.85;g.shadowBlur=14*u;g.shadowColor=col
  circle(b.x,b.y,(18+ease*(b.precise?96:68))*u,col,(1-q)*(b.precise?5:3.5)*u+.8)
  if(!opt.soft&&age<.12){
   let p=1-age/.12,len=(b.precise?54:34)*p*u
   g.fillStyle='#ffffff';g.globalAlpha=p*.92
   g.beginPath();g.moveTo(b.x,b.y-len);g.lineTo(b.x+len*.15,b.y-len*.15);g.lineTo(b.x+len,b.y);g.lineTo(b.x+len*.15,b.y+len*.15);g.lineTo(b.x,b.y+len);g.lineTo(b.x-len*.15,b.y+len*.15);g.lineTo(b.x-len,b.y);g.lineTo(b.x-len*.15,b.y-len*.15);g.closePath();g.fill()
  }
 }
 g.restore()
 if(feedback){
 let age=t-feedback.t;if(age<.48&&age>=0){
 g.globalAlpha=clamp((.48-age)*5);let ypos=y-(58+45*age)*u
 g.shadowBlur=8;g.shadowColor='#17080f'
 text(feedback.text,cx,ypos,34*u,feedback.color,'Impact','italic');text(feedback.sub,cx,ypos+24*u,13*u,'white','Bahnschrift,Microsoft YaHei','bold')
 g.shadowBlur=0;g.globalAlpha=1
 }}
 particles=particles.filter(p=>t-p.t<p.life)
 g.save();g.globalCompositeOperation='lighter'
 for(let p of particles){let a=t-p.t,x=p.x+p.vx*a,y=p.y+p.vy*a+h*a*a*.63;g.globalAlpha=clamp(1-a/p.life);line(x,y,x-p.vx*.028,y-p.vy*.028,p.precise?'#ffe694':'#ffd4a5',2.3*u)}
 g.restore()
 g.globalAlpha=1
}
function tick(stamp){
 requestAnimationFrame(tick)
 if(state!=='game')return
 let t=now(),dt=clamp((stamp-last)*.001,.001,.25);last=stamp
 if(!versus)expire(t)
 for(let b of $$('#controls button.hot'))if(t>=b.until)b.classList.remove('hot')
 if(t>song.buf.duration+(versus?.69:.33)){finish();return}
 let phase=(t-song.phase)/lead
 while(bidx<beats.length-1&&beats[bidx+1].t<=t)bidx++
 if(t>=beats[0].t)phase=bidx+(t-beats[bidx].t)/((beats[bidx+1]?.t||beats[bidx].t+lead)-beats[bidx].t)
 let e=song.energy[Math.floor(t*20)]||.12
 analyser.getByteFrequencyData(spectrum)
 if(opt.soft){stage.dir.kick=0;stage.flash.intensity=0}
 if(versus){duel.step(Math.min(song.buf.duration,t),dt,phase,e);stage.fever=duel.combo>=8}
 stage.draw(t,dt,phase,e,notes,idx,spectrum,opt.soft);if(versus)duelOverlay(t,phase,dt);else overlay(t,phase)
 const prog=$('#progress')
 prog.style.width=clamp(t/song.buf.duration)*100+'%'
 if(stage?.curCol)prog.style.background=stageRgb(stage.curCol,1)
 $('#songHud small').textContent=clock(t)+' / '+clock(song.buf.duration)+'　 ·　'+Math.round(song.bpm)+' BPM'
}
function action(k){
 switch(k){
 case 'screen':(document.fullscreenElement?document.exitFullscreen():document.documentElement.requestFullscreen()).catch(()=>toast('当前浏览器不支持全屏'));break
 case 'mute':muted=!muted;apply();break
 case 'close':close();break
 case 'settings':settings();break
 case 'settempo':setTempo(false);break
 case 'autotempo':setTempo(true);break
 case 'help':help();break
 case 'pause':pause();break
 case 'resume':audio();playFrom(held);break
 case 'home':menu();break
 case 'restart':start(false);break
 case 'camera':opt.camera=(opt.camera+1)%modes.length;apply();if(modal==='settings')settings();else toast('镜头 · '+modes[opt.camera]);break
 }}
document.addEventListener('click',e=>{let b=e.target.closest('[data-act]');if(b)action(b.dataset.act);else if(e.target===dialog&&['settings','help'].includes(modal))close()})
document.addEventListener('input',e=>{let k=e.target.dataset.param;if(k){opt[k]=Number(e.target.value);e.target.nextElementSibling.textContent=opt[k]+(k==='offset'?' ms':'%');apply()}if(e.target.id==='zoom')opt.close=e.target.checked;if(e.target.id==='soft')opt.soft=e.target.checked})
$$('[data-key]').forEach(b=>b.addEventListener('pointerdown',e=>{e.preventDefault();press(+b.dataset.key)}))
$('#level').onclick=()=>{level=(level+1)%3;refresh()}
$('#start').onclick=()=>song&&!song.known?start(false):$('#file').click()
$('#other').onclick=()=>song&&!song.known?$('#file').click():start(true)
$('#file').onchange=e=>{file(e.target.files[0]);e.target.value=''}
document.addEventListener('dragover',e=>{e.preventDefault();if(state==='home'&&!modal)$('#drop').hidden=false})
document.addEventListener('dragleave',e=>{if(!e.relatedTarget)$('#drop').hidden=true})
document.addEventListener('drop',e=>{e.preventDefault();$('#drop').hidden=true;if(!modal)file(e.dataTransfer.files[0])})
document.addEventListener('keydown',e=>{
 if(e.target.id==='tempo'&&e.code==='Enter'){setTempo(false);return}
 if(e.repeat||e.ctrlKey||e.metaKey||e.altKey)return
 let k=e.code
 if(k==='KeyM')action('mute')
 if(k==='KeyF')action('screen')
 if(k==='KeyC'&&(state==='game'||modal==='settings'))action('camera')
 if(k==='Escape'){if(modal==='settings'||modal==='help'||modal==='tempo')close();else if(state==='game')pause();else if(modal==='pause')action('resume');else if(state==='done')menu()}
 if(k==='Enter'&&e.target.tagName!=='BUTTON'){if(modal==='pause')action('resume');else if(!modal&&state==='home')start(!song||song.known);else if(state==='done')start(false)}
 if(inDuel()){if(['KeyA','KeyD','KeyJ','KeyK','KeyL'].includes(k)){e.preventDefault();fightPress(k,true,now())}return}
 let side={KeyA:0,ArrowLeft:0,KeyD:1,ArrowRight:1,Space:2,ArrowDown:2}[k]
 if(side!==undefined&&state==='game'){e.preventDefault();press(side)}
})
document.addEventListener('visibilitychange',()=>{if(document.hidden)pause()})
function resize(){let q=versus?.73:Math.min(2,devicePixelRatio);fx.width=innerWidth*q;fx.height=innerHeight*q;g.setTransform(q,0,0,q,0,0);stage?.resize()}
window.addEventListener('resize',resize);resize()
$$('[data-act]').forEach(el=>el.innerHTML=icon(el.dataset.act)+(el.dataset.act==='help'?'操作指南':''))
apply();refresh();requestAnimationFrame(tick)

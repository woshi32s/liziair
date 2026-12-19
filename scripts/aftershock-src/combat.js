const clamp=(x,a=0,b=1)=>Math.max(a,Math.min(b,x)),smooth=x=>(x=clamp(x),x*x*(3-2*x)),mix=(a,b,t)=>a+(b-a)*t
const {sin,cos,PI,abs}=Math
const actor=(dir)=>({dir,x:-dir*.795,z:dir*.07,hp:100,trail:100,stun:-10,hurt:-10,down:false,fall:-20,guard:false,guardT:-20,parry:-10,bump:0,v:0,step:0,walk:0,swing:null,wind:0,knock:1,jolt:0})
export class Duel{
 constructor(stage,beats,lead,level,opt,sound,duration=Infinity){
  Object.assign(this,{stage,beats,lead,level,opt,sound})
  this.keys=new Set();this.heldGuard=new Set();this.t=-5
  this.points=this.hits=this.combo=this.perfect=this.best=this.hurts=this.blocks=this.wins=this.losses=this.throws=0
  this.duration=duration;this.serial=0;this.lastShot=-8;this.fx=[];this.bursts=[];this.beatFlash=null;this.round=0;this.turn=0;this.reset(0)
 }
 reset(t){
  this.p=actor(1);this.e=this.makeEnemy(.795,-.07);this.line=[this.makeEnemy(2.03,-.59),this.makeEnemy(3.28,-1.05)];this.fallen=null;this.round++;this.roundStart=t;this.ready=t+1.4;this.lastHit=-8;this.lastInput=-8;this.next=-8;this.lastTap=-8
  this.chain='';this.combo=0;this.hand=-1;this.queue=[];this.warning=this.result=this.shot=this.shock=this.message=this.beatFlash=null;this.halt=-10
  this.fx.length=0;this.bursts.length=0;this.dash=null;this.rushCount=0;this.volley=0;this.aiBlock=-9;this.guardStart=-9
 }
 makeEnemy(x,z){
  let id=this.serial++,kind=[0,1,2,3,1,0,3,2][id%8]
  let a=actor(-1)
  a.x=x;a.z=z;a.id=id;a.kind=kind;a.height=[1.216,1.372,.847,1.224][kind]
  a.hp=a.maxHP=[28,34,31,49][kind]+[-6,0,5][this.level]
  a.trail=a.hp;a.color=[0xa21b20,0x20344e,0x39373d,0xb0641d][kind]
  a.name=['裂吻','魇鳐','巢蛛','花喉'][kind]
  return a
 }
 gridAt(t,w,kick){
  const b=this.beats,l=this.lead
  let k=clamp(Math.floor(t/l),0,b.length-1)
  while(k>0&&b[k].t>t)k--
  while(k+1<b.length&&b[k+1].t<t)k++
  const time=i=>i<0?b[0].t+i*l:i>=b.length?b[b.length-1].t+(i-b.length+1)*l:b[i].t
  let target=kick?.146:.06+.071*w,best=Infinity,choice
  for(let i=k-2;i<=k+4;i++){
   let start=time(i),step=(time(i+1)-start)*.25
   for(let j=0;j<4;j++){
    let at=start+j*step,wait=at-t
    if(wait<.013||wait>.36)continue
    let penalty=j===0?0:j===2?.025+.029*w:.055+.061*w
    let cost=abs(wait-target)+penalty+(wait>.226?(wait-.226)*1.7:0)
    if(cost<best){best=cost;choice={at,part:j,index:i}}
   }
  }
  return choice
 }
 queueAdvance(t,dt){
  let [b,c]=this.line
  for(let [idx,a] of this.line.entries()){
   let front=idx?b:this.e
   let aim=front.x+1.39+.08*sin(3*t+idx)
   let step=clamp((a.x-aim)*5.6,-3.1,4.35)
   a.x-=dt*step
   a.x=Math.max(front.x+1.17,a.x)
   a.z=mix(a.z,-.81-idx*.59,1-Math.exp(-dt*5))
  }
  if(this.fallen){
   let a=this.fallen
   a.x+=a.v*dt;a.v*=Math.exp(-5.3*dt)
   a.z-=dt*1.42
   if(t-a.fall>1.21)this.fallen=null
  }
  if(this.e.down&&t-this.e.fall>.134){
   this.fallen=this.e;this.e=this.line.shift()
   this.line.push(this.makeEnemy(Math.max(this.line[0].x+1.66,this.p.x+4.33),-1.12))
   this.e.rush=true;this.ready=t+.32;this.aiBlock=-9;this.warning=null
  }
  if(this.e.rush){
   this.e.z=mix(this.e.z,-.07,1-Math.exp(-dt*12))
   let speed=clamp((this.gap-1.07)*9,0,5.2)
   this.e.x-=dt*speed
   if(this.gap<1.27){this.e.rush=false;this.e.z=-.07}
  }
 }
 preSound(t){
  let p=this.p,e=this.e,m=p.swing
  if(!m||m.done||m.cue||e.down||t>m.at||t<m.at-.065||this.result)return
  if(e.swing&&!e.swing.done&&e.swing.at<m.at)return
  let finalGap=e.x-(m.origin+m.step)
  if(finalGap>m.reach-.035||e.guard||e.stun<m.at&&this.aiBlock>m.at)return
  let sync=abs(this.nearest(m.input-this.opt.offset/1000))<Math.min(.125,this.lead*.24)
  let damage=Math.round((m.finisher?21:m.kick?12:4+9*m.w)*(sync?1.45:1))
  m.cue=this.sound('hit',{...m,sync,ko:e.hp<=damage,scheduled:true})
 }
 cancelCue(){let m=this.p.swing;if(m?.cue&&!m.done){m.cue();m.cue=null}}

 clear(){this.cancelCue();this.keys.clear();this.heldGuard.clear();this.queue.length=0}
 get gap(){return this.e.x-this.p.x}
 get axis(){return Number(this.keys.has('KeyD'))-Number(this.keys.has('KeyA'))}
 move(code,on,t){
  if(!on){this.keys.delete(code);return}
  if(this.keys.has(code))return
  this.keys.add(code)
  if(this.lastKey===code&&t-this.lastTap<.265&&!this.p.swing&&t>this.p.stun&&!this.heldGuard.size&&!this.result){
   this.dash={t,dir:code==='KeyA'?-1:1};this.lastTap=-8
  }else this.lastTap=t
  this.lastKey=code
 }
 guard(key,on,t){
  if(on){
   if(!this.heldGuard.size)this.guardStart=t
   this.heldGuard.add(key);this.queue.length=0
  }else this.heldGuard.delete(key)
 }
 nearest(t){
  let k=clamp(Math.floor(t/this.lead),0,this.beats.length-1),delta=Infinity
  for(let j=Math.max(0,k-3);j<Math.min(this.beats.length,k+4);j++)if(abs(this.beats[j].t-t)<abs(delta))delta=t-this.beats[j].t
  return delta
 }
 click(t,kind){
  if(t<0||this.result||t-this.lastInput<.058||this.heldGuard.size)return
  let req={kind,t,gap:t-this.lastInput}
  this.lastInput=t
  if(this.e.down||this.queue.length||t<Math.max(this.p.stun,this.next,this.halt)){if(this.queue.length<2)this.queue.push(req);else if(req.kind==="K")this.queue[1]=req;return}
  this.attack(req,t)
 }
 attack(req,t){
  this.dash=null
  const p=this.p,e=this.e,kick=req.kind==='K'
  let w=kick?.84:smooth((req.gap-.145)/.395),fast=w<.27,heavy=w>.78
  if(this.chain.length>3||req.gap>.76)this.chain=''
  this.chain=(this.chain+req.kind).slice(-4)
  let finisher=this.chain.endsWith('JJK')&&this.combo>=2&&t-this.lastHit<.78
  if(finisher){this.chain='';w=1}
  const grid=this.gridAt(t,w,kick);if(!grid||grid.at>this.duration)return;const wind=grid.at-t,recovery=clamp(this.lead*(kick?.51:.29+.11*w),.115,.295),hold=.021+.037*w
  const step=(kick?(finisher?.59:.36):.27+.24*w)+(e.rush?clamp(this.gap-1.36,.37,.92):0),reach=kick?1.42:1.213
  this.hand*=-1
  const m={t,at:grid.at,part:grid.part,beat:grid.index,end:grid.at+hold+recovery,hold,w,hand:this.hand,kick,fast,heavy,reach,finisher,step,done:false,input:req.t,origin:p.x}
  p.swing=m;p.guard=false;this.throws++
  this.next=m.at+hold+(kick?.064:.012+.016*w)
  if(this.gap<reach+step+.075&&!e.guard&&this.opt.close&&!this.opt.soft&&this.stage.dir.mode!==3&&((heavy&&t-this.lastShot>1.48)||finisher||e.hp<9&&t-this.lastShot>.85)){
   this.shot={t,at:m.at,end:m.at+(finisher?.49:.35),dir:this.hand,w};this.lastShot=t
  }
  this.sound('swing',m);this.preSound(t)
 }
 tell(t,title,sub,color='#fff'){this.message={t,title,sub,color}}
 spark(t,a,b,m,sync,ko,block,extra={}){
  let x=b.height?Math.min(a.x+1.05,b.x+.04):b.x+.052,y=b.height?Math.min(m.kick?1.14:1.52,b.height):1.41
  let force=block?(extra.perfectGuard?.68:.28):clamp(.36+.52*m.w+(ko?.42:0)+(sync?.20:0)+(m.finisher?.18:0),0,1.35)
  this.shock={t,x,y,z:.17,dir:a.dir,force,sync,ko,block,perfectGuard:!!extra.perfectGuard,kick:!!m.kick,finisher:!!m.finisher,broken:!!extra.broken,hand:m.hand||1}
  this.bursts.push(this.shock)
  if(this.bursts.length>8)this.bursts.shift()
  if(sync||ko||extra.perfectGuard||extra.broken){
   this.beatFlash={t,kind:ko?'ko':extra.perfectGuard?'parry':extra.broken?'break':'sync'}
  }
  let count=this.opt.soft?6:14+Math.floor(28*force)
  for(let i=0;i<count;i++){
   let angle=Math.random()*PI*2,v=.18+Math.random()*(.72+force*.32)
   this.fx.push({event:this.shock,dx:cos(angle)*v+.22*a.dir,dy:sin(angle)*v,life:.16+Math.random()*.32,width:.75+Math.random()*2.35})
  }
 }
 contact(t,a,b,m){
  m.done=true
  let hero=a===this.p
  if(this.gap>m.reach+.025){m.cue?.();
   if(hero){this.combo=0;this.chain='';this.tell(t,'打空','按 D 靠近对手','#ffab91');this.shot=null}
   else this.tell(t,'闪过','反击窗口','#efffff')
   return
  }
  let sync=hero&&abs(this.nearest(m.input-this.opt.offset/1000))<Math.min(.125,this.lead*.24)
  let perfectGuard=!hero&&b.guard&&t-this.guardStart<.22
  let blocked=b.guard&&!(hero&&m.kick)
  if(blocked){m.cue?.();
   b.bump=t;b.v=a.dir*.97;a.v=-a.dir*(perfectGuard?3.9:1.06)
   if(hero){
    this.combo=0;this.chain='';this.shot=null;this.tell(t,'被格挡','按 K 破防','#a8e9fd')
   }else{
    this.blocks++;this.points+=perfectGuard?420:100
    this.tell(t,perfectGuard?'精准弹反!':'格挡',perfectGuard?'完美反击窗口 · +420':'+100','#7ee8ff')
    if(perfectGuard){a.stun=t+.75;this.ready=t+1.06;a.hurt=t;a.jolt=.72;a.swing=null}
   }
   this.spark(t,a,b,m,false,false,true,{perfectGuard});this.halt=t+(perfectGuard?.064:.032);this.sound('block',{...m,perfectGuard});return
  }
  let broken=hero&&b.guard&&m.kick
  let damage=hero?Math.round((m.finisher?22:m.kick?13:5+9*m.w)*(sync?1.48:1)):[8,12,16][this.level]+(m.kick?3:0)+[0,-2,1,5][a.kind]
  b.hp=Math.max(0,b.hp-damage)
  let ko=b.hp<=0
  if(!hero)this.cancelCue();b.rush=false;b.z=hero?-.07:.07;b.hurt=t;b.jolt=.52+m.w*.54+(sync?.16:0);b.knock=m.hand;b.guard=false;b.swing=null;b.wind=0
  b.stun=t+.115+.148*m.w+(broken?.16:0);b.v=a.dir*(1.35+3.1*m.w+(ko?3.9:m.finisher?2.9:0))
  // Dead-as-Disco 顿帧手感：踩拍/破防/重击/KO 逐级加重瞬停
  this.halt=t+m.hold+(sync?.026:0)+(broken?.042:0)+(m.finisher?.038:0)+(ko?.072:0)
  if(hero){
   this.warning=null;this.ready=Math.max(this.ready,t+.19+.12*m.w)
   this.hits++;this.combo++;this.lastHit=t;this.best=Math.max(this.best,this.combo);if(sync)this.perfect++
   let score=Math.round(120+145*m.w)*(sync?2:1)+(ko?800:m.finisher?350:0)
   this.points+=score
   this.lastScore=score;this.tell(t,m.finisher?'连环踢!':broken?'破防!':m.kick?'侧踢':m.heavy?'重击':m.fast?'连打':'直拳',(sync?'PERFECT 踩拍 ×2 · ':'')+'+'+score,sync?'#ffe07a':'#ffffff')
   if(!ko&&this.combo%[6,4,3][this.level]===0){this.aiBlock=t+.83;b.stun=t+.091}
   if(ko&&this.opt.close&&!this.opt.soft&&this.stage.dir.mode!==3)this.shot={t:t-.076,at:t,end:t+.65,dir:-1,w:1}
  }else{
   this.hurts++;this.queue.length=0;this.chain='';this.combo=0;this.dash=null;this.shot=null;this.tell(t,'受击','右键或 L 防御','#ff5748')
  }
  this.spark(t,a,b,m,sync,ko,false,{broken});if(!m.cue)this.sound(hero?'hit':'hurt',{...m,sync,ko,broken})
  if(ko){
   this.warning=null;b.down=true;b.fall=t
   if(hero){
    this.wins++;this.p.hp=Math.min(100,this.p.hp+5);this.lastKO=t
    this.tell(t,(m.finisher?'连环踢 · ':'')+'击倒  × '+this.wins,(sync?'踩拍 ×2　':'')+'+'+this.lastScore,'#ffdf90')
    if(this.shot){this.shot.x=(this.p.x+b.x)/2;this.shot.end=t+.33}
   }else{
    this.losses++;this.result={t,hero:false};this.queue.length=0;this.message=null
   }
  }
 }
 ai(t,dt,energy){
  let e=this.e
  if(e.down||e.rush||t<e.stun||e.swing||this.result)return
  e.guard=t<this.aiBlock&&!this.warning
  if(!this.warning&&t>this.ready&&!e.guard&&this.gap<2.05){
   let lead=[.84,.55,.40][this.level]+[0,-.072,.087,.14][e.kind],at=this.beats.find(b=>b.t>=t+lead)?.t;if(!at)return
   this.warning={t,at,kick:++this.turn%3===0}
  }
  let warning=this.warning
  e.wind=warning?clamp((t-warning.t)/(warning.at-warning.t)):0
  let desired=e.guard?1.25:warning?1.33:1.358+.182*sin(2.5*t)
  let speed=clamp((this.gap-desired)*3.45,-1.2,[1.75,2.02,1.25,1.14][e.kind]+energy*.63+this.level*.15)
  e.x-=speed*dt
  if(warning&&t>=warning.at-.125){
   let m=e.swing={t:warning.at-.125,at:warning.at,end:warning.at+.38,hold:.048,hand:this.turn%2===0?1:-1,w:.7,kick:warning.kick,reach:warning.kick?1.43:1.24,step:.44,origin:e.x,done:false}
   e.wind=0;this.warning=null;this.ready=m.end+[.92,.51,.26][this.level]-.14*energy
   this.sound('swing',m)
  }
 }
 advance(t,dt,energy){
  if(this.result&&t-this.result.t>1.26){
    let x=this.p.x;this.p=actor(1);this.p.x=x;this.result=null;this.ready=t+.95;this.dash=null;this.next=t
   }
  if(t<this.halt)return
  this.queueAdvance(t,dt)
  let p=this.p,e=this.e
  if(!this.result){
   if(!e.down&&this.queue.length&&t>=Math.max(p.stun,this.next)){
    let req=this.queue.shift();if(t-req.t<.43&&!this.heldGuard.size)this.attack(req,t)
    else this.queue.length=0
   }
   p.guard=this.heldGuard.size>0&&t>=p.stun&&(!p.swing||t>=this.next)
   if(p.guard){p.swing=null;this.dash=null}
   let speed=p.guard?1.05:p.swing?1.56:3.42
   if(this.dash&&t-this.dash.t>.165)this.dash=null
   if(t>=p.stun&&(!p.swing||p.swing.done))p.x+=dt*(this.dash?this.dash.dir*6.7:this.axis*speed)
   this.ai(t,dt,energy)
  }
  for(let a of [p,e]){
   let m=a.swing
   if(m&&t>=m.end&&m.done)a.swing=m=null
   if(m&&!m.done&&!this.result){
    let q=smooth((t-m.t)/(m.at-m.t))
    a.x=m.origin+m.step*q*a.dir
   }
   a.x+=a.v*dt;a.v*=Math.exp(-8.4*dt)
  }
  this.confine()
  if(!this.result){
   for(let a of [p,e]){
    let m=a.swing
    if(m&&!m.done&&t>=m.at&&!e.down){this.contact(m.at,a,a===p?e:p,m);if(this.result||e.down)break}
   }
   if(this.combo&&t-this.lastHit>1.43){this.combo=0;this.chain=''}
  }
 }
 confine(){
  let p=this.p,e=this.e
  p.x=clamp(p.x,-2.86,1.61);if(e.down)return;e.x=clamp(e.x,-1.89,e.rush?5.36:2.77)
  if(this.gap<.96){
   if(p.swing&&!p.swing.done||this.axis>0)p.x=e.x-.96
   else e.x=p.x+.96
  }
 }
 step(t,dt,phase,energy){
  if(t>=0){
   let elapsed=clamp(t-Math.max(this.t,0),0,.34),n=Math.max(1,Math.ceil(elapsed/.009))
   for(let j=1;j<=n;j++)this.advance(t-(n-j)*elapsed/n,elapsed/n,energy)
  }
  this.t=t;if(t>=0)this.preSound(t)
 }
 pose(t,dt,phase){
  const freeze=t<this.halt
  for(let [i,a] of [this.p,this.e,...this.line,this.fallen].entries()){
   if(!a){this.stage.fighters[i].root.visible=false;continue}
   let f=this.stage.fighters[i],m=a.swing;f.root.visible=true;
   let speed=clamp((a.x-(a.prev??a.x))/(dt*2.45+.001),-1,1)
   if(!freeze){
    a.walk=mix(a.walk,speed,1-Math.exp(-dt*17));a.step+=dt*(5+10*abs(a.walk))
   }
   if(a.prev===undefined)a.prev=a.x
   let recoil=clamp((t-a.hurt)/.365)
   let q={back:i===2||i===3,time:t,kind:a.kind,targetH:this.e.height,dir:a.dir,x:a.x,z:a.z,wind:a.wind,guard:a.guard,block:t-a.bump<.156&&a.guard,gait:a.walk,step:a.step,hand:1,punch:0,kick:0,twist:0,recoil:a.jolt*(1-smooth(recoil))*(.68+.39*sin(PI*Math.pow(recoil,.59))),fall:a.down?smooth((t-a.fall-.097)/.54):0,knock:a.knock}
   if(m){
    let u=clamp((t-m.t)/(m.at-m.t)),v=clamp((t-m.at-m.hold)/(m.end-m.at-m.hold))
    let strike=smooth(u)*(1-smooth(v))
    q.hand=m.hand;q.twist=(.22+m.w*.46)*sin(PI*u);q.wind=sin(PI*u)*m.w
    if(m.kick)q.kick=strike;else q.punch=strike
    q.gait*=1-strike
   }
   a.prev=a.x
   if(!freeze||!a.pose||a.pose.lock!==this.halt){q.lock=this.halt;a.pose=q;a.phase=phase}
   else if(a.swing?.done){if(a.swing.kick)a.pose.kick=1;else a.pose.punch=1;a.pose.hand=a.swing.hand;a.pose.wind=0;a.pose.twist=0;a.pose.x=a.x}
   else if(t-a.hurt<.14){a.pose.recoil=a.jolt*.77;a.pose.knock=a.knock}
   f.duelPose(a.pose,a.phase)
   if(i===4){f.root.position.y-=smooth((t-a.fall-.78)/.4)*.63}
   if(i===2||i===3){f.root.rotation.y+=.05;f.root.position.y+=.012*sin(t*6+i)}
  }
 }
}

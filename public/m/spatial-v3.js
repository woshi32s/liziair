(()=>{
'use strict';
const $=id=>document.getElementById(id), layers=['sky','ridge','near'].map($);
let c,seed=802;
function rand(){seed=seed*16807%2147483647;return seed/2147483647;}
function layer(el){
  el.width=el.height=1440;c=el.getContext('2d');
  c.setTransform(1.2,0,0,1.2,120,120);
}
function path(color,pts,width=0){
  c.beginPath();for(let i=0;i<pts.length;i+=2)c.lineTo(pts[i],pts[i+1]);
  if(width){c.lineWidth=width;c.strokeStyle=color;c.stroke();}
  else{c.fillStyle=color;c.fill();}
}
function rect(color,x,y,w,h){c.fillStyle=color;c.fillRect(x,y,w,h);}
function disk(color,x,y,r){c.fillStyle=color;c.beginPath();c.arc(x,y,r,0,Math.PI*2);c.fill();}
function gradient(y,h,...colors){
  const g=c.createLinearGradient(0,y,0,h);
  colors.forEach((v,i)=>g.addColorStop(i/(colors.length-1),v));return g;
}
function glow(x,y,r,color){
  const g=c.createRadialGradient(x,y,0,x,y,r);g.addColorStop(0,color);g.addColorStop(1,'transparent');disk(g,x,y,r);
}
function pine(x,y,h,col,w=.23){
  path(col,[x-h*.012,y,x,y-h,x+h*.014,y]);
  for(let i=1;i<65;i++){
    const u=i/70, b=y-h+u*h, len=h*w*(.06+u)*(.48+rand()*.66)*(i%2?1:-1);
    const pts=[x,b-h*.048];
    for(let j=1;j<=7;j++)pts.push(x+len*j/7,b+h*(j/75-rand()*.05));
    pts.push(x+len*1.19,b+h*.088);
    for(let j=7;j>=0;j--)pts.push(x+len*j/7,b+h*(.12-rand()*.04));
    path(col,pts);
  }
}
function ridge(points,color,trees=0,noise=1){
  const poly=[-110,1110];
  for(let k=2;k<points.length;k+=2){
    const x0=points[k-2],y0=points[k-1],x1=points[k],y1=points[k+1];
    for(let x=x0;x<x1;x+=3){
      const y=y0+(y1-y0)*(x-x0)/(x1-x0)+noise*(Math.sin(x/8)+rand()*3);
      poly.push(x,y);
      if(trees && rand()<.48)pine(x,y+7,8+trees*rand(),color);
    }
  }
  path(color,poly.concat([1110,1110]));
}
layer(layers[0]);
rect(gradient(-80,635,'#18264a','#49416b','#ac586d','#fb8163','#ffcf87'),-100,-100,1200,1200);
for(let i=0;i<260;i++)disk('#ffeec9aa',rand()*1200-100,rand()*330-100,rand()**3*1.9+.28);
glow(429,430,540,'#ff8c4ca8');
disk(gradient(208,581,'#fffbc5','#ffdfa0','#ffa75b'),429,411,202);
for(let i=0;i<54;i++){
  const x=rand()*1300-210,y=rand()*320+160,w=rand()*250+35;
  path(i%3?'#ffcbc035':'#ea717539',[x,y,x+w*.51,y-2-rand()*6,x+w,y-1,x+w*.42,y+3]);
}
ridge([-110,405,88,468,175,421,206,443,255,436,367,520,490,468,546,497,788,347,885,410,999,340,1110,400],gradient(380,660,'#af5564','#ffb071'),0,2);
ridge([-110,394,120,520,206,501,314,573,430,550,573,604,754,477,800,499,959,428,1110,458],gradient(450,710,'#85405d','#ffae79'),0,1.6);
ridge([-110,500,170,609,268,593,460,661,636,589,719,612,1024,481,1110,559],gradient(520,800,'#623657','#fd9976'),15);
ridge([-110,550,73,639,315,695,466,723,777,650,805,660,1110,557],gradient(590,890,'#413155','#ce6c71'),31);
for(const [x,y,w] of [[195,286,20],[231,257,13],[282,268,10],[166,319,9],[310,221,7]]){
  path('#4b304a',[x-w,y-5,x-w*.45,y-4,x,y,x+w*.52,y-8,x+w,y-9,x+w*.5,y-6,x,y+4]);
}
layer(layers[1]);
const ink='#211e35', shade='#342139';
ridge([-110,853,148,812,288,766,362,750,440,692,517,680,558,667,699,665,744,703,850,735,997,836,1110,810],ink,0,2);
for(let i=0;i<120;i++){
  const x=rand()*1200-100;
  if(x<425||x>734)pine(x,730+Math.abs(x-585)*.34,80+rand()*163,ink);
}
for(const [x,y,h] of [[787,750,251],[848,784,186],[424,728,122],[339,775,185],[934,820,286]])pine(x,y,h,ink);
path('#492840',[333,776,455,698,539,682,670,671,622,696,533,696,479,740,505,706,432,736]);
path('#a14942',[429,711,520,678,588,668,556,683,511,687]);
for(let i=0;i<73;i++){let x=rand()*240+431;path('#623041',[x,697+rand()*22,x+rand()*26,681+rand()*12],1.6);}
for(const x of [542,665]){
  const dx=x===542?-19:19;
  path(ink,[x,445,x+dx,683],15);path('#c0583b',[x-6,445,x+dx-6,676],2);
}
for(let i=0;i<2;i++){
  const y=452+i*106;
  path(ink,[542-i*9,y,664+i*9,y,531-i*9,y+107,675+i*9,y+107,542-i*9,y],7);
}
for(let i=0;i<24;i++)rect(ink,632-i*7,461+i*9,19,4);
path(ink,[650,448,486,662,448,698],6);
path(ink,[641,425,478,636,448,656],3);
for(let i=0;i<9;i++)path(ink,[638-i*19,428+i*24,638-i*19,463+i*24],3);
rect(ink,478,436,254,17);
rect(shade,513,346,180,90);rect('#944038',511,348,122,76);
rect(gradient(355,409,'#ff9e39','#fff09b'),519,355,109,47);
rect('#ee7735',642,355,45,47);
for(let x=520;x<690;x+=22)rect(ink,x,350,5,56);
for(let x=484;x<734;x+=17)rect(ink,x,408,3,29);
rect(ink,478,406,254,5);rect(ink,512,343,182,10);
path(ink,[483,344,553,292,642,292,721,344]);
path('#973c35',[483,344,554,292,611,292,642,344]);
for(let i=0;i<8;i++)path('#e67542',[486+i*19,342,554+i*7,292],1.3);
rect(ink,480,341,244,7);
path(ink,[667,311,667,190],4);path(ink,[655,221,680,221],3);
path(ink,[667,242,703,335],1.5);
glow(667,190,19,'#ff493d');disk('#fff3ba',667,190,3);
glow(569,384,85,'#ff972a58');
layer(layers[2]);
const dark='#0b1324';
ridge([-110,884,90,843,297,917,392,954,526,907,692,889,850,819,1110,820],dark,58,3);
for(const [x,y,h,w] of [[-22,956,801,.25],[94,958,614,.23],[204,1012,380,.23],[265,1015,261,.27],[935,971,686,.23],[1026,1002,888,.25],[826,989,390,.22],[742,1025,259,.24]])pine(x,y,h,dark,w);
for(let i=0;i<48;i++)pine(rand()*1200-100,1100,90+rand()*205,dark);
const frame=document.querySelector('figure'),reduce=matchMedia('(prefers-reduced-motion: reduce)');
const hint=$('tip').textContent;
let x=0,y=0,a=0,b=0,run=false,start=0,raf=0,last=0,base=null,sensor=false,timeout=0;
const limit=v=>Math.max(-1,Math.min(1,v));
function paint(){
  const scale=Number($('gain').value)/100;
  [19,-9,-59].forEach((d,i)=>{
    const u=d*scale/12;
    layers[i].style.transform='translate3d('+x*u+'%,'+y*u*.57+'%,0)';
  });
  $('gain').nextElementSibling.textContent=$('gain').value+'%';
}
function tick(t){
  raf=0;if(document.hidden)return;
  if(run){
    const phase=(t-start)*Math.PI/4400;
    a=.96*Math.sin(phase);b=.38*Math.sin(phase*2);
    if(phase>=Math.PI*2){stop();a=b=0;}
  }
  const k=1-Math.exp(-Math.min(48,t-last)/92);last=t;
  x+=(a-x)*k;y+=(b-y)*k;
  const settle=Math.abs(a-x)+Math.abs(b-y)<.0004;
  if(settle){x=a;y=b;}
  paint();
  if(run||!settle)wake();
}
function wake(){if(!raf)raf=requestAnimationFrame(tick);}
function stop(){
  run=sensor=false;base=null;clearTimeout(timeout);
  window.removeEventListener('deviceorientation',orient);
  $('play').textContent='自动演示';$('play').setAttribute('aria-pressed','false');
  $('sensor').setAttribute('aria-pressed','false');$('tip').textContent=hint;
  a=x;b=y;
}
function move(u,v=0){
  a=limit(u);b=limit(v);
  if(reduce.matches){x=a;y=b;paint();}else wake();
}
function manual(u,v){stop();move(u,v);}
$('left').onclick=()=>manual(-1);$('right').onclick=()=>manual(1);
$('gain').oninput=paint;
$('play').onclick=()=>{
  const pause=run;stop();if(pause)return;
  start=performance.now();run=true;$('play').textContent='暂停';$('play').setAttribute('aria-pressed','true');wake();
};
let down=null;
frame.onpointerdown=e=>{stop();down=[e.clientX,e.clientY];frame.setPointerCapture(e.pointerId);};
frame.onpointermove=e=>{
  if(!down && (e.pointerType!=='mouse'||run||sensor))return;
  const r=frame.getBoundingClientRect();
  move(2*(e.clientX-r.left)/r.width-1,2*(e.clientY-r.top)/r.height-1);
};
frame.onpointerup=e=>{if(down && Math.hypot(e.clientX-down[0],e.clientY-down[1])<5)manual(0);down=null;};
frame.onpointercancel=()=>down=null;
frame.onkeydown=e=>{
  if(['ArrowLeft','ArrowRight','Home'].includes(e.key)){e.preventDefault();manual(e.key==='Home'?0:e.key==='ArrowLeft'?-1:1);}
};
function orient(e){
  if(!Number.isFinite(e.gamma)||!Number.isFinite(e.beta))return;
  if(!base){base=e;clearTimeout(timeout);$('tip').textContent='已校准。轻轻倾斜手机，点封面可退出。';}
  move((e.gamma-base.gamma)/20,(e.beta-base.beta)/25);
}
$('sensor').onclick=async()=>{
  const was=sensor;stop();if(was)return;
  sensor=true;
  try{
    const d=window.DeviceOrientationEvent;
    if(!d || (d.requestPermission && await d.requestPermission()!=='granted'))throw Error();
    if(!sensor)return;
    $('sensor').setAttribute('aria-pressed','true');
    $('tip').textContent='正在等待方向数据…';
    window.addEventListener('deviceorientation',orient);
    timeout=setTimeout(()=>{stop();$('tip').textContent='没有收到方向数据，可拖动封面或点自动演示。';},3200);
  }catch{stop();$('tip').textContent='当前环境无法读取方向，请拖动封面或点自动演示。';}
};
document.addEventListener('visibilitychange',()=>{if(document.hidden)stop();});
reduce.onchange=()=>manual(0);
paint();if(!reduce.matches)$('play').click();
})();

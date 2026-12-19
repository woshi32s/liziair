(()=>{
'use strict';
const $=id=>document.getElementById(id),items=window.COVERS;
if(!items?.length)return;
const tabs=[...$('views').children],sel=$('covers');
let layers=[],hint='',active=false;
items.forEach((it,i)=>sel.add(new Option(it.title,i)));
const frame=document.querySelector('figure'),reduce=matchMedia('(prefers-reduced-motion: reduce)');

let x=0,y=0,a=0,b=0,run=false,start=0,raf=0,last=0,base=null,sensor=false,timeout=0;
const limit=v=>Math.max(-1,Math.min(1,v));

function show(tab=0){
  stop();x=y=a=b=0;
  const item=items[sel.selectedIndex],count=item.layers.length;
  active=tab===0 && count>1;
  const srcs=active?item.layers:[[item.src,item.src,item.depth,item.mask,item.layers[0]][tab]];
  layers=srcs.map(src=>{const im=new Image();im.src=src;im.alt='';return im;});
  frame.replaceChildren(...layers);
  tabs.forEach((el,i)=>{el.setAttribute('aria-pressed',String(i===tab));el.disabled=!count && i>=3;});
  for(const id of ['play','left','right','sensor','gain'])$(id).disabled=!active;
  $('title').textContent=count?count+' 层视差':'保留静态';
  $('subtitle').textContent='单张图片　/　'+item.mode;
  hint=['拖动查看前后景。轻点回正，切换上方标签可检查处理结果。','输入只有一张平面图片。空间模式会略微裁切四周，给移动留出余量。','越亮表示模型判断越靠近镜头。',['蓝色为远景，橙色为主体。','蓝色为远景，橙色为中景，绿色为近景。'][count-2],'移走前面的图层后，模型推算出的背景。被挡住的细节可能与实景不同。'][tab];
  if(!count && !tab)hint='分界不够可靠，保留原图，避免把同一物体切开。仍可查看深度图。';
  $('tip').textContent=hint;
  paint();if(active && !reduce.matches)$('play').click();
}
sel.onchange=()=>show();
tabs.forEach((el,i)=>el.onclick=()=>show(i));
function paint(){
  const scale=Number($('gain').value)/100;
  if(active){
    const offsets=layers.length===3?[1.45,-.65,-3.6]:[1.18,-1.7];
    layers.forEach((im,i)=>{
      const u=offsets[i]*scale;
      im.style.transform='translate3d('+x*u+'%,'+y*u*.57+'%,0) scale('+(layers.length===3?1.107:1.056)+')';
    });
  }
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
  if(!active)return;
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
show();
})();

(async()=>{
  const $=id=>document.getElementById(id);
  const n=512, count=n*n;
  await Promise.all([$('photo').decode(),$('mask').decode()]);
  const context=id=>{
    const c=$(id);c.width=c.height=n;
    return c.getContext('2d',{willReadFrequently:true});
  };
  const bg=context('back'),fg=context('front');
  bg.drawImage($('photo'),0,0,n,n);
  fg.drawImage($('mask'),0,0,n,n);
  const original=bg.getImageData(0,0,n,n), data=original.data;
  const matte=fg.getImageData(0,0,n,n).data;
  // This sample's flag touches the sleeve. Constrain the left seam only.
  const seam=[[320,29],[347,25],[412,18],[440,23],[465,22],[512,29]];
  for(let j=1;j<seam.length;j++){
    const [a,l]=seam[j-1], [b,r]=seam[j];
    for(let y=a;y<b;y++)for(let x=0;x<65;x++)
      matte[4*(y*n+x)]=x<l+(y-a)*(r-l)/(b-a)?0:255;
  }
  // Flood from the outside to close isolated holes in the subject.
  const outside=new Uint8Array(count),queue=new Int32Array(count);
  let end=0;
  function visit(i){
    if(!outside[i] && matte[i*4]<128){outside[i]=1;queue[end++]=i;}
  }
  for(let i=0;i<n;i++){visit(i);visit(i*n);visit(i*n+n-1);visit(count-n+i);}
  for(let k=0;k<end;k++){
    const i=queue[k];
    if(i%n)visit(i-1);if(i%n<n-1)visit(i+1);
    if(i>=n)visit(i-n);if(i<count-n)visit(i+n);
  }
  // Distance from silhouette. Reject a safety strip of original background
  // before filling the exposed band, so hair and fabric don't echo.
  const distance=new Uint16Array(count);
  for(let i=0;i<count;i++)distance[i]=outside[i]?999:0;
  for(let i=0;i<count;i++)distance[i]=Math.min(distance[i],i%n?distance[i-1]+1:999,i>=n?distance[i-n]+1:999);
  for(let i=count-1;i>=0;i--)distance[i]=Math.min(distance[i],i%n<n-1?distance[i+1]+1:999,i<count-n?distance[i+n]+1:999);
  const plate=bg.getImageData(0,0,n,n), pixels=plate.data;
  // Propagate clean neighbours inward once, off the animation path.
  const rings=Array.from({length:11},()=>[]);
  for(let i=0;i<count;i++)if(distance[i]<=10)rings[distance[i]].push(i);
  const dirs=[-1,1,-n,n,-n-1,-n+1,n-1,n+1];
  for(let d=10;d>=0;d--){
    let band=rings[d];
    for(let step=0;band.length && step<56;step++){
      const pending=[],filled=[];
      for(const i of band){
        let r=0,g=0,b=0,w=0;
        for(const delta of dirs){
          const j=i+delta;
          if(!(distance[j]>d)||Math.abs(j%n-i%n)>1)continue;
          r+=pixels[4*j];g+=pixels[4*j+1];b+=pixels[4*j+2];w++;
        }
        if(!w){pending.push(i);continue;}
        pixels[i*4]=r/w;pixels[i*4+1]=g/w;pixels[i*4+2]=b/w;
        filled.push(i);
      }
      for(const i of filled)distance[i]=11;
      band=pending;
    }
  }
  // Smooth the propagation seams within the reconstructed strip only.
  const strip=rings.flat().filter(i=>distance[i]===11 && i>=n && i<count-n && i%n>0 && i%n<n-1);
  for(let pass=0;pass<30;pass++){
    for(const i of strip){
      for(let k=4*i;k<4*i+3;k++)
        pixels[k]=(pixels[k-4]+pixels[k+4]+pixels[k-n*4]+pixels[k+n*4])*.25;
    }
  }
  bg.putImageData(plate,0,0);
  bg.filter='blur(1.8px)';
  bg.drawImage($('back'),0,0);
  bg.filter='none';
  // Feather the inner rim; retain the original RGB everywhere inside.
  for(let i=0;i<count;i++){
    let neighbours=0;
    for(const offset of dirs)if(outside[i+offset])neighbours++;
    data[4*i+3]=outside[i]?0:Math.max(0,255-neighbours*55);
  }
  fg.putImageData(original,0,0);
  const frame=document.querySelector('figure'),reduce=matchMedia('(prefers-reduced-motion: reduce)');
  let x=0,y=0,tx=0,ty=0,raf=0,auto=false,start=0,base=null;
  const clamp=v=>Math.max(-1,Math.min(v,1));
  function paint(){
    const z=+$('zoom').value/100;
    $('back').style.transform='translate('+(-x*2.9)+'%,'+(-y*1.8)+'%) scale(1.068)';
    $('front').style.transformOrigin='44% 9%';
    $('front').style.transform='translate('+(x*1.9)+'%,'+(y*.85)+'%) scale('+z+')';
    document.querySelector('output').textContent=$('zoom').value+'%';
  }
  function tick(t){
    raf=0;
    if(document.hidden)return;
    if(auto){
      const a=(t-start)/1250;
      tx=Math.sin(a);ty=.42*Math.sin(2*a);
      if(a>=Math.PI*2){stop();tx=ty=0;}
    }
    x+=(tx-x)*.17;y+=(ty-y)*.17;
    paint();
    if(auto || Math.abs(tx-x)+Math.abs(ty-y)>.0005)wake();
  }
  function wake(){if(!raf)raf=requestAnimationFrame(tick);}
  function stop(){
    auto=false;$('play').setAttribute('aria-pressed','false');$('play').textContent='自动演示';
    window.removeEventListener('deviceorientation',orient);
  }
  function move(a,b=0){tx=clamp(a);ty=clamp(b);if(reduce.matches){x=tx;y=ty;paint();}else wake();}
  function manual(a,b){stop();move(a,b);}
  $('left').onclick=()=>manual(-1);
  $('right').onclick=()=>manual(1);
  $('zoom').oninput=paint;
  $('play').onclick=()=>{
    if(auto)return manual(x,y);
    stop();auto=true;start=performance.now();$('play').setAttribute('aria-pressed','true');$('play').textContent='暂停';
    wake();
  };
  let down=null;
  frame.onpointerdown=e=>{stop();down=[e.clientX,e.clientY];frame.setPointerCapture(e.pointerId);};
  frame.onpointermove=e=>{
    if(!down && (auto || e.pointerType!=='mouse'))return;
    const r=frame.getBoundingClientRect();
    manual(2*(e.clientX-r.left)/r.width-1,2*(e.clientY-r.top)/r.height-1);
  };
  frame.onpointerup=e=>{if(down && Math.hypot(e.clientX-down[0],e.clientY-down[1])<5)manual(0);down=null;};
  frame.onpointercancel=()=>down=null;
  function orient(e){
    if(!Number.isFinite(e.gamma)||!Number.isFinite(e.beta))return;
    if(!base){base=e;$('tip').textContent='已校准，左右轻轻倾斜手机。';}
    move((e.gamma-base.gamma)/21,(e.beta-base.beta)/25);
  }
  $('motion').onclick=async()=>{
    stop();base=null;
    try{
      const d=window.DeviceOrientationEvent;
      if(!d || (d.requestPermission && await d.requestPermission()!=='granted'))throw Error();
      $('tip').textContent='等待手机方向数据，也可以直接拖动。';
      window.addEventListener('deviceorientation',orient);
    }catch{$('tip').textContent='当前环境不支持倾斜，拖动封面或点自动演示。';}
  };
  document.addEventListener('visibilitychange',()=>{if(document.hidden)stop();});
  reduce.onchange=()=>manual(0);
  paint();
  if(!reduce.matches)$('play').click();
})().catch(()=>document.getElementById('tip').textContent='图片加载失败，请重新打开预览。');

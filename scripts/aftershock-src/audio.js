const TAU=2*Math.PI, sin=Math.sin, clamp=(x,a=0,b=1)=>Math.max(a,Math.min(x,b))
export function demo(ctx){
 const rate=32000,step=3840, n=512*step,b=ctx.createBuffer(2,n,rate),l=b.getChannelData(0),r=b.getChannelData(1)
 let s=16,rand=()=>((s=Math.imul(1664525,s)+1013904223>>>0)/4294967296)*2-1
 const hz=m=>440*2**((m-69)/12)
 function add(i,d,f,p=0){let a=i*step,N=Math.min(n-a,Math.round(rate*d)); for(let j=0;j<N;j++){let x=f(j/rate,j)*clamp((N-j)/90);l[a+j]+=x*(1-p);r[a+j]+=x*(1+p)}}
 for(let i=0;i<512;i++){
   let bar=i>>4,j=i%16,beat=i/4,drop=bar>=8&&bar<16||bar>=20&&bar<31,br=bar>=16&&bar<20,root=[29,25,20,27][bar%4]
   let kick=i%4===0&&!br&&bar<31&&!(bar%8===7&&j>=12)
   if(kick||bar===16&&j===0||bar===31&&j===0)add(i,.43,t=>.8*Math.tanh(2.9*sin(TAU*(49*t+2.5*(1-Math.exp(-t*46))))*Math.exp(-t*12))+.11*rand()*Math.exp(-t*180))
   if((j%8===4&&!br&&bar>1&&bar<31)||((bar===7||bar===19||bar===30)&&j>8)){
     let last=0;add(i,.26,t=>{let a=rand(),v=a-last*.66;last=a;return (.37*v+.24*sin(1130*t))*Math.exp(-t*17)+.2*v*Math.exp(-1300*(t-.021)**2)},-.1)
   }
   if(bar<31&&(!br||bar>17)&&(i%4===2||drop&&i%2||bar%8===7)){
      let lp=0;add(i,.125,t=>{let x=rand();lp+=.66*(x-lp);return (x-lp)*Math.exp(-t*(i%4===2?25:75))*(i%4===2?.38:.19)},i%2?.32:-.23)
   }
   if(!br&&bar<31&&(j%4===2||j%4===0||drop&&[3,7,13].includes(j))){
     let w=TAU*hz(root+(j%2?12:0)); add(i,j%2?.115:.23,t=>{let x=w*t;return .41*Math.tanh(1.8*sin(x+.28*sin(2*x))+.25*sin(3*x)+.1*sin(5*x))*Math.exp(-2.9*t)*clamp(t*300)*(j%4?1:clamp(t*5))})
   }
   if(j===0){
    for(let k=0;k<3;k++){let w=TAU*hz(root+[24,bar%4===0?27:28,31][k]);add(i,2.33,t=>.048*clamp(t*3)*clamp((2.33-t)*1.6)*(.52+.48*clamp((t%.48)*5))*(sin(t*w)+sin(t*w*1.005)+.45*sin(t*w*2.01)),k*.45-.45)}
   }
   if((drop&&[0,3,6,8,10,14].includes(j))||(!drop&&bar<31&&[2,6,12].includes(j))){
    let m=[65,68,72,75,77,72,68,63][(Math.floor(j/2)+[0,2,4,3][bar%4])%8]+(bar>=24&&j>=8?12:0), w=TAU*hz(m)
    for(let d=0;d<3;d++)add(i+d*3,.48,t=>.128*(drop?1:.65)*(.33**d)*clamp(t*170)*Math.exp(-t*(br?5:10))*(sin(w*t+1.8*Math.exp(-12*t)*sin(w*t*2))+sin(w*t*1.006)+.38*sin(w*t*3)),[0,-.56,.56][d])
   }
   if([6,18,28].includes(bar)&&j===0){let last=0;add(i,3.84,t=>{last+=.2*(rand()-last);return (last+.08*sin(450*t+173*t*t))*.34*(t/3.84)**2})}
 }
 for(let i=0;i<n;i++){let fade=clamp((n-i)/(1.6*rate))*.83;l[i]=Math.tanh(l[i])*fade;r[i]=Math.tanh(r[i])*fade}return b
}
export function wave(buf){
 const a=buf.getChannelData(0),w=[]
 for(let i=0;i<110;i++){let x=0,m=0;for(let j=Math.floor(i*a.length/110);j<(i+1)*a.length/110;j+=Math.max(1,Math.floor(a.length/110/800))){x+=a[j]*a[j];m++}w.push(Math.sqrt(x/m))}
 let mx=Math.max(...w,.001);return w.map(x=>x/mx)
}
export async function analyze(buf,known=false){
 const a=buf.getChannelData(0),b=buf.numberOfChannels>1?buf.getChannelData(1):a,rate=buf.sampleRate,N=Math.ceil(buf.duration*100),flux=new Float32Array(N),en=new Float32Array(N),alpha=1-Math.exp(-2*Math.PI*160/rate),beta=1-Math.exp(-2*Math.PI*2100/rate)
 let low=0,mid=0,p=0,q=0,r=0
 for(let i=0,j=0;i<N;i++){
  let x=0,y=0,z=0,end=Math.min(a.length,Math.round((i+1)*rate/100))
  for(;j<end;j++){let v=(a[j]+b[j])*.5;low+=alpha*(v-low);mid+=beta*(v-mid);x+=low*low;y+=(mid-low)**2;z+=(v-mid)**2}
  en[i]=Math.sqrt(x+y+z);x=Math.log1p(x*4);y=Math.log1p(y*5);z=Math.log1p(z*9)
  flux[i]=Math.max(0,x-p)*1.5+Math.max(0,y-q)+Math.max(0,z-r)*.7;p=x;q=y;r=z
  if(i%3000===2999)await new Promise(f=>setTimeout(f,0))
 }
 const peaks=new Float32Array(N)
 for(let i=0;i<N;i++){let mean=0;for(let j=-10;j<=10;j++)mean+=flux[i+j]||0;peaks[i]=Math.max(0,flux[i]-mean/18)+.45*(flux[i-1]||0)+.22*(flux[i+1]||0)}
 let corr=[];for(let k=25;k<=304;k++){let v=0;for(let i=k;i<N;i++)v+=peaks[i]*peaks[i-k];corr[k]=v/(N-k)}
 const ac=k=>{let i=Math.floor(k);return (corr[i]||0)*(1-k+i)+(corr[i+1]||0)*(k-i)}
 let best=-1,bpm=120,phase=0
 for(let i=76;i<=174;i+=.1){let k=6000/i,v=(ac(k)+ac(k*2)*.66+ac(k*3)*.39+ac(k*4)*.29+ac(k*.5)*.12)*Math.exp(-.14*((i-121)/39)**2);if(v>best){best=v;bpm=i}}
 if(known)bpm=125
 else{
   best=-1;let est=bpm
   for(let u=Math.round(est*20)-42;u<=Math.round(est*20)+42;u++){
    let k=120000/u, bins=new Float32Array(72)
    for(let i=0;i<N;i++)bins[Math.round((i%k)*72/k)%72]+=peaks[i]
    for(let j=0;j<72;j++){
     let v=bins[j]+.85*(bins[(j+71)%72]+bins[(j+1)%72])+.5*(bins[(j+70)%72]+bins[(j+2)%72])
     if(v>best){best=v;bpm=u/20;phase=(j>70?j-72:j)*k/7200}
    }
   }
 }
 let energy=[];for(let i=0;i<N;i+=5){let v=0;for(let j=0;j<5;j++)v+=en[i+j]||0;energy.push(v/5)}
 let m=energy.slice().sort((a,b)=>a-b)[Math.floor(energy.length*.92)]||.001
 return {buf,bpm,phase,peaks,energy:energy.map(x=>clamp(x/m,0,1.6)),wave:wave(buf),known}
}
export function chart(track,level){
 const {buf,bpm,phase,energy,known,peaks}=track,step=60/bpm,notes=[],beats=[]
 let last=-1,run=0,seed=37,dir=0,odd=0,even=0,offset=0
 for(let i=0;phase+i*step<buf.duration;i++){let ix=Math.round((phase+i*step)*100);for(let j=-3;j<=4;j++)if(i%2)odd+=peaks[ix+j]||0;else even+=peaks[ix+j]||0}
 let parity=known||even>=odd*.96?0:1
 for(let i=0;i*step+phase<buf.duration-.16;i++){
   let raw=i*step+phase,index=Math.round((raw+offset)*100),peak=0,delta=0
   if(!known){for(let j=-7;j<=7;j++){let x=(peaks[index+j]||0)*(1-.062*Math.abs(j));if(x>peak){delta=j;peak=x}}offset=clamp(offset+delta*.002,-.105,.105)}
   let t=raw+offset+delta*.004,avg=0,localPeak=0
   for(let j=-3;j<7;j++){let e=energy[Math.floor(20*t)+j]||0;avg+=e/10;if(j>=-1&&j<=2)localPeak=Math.max(localPeak,e)};avg=Math.max(avg,localPeak*.54)
   beats.push({t,e:avg})
   let intense=known?(i>=32&&i<64||i>=80&&i<124):avg>.68
   if(t<.68||avg<.032||known&&i>=124)continue
   if((i+parity)%2&&(level===0||level===1&&(!intense||i%4===3&&bpm>140)||level===2&&avg<.24))continue
   if(avg<.21&&i%4!==parity)continue
   seed=(Math.imul(1664525,seed)+1013904223)>>>0
   let side=seed>>>31
   if(side===last&&run>=2)side=1-side
   if((i-parity)% (level===2?8:16)===(level===2?6:14)&&notes.length>3)side=2
   run=side===last?run+1:1;last=side;notes.push({t,side,intense})
 }
 return {notes,beats}
}
export function impact(ctx,out,side,perfect){
 let n=ctx.currentTime,o=ctx.createOscillator(),g=ctx.createGain()
 o.type='sine';o.frequency.setValueAtTime(side===2?390:perfect?182:142,n);o.frequency.exponentialRampToValueAtTime(side===2?92:43,n+.103)
 g.gain.setValueAtTime(.001,n);g.gain.exponentialRampToValueAtTime(side===2?.1:.32,n+.006);g.gain.exponentialRampToValueAtTime(.001,n+.16)
 o.connect(g).connect(out);o.start();o.stop(n+.17)
 const noise=ctx.createBuffer(1,Math.floor(ctx.sampleRate*.15),ctx.sampleRate),d=noise.getChannelData(0);let x=0
 for(let i=0;i<d.length;i++){let t=i/d.length;x+=.46*(Math.random()*2-1-x);d[i]=x*(side===2?.16*Math.sin(Math.PI*t):.56*Math.exp(-10*t))}
 let src=ctx.createBufferSource();src.buffer=noise;src.connect(out);src.start()
}

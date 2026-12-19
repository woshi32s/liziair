import * as T from 'three'
import {mergeGeometries} from 'three/examples/jsm/utils/BufferGeometryUtils.js'
const V=(...a)=>new T.Vector3(...a),pi=Math.PI,clamp=(x,a=0,b=1)=>Math.min(b,Math.max(a,x)),{sin,cos}=Math
let seed=583,rand=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296)
function put(g,m,p,x=0,y=0,z=0){let o=new T.Mesh(g,m);p.add(o);o.position.set(x,y,z);return o}
function group(p,x=0,y=0,z=0){let o=new T.Group();p.add(o);o.position.set(x,y,z);return o}
const cube=new T.BoxGeometry(),ball=new T.SphereGeometry(1,18,12),std=(color,roughness=.52,metalness=.12)=>new T.MeshStandardMaterial({color,roughness,metalness}),lit=(r,g,b)=>new T.MeshBasicMaterial({color:new T.Color(r,g,b)})
function box(p,m,x,y,z,w,h,d){let o=put(cube,m,p,x,y,z);o.scale.set(w,h,d);return o}
function oval(p,m,x,y,z,w,h,d){let o=put(ball,m,p,x,y,z);o.scale.set(w,h,d);return o}
function batch(parent){
 let ms=new Map()
 for(let o of parent.children){o.updateMatrix();let m=o.material;if(!ms.has(m))ms.set(m,[]);ms.get(m).push(o.geometry.clone().applyMatrix4(o.matrix))}
 parent.clear();for(let [m,list] of ms)put(mergeGeometries(list),m,parent)
}
function textile(profile,fold=.07){
 let pts=[],idx=[],uv=[],segs=26
 for(let j=0;j<profile.length;j++){
 let [y,w,d=w]=profile[j]
 for(let k=0;k<=segs;k++){let a=2*pi*k/segs,q=1+fold*(.38*sin(4*a+3*j)+.54*sin(5*a-1.1*j)+.28*sin(7*a+2*j))
 pts.push(w*q*sin(a),y+fold*.057*(sin(3*a+j)+sin(a-j)),d*q*cos(a));uv.push(k/segs,j/profile.length)
 let i=j*(segs+1)+k;if(j&&k)idx.push(i-segs-2,i-segs-1,i,i-segs-2,i,i-1)
 }}
 let geo=new T.BufferGeometry();geo.setAttribute('position',new T.Float32BufferAttribute(pts,3));geo.setAttribute('uv',new T.Float32BufferAttribute(uv,2));geo.setIndex(idx);geo.computeVertexNormals();return geo
}
const dark=std(0x171820,.49),rubber=std(0x101017,.67),trim=std(0x44454d,.27,.54),ivory=std(0xf1ede2,.38,.17),red=std(0xc40c08,.3),visor=std(0x080811,.13,.55),shell=std(0x21212a,.21,.43),glow=lit(5,.025,.014),ice=lit(2.2,2.5,3.5)
const up=V(0,1,0)
function link(o,a,b){let v=b.clone().sub(a);o.position.copy(a);o.scale.y=v.length();o.quaternion.setFromUnitVectors(up,v.normalize())}
function bend(start,end,dir,length){
 const v=end.clone().sub(start),dist=v.length();v.normalize();dir.addScaledVector(v,-dir.dot(v)).normalize()
 return start.clone().lerp(end,.5).addScaledVector(dir,Math.sqrt(Math.max(.00025,length*length-dist*dist*.25)))
}
class Fighter{
 constructor(room,s){
  this.s=s;const hero=!s,j=hero?ivory:std(0x282732,.42),accent=hero?red:trim,root=this.root=group(room),body=this.body=group(root),head=this.head=group(body,0,.637,.045)
  this.hit=-2;this.side=1;this.kind=0
  this.jacket=j;const coat=group(body)
  put(textile([[-.08,.13,.11],[-.04,.176,.126],[.02,.188,.136],[.038,.21,.15],[.08,.225,.15],[.115,.213,.145],[.14,.227,.167],[.19,.207,.151],[.23,.203,.149],[.28,.214,.147],[.34,.229,.16],[.39,.238,.157],[.436,.245,.136],[.473,.206,.111],[.504,.108,.104],[.52,.052,.07]],.06),j,coat)
  for(let i=0;i<6;i++)oval(coat,rubber,0,.484+.009*i,0,.134,.021,.12)
  oval(coat,dark,0,-.04,0,.187,.115,.137)
  box(coat,trim,0,.233,.158,.012,.445,.01)
  for(let i=0;i<3;i++){let o=box(coat,hero?red:glow,0,.2+i*.067,-.158,.315,.037,.009);o.rotation.z=.31}
  for(let s of [-1,1])box(coat,accent,s*.155,.16,.105,.017,.131,.019).rotation.z=-s*.35
  batch(coat)
  oval(head,shell,0,.02,0,.146,.164,.172)
  oval(head,visor,0,.006,.057,.148,.114,.158)
  oval(head,shell,0,-.091,.062,.138,.068,.145)
  oval(head,glow,0,.008,.076,.15,.008,.145)
  oval(head,hero?ice:glow,0,-.036,-.15,.082,.006,.018)
  for(let s of [-1,1]){
   oval(head,trim,s*.143,-.024,.015,.012,.04,.041)
   oval(head,rubber,s*.154,-.024,.015,.008,.028,.028)
   box(head,dark,s*.041,-.096,.197,.055,.018,.01)
  }
  batch(head)
  this.limbs=[-1,1].map(d=>{
    let arm=group(root),fore=group(root),thigh=group(root),leg=group(root),foot=group(root),hand=group(root)
    put(textile([[-.23,.02],[-.125,.087],[0,.103],[.13,.105],[.19,.096],[.27,.1],[.41,.093],[.52,.097],[.58,.09],[.65,.094],[.72,.085],[.84,.091],[1,.083],[1.11,.055]]),j,arm)
    for(let i=0;i<2;i++)oval(arm,accent,0,.28+i*.115,0,.104,.046,.104)
    put(textile([[-.16,.044],[-.1,.076],[.06,.084],[.12,.079],[.19,.09],[.28,.085],[.41,.086],[.52,.076],[.6,.083],[.72,.068],[.82,.074],[.92,.052],[1,.046]]),j,fore)
    oval(fore,rubber,0,.91,0,.063,.153,.064)
    oval(hand,rubber,0,0,0,.069,.082,.076)
    for(let i=0;i<4;i++)oval(hand,hero?trim:dark,-.045+i*.03,.018,.033,.023,.063,.055)
    oval(hand,dark,-.055*d,-.01,.027,.039,.046,.044)
    put(textile([[-.14,.084],[0,.12],[.15,.128],[.34,.115],[.48,.113],[.56,.12],[.74,.1],[.82,.104],[.96,.083],[1.09,.073]],.093),dark,thigh)
    box(thigh,rubber,d*.092,.52,0,.065,.38,.167);box(thigh,trim,d*.125,.45,0,.009,.046,.16)
    put(textile([[-.13,.065],[0,.085],[.15,.09],[.21,.083],[.33,.092],[.45,.085],[.6,.075],[.73,.081],[.81,.066],[.9,.073],[1,.056]],.1),dark,leg)
    oval(leg,rubber,0,.018,.045,.078,.174,.056)
    oval(foot,rubber,0,.103,.033,.077,.091,.123);oval(foot,dark,0,.073,.104,.081,.062,.135)
    oval(foot,hero?ivory:trim,0,.034,.075,.086,.033,.173)
    for(let i=0;i<4;i++)box(foot,trim,0,.141-i*.006,.073+i*.021,.102,.008,.008)
    ;[arm,fore,hand,thigh,leg,foot].forEach(batch)
    return {d,arm,fore,thigh,leg,foot,hand}
  })
 }
 duelPose(q,phase){
  let {x,z,dir,hand,punch,kick,guard,block,wind,recoil,fall,step,gait,knock,twist}=q
  let bob=sin(phase*pi*2),stride=sin(step),walking=Math.abs(gait),lift=kick,atk=punch+kick
  let yaw=dir*(pi/2-.34*(1-atk)+.04*bob)+hand*twist
  this.root.rotation.order='YXZ';this.root.rotation.y=yaw;this.root.rotation.x=-fall*1.49
  this.root.position.set(x,fall*.094,z)
  let h=.906+.025*bob+.032*walking*Math.abs(stride)-.071*wind+.026*kick-(guard?.059:0)-.083*recoil
  this.body.position.set(.033*hand*punch,h,.157*punch+.035*kick-.105*recoil-.053*wind)
  this.body.rotation.set(.158+.168*punch-.39*kick-.58*recoil+.055*wind+.025*bob,-.26*hand*punch+twist*.45,.035*bob+.13*recoil*knock-.10*hand*kick)
  this.head.rotation.set(.103-recoil*.52+.11*wind,dir*.29*(1-atk),sin(phase*2)*.043)
  this.body.updateMatrix()
  for(let {d,arm,fore,thigh,leg,foot,hand:fistObj} of this.limbs){
   let lift=d===dir?kick:0,flank=d*dir
   let hip=V(.105*d,h-.033,0)
   let ankle=V(.184*d,.127+.116*walking*Math.max(0,cos(step)*flank),flank*(.244+.137*gait*dir*stride)-.023-.095*punch).lerp(V(d*.061,Math.min(1.165,q.targetH||1.172),.947),lift)
   let knee=bend(hip,ankle,V(.27*d,lift,1),.443)
   link(thigh,hip,knee);link(leg,knee,ankle);foot.position.set(ankle.x,ankle.y-.127+.105*lift,ankle.z);foot.rotation.set(.92*lift,d*.29,0)
   let shoulder=V(.214*d,.404,0).applyMatrix4(this.body.matrix)
   let amount=d===hand?punch:0
   let fist=V(.164*d,h+.49+.036*flank+.025*bob,.394+.073*flank-.104*wind)
   if(guard)fist.set(.097*d,h+.647,.39-(block?.066:0))
   fist.x+=recoil*.147*d;fist.z-=.112*recoil
   fist.lerp(V(.055*d,q.targetH||1.432,.997),amount)
   let elbow=bend(shoulder,fist,V(d*.47,-1,-.13),.343)
   link(arm,shoulder,elbow);link(fore,elbow,fist);fistObj.position.copy(fist);fistObj.quaternion.copy(fore.quaternion)
  }
 }

 act(time,side,kind=1){this.hit=time;this.side=side;this.kind=kind}
 update(t,phase,target=1,closing=0){
  const s=this.s,hero=!s,age=t-this.hit,p=clamp(age/.38),recoil=this.kind===-1?sin(pi*Math.pow(p,.58)):0,
  duck=this.kind===2?sin(pi*Math.pow(p,.64)):0,kick=this.kind===3?sin(pi*Math.pow(p,.62)):0,punch=this.kind===1?sin(pi*Math.pow(p,.42)):0,attack=Math.max(kick,punch),
  bob=sin(phase*2*pi),facing=hero?(attack>.001?this.side:target):-s
  const base=hero?pi+facing*(-.67):facing*1.32
  let yaw=base+facing*(hero?-.84:.17)*attack+sin(t*4)*.065
  if(hero){if(this.yaw===undefined)this.yaw=yaw;this.yaw+=(yaw-this.yaw)*(attack>.25?.88:.24);yaw=this.yaw}
  this.root.rotation.y=yaw
  this.root.position.set(hero?this.side*(.37*punch+.23*kick)-target*.19*duck:s*(2.45-1.27*closing+.39*recoil-.28*punch),0,hero?.17+.12*duck:-.14-.16*recoil)
  let h=.936+.025*bob-.26*duck-.04*punch-.071*closing+.026*kick
  this.body.position.set(duck*.12,h,.096*punch-.095*recoil)
  this.body.rotation.set(.16+.09*punch-.32*kick-.52*recoil+.49*duck+.025*bob,-.14-.37*punch,.035*bob+.11*recoil)
  this.head.rotation.set(.088-recoil*.5,hero?-facing*.42:.14,sin(t*3)*.045)
  this.body.updateMatrix()
  for(let {d,arm,fore,thigh,leg,foot,hand} of this.limbs){
   let lift=d===1?kick:0,sign=hero?-facing:facing;let hip=V(.105*d,h-.033,0),ankle=V(.235*d,.127,.25*d*sign-.013).lerp(V(.1,1.16,.86),lift),knee=bend(hip,ankle,V(.34*d,lift,.99),.436)
   link(thigh,hip,knee);link(leg,knee,ankle);foot.position.set(ankle.x,ankle.y-.127+.105*lift,ankle.z);foot.rotation.set(.87*lift,d*.32,0)
   let shoulder=V(.218*d,.403,0).applyMatrix4(this.body.matrix)
   let amount=d===facing?punch:0
   let fist=V(.157*d,h+.475+.037*d+.037*bob,.388-.075*d+closing*.06).lerp(V(.06*d,h+.49,.91),amount)
   fist.z-=.125*recoil;fist.x+=recoil*.22*d
   let elbow=bend(shoulder,fist,V(d*.56,-1,-.172),.32)
   link(arm,shoulder,elbow);link(fore,elbow,fist);hand.position.copy(fist);hand.quaternion.copy(fore.quaternion)
  }
 }
}
// Skin is swept along a curve with a parallel-transport frame and variable radius.
const soot=0x222126,skin=0x685857,pelt=0x403d40,chalk=0xaaa18e,horn=0x8b7965,fold=0x3e242b,maw=0x230d16,teeth=0xe1cda0,blush=0x96645a,slate=0x444652
const dermis=new T.MeshStandardMaterial({vertexColors:true,roughness:.355,metalness:0,side:T.DoubleSide})
function pores(){
 let n=256,d=new Uint8Array(n*n*4),randGrid=new Float32Array(n*n)
 for(let i=0;i<n*n;i++)randGrid[i]=rand()
 function noise(x,y,k){
  let a=Math.floor(x),b=Math.floor(y),u=x-a,v=y-b
  const val=(i,j)=>randGrid[(j%k)*n+i%k]
  return (val(a,b)*(1-u)+val(a+1,b)*u)*(1-v)+(val(a,b+1)*(1-u)+val(a+1,b+1)*u)*v
 }
 for(let y=0;y<n;y++)for(let x=0;x<n;x++){
  let v=0;for(let k=4;k<=128;k*=2)v+=(noise(x*k/n,y*k/n,k)-.5)/k**.26
  let i=4*(y*n+x),t=clamp(.64+.49*v+.11*rand()+.124*sin(.61*y+v*6),.19,1)
  d[i]=255*t;d[i+1]=246*t;d[i+2]=239*t;d[i+3]=255
 }
 const tx=new T.DataTexture(d,n,n,T.RGBAFormat);tx.wrapS=tx.wrapT=T.RepeatWrapping;tx.magFilter=T.LinearFilter;tx.minFilter=T.LinearMipmapLinearFilter;tx.generateMipmaps=true;tx.needsUpdate=true;return tx
}
dermis.map=dermis.bumpMap=pores();dermis.bumpScale=.006
function addHide(p,g,c){
 let col=new T.Color(c),a=new Float32Array(g.attributes.position.count*3)
 for(let i=0;i<a.length;i+=3)col.toArray(a,i)
 g.setAttribute('color',new T.BufferAttribute(a,3))
 if(!p.hide)p.hide=[];p.hide.push(g)
}
function bindHide(p){
 if(p.hide?.length){let geo=mergeGeometries(p.hide);put(geo,dermis,p);delete p.hide}
 return p
}
function sac(p,c,x,y,z,sx,sy,sz,angle=0){
 let g=new T.SphereGeometry(1,16,12)
 const pos=g.attributes.position
 for(let i=0;i<pos.count;i++){let x=pos.getX(i),y=pos.getY(i),z=pos.getZ(i),v=1+.043*sin(x*6+y*5+z*3)+.012*sin(23*z-14*x+8*y)
 pos.setXYZ(i,x*v,y*v,z*v)}
 g.computeVertexNormals();g.scale(sx,sy,sz);g.rotateZ(angle);g.translate(x,y,z);addHide(p,g,c)
}
function flesh(p,c,nodes,radial=9,flat=1,crimp=.035){
 const points=nodes.map(([x,y,z])=>V(x,y,z)),curve=new T.CatmullRomCurve3(points,false,'catmullrom',.56)
 let N=(points.length-1)*(radial<7?2:radial>=16?6:4),idx=[],uv=[],positions=[],last
 for(let j=0;j<=N;j++){
  let u=j/N,center=curve.getPoint(u),tangent=curve.getTangent(u),index=Math.min(nodes.length-2,Math.floor(u*(nodes.length-1))),f=u*(nodes.length-1)-index
  const r=k=>nodes[clamp(index+k,0,nodes.length-1)][3]
  let a=r(0),b=r(1),radius=Math.max(.00019,a+(b-a)*f+f*(1-f)*((1-f)*(.5*(b-r(-1))-(b-a))-f*(.5*(r(2)-a)-(b-a))))
  let side=last||V(0,0,1);if(Math.abs(side.dot(tangent))>.98)side=V(1,0,0)
  side.addScaledVector(tangent,-side.dot(tangent)).normalize();last=side
  let perp=V().crossVectors(tangent,side).normalize()
  for(let i=0;i<=radial;i++){
   let v=i/radial,th=2*pi*v
   let mod=radius*(1+crimp*(.86*sin(th*3+u*7)+.47*sin(th*6-u*9)+.59*sin(53*u+2*cos(th))))
   let pt=center.clone().addScaledVector(side,mod*cos(th)*flat).addScaledVector(perp,mod*sin(th))
   positions.push(pt.x,pt.y,pt.z);uv.push(v,u)
   if(i&&j){let k=j*(radial+1)+i;idx.push(k-radial-2,k-radial-1,k,k-radial-2,k,k-1)}
  }
 }
 let g=new T.BufferGeometry();g.setAttribute('position',new T.Float32BufferAttribute(positions,3));g.setAttribute('uv',new T.Float32BufferAttribute(uv,2));g.setIndex(idx);g.computeVertexNormals();addHide(p,g,c)
}
function thorn(p,c,a,b,w,bow=.03){
 let m=a.map((v,i)=>(v+b[i])*.5);m[1]+=bow
 flesh(p,c,[[...a,w],[...m,.59*w],[...b,.0002]],6)
}
function tendrils(p,c,start,count,span,down){
 let set=group(p,...start)
 for(let j=0;j<count;j++){
  let sg=j%2===0?1:-1,l=(.42+rand()*.73)*span,z=sg*(.018+rand()*.112),dy=rand()*.126
  let a=[]
  for(let i=0;i<=6;i++){let t=i/6;a.push([t*l,.07*sin(t*8+j)+.21*sin(t*3.8)-down*t*t+dy,z+sg*.103*sin(4*t+j),(.009+.008*rand())*(1-t)+.0003])}
  flesh(set,c,a,5)
 }
 return bindHide(set)
}
function leg(root,c,side,back,size=1,hand=false){
 let upper=group(root),lower=group(root),foot=group(root)
 function shaft(node,r,sign){
  flesh(node,c,[[0,-.064,0,.01],[0,.02,0,.81*r],[sign*.043,.23,0,r],[sign*.034,.434,0,r*.85],[.019,.75,0,r*.435],[0,.95,0,r*.51],[0,1.04,0,r*.22]],12,.91,.048)
  for(let i=0;i<4;i++){let z=side*r*(.41+i*.123)
   flesh(node,i===1?horn:skin,[[0,.06,.48*z,.004],[sign*(.024+i*.018),.32,z,.018*size],[.021,.57,.69*z,.012*size],[.003,.99,.31*z,.002]],6)}
  sac(node,c,0,.977,0,r*.75,.158,r*.69);bindHide(node)
 }
 shaft(upper,.116*size,back?-1:1);shaft(lower,.084*size,back?1:-1)
 sac(foot,c,-.034,.091,0,.119*size,.072*size,.089*size,.31)
 for(let j=-1;j<=1;j++){
  let z=j*.069*size,l=(hand?.297:.181)*size*(j?1:1.13)
  flesh(foot,c,[[.013,.117,0,.035*size],[-.082,.077,z*.82,.039*size],[-l*.72,.079,z,.028*size],[-l,.038,z*1.24,.015]],7)
  thorn(foot,horn,[-l,.043,z*1.24],[-l-.071,.008,z*1.3],.019,.008)
 }
 bindHide(foot)
 return (from,to,bendSign,bendAmount,angle=0)=>{
  let knee=from.clone().lerp(to,.47);knee.x+=bendSign*bendAmount;knee.z+=side*.085
  link(upper,from,knee);link(lower,knee,to);foot.position.copy(to);foot.position.y-=.118;foot.rotation.z=angle
 }
}
function fangs(node,x,y,z,n,l,invert=false){
 for(let i=0;i<n;i++){
  let f=i/(n-1),u=(invert?1:-1)*l*(.53+.61*rand()),xx=x+.222*f,zz=z*(.52+.48*sin(f*2.36))
  thorn(node,teeth,[xx,y+f*.017,zz],[xx+.016,y+u+f*.024,zz*.89],.012+rand()*.006,u*.1)
 }
}
function crawler(root){
 let body=group(root),skull=group(body,-.158,.054,0),jaw=group(skull,.012,-.055,0)
 flesh(body,pelt,[[-.199,.047,0,.045],[-.08,.062,0,.154],[.077,.072,0,.191],[.277,.064,0,.271],[.467,.012,0,.217],[.648,-.133,0,.142],[.835,-.214,0,.178],[.958,-.281,0,.086],[1,-.31,0,.002]],23,.843,.037)
 for(let s of [-1,1]){
  sac(body,skin,.213,.036,s*.168,.17,.169,.112,-.42)
  sac(body,skin,.819,-.217,s*.135,.134,.15,.104,.5)
  for(let j=0;j<8;j++){
   let x=.06+j*.068,y=.187+.074*sin(j*.74)-.018*j
   flesh(body,j%2?skin:horn,[[x-.032,y,.052*s,.008],[x-.075,y-.041,.148*s,.029],[x-.004,y-.148,s*(.162+.053*sin(j*.48)),.022],[x+.118,y-.267,.135*s,.008]],7)
  }
  for(let j=0;j<4;j++)flesh(body,skin,[[-.121,.031+j*.021,.07*s,.013],[.092,.13+j*.026,s*.116,.023],[.356,.217+j*.018,.106*s,.014],[.621,-.013,s*.112,.001]],7)
 }
 for(let j=0;j<13;j++){let x=.016+.07*j,y=.14+.181*sin(.42+.324*j)-.014*j
  sac(body,horn,x,y,0,.046,.061,.049,.1*j)
  thorn(body,skin,[x,y-.023,.01],[x+.081,y+.09+.12*rand(),.034*sin(j)],.037,.022)}
 bindHide(body)
 const mane=tendrils(body,skin,[.196,.211,0],19,1.11,.45)
 const tail=group(body,.882,-.233,0)
 flesh(tail,pelt,[[0,0,0,.096],[.17,-.153,.039,.074],[.436,-.179,.126,.042],[.59,-.011,.154,.021],[.61,.181,.15,.003]],11)
 bindHide(tail)
 // Small eyeless skull, irregular folds and a hinged jaw.
 flesh(skull,0x888078,[[-.283,-.071,0,.006],[-.24,-.042,0,.068],[-.145,.005,0,.12],[-.032,.058,0,.166],[.096,.096,0,.132],[.163,.068,0,.029]],21,1.08,.056)
 sac(skull,maw,-.128,-.066,0,.146,.058,.117,.11)
 flesh(jaw,skin,[[-.275,-.034,0,.012],[-.222,-.058,0,.042],[-.112,-.052,0,.067],[.005,-.025,0,.079],[.1,.014,0,.015]],11,1.6)
 for(let s of [-1,1]){
  fangs(skull,-.245,-.076,s*.113,11,.095);fangs(jaw,-.243,-.033,s*.088,10,.067,true)
  for(let j=0;j<6;j++)flesh(skull,j%3===1?chalk:skin,[[-.232+j*.029,-.046+j*.019,s*(.066+j*.016),.009],[-.153+j*.03,.018+j*.019,s*(.123+j*.005),.017],[.022+j*.023,.139,s*.119,.016],[.128+j*.025,.141-.013*j,s*.095,.001]],7)
  flesh(skull,fold,[[-.105,-.048,s*.11,.012],[-.024,-.046,s*.121,.041],[.093,.026,s*.108,.032],[.272,.062,s*.142,.001]],8)
  for(let j=0;j<3;j++)thorn(jaw,skin,[-.126+.055*j,-.077,s*.055],[-.09+.056*j,-.218+rand()*.046,s*.046],.011,-.028)
 }
 bindHide(skull);bindHide(jaw)
 const legs=[]
 for(let side of [-1,1])for(let rear of [false,true])legs.push({side,rear,pose:leg(root,pelt,side,rear,rear?.93:1.14,!rear)})
 return (q,t,b)=>{
  let {atk,wind,recoil:r,guard,gait,step}=q
  let y=1.16+.028*b-.169*wind+.088*atk-.136*guard+.019*sin(t*4.7)
  body.position.set(-.218*atk+.074*r,y,0);body.rotation.z=.135*wind-.212*r+.041*b
  body.scale.y=1+.047*sin(5*t)
  skull.rotation.z=.049+.17*sin(t*2.8)-.32*atk-.32*r
  jaw.rotation.z=.41+.14*cos(t*5)+.41*wind+.56*atk
  mane.rotation.z=.144*sin(t*3.7)+.281*atk;tail.rotation.y=.48*sin(t*3.5)
  for(let {side,rear,pose} of legs){
   let ph=step+((side>0)!==rear?pi:0),walking=Math.abs(gait),stride=sin(ph)*walking*.239
   let reach=rear?0:atk*(side>0?1:.56)
   let from=V((rear?.819:.21)-.177*atk+.068*r,y-(rear?.235:.028),side*.169)
   let to=V((rear?.965:-.174)+side*.143-stride-reach*.337,.114+Math.max(0,cos(ph))*.231*walking+.922*reach,side*(rear?.226:.295))
   pose(from,to,rear?-1:1,rear?.235:.278-.136*reach,-.819*reach)
  }
 }
}

// A ribbed, billowing membrane spanned by curved veins.
function veilFin(p,s){
 let f=group(p,.11,.091,.119*s)
 function at(u,v){
  let r=.041+v*(.92+.16*sin(3.1*u)-.072*cos(u*pi*10))
  return V(-.07+.433*u+r*(u*.89-.06),.242*sin(v*pi)-.382*u*v+.053*sin(u*pi*10)*v,s*r*(1-.37*u))
 }
 let pos=[],index=[],uv=[],n=35
 for(let i=0;i<=n;i++)for(let j=0;j<=10;j++){
  let u=i/n,v=j/10,pt=at(u,v);pos.push(pt.x,pt.y,pt.z);uv.push(u,v)
  if(i&&j){let x=i*11+j;index.push(x-12,x-1,x,x-12,x,x-11)}
 }
 let geo=new T.BufferGeometry();geo.setAttribute('position',new T.Float32BufferAttribute(pos,3));geo.setAttribute('uv',new T.Float32BufferAttribute(uv,2));geo.setIndex(index);geo.computeVertexNormals();addHide(f,geo,0x643c44) 
 for(let i=0;i<=10;i++){
  let points=[]
  for(let j=0;j<=7;j++)points.push([...at(i/10,j/7).toArray(),(i%2?.017:.058)*(1-j/7)+.001])
  flesh(f,i%2?blush:pelt,points,6)
 }
 return bindHide(f)
}
function floater(root){
 const torso=group(root),fins=[-1,1].map(s=>veilFin(torso,s)),filaments=[]
 flesh(torso,slate,[[-.212,.031,0,.123],[-.128,.063,0,.197],[.03,.094,0,.25],[.214,.052,0,.224],[.448,-.027,0,.12],[.688,-.183,0,.041],[.849,-.183,0,.001]],20,.73,.075)
 for(let i=0;i<12;i++){
  let a=i*pi/6,cy=cos(a),cz=sin(a)
  flesh(torso,i%2?horn:skin,[[.2,.093+.176*cy,.128*cz,.008],[.029,.074+.235*cy,.176*cz,.035],[-.159,.059+.193*cy,.14*cz,.041],[-.243,.046+.136*cy,.118*cz,.019],[-.203,.038+.086*cy,.074*cz,.004]],7)
  thorn(torso,teeth,[-.235,.045+.124*cy,.105*cz],[-.282,.039+.049*cy,.039*cz],.02)
 }
 sac(torso,maw,-.201,.041,0,.029,.123,.103)
 bindHide(torso)
 for(let j=0;j<10;j++){
  let a=group(torso,.026+.044*j,-.044,Math.sin(j*4)*.102)
  let long=j%3===0?.91:.46+.23*rand()
  flesh(a,j%3?skin:fold,[[0,.028,0,.052],[.026,-.158,.039,.034],[.152,-long*.45,.06,.016],[.017,-long*.75,-.061,.013],[.104,-long,0,.002]],7)
  filaments.push(bindHide(a))
 }
 return (q,t,b)=>{
  torso.position.set(-.119-.208*q.atk+.046*q.recoil,1.31+.059*b+.066*sin(3.36*t)-.238*q.atk+.176*q.wind+(q.back?.29:0),0)
  torso.rotation.z=.319*q.atk-.31*q.recoil+.127*sin(t*2.14);torso.scale.y=1+.115*sin(4*t)
  fins.forEach((f,i)=>{let s=i?1:-1;f.rotation.x=-s*(.36+.82*sin(t*5.84+.26*i)-.44*q.atk);f.rotation.y=s*(.467+.369*q.guard)})
  filaments.forEach((a,i)=>{a.rotation.z=.432*sin(t*4.61+.81*i)-q.atk*.94+.37;a.rotation.x=.321*cos(i*5+t*2)})
 }
}
function brood(root){
 let core=group(root),legs=[],feelers=[]
 flesh(core,0x928978,[[-.24,-.07,0,.023],[-.122,0,0,.153],[.031,.107,0,.224],[.18,.086,0,.24],[.413,.046,0,.149],[.672,.181,0,.265],[.837,.174,0,.266],[1.03,.152,0,.011]],20,1.1,.073)
 for(let s of [-1,1]){
  for(let i=0;i<12;i++){
   let x=rand()*.33+.552,y=.08+rand()*.241,r=.043+rand()*.055
   sac(core,i%3===0?blush:chalk,x,y,s*.22,r*1.16,r,r*.85)
   flesh(core,skin,[[x-.04,y+.084,s*.21,.012],[x,y+.039,s*(.21+r),.008],[x+.021,y-.116,s*.226,.001]],6)
  }
  for(let i=0;i<5;i++){
   let x=-.139+.057*i,y=.141+.059*sin(i*.86),z=s*(.147+.016*i)
   sac(core,fold,x,y,z,.055,.052,.039);sac(core,0x14110e,x-.013,y+.009,z+s*.024,.047,.046,.043)
   sac(core,0xf4ce8c,x-.04,y+.027,z+s*.053,.013,.017,.01)
  }
  for(let j=0;j<2;j++){
   let hinge=group(core,-.08,-.013,s*(.085+.076*j))
   flesh(hinge,horn,[[0,0,0,.069],[-.14,.058,.032*s,.067],[-.238,.016,.056*s,.052],[-.32,-.093,.008*s,.033],[-.29,-.22,-.033*s,.001]],10)
   feelers.push({hinge,s,j});bindHide(hinge)
  }
  for(let i=0;i<4;i++){
   let thigh=group(root),shin=group(root)
   flesh(thigh,skin,[[0,-.05,0,.052],[.017,.116,0,.081],[-.033,.54,0,.034],[-.027,.878,0,.044],[0,1.056,0,.022]],9)
   flesh(thigh,chalk,[[0,.088,.029*s,.03],[-.049,.61,.031*s,.012],[0,1,.007*s,.009]],7)
   flesh(shin,0x766459,[[0,-.03,0,.042],[-.009,.093,0,.047],[.027,.34,0,.026],[.019,.627,0,.019],[-.016,.893,0,.019],[.005,1.007,0,.001]],9)
   for(let j=0;j<3;j++)thorn(shin,pelt,[.018,.12+.14*j,0],[.091,.23+.148*j,.023],.015)
   bindHide(thigh);bindHide(shin);legs.push({i,s,thigh,shin})
  }
 }
 sac(core,maw,-.207,-.001,0,.062,.083,.093);bindHide(core)
 let tend=tendrils(core,skin,[.612,.327,0],8,.57,.311)
 return (q,t,b)=>{
  let y=.712+.035*b-.193*q.wind+.243*q.atk
  core.position.set(-.21*q.atk+.118*q.recoil,y,0);core.rotation.z=-.133*q.atk-.242*q.recoil+.052*sin(5*t);core.scale.y=1+.096*sin(5*t);tend.rotation.z=.2*b
  for(let {i,s,thigh,shin} of legs){
   let k=i/3,phase=q.step+(i*2.72+s*1.58),motion=Math.max(.18,Math.abs(q.gait)),u=sin(phase)*motion,r=i===0?q.atk:0
   let start=V(.054+.201*i-.153*q.atk,y-.017,s*.181)
   let knee=V(-.269+1.176*k+u*.072-r*.188,y+.365+.118*sin(k*pi)+.079*sin(phase),s*(.514+.072*cos(phase)))
   let toe=V(-.369+1.563*k+u*.17-r*.214,.021+.158*motion*Math.max(0,cos(phase))+r*1.003,s*(.614+.082*sin(phase)))
   link(thigh,start,knee);link(shin,knee,toe)
  }
  for(let {hinge,s,j} of feelers){hinge.rotation.z=.213*sin(7*t+2*j)+.24*q.wind-.239*q.atk;hinge.rotation.y=s*(.13+.262*q.wind)}
 }
}
function bloom(root){
 const back=group(root),face=group(back,-.074,.164,0),lips=[],legs=[]
 flesh(back,skin,[[-.039,.203,0,.151],[.173,.222,0,.314],[.398,.138,0,.363],[.567,-.091,0,.291],[.657,-.31,0,.234],[.539,-.496,0,.226],[.48,-.608,0,.061]],24,.963,.079)
 for(let j=0;j<10;j++){
  let f=j/9,x=.126+f*.622,y=.42+.112*sin(4*f)-.362*f*f
  thorn(back,pelt,[x,y-.117,0],[x+.241*f,y+.238+.167*rand(),.046*sin(j)],.063,.081)
  for(let s of [-1,1])flesh(back,horn,[[x,y,.03*s,.029],[x-.047,y-.102,.19*s,.028],[x-.088,y-.242,.291*s,.026],[x-.186,y-.391,.157*s,.003]],8)
 }
 bindHide(back)
 sac(face,maw,-.153,.014,0,.123,.215,.201)
 for(let j=0;j<9;j++){
  let a=j*pi*2/9,co=cos(a),si=sin(a)
  let petal=group(face,-.022,.126*co,.126*si),blade=group(petal)
  blade.rotation.x=a
  let len=.289+.082*rand()
  flesh(blade,blush,[[.048,-.044,0,.092],[-.096,.009,0,.087],[-.195,.076,0,.082],[-len,.106,0,.04],[-len-.095,.074,0,.002]],12,1.39)
  for(let k=0;k<4;k++){
   let x=-.146-k*.052
   thorn(blade,teeth,[x,.004+k*.014,.023],[x+.02,-.079+.011*k,.018],.017,.006)
  }
  flesh(blade,horn,[[.01,.046,0,.022],[-.188,.144,0,.018],[-len,.128,.011,.007]],8)
  bindHide(blade);lips.push({blade,petal,a})
  for(let i=0;i<3;i++){
   let b=a+.215*i
   thorn(face,teeth,[-.203,.145*cos(b),.145*sin(b)],[-.293,.063*cos(b),.063*sin(b)],.02,.006)
  }
 }
 bindHide(face)
 for(let s of [-1,1]){
  for(let rear of [0,1])legs.push({s,rear,pose:leg(root,skin,s,rear,rear?1.38:1.82,!rear)})
 }
 return (q,t,b)=>{
  let y=1.032+.029*b-.121*q.wind-.168*q.guard+.162*q.atk
  back.position.set(.03-.222*q.atk+.109*q.recoil,y,0);back.rotation.z=.169*q.wind-.419*q.recoil-.061*sin(t*3)
  face.rotation.x=.18*cos(t*3.7);face.rotation.z=-.342+.123*b
  for(let {blade,petal,a} of lips){
   let gape=.21+.152*sin(5*t+a)+.435*q.wind+.525*q.atk
   blade.rotation.order='XYZ';blade.rotation.z=-gape
  }
  for(let {s,rear,pose} of legs){
   let f=q.step+s*1.51+rear*pi,step=Math.abs(q.gait),attack=rear?0:q.atk
   let a=V((rear?.609:.251)-.217*q.atk,y+(rear?-.397:.17),s*.228)
   let b=V((rear?.847:-.047)+.113*s+.202*sin(f)*step-.564*attack,.131+.17*Math.max(0,cos(f))*step+attack*1.07,s*.353)
   pose(a,b,rear?-1:1,rear?.122:.248,-.755*attack)
  }
 }
}


class Beast{
 constructor(room,s){
  this.root=group(room);this.s=s;this.kind=-1;this.hit=-8;this.variants=[]
 }
 act(time,side,kind=1){this.hit=time;this.action=kind}
 update(t,phase,target,closing){
  let k=clamp((t-this.hit)/.4),strike=sin(pi*Math.sqrt(k))
  this.duelPose({kind:this.s<0?0:3,x:this.s*(2.13-1.04*closing),z:-.117,dir:-this.s,wind:closing*.46,gait:.22,step:t*8,guard:false,punch:this.action===1?strike:0,kick:0,recoil:this.action===-1?strike:0,fall:0,time:t},phase)
 }
 duelPose(q,phase){
  let k=q.kind
  if(this.kind!==k){
   if(this.kind>=0)this.variants[this.kind].model.visible=false
   if(!this.variants[k]){
    let model=group(this.root),animate=[crawler,floater,brood,bloom][k](model)
    this.variants[k]={model,animate}
   }
   this.kind=k;this.variants[k].model.visible=true
  }
  const {model,animate}=this.variants[k],atk=Math.max(q.punch,q.kick),r=q.recoil
  let t=q.time,b=sin(phase*pi*2)
  this.root.position.set(q.x-q.dir*(.221+.06*r-.376*atk+.079*q.wind),.047*r-.212*q.fall,q.z)
  this.root.rotation.order='YXZ';this.root.rotation.y=q.dir>0?pi+.225:-.225
  this.root.rotation.z=(-.12*r+.053*atk)-q.fall*1.01
  this.root.scale.setScalar((1-.39*q.fall)*(q.back?.804:1))
  model.position.set(0,0,0);model.rotation.set(0,0,0)
  animate({...q,atk},t,b)
 }
}


function quad(uniforms,fragmentShader){return new T.Mesh(new T.PlaneGeometry(2,2),new T.ShaderMaterial({uniforms,vertexShader:'varying vec2 v;void main(){v=uv;gl_Position=vec4(position.xy,0.,1.);}',fragmentShader:'varying vec2 v;'+fragmentShader,depthTest:false,depthWrite:false}))}
function noiseTex(){
 let data=new Uint8Array(512*512);for(let i=0;i<data.length;i++)data[i]=rand()*256
 let tx=new T.DataTexture(data,512,512,T.RedFormat);tx.wrapS=tx.wrapT=T.RepeatWrapping;tx.magFilter=tx.minFilter=T.LinearFilter;tx.needsUpdate=true;return tx
}
const floorFrag=`
 varying vec3 pos;
 uniform sampler2D refl,noiseMap;
 uniform vec2 res;
 uniform float beat,time,heat,impactWave;
 uniform vec3 people,accent; uniform float duel; uniform float stun;
 float n(vec2 v){return texture2D(noiseMap,v).r;}
 void main(){
 vec2 p=pos.xz;float d=length(p),a=n(p*.023),b=n(p*.083),c=n(p*.31),grain=n(p*.86);
 float puddle=smoothstep(.21,.77,.48*a+.34*n(p*.005)+.18*b);
 float rough=.22+.65*puddle;
 vec2 q=gl_FragCoord.xy/res;
 float wave=sin(17.*d-13.*time)*(beat+impactWave*.85)*exp(-d*.42);
 q+=rough*vec2((c-.5)*.019,(b-.5)*.053+(grain-.5)*.071+(a-.5)*.095)+wave*.007;
 vec3 mir=texture2D(refl,q).rgb*.44;
 for(int i=1;i<=3;i++){vec2 off=vec2(.0007,.005)*rough*float(i);mir+=.096*(texture2D(refl,q+off).rgb+texture2D(refl,q-off).rgb);}
 vec3 col=mir*(.54-.40*puddle)*(.35+grain)+(.009+.018*c)*mix(vec3(.79,.76,.87),accent,.28);
 float ring=abs(d-3.24);
 col+=accent*(.22+beat*.85+heat*.42+impactWave*.55)*(.65+grain)*(.42*exp(-ring*11.)+1.-smoothstep(.012,.029,ring));
 float rippleR=fract(time*1.35)*3.4;
 float beatRing=exp(-abs(d-rippleR)*9.5)*(beat*.38+impactWave*.62)*smoothstep(3.4,.5,d);
 col+=accent*beatRing*.65;
 col+=vec3(.11,.10,.09)*smoothstep(.32,.66,c)*(1.-smoothstep(.015,.028,abs(d-3.11)));
 float arc=atan(p.y,p.x);
 if(fract(arc*38.197)<.14&&d>2.92&&d<3.055)col+=mix(vec3(.19,.15,.14),accent,.35)*grain;
 vec2 tile=abs(fract(p*vec2(.8,.8))-.5);
 col*=1.-.59*smoothstep(.495,.499,max(tile.x,tile.y));
 for(int i=0;i<3;i++){vec2 dv=p-vec2(people[i],i==0?.10:i==2&&duel>.5?-.59:-.09);col*=1.-.86*exp(-dot(dv,dv)*4.3);}
 gl_FragColor=vec4(col,1.);}
`
class Director{
 constructor(){this.mode=0;this.cam=new T.PerspectiveCamera(36,1,.08,52);this.cam.position.set(0,1.46,5.25);this.kick=0}
 duel(t,dt,beat,d){
  let {p,e,shot,shock,opt}=d,cam=this.cam,r=cam.aspect,mid=(p.x+e.x)/2
  let phase=clamp((t-(shot?.t??0))/Math.max(.001,(shot?.at??1)-(shot?.t??0)))
  let close=0,sign=1
  if(shot&&t<shot.end&&!opt.soft&&opt.close&&this.mode!==3){
   let u=clamp((t-shot.at-.079)/(shot.end-shot.at-.079))
   close=phase*phase*(3-2*phase)*(1-u*u*(3-2*u));sign=shot.dir
  }
  let shockT=shock?Math.max(0,t-shock.t):5,j=shock&&!opt.soft?shock.force*Math.exp(-(shock.ko?8.6:10.8)*shockT):0
  let mult=[1,.88,.95,1.19][this.mode]
  let area=clamp(d.gap,.91,3.6)
  mid=(p.x+Math.min(e.x,p.x+3.6))*.5+.69*(1-close)
  if(shot?.x!==undefined&&close>0)mid+=close*(shot.x-mid)
  let base=Math.max((5.38+.12*area)*mult,(area+2.78)/(.62*r))
  let z=base+(Math.max(2.81,(Math.min(area,1.65)+.46)/(.625*r))-base)*close
  let arc=(this.mode===2?.22*sin(t*.88):.044*sin(t*.66))*(1-close)+sign*.38*close
  let y=[1.42,1.15,1.56+.43*sin(t*1.04),2.25][this.mode]+close*(sign>0?-.37:.26)
  let motion=opt.soft?0:opt.sway/100
  let stride=Math.abs(p.walk)*motion
  let target=V(mid+sin(arc)*z+.094*sin(t*1.18)*motion,y+.062*motion*sin(t*1.86)+.062*stride*sin(p.step),cos(arc)*z-.105*beat)
  if(t<0&&dt>.4||!this.aim){cam.position.copy(target);this.aim=V(mid,.92,0)}
  let k=1-Math.exp(-dt*(close>.01?38:12))
  cam.position.lerp(target,k)
  this.aim.lerp(V(mid+.082*close, .897+.23*close,0),k)
  let recoilDir=shock?.dir||1
  cam.position.x+=j*(.072*sin(shockT*126)+.042*recoilDir*Math.exp(-16*shockT));cam.position.y+=j*.054*sin(shockT*184)
  let kick=.056*j*cos(shockT*112)
  cam.lookAt(this.aim.x+kick,this.aim.y+.038*j*sin(shockT*128),0)
  cam.rotation.z+=sign*close*.058+.036*j*sin(114*shockT)+.016*motion*sin(t*1.68)+.024*stride*sin(p.step*.5)
  let fovKick=shock?.ko?5.6:shock?.sync?4.1:3.0
  cam.fov=36-j*fovKick-beat*.45;cam.updateProjectionMatrix()
  d.close=close;d.jolt=j
 }

 update(t,dt,ratio,beat){
 const param=[[.3,1.51,5.28],[.04,1.02,4.48],[.64,2.33,5.32],[-.48,1.13,5.18],[.33,1.85,5.19],[-.59,1.22,5.35],[0,2.53,5.74],[.57,1.42,5.1],[0,1.68,5.9]]
 let [x,y,z]=param[this.mode===2?2+Math.floor(Math.max(t,0)/9.6)%6:this.mode===3?8:this.mode],cam=this.cam
 this.kick*=Math.exp(-14*dt);let j=this.kick
 let mult=Math.max(1,1.63/ratio)
 cam.position.lerp(V(x+.24*sin(t*.73),y+.068*cos(t*.98),z*mult-.087*beat-.49*j),1-Math.exp(-7*dt))
 cam.lookAt(.053*sin(2*t)+.06*j*sin(122*t),.89+.042*j*sin(96*t),0)
 cam.rotation.z+=.008*sin(t*.85)+.024*j*sin(72*t)
 }
}
const DEFAULT_CLUB_THEMES=[
 [1.0,.14,.10], // 绯红夜潮
 [1.0,.72,.08], // 琥珀金浪
 [.10,.62,1.0], // 霓虹电蓝
 [.92,.16,.88], // 赛博紫红
 [.06,.90,.82], // 极光青碧
]
function boostClubRgb(rgb){
 let c=new T.Color(clamp(rgb[0]/255),clamp(rgb[1]/255),clamp(rgb[2]/255))
 let hsl={h:0,s:0,l:0};c.getHSL(hsl)
 if(hsl.s<.22){return null}
 hsl.s=clamp(Math.max(hsl.s*1.28,.76),.72,1)
 hsl.l=clamp(hsl.l,.46,.58)
 c.setHSL(hsl.h,hsl.s,hsl.l)
 return [c.r,c.g,c.b]
}
export class Stage{
 constructor(canvas){
  let renderer=this.r=new T.WebGLRenderer({canvas,antialias:false,powerPreference:'high-performance'})
  const scene=this.scene=new T.Scene(),room=this.room=group(scene);scene.background=new T.Color(.021,.004,.008);scene.fog=new T.FogExp2(0x322127,.093)
  this.dir=new Director()
  const type=renderer.extensions.has('EXT_color_buffer_float')?T.HalfFloatType:T.UnsignedByteType
  const rt=(samples=0)=>new T.WebGLRenderTarget(4,4,{type,samples})
  this.refl=rt();this.main=rt(2);this.blooms=Array.from({length:5},()=>rt())
  this.themeList=DEFAULT_CLUB_THEMES.map(c=>c.slice())
  this.curCol=new T.Color(this.themeList[0][0],this.themeList[0][1],this.themeList[0][2])
  this.secCol=new T.Color(this.themeList[1][0],this.themeList[1][1],this.themeList[1][2])
  this.tgtCol=this.curCol.clone()
  this.tgtSec=this.secCol.clone()
  this.themeIdx=0;this.lastPhrase=-1;this.energyShiftCd=0
  const U=this.U={
   time:{value:0},beat:{value:0},heat:{value:0},impactWave:{value:0},
   accent:{value:V(1,.14,.10)},shaftCol:{value:V(.9,.42,.38)},rainCol:{value:V(1,.66,.57)},
   res:{value:new T.Vector2()},noiseMap:{value:noiseTex()},duel:{value:0},stun:{value:0},people:{value:V()},
   refl:{value:this.refl.texture},tex:{value:this.main.texture},px:{value:new T.Vector2()},first:{value:0},sharp:{value:.12}
  }
  this.floor=put(new T.PlaneGeometry(64,54),new T.ShaderMaterial({uniforms:U,vertexShader:'varying vec3 pos;void main(){pos=(modelMatrix*vec4(position,1.)).xyz;gl_Position=projectionMatrix*viewMatrix*vec4(pos,1.);}',fragmentShader:floorFrag}),scene)
  this.floor.rotation.x=-pi/2
  this.blur=quad(U,`uniform sampler2D tex;uniform vec2 px;uniform float first;
   void main(){vec3 c=vec3(0.);float w=0.;
   for(int x=-1;x<=1;x++)for(int y=-1;y<=1;y++){vec3 t=texture2D(tex,v+vec2(float(x),float(y))*px).rgb;float k=(x==0?2.:1.)*(y==0?2.:1.)/(1.+first*dot(t,vec3(.16)));c+=k*t;w+=k;}
   gl_FragColor=vec4(max(c/w-first*.24,vec3(0.)),1.);}`)
  this.blooms.forEach((o,i)=>U['b'+i]={value:o.texture})
  U.base={value:this.main.texture}
  this.comp=quad(U,`uniform sampler2D base,b0,b1,b2,b3,b4,noiseMap;uniform float time,sharp,beat,stun;uniform vec2 res;uniform vec3 accent;
  void main(){
    vec2 p=v-.5;
    float r2=dot(p,p), edge=smoothstep(.064,.46,r2);
    vec2 pixel=1./res;
    float grime=texture2D(noiseMap,v*.029+.027).r*.42+texture2D(noiseMap,v*.0107+.25).r*.43+texture2D(noiseMap,v*.11).r*.15;
    vec2 q=.5+p*(1.-.082*r2)+edge*(grime-.52)*.0029;
    float spread=.48+edge*(1.8+grime*2.7)+stun*1.25;
    vec2 d=pixel*spread;
    vec3 col=texture2D(base,q).rgb*.35;
    col+=.1625*(texture2D(base,q+d).rgb+texture2D(base,q-d).rgb+texture2D(base,q+vec2(-d.x,d.y)).rgb+texture2D(base,q+vec2(d.x,-d.y)).rgb);
    vec2 split=p*(edge*.008+stun*.013);
    col.r=mix(col.r,texture2D(base,q+split).r,.24+stun*.42);
    col.b=mix(col.b,texture2D(base,q-split).b,.24+stun*.42);
    vec3 bloom=texture2D(b1,q).rgb*.133+texture2D(b2,q).rgb*.233+texture2D(b3,q).rgb*.341+texture2D(b4,q).rgb*.425;
    col+=bloom*(.79+edge*grime*1.25+.23*grime+stun*.35);
    if(stun>.025){vec2 offset=p*stun*.022;vec3 trail=vec3(0.);for(int i=1;i<5;i++)trail+=texture2D(base,q+offset*float(i)).rgb*.25;col=mix(col,trail,.66*stun*smoothstep(.06,.45,length(p)));col+=stun*accent*.068;}
    col=max(col*.962,vec3(0.));col=clamp(col*(2.51*col+.03)/(col*(2.43*col+.59)+.14),0.,1.);
    col=pow(col,vec3(.467));float l=dot(col,vec3(.28,.61,.11));
    col=mix(vec3(l),col,.84);
    col=col*(1.015-.38*r2-.36*edge)+vec3(.012,.015,.018);
    col+=edge*grime*grime*mix(vec3(.086,.087,.097),accent*.14,.32);
    float grain=texture2D(noiseMap,v*res/598.+fract(floor(time*22.)*.073)).r;
    col+=.062*(grain-.5);
  gl_FragColor=vec4(col,1.);}`)
  this.hemi=new T.HemisphereLight(0xe0e5ff,0x32151e,.74);scene.add(this.hemi)
  let key=new T.DirectionalLight(0xfff3ef,2.23);key.position.set(-3,6,1);scene.add(key)
  this.rim=new T.DirectionalLight(0xff2412,4);this.rim.position.set(0,2,-5);scene.add(this.rim)
  this.spot=new T.PointLight(0xff1c0b,18,9);scene.add(this.spot);this.spot.position.set(0,2,-2)
  this.flash=new T.PointLight(0xffc5a4,0,3.5);scene.add(this.flash)
  let fill=new T.DirectionalLight(0x9dbac4,1.31);fill.position.set(2,2,5);scene.add(fill)
  this.fighters=[0,-1,1,-1,1].map(s=>s?new Beast(room,s):new Fighter(room,s))
  this.architecture()
  this.frame=[];this.scale=1;this.start=performance.now();this.resize()
 }

 architecture(){
  let room=this.room,build=group(room),iron=std(0x222229),black=std(0x0b0a10),neon=this.neon=lit(3,.026,.012),led=this.led=lit(.36,.013,.009)
  box(build,black,0,5,-12,45,10,.6)
  for(let i=-8;i<=8;i++){
   let x=i*1.48
   box(build,iron,x,4,-9.5,.22,8,.35)
   for(let j=0;j<9;j++)box(build,black,x,.58+j*.98,-9.62,1.45,.95,.15)
   if(i%2===0){box(build,neon,x,2.15,-9.14,.073,4,.055);box(build,led,x+.18,2.15,-9.14,.035,4,.055)}
  }
  for(let j=0;j<2;j++){
   let y=2.78+j*2.45
   box(build,iron,0,y,-8.65,29,.23,1.65)
   for(let k=0;k<4;k++)box(build,k===0?led:iron,0,y+k*.29,-7.8,28,.039,.06)
   for(let i=-33;i<=33;i++)box(build,iron,i*.4,y+.45,-7.79,.034,.91,.03)
  }
  for(let s of [-1,1]){
   for(let i=0;i<5;i++){
    let z=2-i*2.38
    box(build,iron,6.47*s,4,z,.6,8,.6)
    box(build,led,6.12*s,2,z,.04,3.76,.07)
    for(let k=0;k<4;k++)box(build,black,(6.18+k*.14)*s,3.32,z+.35,.064,6.7,.08)
   }
   for(let i=0;i<7;i++){
    let x=(3.2+i*.22)*s
    box(build,i%2?led:neon,x,1.33,-5.6,.056,2.53-i*.21,.09)
   }
   for(let i=0;i<4;i++){
    box(build,black,s*4.8,.39+i*.79,-6,1.2,.76,.81)
    for(let j of [-1,1])oval(build,iron,s*4.8+j*.27,.39+i*.79,-5.56,.23,.23,.067)
   }
   for(let i=0;i<9;i++)box(build,i%3?led:ice,s*(1.3+i*.73),3.04,-7.39,.25,.078,.08)
   for(let j=0;j<2;j++)box(build,iron,6.05*s,3.25+j*.85,-4,.082,.08,18)
  }
  for(let i=-5;i<=5;i++)box(build,iron,i*1.05,5,-3,.13,.24,18)
  batch(build)
  let halo=group(room,0,1.92,-4.8)
  put(new T.TorusGeometry(1.81,.065,10,144),black,halo)
  put(new T.TorusGeometry(1.81,.031,10,160),neon,halo,0,0,.065)
  put(new T.TorusGeometry(1.895,.009,8,144),led,halo)
  let bars=this.bars=new T.InstancedMesh(cube,led,64);room.add(bars)
  let haze=new T.ShaderMaterial({transparent:true,depthWrite:false,blending:T.AdditiveBlending,uniforms:this.U,vertexShader:'varying vec2 v; void main(){v=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}',fragmentShader:`varying vec2 v;uniform float beat,heat,time;uniform vec3 shaftCol;uniform sampler2D noiseMap;void main(){float x=(v.x-.5)*2.;float a=pow(max(0.,1.-abs(x)/(.2+.88*(1.-v.y))),2.)*smoothstep(0.,.37,v.y);float m=texture2D(noiseMap,v*.018+time*.006).r;gl_FragColor=vec4(shaftCol,a*(.14+beat*.16+heat*.16)*(.5+m));}`})
  this.shafts=[]
  for(let s of [-1,1])for(let i=0;i<3;i++){let o=put(new T.PlaneGeometry(1.58,6),haze,room,s*(3+i*1.4),2.57,-3-i*.68);this.shafts.push(o)}
  let pts=[],vel=[]
  for(let i=0;i<1900;i++){let x=rand()*13-6.5,y=rand()*6,z=rand()*9-6.5;pts.push(x,y,z,x+.01,y+.048+rand()*.062,z);vel.push(y,y)}
  let geo=new T.BufferGeometry();geo.setAttribute('position',new T.Float32BufferAttribute(pts,3));geo.setAttribute('baseY',new T.Float32BufferAttribute(vel,1))
  this.rain=new T.LineSegments(geo,new T.ShaderMaterial({uniforms:this.U,transparent:true,depthWrite:false,blending:T.AdditiveBlending,vertexShader:`attribute float baseY;uniform float time;varying float f;void main(){vec3 p=position;p.y=mod(baseY-time*(3.9+abs(p.z)*.34),6.)+position.y-baseY;p.x-=.09*(p.y-3.);f=.04+.10*fract(baseY*3.);gl_Position=projectionMatrix*modelViewMatrix*vec4(p,1.);}`,fragmentShader:'varying float f;uniform vec3 rainCol;void main(){gl_FragColor=vec4(rainCol,f);}' }))
  this.scene.add(this.rain)
 }
 setCoverPalette(rgbList){
  const list=[]
  if(Array.isArray(rgbList)){
   for(const rgb of rgbList){
    if(!Array.isArray(rgb)||rgb.length<3)continue
    const boosted=boostClubRgb(rgb)
    if(!boosted)continue
    const dup=list.some(c=>Math.abs(c[0]-boosted[0])+Math.abs(c[1]-boosted[1])+Math.abs(c[2]-boosted[2])<.32)
    if(!dup)list.push(boosted)
   }
  }
  for(const d of DEFAULT_CLUB_THEMES){
   if(list.length>=5)break
   const dup=list.some(c=>Math.abs(c[0]-d[0])+Math.abs(c[1]-d[1])+Math.abs(c[2]-d[2])<.42)
   if(!dup)list.push(d.slice())
  }
  this.themeList=list.length>=2?list:DEFAULT_CLUB_THEMES.map(c=>c.slice())
  this.themeIdx=0;this.lastPhrase=-1
  this.curCol.setRGB(...this.themeList[0])
  this.secCol.setRGB(...this.themeList[1%this.themeList.length])
  this.tgtCol.copy(this.curCol);this.tgtSec.copy(this.secCol)
 }
 updateTheme(dt,phase,energy,soft){
  const list=this.themeList
  const phrase=Math.floor(Math.max(0,phase)/16)
  this.energyShiftCd=Math.max(0,this.energyShiftCd-dt)
  if(phrase!==this.lastPhrase){
   this.lastPhrase=phrase
   this.themeIdx=phrase%list.length
   this.tgtCol.setRGB(...list[this.themeIdx])
   this.tgtSec.setRGB(...list[(this.themeIdx+1)%list.length])
  }else if(energy>.78&&this.energyShiftCd<=0&&phase>4){
   this.energyShiftCd=8.5
   this.themeIdx=(this.themeIdx+1)%list.length
   this.tgtCol.setRGB(...list[this.themeIdx])
   this.tgtSec.setRGB(...list[(this.themeIdx+1)%list.length])
  }
  const lerpK=1-Math.exp(-dt*(soft?1.4:2.8))
  this.curCol.lerp(this.tgtCol,lerpK)
  this.secCol.lerp(this.tgtSec,lerpK)
 }
 resize(){
  let w=innerWidth,h=innerHeight,q=Math.min(1.5,devicePixelRatio,1670/w,1100/h)*this.scale
  this.r.setSize(Math.round(w*q),Math.round(h*q),false);this.r.getDrawingBufferSize(this.U.res.value)
  let {x,y}=this.U.res.value
  this.main.setSize(x,y);this.refl.setSize(x>>1,y>>1);this.blooms.forEach((m,i)=>m.setSize(Math.max(1,x>>(i+1)),Math.max(1,y>>(i+1))))
  this.scene.fog.density=.085/Math.max(1,1.63*h/w);this.dir.cam.position.z=5.28*Math.max(1,1.62*h/w);this.dir.cam.aspect=w/h;this.dir.cam.updateProjectionMatrix()
 }
 hit(side,t,miss,combo){
  let [hero,l,r]=this.fighters
  if(miss){hero.act(t,1,-1);if(side!==1)l.act(t,-1);if(side!==0)r.act(t,1)}
  else if(side===2){hero.act(t,1,2);l.act(t,-1);r.act(t,1)}
  else{hero.act(t,side?1:-1);(side?r:l).act(t,1,-1)}
  this.dir.kick=miss?.38:combo%8===0?1:.67;this.flash.position.set(side===2?0:side?1.27:-1.27,combo&&combo%4===0?1.13:1.43,.31);this.flash.intensity=miss?.63:2.6
 }
 screen(x,y,z){let p=V(x,y,z).project(this.dir.cam);return [(p.x*.5+.5)*innerWidth,(.5-.5*p.y)*innerHeight]}
 draw(t,dt,phase,energy,notes,idx,spectrum,soft){
  let {scene,room,dir,U,r,main,refl,blooms}=this,cam=dir.cam
  const beat=Math.exp(-6.2*(phase-Math.floor(phase)))*(.38+energy*.82)*(soft?.35:1)
  this.updateTheme(dt,phase,energy,soft)
  const cc=this.curCol,sc=this.secCol
  U.time.value=t;U.beat.value=beat;U.heat.value=energy
  this.flash.intensity*=Math.exp(-13.5*dt);this.rim.intensity=2.6+energy*2.5+beat*.9;this.spot.intensity=10+beat*18
  let hot=clamp((energy-.5)*2.5),hdr=.75+hot*1.35+2.85*beat+(this.fever?1.45:0)
  // 仅驱动背景舞台、灯柱、雾效、地面光环与雨丝配色；主角头盔材质 (glow/shell/visor/ice) 保持原色不变！
  this.neon.color.setRGB(cc.r*hdr+(this.fever?.7:0),cc.g*hdr+(this.fever?.35:0),cc.b*hdr+(this.fever?.45:0))
  let ledK=.42+beat*.85+energy*.42
  this.led.color.setRGB(sc.r*ledK,sc.g*ledK,sc.b*ledK)
  this.rim.color.setRGB(clamp(cc.r*1.05),clamp(cc.g*1.05),clamp(cc.b*1.05))
  this.spot.color.setRGB(this.fever?clamp(cc.r*.9+.2):cc.r,this.fever?clamp(cc.g*.9+.15):cc.g,this.fever?clamp(cc.b*.9+.2):cc.b)
  this.hemi.groundColor.setRGB(.05+cc.r*.22,.04+cc.g*.20,.06+cc.b*.24)
  scene.background.setRGB(.012+cc.r*.038,.010+cc.g*.032,.016+cc.b*.045)
  scene.fog.color.setRGB(.05+cc.r*.22,.045+cc.g*.20,.065+cc.b*.24)
  U.accent.value.set(cc.r,cc.g,cc.b)
  U.shaftCol.value.set(.26+cc.r*.68,.24+cc.g*.64,.28+cc.b*.68)
  U.rainCol.value.set(.38+sc.r*.62,.38+sc.g*.62,.42+sc.b*.58)
  this.shafts.forEach((o,i)=>o.rotation.z=(i<3?-1:1)*(.42+.32*sin(t*.92+i*.67)+beat*.05))

  let dummy=new T.Object3D()
  for(let i=0;i<64;i++){
   let j=Math.abs(i-32),h=.08+((spectrum?.[j*3]||0)/255)**2*1.6+beat*.2
   dummy.position.set((i-31.5)*.146,h/2+.03,-4.17);dummy.scale.set(.092,h,.07);dummy.updateMatrix();this.bars.setMatrixAt(i,dummy.matrix)
  }this.bars.instanceMatrix.needsUpdate=true
  const duel=this.duel
  U.duel.value=duel?1:0;U.stun.value=0
  this.fighters[2].root.visible=true;this.fighters[3].root.visible=!!duel;this.fighters[4].root.visible=!!duel
  if(duel){
   let fx=duel.shock
   
   duel.pose(t,dt,phase)
   U.people.value.set(duel.p.x,duel.e.x,duel.line[0].x)
   dir.duel(t,dt,beat,duel)
   U.stun.value=duel.jolt
   U.impactWave.value=duel.jolt
   if(fx&&!soft){
    this.flash.position.set(fx.x,fx.y,fx.z+.29);this.flash.intensity=duel.jolt*(fx.ko?3.6:fx.sync?2.9:2.2)
    this.flash.color.setHex(fx.block?0x7ee8ff:fx.ko?0xfff0b8:fx.sync?0xffdc78:0xffab77)
   }else this.flash.intensity=0
  }else{
  let next=notes[idx],target=next?.side===0?-1:1
  this.fighters.slice(0,3).forEach((f,i)=>{
   let closing=0
   for(let k=Math.max(0,idx-3);k<Math.min(notes.length,idx+4);k++){
    let n=notes[k],d=n.t-t
    if(n.side===2||n.side===i-1){let a=clamp(d>0?1.25-d*1.57:1.26+d*1.94);closing=Math.max(closing,a*a*(3-2*a))}
   }
   f.update(t,phase,target,closing);U.people.value.setComponent(i,f.root.position.x)
  })
  dir.update(t,dt,innerWidth/innerHeight,beat)
  U.impactWave.value=dir.kick
  U.stun.value=dir.kick*.65
  }
  this.floor.visible=this.rain.visible=false;room.scale.y=-1
  r.setRenderTarget(refl);r.render(scene,cam);room.scale.y=1;this.floor.visible=this.rain.visible=true
  r.setRenderTarget(main);r.render(scene,cam)
  let prev=main
  blooms.forEach((m,i)=>{U.tex.value=prev.texture;U.first.value=i?0:1;U.px.value.set(1/prev.width,1/prev.height);r.setRenderTarget(m);r.render(this.blur,cam);prev=m})
  U.sharp.value=.12+.4*(1-this.scale);r.setRenderTarget(null);r.render(this.comp,cam)
  if(performance.now()-this.start>6000){this.frame.push(dt*1000);if(this.frame.length>=90){let p=this.frame.sort((a,b)=>a-b)[80],old=this.scale;this.frame=[];this.scale=clamp(p>20?old*.86:p<17?old+.035:old,.5,1);if(this.scale!==old)this.resize()}}
 }
 reset(){this.lastPhrase=-1;this.energyShiftCd=0;this.dir.aim=null;this.dir.cam.fov=36;this.dir.cam.updateProjectionMatrix();this.flash.color.setHex(0xffc5a4);this.flash.intensity=0;this.fighters.forEach(f=>{f.hit=-8;f.yaw=undefined;f.root.rotation.set(0,0,0);f.root.visible=true});this.dir.cam.position.set(0,1.51,5.28*Math.max(1,1.63*innerHeight/innerWidth));this.dir.kick=0}
}

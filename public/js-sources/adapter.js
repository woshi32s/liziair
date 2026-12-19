/* Loaded as source text exclusively inside QuickJS. There is no Node or DOM here. */
(() => {
  const G = globalThis;
  // Legacy scripts use different names for the same isolated guest global.
  G.global = G.self = G.window = G;
  const { qs, 'crypto-js': C, pako } = libraries;
  const timers = new Set();
  let next = 0;
  const delay = ms => __io(JSON.stringify({wait: Number(ms) || 1}));
  G.setTimeout = (fn, ms, ...args) => {
    const id = ++next;
    timers.add(id);
    delay(ms).then(() => { if (timers.delete(id)) fn(...args); });
    return id;
  };
  G.clearTimeout = id => timers.delete(id);
  G.console = Object.fromEntries(['log','info','warn','error','debug','trace','time','timeEnd'].map(k=>[k,()=>{}]));
  G.atob = s => Buffer.from(s,'base64').toString('binary');
  G.btoa = s => Buffer.from(s,'binary').toString('base64');
  G.TextEncoder = class { encode(s) { return new Uint8Array(Buffer.from(s)); } };
  G.TextDecoder = class { decode(b) { return Buffer.from(b).toString(); } };
  G.URLSearchParams = class {
    constructor(data) { this.obj = typeof data === 'string' ? qs.parse(data.replace(/^\?/,'')) : {...data}; }
    get(key) { return this.obj[key] ?? null; }
    append(k,v) { this.obj[k] = k in this.obj ? [].concat(this.obj[k],v) : v; }
    set(k,v) { this.obj[k] = v; }
    toString() { return qs.stringify(this.obj,{arrayFormat:'repeat'}); }
  };
  function parse(text) { try { return JSON.parse(text); } catch { return text; } }
  async function request(input, opt={}) {
    let url = String(input);
    if (opt.baseURL && !/^https?:/i.test(url)) url = opt.baseURL.replace(/\/$/,'') + '/' + url.replace(/^\//,'');
    if (opt.params) {
      const q = qs.stringify(opt.params, {arrayFormat:'repeat'});
      if (q) url += (url.includes('?') ? '&' : '?') + q;
    }
    const method = String(opt.method || 'GET').toUpperCase();
    if (!['GET','POST'].includes(method)) throw Error('仅支持 GET 和 POST');
    const headers = {...opt.headers};
    let body = opt.body ?? opt.data;
    if (opt.form || body instanceof URLSearchParams) {
      body = opt.form ? qs.stringify(opt.form) : body.toString();
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    } else if (opt.formData) {
      const boundary='LIZI'+__random(12);
      body=Object.entries(opt.formData).map(([k,v])=>'--'+boundary+'\r\nContent-Disposition: form-data; name="'+k.replace(/["\r\n]/g,'')+'"\r\n\r\n'+v+'\r\n').join('')+'--'+boundary+'--\r\n';
      headers['Content-Type']='multipart/form-data; boundary='+boundary;
    } else if (body && typeof body === 'object') {
      body = JSON.stringify(body);
      if (!headers['Content-Type'] && !headers['content-type']) headers['Content-Type']='application/json';
    }
    const r = JSON.parse(await __io(JSON.stringify({method,url,headers,body,timeout:opt.timeout})));
    if (r.error) throw Error(r.error);
    const data = opt.responseType === 'text' ? r.text : parse(r.text);
    return { status:r.status,statusCode:r.status,statusText:r.statusText,statusMessage:r.statusText,
      headers:r.headers,body:data,data,raw:r.text,ok:r.status>=200 && r.status<300 };
  }
  G.fetch = async (url,opt) => {
    const r=await request(url,opt);
    return {...r,headers:{...r.headers,get:k=>r.headers[k.toLowerCase()] ?? null},json:async()=>JSON.parse(r.raw),text:async()=>r.raw};
  };
  function makeAxios(defaults={}) {
    const a = async (input,opt) => {
      const options = typeof input === 'string' ? {...opt, url:input} : input;
      const cfg = {...defaults,...options,headers:{...defaults.headers,...options.headers}};
      const res = await request(cfg.url,cfg);
      if (!(cfg.validateStatus ? cfg.validateStatus(res.status) : res.ok)) {
        throw Object.assign(Error('HTTP '+res.status),{response:res});
      }
      return {...res,config:cfg};
    };
    a.get = (url,config) => a(url,{...config,method:'GET'});
    a.post = (url,data,config) => a(url,{...config,method:'POST',data});
    a.create = config => makeAxios({...defaults,...config});
    a.request = a; a.default = a; a.defaults = defaults;
    return a;
  }
  G.axios = libraries.axios = makeAxios();
  G.require = name => {
    if (Object.prototype.hasOwnProperty.call(libraries,name)) return libraries[name];
    throw Error('不支持此依赖：'+name);
  };
  const word = b => C.enc.Hex.parse(Buffer.from(b).toString('hex'));
  const utils = {
    buffer: { from: (...v)=>Buffer.from(...v), bufToString:(v,encoding)=>Buffer.from(v).toString(encoding) },
    crypto: {
      md5:s=>C.MD5(typeof s==='string'?s:word(s)).toString(),
      randomBytes:n=>Buffer.from(__random(n),'hex'),
      aesEncrypt:(b,mode,key,iv)=>{
        const m=String(mode).split('-').pop().toUpperCase();
        if(!C.mode[m]) throw Error('不支持的 AES 模式');
        const out=C.AES.encrypt(word(b),word(key),{iv:word(iv||[]),mode:C.mode[m],padding:C.pad.Pkcs7});
        return Buffer.from(out.ciphertext.toString(),'hex');
      }
    },
    zlib:{inflate:async b=>Buffer.from(pako.inflate(b)),deflate:async b=>Buffer.from(pako.deflate(b))}
  };
  const events = { request:'request',inited:'inited',updateAlert:'updateAlert' };
  let lxInfo, handler, plugin, protocol, meta, registered;
  const lxRequest = (url,opts,cb) => {
    if (typeof opts==='function') {cb=opts; opts={};}
    let canceled=false;
    request(url,opts).then(r=>{if(!canceled)cb(null,r,r.body);},err=>{if(!canceled)cb(err);});
    return ()=>{canceled=true;};
  };
  G.lx = {
    EVENT_NAMES:events,env:'desktop',version:'2.0.0',utils,request:lxRequest,
    on:(name,fn)=>{if(name==='request')handler=fn;},
    send:(name,data)=>{if(name==='inited')lxInfo=data;return Promise.resolve();}
  };
  G.LIZI = G.lizi = {
    register:p=>{ registered=p; }, request:async (url,opt)=>(await request(url,opt)).data,
    version:'1.0',utils
  };
  const first = (obj,keys)=>keys.find(k=>typeof obj?.[k]==='function');
  const sKeys=['search','searchMusic','searchSong','searchSongs','searchTracks'];
  const uKeys=['getMediaSource','getMusicUrl','getPlayUrl','getSongUrl','getMusicURL','getPlayURL','getSongURL','musicUrl','getUrl','resolveUrl','resolve','url','play'];
  const lKeys=['getLyric','getLyrics','getLrc','lyric','lyrics'];
  const listOf = v => Array.isArray(v) ? v : v?.data?.list || v?.data?.songs || v?.data?.tracks || v?.result?.songs || v?.tracks || v?.songs || v?.list || v?.data;
  const str = v => String(v ?? '').slice(0,120);
  // Standalone scripts sometimes expect an identifier instead of a track object.
  // Only infer this for clearly named parameters, never retry a network operation.
  function trackArg(fn,item) {
    if (protocol!=='通用 JS') return item;
    const signature=Function.prototype.toString.call(fn).trim();
    const m=/^(?:async\s+)?(?:function\s*)?(?:[\w$]*\s*\(\s*|)(songId|id|songmid|mid|hash|rid|musicId|trackId)\s*(?:[,)=])/i.exec(signature);
    if (!m) return item;
    return item[m[1]] ?? item[m[1].toLowerCase()] ?? item.id ?? item.mid ?? item.hash;
  }
  G.startPlugin = async (source, fileName) => {
    const info={rawScript:source};
    for (const m of source.matchAll(/@(\w+)\s+([^\r\n*]+)/g)) info[m[1]]=m[2].trim();
    lx.currentScriptInfo=info;
    const mod={exports:{}};
    // Only the isolated interpreter compiles the source. No host-language eval.
    const body = source.replace(/(^|[;\n])\s*export\s+default\s+/m,'$1module.exports = ')
      .replace(/(^|[;\n])\s*export\s+(?=(?:async\s+)?function\s+|(?:const|let|var)\s+)/gm,'$1');
    const names = [...sKeys,...uKeys,...lKeys];
    const tail = names.map(k=>k+':typeof '+k+'==="function"?'+k+':undefined').join(',');
    const discover = '\n;return { candidates:[typeof musicSource==="object"?musicSource:null,typeof source==="object"?source:null,typeof plugin==="object"?plugin:null,typeof api==="object"?api:null],methods:{'+tail+'}};';
    const result = await new Function('module','exports','require',body+discover)(mod,mod.exports,G.require);
    const exp=mod.exports?.default || mod.exports;
    plugin = registered || [exp,...(result?.candidates||[]),result?.methods,result].find(p=>first(p,[...sKeys,...uKeys]));
    if (!plugin && !lxInfo && (handler || /(?:\blx\b|EVENT_NAMES)/.test(source))) {
      for(let i=0;i<35 && !(lxInfo && handler);i++) await delay(40);
    }
    const fallback = fileName.replace(/\.js$/i,'');
    if (lxInfo && typeof handler==='function') {
      protocol='LX Music';
      const sources={};
      for (const [id,s] of Object.entries(lxInfo.sources || {})) {
        if (!['wy','tx','kg','kw','mg','local'].includes(id) || !s?.actions?.includes('musicUrl')) continue;
        sources[id]={qualities:Array.isArray(s.qualitys)?s.qualitys.map(str).slice(0,10):[],lyric:s.actions.includes('lyric')};
      }
      if(!Object.keys(sources).length) throw Error('LX 脚本没有声明可播放的音源');
      meta={name:str(info.name||fallback),version:str(info.version),author:str(info.author),protocol,sources};
    } else {
      if(!plugin || !first(plugin,[...sKeys,...uKeys])) throw Error('未识别到兼容的搜索或播放接口');
      protocol=registered||plugin.protocol==='lizi'?'LIZI':(plugin.getMediaSource || (plugin.platform && plugin.search && !first(plugin,uKeys))?'MusicFree':'通用 JS');
      const search=first(plugin,sKeys), media=first(plugin,uKeys);
      meta={name:str(plugin.platform||plugin.name||info.name||fallback),version:str(plugin.version||info.version),
        author:str(plugin.author||info.author),protocol,search:!!search,media:!!media,lyric:!!first(plugin,lKeys)};
    }
    return JSON.stringify(meta);
  };
  G.callPlugin = async ({method,args}) => {
    const {item,quality,keyword,limit,platform}=args;
    let value;
    if(protocol==='LX Music'){
      const action=method==='media'?'musicUrl':'lyric';
      value=await handler({source:platform,action,info:{type:quality,musicInfo:item}});
    } else if (method==='search') {
      const fn=first(plugin,sKeys);
      if (!fn) throw Error('此音源只提供播放解析');
      const data=protocol==='MusicFree'?await plugin[fn](keyword,1,'music'):await plugin[fn](keyword,limit,1);
      const list=listOf(data);
      if(!Array.isArray(list)) throw Error('脚本未返回歌曲列表');
      value=list.slice(0,limit);
    } else if (method==='media') {
      const fn=first(plugin,uKeys);
      if(fn) value=await plugin[fn](trackArg(plugin[fn],item),quality);
      else value=item.qualities?.[quality] || item.url || item.playUrl;
    } else if (method==='lyric') {
      const fn=first(plugin,lKeys);
      value=fn?await plugin[fn](trackArg(plugin[fn],item)):item.lyric||item.lrc;
    }
    return JSON.stringify(value ?? null);
  };
})();

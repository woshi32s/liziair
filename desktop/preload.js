/* preload：只开一条窄口子 —— 主进程的媒体键/托盘事件 → 页面里的 Player。
   contextIsolation 开着，页面拿不到 Node。 */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('__desktop', {
  /** 返回 true 表示跑在桌面壳里（页面用它决定要不要绑） */
  isDesktop: true,
  ...(process.argv.includes('--lizi-lyric-s6') ? {
    alignLyrics: input => ipcRenderer.invoke('lyrics:s6',input)
  } : {}),
  phoneRemote: {
    manage: (action,address) => ipcRenderer.invoke('phone:manage',action,address),
    onControl: cb => {
      ipcRenderer.on('phone:control',(_event,id,action,value)=>{
        Promise.resolve().then(()=>cb(action,value)).then(
          data=>ipcRenderer.send('phone:result',id,data),
          ()=>ipcRenderer.send('phone:result',id,null)
        );
      });
    },
  },
  /** 自绘窗口控制：最小化 / 真全屏 / 最大化 / 关闭(到托盘) / 状态读取 */
  winControls: {
    minimize: () => ipcRenderer.send('win:minimize'),
    toggleMaximize: () => ipcRenderer.send('win:maximize'),
    toggleFullscreen: () => ipcRenderer.send('win:fullscreen'),
    setMaxMode: (mode) => ipcRenderer.send('win:setMaxMode', mode),
    close: () => ipcRenderer.send('win:close'),
    isMaximized: () => ipcRenderer.sendSync('win:isMaximized'),
    isFullScreen: () => ipcRenderer.sendSync('win:isFullScreen'),
    /** 一次读全部真实状态（Promise）：{ maximized, minimized, fullscreen, visible } */
    getState: () => ipcRenderer.invoke('win:getState'),
  },
  /** 主进程推的窗口状态：{ maximized, fullscreen, visible }（最大化/还原/全屏/缩放/显隐时来） */
  onWinState(cb) {
    ipcRenderer.on('win:state', (_e, s) => cb(s));
  },
  onMedia(cb) {
    for (const ch of ['media:toggle', 'media:next', 'media:prev', 'media:stop']) {
      ipcRenderer.on(ch, () => cb(ch.replace('media:', '')));
    }
  },
  /** 更新：手动检查 / 立即下载 / 重启安装 / 读实时状态 / 打开固定下载页 / 读应用版本 */
  update: {
    check: () => ipcRenderer.invoke('update:check'),
    download: () => ipcRenderer.invoke('update:download'),
    install: () => ipcRenderer.invoke('update:install'),
    getState: () => ipcRenderer.invoke('update:getState'),
    /** target 只认 'pan' | 'pan-bd' | 'github'，真实 URL 留在主进程 */
    open: (target) => ipcRenderer.invoke('update:open', target),
    version: () => ipcRenderer.invoke('app:version'),
    /** 主进程推新版本：{ version, force }（窗口可见时才推；不可见走原生对话框） */
    onAvailable(cb) {
      ipcRenderer.on('update:available', (_e, info) => cb(info));
    },
    /** 主进程推下载/安装实时状态：{ phase, version, percent, transferred, total, bytesPerSecond, error, canDirectDownload } */
    onState(cb) {
      const fn = (_e, st) => cb(st);
      ipcRenderer.on('update:state', fn);
      return () => ipcRenderer.removeListener('update:state', fn);
    },
  },
  /** 桌面透明形态字幕窗（复用形态自带抠底模式 + 置顶 + 鼠标穿透） */
  desktopLyrics: {
    getState: () => ipcRenderer.invoke('dlyrics:getState'),
    setOpen: (on) => ipcRenderer.invoke('dlyrics:setOpen', !!on),
    setLocked: (locked) => ipcRenderer.invoke('dlyrics:setLocked', !!locked),
    setFullscreen: (on) => ipcRenderer.invoke('dlyrics:setFullscreen', !!on),
    resetPos: () => ipcRenderer.invoke('dlyrics:resetPos'),
    sendConfig: (cfg) => ipcRenderer.send('dlyrics:config', cfg),
    sendStageMsg: (msg) => ipcRenderer.send('dlyrics:stageMsg', msg),
    action: (cmd) => ipcRenderer.send('dlyrics:action', cmd),
    onState(cb) {
      ipcRenderer.on('dlyrics:state', (_e, st) => cb(st));
    },
    onConfig(cb) {
      ipcRenderer.on('dlyrics:config', (_e, cfg) => cb(cfg));
    },
    onStageMsg(cb) {
      ipcRenderer.on('dlyrics:stageMsg', (_e, msg) => cb(msg));
    },
    onAction(cb) {
      ipcRenderer.on('dlyrics:action', (_e, cmd) => cb(cmd));
    },
  },
  /** 本地音乐按需引用：原生选择框 + 拖拽 File 取本机路径（不复制音频文件） */
  localFiles: {
    pickFiles: () => ipcRenderer.invoke('local:pickFiles'),
    pathForFile: (file) => {
      try {
        if (webUtils && typeof webUtils.getPathForFile === 'function') {
          return webUtils.getPathForFile(file) || '';
        }
        return (file && typeof file.path === 'string') ? file.path : '';
      } catch {
        return '';
      }
    },
  },
  /** 后台离屏视频导出 + 本机 ffmpeg 合成 MP4 */
  videoExport: {
    checkCapabilities: () => ipcRenderer.invoke('vexp:capabilities'),
    ensureFfmpeg: () => ipcRenderer.invoke('vexp:ensureFfmpeg'),
    pickFolder: () => ipcRenderer.invoke('vexp:pickFolder'),
    start: (job) => ipcRenderer.invoke('vexp:start', job),
    cancel: () => ipcRenderer.invoke('vexp:cancel'),
    openFolder: (filePath) => ipcRenderer.invoke('vexp:openFolder', filePath),
    openFile: (filePath) => ipcRenderer.invoke('vexp:openFile', filePath),
    onProgress(cb) {
      const fn = (_e, data) => cb(data);
      ipcRenderer.on('vexp:progress', fn);
      return () => ipcRenderer.removeListener('vexp:progress', fn);
    },
  },
  /** Windows 动态桌面壁纸（将音乐视觉形态投影至桌面图标层后方） */
  wallpaper: {
    getState: () => ipcRenderer.invoke('wp:getState'),
    getDisplays: () => ipcRenderer.invoke('wp:getDisplays'),
    setOpen: (on) => ipcRenderer.invoke('wp:setOpen', !!on),
    setDisplay: (id) => ipcRenderer.invoke('wp:setDisplay', id),
    setPaused: (paused) => ipcRenderer.invoke('wp:setPaused', !!paused),
    setAutoStart: (on) => ipcRenderer.invoke('wp:setAutoStart', !!on),
    hideMainWindow: () => ipcRenderer.send('win:close'),
    sendStageLoad: (desc) => ipcRenderer.send('wp:stageLoad', desc),
    sendStageMsg: (msg) => ipcRenderer.send('wp:stageMsg', msg),
    onState(cb) {
      const fn = (_e, st) => cb(st);
      ipcRenderer.on('wp:state', fn);
      return () => ipcRenderer.removeListener('wp:state', fn);
    },
    onStageLoad(cb) {
      const fn = (_e, desc) => cb(desc);
      ipcRenderer.on('wp:stageLoad', fn);
      return () => ipcRenderer.removeListener('wp:stageLoad', fn);
    },
    onStageMsg(cb) {
      const fn = (_e, msg) => cb(msg);
      ipcRenderer.on('wp:stageMsg', fn);
      return () => ipcRenderer.removeListener('wp:stageMsg', fn);
    },
  },
  /** AI 实时人声跟唱分轨（DirectML GPU 后台超前推理） */
  sing: {
    getStatus: () => ipcRenderer.invoke('sing:getStatus'),
    ensureModel: () => ipcRenderer.invoke('sing:ensureModel'),
    warmup: () => ipcRenderer.invoke('sing:warmup'),
    separateChunk: (payload) => ipcRenderer.invoke('sing:separateChunk', payload),
    cancelJob: (jobId) => ipcRenderer.invoke('sing:cancelJob', jobId),
    unload: () => ipcRenderer.invoke('sing:unload'),
    onProgress(cb) {
      const fn = (_e, data) => cb(data);
      ipcRenderer.on('sing:progress', fn);
      return () => ipcRenderer.removeListener('sing:progress', fn);
    },
  },
  /** AI 换声双引擎（模式 1：RVC v2 音色库 + 模式 2：Seed-VC v2 零样本克隆） */
  voiceSwap: {
    getStatus: () => ipcRenderer.invoke('vswap:getStatus'),
    ensureRvcBase: () => ipcRenderer.invoke('vswap:ensureRvcBase'),
    ensureVoice: (voiceId) => ipcRenderer.invoke('vswap:ensureVoice', voiceId),
    ensureSeedVc: () => ipcRenderer.invoke('vswap:ensureSeedVc'),
    ensureDiarize: () => ipcRenderer.invoke('vswap:ensureDiarize'),
    diarizeVocal: (payload) => ipcRenderer.invoke('vswap:diarizeVocal', payload),
    analyzeF0: (payload) => ipcRenderer.invoke('vswap:analyzeF0', payload),
    convertRvcChunk: (payload) => ipcRenderer.invoke('vswap:convertRvcChunk', payload),
    convertSeedVc: (payload) => ipcRenderer.invoke('vswap:convertSeedVc', payload),
    cancelJob: (jobId) => ipcRenderer.invoke('vswap:cancelJob', jobId),
    unload: () => ipcRenderer.invoke('vswap:unload'),
    importVoice: (opts) => ipcRenderer.invoke('vswap:importVoice', opts),
    importModels: (filePaths) => ipcRenderer.invoke('vswap:importModels', filePaths),
    openModelsDir: () => ipcRenderer.invoke('vswap:openModelsDir'),
    openPan: (target) => ipcRenderer.invoke('vswap:openPan', target),
    pathForFile: (file) => {
      try {
        if (webUtils && typeof webUtils.getPathForFile === 'function') {
          return webUtils.getPathForFile(file) || '';
        }
        return (file && typeof file.path === 'string') ? file.path : '';
      } catch {
        return '';
      }
    },
    removeVoice: (voiceId) => ipcRenderer.invoke('vswap:removeVoice', voiceId),
    pickRefAudio: () => ipcRenderer.invoke('vswap:pickRefAudio'),
    saveRefClip: (payload) => ipcRenderer.invoke('vswap:saveRefClip', payload),
    readRefClip: (refId) => ipcRenderer.invoke('vswap:readRefClip', refId),
    removeRefClip: (refId) => ipcRenderer.invoke('vswap:removeRefClip', refId),
    onProgress(cb) {
      const fn = (_e, data) => cb(data);
      ipcRenderer.on('vswap:progress', fn);
      return () => ipcRenderer.removeListener('vswap:progress', fn);
    },
  },
  /** AI 自动对拍混音（Remix / Mashup） */
  remix: {
    pickAudio: (title) => ipcRenderer.invoke('remix:pickAudio', title),
    analyze: (payload) => ipcRenderer.invoke('remix:analyze', payload),
    computeAlign: (payload) => ipcRenderer.invoke('remix:computeAlign', payload),
    processVocal: (payload) => ipcRenderer.invoke('remix:processVocal', payload),
    exportWav: (payload) => ipcRenderer.invoke('remix:exportWav', payload),
    openFolder: (filePath) => ipcRenderer.invoke('remix:openFolder', filePath),
  },
  /** 主进程近期运行日志（已脱敏，供设置页一键复制错误报告） */
  logs: {
    getRecent: () => ipcRenderer.invoke('logs:getRecent'),
    clear: () => ipcRenderer.invoke('logs:clear'),
  },
  /** Windows SMTC（系统媒体传输控制）+ 任务栏缩略图控制按钮 */
  smtc: {
    getState: () => ipcRenderer.invoke('smtc:getState'),
    setEnabled: (on) => ipcRenderer.invoke('smtc:setEnabled', !!on),
    updateState: (st) => ipcRenderer.send('smtc:updateState', st || {}),
  },
  /** 桌面独立后台迷你播放窗（Bencho Sound 变形浮窗） */
  miniPlayer: {
    getState: () => ipcRenderer.invoke('mini:getState'),
    setAutoOnMinimize: (on) => ipcRenderer.invoke('mini:setAutoOnMinimize', !!on),
    toggle: () => ipcRenderer.invoke('mini:toggle'),
    setOpen: (on, opts) => ipcRenderer.invoke('mini:setOpen', !!on, opts || {}),
    setExpanded: (on) => ipcRenderer.send('mini:setExpanded', !!on),
    setHit: (hit) => ipcRenderer.send('mini:setHit', !!hit),
    moveBy: (dx, dy) => ipcRenderer.send('mini:moveBy', dx, dy),
    showContextMenu: () => ipcRenderer.send('mini:contextMenu'),
    sync: (payload) => ipcRenderer.send('mini:sync', payload || {}),
    action: (cmd) => ipcRenderer.send('mini:action', cmd),
    onSync(cb) {
      const fn = (_e, st) => cb(st);
      ipcRenderer.on('mini:sync', fn);
      return () => ipcRenderer.removeListener('mini:sync', fn);
    },
    onAction(cb) {
      const fn = (_e, cmd) => cb(cmd);
      ipcRenderer.on('mini:action', fn);
      return () => ipcRenderer.removeListener('mini:action', fn);
    },
    onState(cb) {
      const fn = (_e, st) => cb(st);
      ipcRenderer.on('mini:state', fn);
      return () => ipcRenderer.removeListener('mini:state', fn);
    },
    onCollapse(cb) {
      const fn = () => cb();
      ipcRenderer.on('mini:collapse', fn);
      return () => ipcRenderer.removeListener('mini:collapse', fn);
    },
  },
});

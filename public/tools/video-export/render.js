/* ==========================================================================
   public/tools/video-export/render.js —— 离屏纯净录制页驱动脚本

   职责：
     1. 监听主进程 vexp:job，加载目标形态 iframe 并等待其 __c100 ready
     2. 下发 init 与 stageSettings，建立静音 WebAudio 分析管线
        （<audio crossorigin="anonymous"> -> AnalyserNode -> GainNode(0) -> destination）
     3. 预热播放（startSec - 1.5s，startSec=0 时预热 300ms 后重播到 0）
     4. rAF 每帧向形态发送 tick / live / kick / beat 并按需更新底部字幕
     5. 到达 startSec 发 sendStart，到达 endSec 或 audio ended 发 sendEnd
   ========================================================================== */
(() => {
  const bridge = window.__vexpBridge;
  const stageFrame = document.getElementById('stage-frame');
  const subRoot = document.getElementById('vexp-sub');
  const subOrigEl = document.getElementById('vexp-sub-orig');
  const subTrEl = document.getElementById('vexp-sub-tr');

  let finished = false;
  let rafId = 0;
  let audioEl = null;
  let audioCtx = null;

  function reportError(err) {
    if (finished) return;
    finished = true;
    stopPlayback();
    const msg = (err && err.message) ? err.message : String(err || '录制页发生未知错误');
    if (bridge && typeof bridge.sendError === 'function') {
      bridge.sendError(msg);
    }
  }

  function stopPlayback() {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (audioEl) {
      try { audioEl.pause(); } catch {}
    }
    if (audioCtx && audioCtx.state !== 'closed') {
      try { audioCtx.close(); } catch {}
    }
  }

  window.addEventListener('error', (e) => {
    reportError((e && e.error && e.error.message) || (e && e.message) || '脚本执行异常');
  });
  window.addEventListener('unhandledrejection', (e) => {
    const r = e && e.reason;
    reportError((r && r.message) || String(r || '未处理的异步异常'));
  });

  function postToStage(type, payload) {
    if (!stageFrame || !stageFrame.contentWindow) return;
    try {
      stageFrame.contentWindow.postMessage({ __c100: 1, type, payload }, '*');
    } catch { /* ignore */ }
  }

  function hideIframeCursor() {
    try {
      const doc = stageFrame && stageFrame.contentDocument;
      if (!doc) return;
      if (doc.querySelector('style[data-vexp-cursor]')) return;
      const st = doc.createElement('style');
      st.setAttribute('data-vexp-cursor', 'none');
      st.textContent = 'html, body, * { cursor: none !important; }';
      (doc.head || doc.documentElement).appendChild(st);
    } catch { /* 跨域 iframe 忽略 */ }
  }

  function loadStageAndWaitReady(job) {
    return new Promise((resolve, reject) => {
      const baseOrigin = (typeof job.serverOrigin === 'string' && job.serverOrigin) || location.origin;
      let resolvedUrl = '';
      if (typeof job.stageUrl === 'string' && job.stageUrl.trim()) {
        try {
          resolvedUrl = new URL(job.stageUrl.trim(), baseOrigin).href;
        } catch {
          reject(new Error(`无效的形态地址：${job.stageUrl}`));
          return;
        }
      } else if (!job.stageHtml) {
        reject(new Error('缺少形态地址（stageUrl）'));
        return;
      }

      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(fallbackTimer);
        window.removeEventListener('message', onMsg);
        stageFrame.removeEventListener('load', onLoad);
        hideIframeCursor();
        resolve();
      };

      const onMsg = (e) => {
        if (e.source !== stageFrame.contentWindow) return;
        const d = e.data;
        if (d && d.__c100 === 1 && d.type === 'ready') {
          finish();
        }
      };

      const onLoad = () => {
        hideIframeCursor();
      };

      window.addEventListener('message', onMsg);
      stageFrame.addEventListener('load', onLoad);

      /* 兜底 3.5 秒超时也继续，兼容个别不发 ready 的形态 */
      const fallbackTimer = setTimeout(finish, 3500);

      if (resolvedUrl) {
        stageFrame.removeAttribute('srcdoc');
        stageFrame.removeAttribute('sandbox');
        stageFrame.src = resolvedUrl;
      } else {
        stageFrame.setAttribute('sandbox', 'allow-scripts');
        stageFrame.removeAttribute('src');
        stageFrame.srcdoc = String(job.stageHtml || '');
      }
    });
  }

  function waitAudioReady(audio, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      if (audio.readyState >= 2) {
        resolve();
        return;
      }
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        audio.removeEventListener('canplay', onOk);
        audio.removeEventListener('loadeddata', onOk);
        audio.removeEventListener('loadedmetadata', onMeta);
        audio.removeEventListener('error', onErr);
      };
      const onOk = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onMeta = () => {
        if (audio.readyState >= 2) onOk();
      };
      const onErr = () => {
        if (settled) return;
        settled = true;
        cleanup();
        const code = audio.error ? audio.error.code : 0;
        reject(new Error(`音频加载失败（MediaError code=${code}）`));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        if (audio.readyState >= 1) resolve();
        else reject(new Error('音频加载超时'));
      }, timeoutMs);

      audio.addEventListener('canplay', onOk);
      audio.addEventListener('loadeddata', onOk);
      audio.addEventListener('loadedmetadata', onMeta);
      audio.addEventListener('error', onErr);
    });
  }

  function seekAudio(audio, sec) {
    return new Promise((resolve) => {
      const target = Math.max(0, Number(sec) || 0);
      if (Math.abs((audio.currentTime || 0) - target) < 0.015) {
        resolve();
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        audio.removeEventListener('seeked', finish);
        resolve();
      };
      const timer = setTimeout(finish, 800);
      audio.addEventListener('seeked', finish, { once: true });
      try {
        audio.currentTime = target;
      } catch {
        finish();
      }
    });
  }

  /* 歌词时间轴二分查找（与 player.js lyricAt 保持一致） */
  function findLyricLine(lines, tSec) {
    if (!Array.isArray(lines) || !lines.length) return null;
    let lo = 0;
    let hi = lines.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const lt = Number(lines[mid] && lines[mid].t);
      if (Number.isFinite(lt) && lt <= tSec) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found >= 0 ? lines[found] : null;
  }

  function createSubtitleController(mode, lines) {
    const enabled = !!mode && mode !== 'off';
    let lastSig = '';
    if (!enabled) {
      subRoot.hidden = true;
      subRoot.classList.remove('is-on');
      return () => {};
    }
    subRoot.hidden = false;

    return function updateSubtitle(tSec) {
      const line = findLyricLine(lines, tSec);
      if (!line) {
        if (lastSig !== '') {
          lastSig = '';
          subRoot.classList.remove('is-on');
        }
        return;
      }
      const text = line.text ? String(line.text) : '';
      const tr = line.tr ? String(line.tr) : '';

      let showOrig = '';
      let showTr = '';
      if (mode === 'orig') {
        showTr = text || tr;
      } else if (mode === 'trans') {
        showTr = tr || text;
      } else {
        /* 默认 both：原文在上，译文在下；无译文时仅显示原文 */
        showOrig = text;
        showTr = tr;
        if (!showTr && showOrig) {
          showTr = showOrig;
          showOrig = '';
        }
      }

      if (!showOrig && !showTr) {
        if (lastSig !== '') {
          lastSig = '';
          subRoot.classList.remove('is-on');
        }
        return;
      }

      const sig = `${showOrig}|${showTr}`;
      if (sig === lastSig && subRoot.classList.contains('is-on')) return;
      lastSig = sig;

      subOrigEl.hidden = !showOrig;
      subOrigEl.textContent = showOrig;
      subTrEl.hidden = !showTr;
      subTrEl.textContent = showTr;
      subRoot.classList.add('is-on');
    };
  }

  /** 实时频谱与底鼓/节拍瞬态分析器 */
  function createAudioAnalyzer(analyser, sampleRate, shakeOff) {
    const binCount = analyser.frequencyBinCount;
    const freqData = new Uint8Array(binCount);
    const hzPerBin = (sampleRate || 48000) / analyser.fftSize;

    const bandRange = (loHz, hiHz) => {
      const lo = Math.max(0, Math.floor(loHz / hzPerBin));
      const hi = Math.min(binCount - 1, Math.ceil(hiHz / hzPerBin));
      return [lo, Math.max(lo, hi)];
    };

    const [kickLo, kickHi] = bandRange(35, 160);
    const [bassLo, bassHi] = bandRange(20, 250);
    const [midLo, midHi] = bandRange(250, 2000);
    const [trebleLo, trebleHi] = bandRange(2000, 12000);

    const FLUX_HIST_LEN = 43;
    const fluxHist = new Float32Array(FLUX_HIST_LEN);
    let fluxCursor = 0;
    let fluxFilled = 0;
    let prevKickEnergy = 0;

    let lastKickAt = 0;
    let lastBeatAt = 0;
    let beatIndex = 0;
    let estBpm = 120;
    const onsetIntervals = [];

    function bandAvg(lo, hi) {
      let sum = 0;
      const count = hi - lo + 1;
      for (let i = lo; i <= hi; i++) sum += freqData[i];
      return count > 0 ? sum / (count * 255) : 0;
    }

    return function analyzeFrame(nowMs, playing) {
      analyser.getByteFrequencyData(freqData);

      const bass = Math.min(1, bandAvg(bassLo, bassHi) * 1.15);
      const mid = Math.min(1, bandAvg(midLo, midHi) * 1.25);
      const treble = Math.min(1, bandAvg(trebleLo, trebleHi) * 1.45);
      const level = Math.min(1, bass * 0.45 + mid * 0.38 + treble * 0.17);
      const kickEnergy = Math.min(1, bandAvg(kickLo, kickHi) * 1.2);

      /* 计算低频瞬态通量（Spectral Flux） */
      const flux = Math.max(0, kickEnergy - prevKickEnergy);
      prevKickEnergy = kickEnergy;

      fluxHist[fluxCursor] = flux;
      fluxCursor = (fluxCursor + 1) % FLUX_HIST_LEN;
      if (fluxFilled < FLUX_HIST_LEN) fluxFilled += 1;

      let meanFlux = 0;
      for (let i = 0; i < fluxFilled; i++) meanFlux += fluxHist[i];
      meanFlux /= Math.max(1, fluxFilled);

      let varFlux = 0;
      for (let i = 0; i < fluxFilled; i++) {
        const d = fluxHist[i] - meanFlux;
        varFlux += d * d;
      }
      const stdFlux = Math.sqrt(varFlux / Math.max(1, fluxFilled));
      const threshold = Math.max(0.035, meanFlux + 1.35 * stdFlux);

      let kick = null;
      let beat = null;

      if (playing && kickEnergy > 0.16 && flux > threshold && nowMs - lastKickAt > 180) {
        const dt = lastKickAt > 0 ? nowMs - lastKickAt : 0;
        lastKickAt = nowMs;

        if (dt >= 280 && dt <= 1000) {
          onsetIntervals.push(dt);
          if (onsetIntervals.length > 8) onsetIntervals.shift();
          const sorted = [...onsetIntervals].sort((a, b) => a - b);
          const medianMs = sorted[sorted.length >> 1];
          const instantBpm = 60000 / medianMs;
          if (instantBpm >= 60 && instantBpm <= 190) {
            estBpm = estBpm * 0.8 + instantBpm * 0.2;
          }
        }

        const kickLevel = Math.min(1, Math.max(0.25, kickEnergy * 0.85 + flux * 2.2));
        kick = { level: kickLevel, energy: kickEnergy, bpm: Math.round(estBpm) };

        const minBeatGap = Math.max(240, (60000 / estBpm) * 0.72);
        if (nowMs - lastBeatAt >= minBeatGap) {
          lastBeatAt = nowMs;
          beatIndex += 1;
          beat = { index: beatIndex, level: shakeOff ? 0 : kickLevel };
        }
      } else if (playing && level > 0.06) {
        const beatPeriod = 60000 / estBpm;
        if (lastBeatAt === 0 || nowMs - lastBeatAt >= beatPeriod) {
          lastBeatAt = nowMs;
          beatIndex += 1;
          const beatLevel = Math.min(1, Math.max(0.18, bass * 0.7 + level * 0.4));
          beat = { index: beatIndex, level: shakeOff ? 0 : beatLevel };
        }
      }

      return {
        live: {
          bpm: Math.round(estBpm),
          level,
          bass,
          mid,
          treble,
          playing: !!playing,
        },
        kick,
        beat,
      };
    };
  }

  async function runJob(job) {
    try {
      if (!job || typeof job !== 'object') {
        throw new Error('收到空的渲染任务');
      }

      /* 1. 加载形态并等待 ready（3.5s 兜底） */
      await loadStageAndWaitReady(job);

      /* 2. 下发 init 与 stageSettings */
      const lines = Array.isArray(job.lines) ? job.lines : [];
      const stageLines = job.hideStageLyrics ? [] : lines;
      postToStage('init', {
        song: job.song || null,
        accent: Array.isArray(job.accent) && job.accent.length >= 3 ? job.accent : [150, 165, 255],
        lines: stageLines,
        duration: Number(job.duration) || 0,
      });

      const settings = job.stageSettings && typeof job.stageSettings === 'object' ? job.stageSettings : null;
      if (settings) {
        for (const [key, value] of Object.entries(settings)) {
          postToStage('setting', { key, value });
        }
      }
      const shakeOff = !!(settings && settings.shake === false);

      /* 3. 创建静音 WebAudio 管线 */
      const localAudioUrl = job.localAudioUrl;
      if (!localAudioUrl) throw new Error('缺少本地音频地址');

      const audio = new Audio();
      audio.crossOrigin = 'anonymous';
      audio.preload = 'auto';
      audio.src = localAudioUrl;
      audioEl = audio;

      await waitAudioReady(audio);

      const AC = window.AudioContext || window.webkitAudioContext;
      const ctx = new AC();
      audioCtx = ctx;
      const source = ctx.createMediaElementSource(audio);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      analyser.smoothingTimeConstant = 0.72;
      const gain = ctx.createGain();
      gain.gain.value = 0;

      source.connect(analyser);
      analyser.connect(gain);
      gain.connect(ctx.destination);
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }

      /* 4. 预热播放 */
      const startSec = Math.max(0, Number(job.startSec) || 0);
      const endSec = Math.max(startSec + 1, Number(job.endSec) || (startSec + 15));
      const clipOffsetSec = Math.max(0, (Number(job.clipStartMs) || 0) / 1000);
      const audioStartSec = Math.max(0, startSec - clipOffsetSec);
      const audioEndSec = Math.max(audioStartSec + 0.5, endSec - clipOffsetSec);
      const zeroStartWarmup = audioStartSec <= 0.05;
      const warmupSec = zeroStartWarmup ? 0 : Math.max(0, audioStartSec - 1.5);

      await seekAudio(audio, warmupSec);
      await audio.play();

      const updateSubtitle = createSubtitleController(job.subtitleMode || 'off', lines);
      const analyze = createAudioAnalyzer(analyser, ctx.sampleRate, shakeOff);

      let started = false;
      let reseekingZero = false;
      const warmupBeginMs = performance.now();

      const finishRecording = () => {
        if (finished) return;
        finished = true;
        const at = Number(audio.currentTime) || audioEndSec;
        stopPlayback();
        if (bridge && typeof bridge.sendEnd === 'function') {
          bridge.sendEnd({ at });
        }
      };

      audio.addEventListener('ended', () => {
        if (!started && bridge && typeof bridge.sendStart === 'function') {
          started = true;
          bridge.sendStart({ at: audio.currentTime || 0 });
        }
        finishRecording();
      });

      audio.addEventListener('error', () => {
        reportError('音频播放中途发生错误');
      });

      const step = () => {
        if (finished) return;
        const nowMs = performance.now();
        const curTime = Number(audio.currentTime) || 0;
        const isPlaying = !audio.paused && !audio.ended;

        /* 推送 tick / live / kick / beat 与字幕 */
        postToStage('tick', { time: curTime + clipOffsetSec, playing: isPlaying });

        const { live, kick, beat } = analyze(nowMs, isPlaying);
        postToStage('live', live);
        if (kick) postToStage('kick', kick);
        if (beat) postToStage('beat', beat);

        updateSubtitle(curTime + clipOffsetSec);

        /* 触发录制开始 */
        if (!started) {
          if (zeroStartWarmup) {
            if (!reseekingZero && nowMs - warmupBeginMs >= 300) {
              reseekingZero = true;
              seekAudio(audio, 0).then(() => {
                if (finished || started) return;
                if (audio.paused) audio.play().catch(() => {});
                postToStage('tick', { time: clipOffsetSec, playing: true });
                updateSubtitle(clipOffsetSec);
                started = true;
                if (bridge && typeof bridge.sendStart === 'function') {
                  bridge.sendStart({ at: audio.currentTime || 0 });
                }
              }).catch(reportError);
            }
          } else if (curTime >= audioStartSec) {
            started = true;
            if (bridge && typeof bridge.sendStart === 'function') {
              bridge.sendStart({ at: curTime });
            }
          }
        }

        /* 触发录制结束 */
        if (started && (curTime >= audioEndSec || audio.ended)) {
          finishRecording();
          return;
        }

        rafId = requestAnimationFrame(step);
      };

      rafId = requestAnimationFrame(step);
    } catch (err) {
      reportError(err);
    }
  }

  if (bridge && typeof bridge.onJob === 'function') {
    bridge.onJob((job) => {
      runJob(job);
    });
    if (typeof bridge.sendReady === 'function') {
      bridge.sendReady();
    }
  }
})();

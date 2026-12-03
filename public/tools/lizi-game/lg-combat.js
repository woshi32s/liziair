(function (NS) {
  'use strict';

  const util = NS.util || {};
  const clamp = util.clamp || ((v, lo, hi) => (v < lo ? lo : v > hi ? hi : v));
  const lerp = util.lerp || ((a, b, t) => a + (b - a) * t);
  const state = NS.state || {};

  function getConst() {
    const c = NS.CONST || {};
    return {
      TILE_LEN: c.TILE_LEN != null ? c.TILE_LEN : 3.4,
      LANE_WIDTH: c.LANE_WIDTH != null ? c.LANE_WIDTH : 1.75,
    };
  }

  function getPal() {
    const cur = (NS.palette && NS.palette.current) || {};
    const p5 = (NS.palette && NS.palette.P5) || {};
    return {
      primary: cur.primary || p5.red || '#D94E3B',
      primaryDark: cur.primaryDark || p5.redDark || '#A83324',
      primaryHex: cur.primaryHex != null ? cur.primaryHex : (p5.redHex != null ? p5.redHex : 0xD94E3B),
      primaryDarkHex: cur.primaryDarkHex != null ? cur.primaryDarkHex : (p5.redDarkHex != null ? p5.redDarkHex : 0xA83324),
      gold: cur.gold || cur.yellow || p5.yellow || '#D9B35C',
      goldHex: cur.goldHex != null ? cur.goldHex : (cur.yellowHex != null ? cur.yellowHex : 0xD9B35C),
      ink: cur.ink || p5.black || '#161820',
      inkHex: cur.inkHex != null ? cur.inkHex : 0x161820,
      paper: cur.paper || p5.white || '#F4F1EA',
      paperHex: cur.paperHex != null ? cur.paperHex : 0xF4F1EA,
    };
  }

  function getSfx() {
    return (NS.audio && typeof NS.audio.getSfx === 'function') ? NS.audio.getSfx() : null;
  }

  function getCourse() {
    return NS.course || null;
  }

  /* ------------------------------------------------------------------ *
   * Lightweight Musical WebAudio Synthesizer (Pentatonic Chimes & Ticks)
   * Respects state.sfxEnabled & state.sfxVolume — subtle & luxurious so
   * it harmonizes cleanly with the user's song.
   * ------------------------------------------------------------------ */
  const PENTATONIC_HZ = [
    523.25, // C5
    587.33, // D5
    659.25, // E5
    783.99, // G5
    880.00, // A5
    1046.50, // C6
  ];

  function getAudioCtx() {
    const ctx = NS.sound && NS.sound.ctx;
    if (!ctx) return null;
    if (ctx.state === 'suspended') {
      try { ctx.resume().catch(() => {}); } catch { /* ignore */ }
    }
    return ctx;
  }

  function getSfxGainScale() {
    if (state.sfxEnabled === false) return 0;
    const v = Number(state.sfxVolume);
    return Number.isFinite(v) ? clamp(v, 0, 1) : 0.82;
  }

  function playSynthTone(type, f0, f1, dur, gainPeak, delay = 0) {
    const vol = getSfxGainScale();
    if (vol <= 0.001) return;
    const ctx = getAudioCtx();
    if (!ctx) return;
    try {
      const now = ctx.currentTime + delay;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(Math.max(40, f0), now);
      if (f1 && f1 !== f0) {
        osc.frequency.exponentialRampToValueAtTime(Math.max(40, f1), now + dur);
      }
      g.gain.setValueAtTime(0.0001, now);
      g.gain.linearRampToValueAtTime(gainPeak * vol, now + 0.004);
      g.gain.exponentialRampToValueAtTime(0.0001, now + dur);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + dur + 0.015);
    } catch { /* ignore */ }
  }

  function playLaneTickSfx() {
    const sfx = getSfx();
    if (sfx && typeof sfx.playMove === 'function') {
      try { sfx.playMove(true); return; } catch { /* fallback */ }
    }
    if (NS.sound && NS.sound.baseSfx && typeof NS.sound.baseSfx.playMove === 'function') {
      try { NS.sound.baseSfx.playMove(true); } catch { /* ignore */ }
    }
    // Crisp matte architectural ceramic tick
    playSynthTone('triangle', 620, 920, 0.045, 0.085);
  }

  function playCrystalChimeSfx(combo) {
    const idx = Math.max(0, (combo - 1) % PENTATONIC_HZ.length);
    const freq = PENTATONIC_HZ[idx];
    // Glistening marimba fundamental + soft octave crystal shimmer
    playSynthTone('sine', freq, freq, 0.24, 0.095, 0);
    playSynthTone('triangle', freq * 2.0, freq * 1.995, 0.14, 0.036, 0.005);
  }

  function playTurnBellSfx(isPerfect, combo) {
    const baseFreq = PENTATONIC_HZ[Math.max(0, combo % PENTATONIC_HZ.length)];
    playSynthTone('sine', baseFreq, baseFreq * 1.004, isPerfect ? 0.30 : 0.20, isPerfect ? 0.13 : 0.095, 0);
    if (isPerfect) {
      playSynthTone('triangle', baseFreq * 1.5, baseFreq * 1.5, 0.22, 0.065, 0.018);
    }
  }

  function playJumpLaunchSfx(isPerfect) {
    playSynthTone('sine', 330, isPerfect ? 784 : 659, 0.16, isPerfect ? 0.12 : 0.09);
    if (isPerfect) {
      playSynthTone('triangle', 659, 1046.5, 0.14, 0.05, 0.02);
    }
  }

  function playLandingThumpSfx() {
    playSynthTone('triangle', 165, 58, 0.09, 0.15);
  }

  function playFreeHopSfx() {
    playSynthTone('sine', 392, 523.25, 0.09, 0.055);
  }

  function playMissSfx() {
    const sfx = getSfx();
    if (sfx && typeof sfx.playMiss === 'function') {
      try { sfx.playMiss(); return; } catch { /* fallback */ }
    }
    playSynthTone('sawtooth', 190, 82, 0.16, 0.14);
  }

  /* ------------------------------------------------------------------ *
   * Game State (LIZI PULSE · 折光轨迹)
   * ------------------------------------------------------------------ */
  const keysHeld = { w: false, a: false, s: false, d: false };

  function makeInitialRunner() {
    return {
      lane: 1,          // 0 = Left, 1 = Center, 2 = Right
      laneVisual: 1,
      laneFrom: 1,
      laneAnimT: 1,
      laneAnimDur: 0.092,

      x: 0,
      y: 0,             // Height above bridge floor (parabolic jump arc)
      z: 0,
      baseY: 0,         // Current bridge deck elevation
      cx: 0,
      cy: 0,
      cz: 0,
      dirX: 0,
      dirZ: -1,
      rightX: 1,
      rightZ: 0,
      heading: Math.PI,

      jumping: false,
      jumpStartBeat: 0,
      jumpEndBeat: 0,
      jumpPeakH: 3.1,
      jumpIsFreeHop: false,
      freeHopT: 0,
      freeHopDur: 0.38,

      overGap: false,
      gapSavedBeat: -1,

      squash: 0,
      bankRoll: 0,
      pitchLean: 0,

      invulnBeats: 0,
      invulnTimer: 0,
      hitFlash: 0,
      justTurned: false,
      trailWidth: 0.34,
    };
  }

  const game = {
    songTime: 0,
    beatFloat: 0,
    lastBeatIdx: -1,
    tickedBeatIdx: -1,
    beatPhase: 0,
    beatParity: 0,
    beatPulse: 0,
    downbeatPulse: 0,

    // Countdown compatibility
    countdownActive: false,
    countdownBeatLen: 0.48,
    countdownStartPerf: 0,
    countdownStep: -1,
    virtualBeatTime: 0,
    hitStopLeft: 0,

    // Scoring & Progression
    score: 0,
    combo: 0,
    maxCombo: 0,
    mult: 1,
    perfectCount: 0,
    greatCount: 0,
    missCount: 0,
    turnsHit: 0,
    jumpsHit: 0,
    crystalsCollected: 0,
    totalCrystals: 0,
    hp: 3,
    maxHp: 3,
    failed: false,
    isFever: false,
    section: 'intro',
    energy: 0.4,
    progress: 0,

    // Camera & Feedback Juice
    camShake: 0,
    camZoomPunch: 0,
    camRollTarget: 0,
    turnWhipBoost: 0,
    hurtFlash: 0,
    impactFlash: 0,
    perfectFlash: 0,
    cameraSnapNeeded: true,

    // Buffered Beat Action
    actionBuffer: null, // { targetIdx, kind, targetTime, expiresAt }

    // Runner State (aliased to .player for compatibility)
    runner: makeInitialRunner(),
    player: null,

    // 2D Overlay Popups & Beat Pulse Flashes
    popups: [],
    railPulses: [],

    // Bookkeeping Sets
    handledTurns: new Set(),
    handledJumps: new Set(),
    hitObstacles: new Set(),
    collectedCrystals: new Set(),

    lastLyricIdx: -1,
    lastHudSync: 0,
  };
  game.player = game.runner;

  /* ------------------------------------------------------------------ *
   * Scoring, Accuracy & Grade Formulas
   * ------------------------------------------------------------------ */
  function computeMultiplier(combo) {
    const c = Math.max(0, Number(combo) || 0);
    if (c >= 30) return 4;
    if (c >= 15) return 3;
    if (c >= 5) return 2;
    return 1;
  }

  function computeAccuracy() {
    const total = game.perfectCount + game.greatCount + game.missCount;
    if (total <= 0) return 100;
    const weighted = (game.perfectCount * 1.0 + game.greatCount * 0.74) / total;
    return clamp(weighted * 100, 0, 100);
  }

  function computeGrade(isFinal) {
    const total = game.perfectCount + game.greatCount + game.missCount;
    if (total < 2 && !isFinal) return 'A';
    const acc = computeAccuracy();
    const missRatio = total > 0 ? game.missCount / total : 0;
    if (!game.failed && acc >= 94 && missRatio <= 0.04) return 'S+';
    if (!game.failed && acc >= 85) return 'S';
    if (acc >= 72) return 'A';
    if (acc >= 56) return 'B';
    return 'C';
  }

  /* ------------------------------------------------------------------ *
   * Audio-Clock Locked Beat Interpolation & Course Sampling
   * ------------------------------------------------------------------ */
  function computeBeatFloat(songTime) {
    const chartBeats = state.chart && Array.isArray(state.chart.beats) && state.chart.beats.length
      ? state.chart.beats
      : null;
    const course = getCourse();
    const beats = chartBeats || (course && Array.isArray(course.nodes) && course.nodes.length ? course.nodes : null);

    const fallbackInterval = (state.chart && state.chart.beatInterval) || 0.5;
    if (!beats || !beats.length) {
      return Math.max(0, songTime / fallbackInterval);
    }

    const n = beats.length;
    if (n === 1) {
      return (songTime - beats[0].time) / fallbackInterval;
    }

    if (songTime <= beats[0].time) {
      const dt0 = Math.max(0.05, beats[1].time - beats[0].time);
      return Math.max(-4, (songTime - beats[0].time) / dt0);
    }

    if (songTime >= beats[n - 1].time) {
      const dtLast = Math.max(0.05, beats[n - 1].time - beats[n - 2].time);
      return (n - 1) + (songTime - beats[n - 1].time) / dtLast;
    }

    // Binary search largest lo with beats[lo].time <= songTime
    let lo = 0;
    let hi = n - 1;
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (beats[mid].time <= songTime) lo = mid;
      else hi = mid;
    }

    const b0 = beats[lo];
    const b1 = beats[lo + 1];
    const span = Math.max(0.0001, b1.time - b0.time);
    return lo + clamp((songTime - b0.time) / span, 0, 1);
  }

  function sampleTrack(beatFloat) {
    if (NS.stage && typeof NS.stage.sampleCourseAtBeat === 'function') {
      const s = NS.stage.sampleCourseAtBeat(beatFloat);
      if (s && Number.isFinite(s.cx != null ? s.cx : s.x)) {
        const cx = s.cx != null ? s.cx : s.x;
        const cy = s.cy != null ? s.cy : (s.y || 0);
        const cz = s.cz != null ? s.cz : s.z;
        const dirX = Number.isFinite(s.dirX) ? s.dirX : 0;
        const dirZ = Number.isFinite(s.dirZ) ? s.dirZ : -1;
        const rightX = Number.isFinite(s.rightX) ? s.rightX : -dirZ;
        const rightZ = Number.isFinite(s.rightZ) ? s.rightZ : dirX;
        return { cx, cy, cz, dirX, dirZ, rightX, rightZ };
      }
    }
    const { TILE_LEN } = getConst();
    return {
      cx: 0,
      cy: 0,
      cz: -Math.max(0, beatFloat) * TILE_LEN,
      dirX: 0,
      dirZ: -1,
      rightX: 1,
      rightZ: 0,
    };
  }

  function syncRunnerWorldPosition(beatFloat) {
    const r = game.runner;
    const { LANE_WIDTH } = getConst();
    const s = sampleTrack(beatFloat);

    const prevDirX = r.dirX;
    const prevDirZ = r.dirZ;
    const dotDir = prevDirX * s.dirX + prevDirZ * s.dirZ;
    if (dotDir < 0.72) {
      r.justTurned = true;
    }

    r.cx = s.cx;
    r.cy = s.cy;
    r.cz = s.cz;
    r.baseY = s.cy;
    r.dirX = s.dirX;
    r.dirZ = s.dirZ;
    r.rightX = s.rightX;
    r.rightZ = s.rightZ;
    r.heading = Math.atan2(s.dirX, s.dirZ);

    const laneOffset = (r.laneVisual - 1) * LANE_WIDTH;
    r.x = s.cx + s.rightX * laneOffset;
    r.z = s.cz + s.rightZ * laneOffset;
  }

  function findNearestBeatDelta(songTime) {
    const beats = state.chart && state.chart.beats;
    if (!Array.isArray(beats) || !beats.length) return Infinity;
    let lo = 0;
    let hi = beats.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (beats[mid].time < songTime) lo = mid + 1;
      else hi = mid;
    }
    let best = Math.abs(beats[lo].time - songTime);
    if (lo > 0) best = Math.min(best, Math.abs(beats[lo - 1].time - songTime));
    return best;
  }

  /* ------------------------------------------------------------------ *
   * Popups & Beat Rail Pulses
   * ------------------------------------------------------------------ */
  function spawnPopup(x, y, z, text, sub, color, bg, isHighlight) {
    game.popups.push({
      x,
      y,
      z,
      text: String(text || ''),
      sub: String(sub || ''),
      color: color || getPal().paper,
      bg: bg || getPal().ink,
      isHighlight: !!isHighlight,
      life: isHighlight ? 0.78 : 0.56,
      maxLife: isHighlight ? 0.78 : 0.56,
      scale: isHighlight ? 1.32 : 1.08,
    });
    if (game.popups.length > 24) game.popups.shift();
  }

  function addRailPulse(color, label) {
    game.railPulses.push({
      color: color || getPal().gold,
      label: label || '',
      life: 0.34,
      maxLife: 0.34,
    });
    if (game.railPulses.length > 8) game.railPulses.shift();
  }

  /* ------------------------------------------------------------------ *
   * Reset & Course Binding
   * ------------------------------------------------------------------ */
  function resetCourseFlags() {
    const course = getCourse();
    if (!course) return;
    if (Array.isArray(course.nodes)) {
      for (let i = 0; i < course.nodes.length; i++) {
        course.nodes[i].handled = false;
      }
    }
    if (Array.isArray(course.turns)) {
      for (let i = 0; i < course.turns.length; i++) {
        if (course.turns[i] && typeof course.turns[i] === 'object') {
          course.turns[i].handled = false;
        }
      }
    }
    if (Array.isArray(course.jumps)) {
      for (let i = 0; i < course.jumps.length; i++) {
        if (course.jumps[i] && typeof course.jumps[i] === 'object') {
          course.jumps[i].handled = false;
        }
      }
    }
  }

  function resetGameWorld() {
    keysHeld.w = keysHeld.a = keysHeld.s = keysHeld.d = false;

    game.songTime = 0;
    game.beatFloat = 0;
    game.lastBeatIdx = -1;
    game.tickedBeatIdx = -1;
    game.beatPhase = 0;
    game.beatParity = 0;
    game.beatPulse = 0;
    game.downbeatPulse = 0;
    game.hitStopLeft = 0;

    game.score = 0;
    game.combo = 0;
    game.maxCombo = 0;
    game.mult = 1;
    game.perfectCount = 0;
    game.greatCount = 0;
    game.missCount = 0;
    game.turnsHit = 0;
    game.jumpsHit = 0;
    game.crystalsCollected = 0;
    game.hp = 3;
    game.maxHp = 3;
    game.failed = false;
    game.isFever = false;
    game.section = 'intro';
    game.energy = 0.4;
    game.progress = 0;

    game.camShake = 0;
    game.camZoomPunch = 0;
    game.camRollTarget = 0;
    game.turnWhipBoost = 0;
    game.hurtFlash = 0;
    game.impactFlash = 0;
    game.perfectFlash = 0;
    game.cameraSnapNeeded = true;

    game.actionBuffer = null;

    const freshRunner = makeInitialRunner();
    Object.assign(game.runner, freshRunner);
    game.player = game.runner;

    game.popups = [];
    game.railPulses = [];
    game.handledTurns.clear();
    game.handledJumps.clear();
    game.hitObstacles.clear();
    game.collectedCrystals.clear();
    game.lastLyricIdx = -1;
    game.lastHudSync = 0;

    resetCourseFlags();
    const course = getCourse();
    game.totalCrystals = (course && Array.isArray(course.crystals)) ? course.crystals.length : 0;

    if (NS.rigs && typeof NS.rigs.resetTrail === 'function') {
      NS.rigs.resetTrail();
    }
    syncRunnerWorldPosition(0);
  }

  function onCourseBuilt(course) {
    const c = course || getCourse();
    if (c && NS.course !== c) {
      NS.course = c;
    }
    resetCourseFlags();
    game.handledTurns.clear();
    game.handledJumps.clear();
    game.hitObstacles.clear();
    game.collectedCrystals.clear();
    game.totalCrystals = (c && Array.isArray(c.crystals)) ? c.crystals.length : 0;
    game.cameraSnapNeeded = true;
    if (NS.rigs && typeof NS.rigs.resetTrail === 'function') {
      NS.rigs.resetTrail();
    }
    syncRunnerWorldPosition(0);
  }

  /* ------------------------------------------------------------------ *
   * Zero-Lag Instant Lane Switching (A/← = -1, D/→ = +1)
   * ------------------------------------------------------------------ */
  function handleLaneMove(delta) {
    if (state.phase !== 'playing' && state.phase !== 'countdown') return;
    const step = delta < 0 ? -1 : (delta > 0 ? 1 : 0);
    if (!step) return;

    const r = game.runner;
    const nextLane = clamp(r.lane + step, 0, 2);
    if (nextLane === r.lane) {
      // Subtle tactile edge bounce so pressing at track edge still gives feedback
      r.bankRoll = clamp(r.bankRoll - step * 0.12, -0.38, 0.38);
      return;
    }

    r.laneFrom = r.laneVisual;
    r.lane = nextLane;
    r.laneAnimT = 0;
    r.laneAnimDur = 0.092;
    r.bankRoll = -step * 0.32;
    r.squash = -0.14;
    game.camRollTarget = step * 0.022;

    playLaneTickSfx();

    // Subtle bonus when snapping lanes near a beat (+15 * mult, never punishes off-beat dodges!)
    if (state.phase === 'playing') {
      const beatDelta = findNearestBeatDelta(game.songTime);
      if (beatDelta <= 0.115) {
        game.score += 15 * game.mult;
      }
    }
  }

  /* ------------------------------------------------------------------ *
   * Action Execution (90° Turn / Spring Jump Pad / Free Rhythmic Hop)
   * ------------------------------------------------------------------ */
  function awardActionJudgment(isPerfect, label, basePerfect, baseGreat) {
    const pal = getPal();
    game.combo++;
    if (game.combo > game.maxCombo) game.maxCombo = game.combo;
    game.mult = computeMultiplier(game.combo);

    if (isPerfect) game.perfectCount++;
    else game.greatCount++;

    const feverMult = game.isFever ? 1.5 : 1;
    const base = isPerfect ? basePerfect : baseGreat;
    const pts = Math.round(base * game.mult * feverMult);
    game.score += pts;

    if (isPerfect) {
      game.camZoomPunch = Math.max(game.camZoomPunch, 0.55);
      game.perfectFlash = 0.24;
      addRailPulse(pal.gold, 'PERFECT');
    } else {
      game.camZoomPunch = Math.max(game.camZoomPunch, 0.26);
      addRailPulse(pal.primary, 'GREAT');
    }

    if (NS.ui && typeof NS.ui.bumpComboDom === 'function') {
      NS.ui.bumpComboDom();
    }
    if (NS.ui && typeof NS.ui.syncHud === 'function') {
      NS.ui.syncHud(false);
    }

    const r = game.runner;
    spawnPopup(
      r.x,
      r.baseY + r.y + 1.55,
      r.z,
      label,
      `+${pts}`,
      isPerfect ? pal.gold : pal.paper,
      pal.ink,
      true
    );
    return pts;
  }

  function executeTurnAction(node, isPerfect) {
    const pal = getPal();
    const r = game.runner;
    node.handled = true;
    game.handledTurns.add(node.index);
    game.turnsHit++;

    awardActionJudgment(
      isPerfect,
      isPerfect ? 'PERFECT TURN' : 'GREAT TURN',
      180,
      100
    );

    r.justTurned = true;
    r.squash = 0.24;
    r.bankRoll = (node.turnDir || 1) * -0.36;
    game.turnWhipBoost = 1.0;
    game.camRollTarget = (node.turnDir || 1) * 0.055;

    const ringCol = isPerfect ? pal.goldHex : pal.primaryHex;
    if (NS.rigs) {
      if (typeof NS.rigs.spawnRing3D === 'function') {
        NS.rigs.spawnRing3D(r.x, r.baseY, r.z, ringCol, isPerfect ? 3.2 : 2.5);
      }
      if (typeof NS.rigs.spawnShards3D === 'function') {
        NS.rigs.spawnShards3D(r.x, r.baseY + 0.35, r.z, ringCol, isPerfect ? 14 : 9, 1.05);
      }
    }
    playTurnBellSfx(isPerfect, game.combo);
  }

  function executeJumpAction(node, isPerfect) {
    const pal = getPal();
    const r = game.runner;
    node.handled = true;
    game.handledJumps.add(node.index);
    game.jumpsHit++;

    const span = (node.jumpSpan && node.jumpSpan > 0) ? node.jumpSpan : 2;
    r.jumping = true;
    r.jumpIsFreeHop = false;
    r.jumpStartBeat = Math.min(game.beatFloat, node.index + 0.12);
    r.jumpEndBeat = node.index + span;
    if (r.jumpEndBeat <= r.jumpStartBeat + 0.35) {
      r.jumpEndBeat = r.jumpStartBeat + span;
    }
    r.jumpPeakH = 3.1;
    r.squash = 0.36;

    awardActionJudgment(
      isPerfect,
      isPerfect ? 'PERFECT JUMP' : 'AIR JUMP',
      180,
      100
    );

    const ringCol = isPerfect ? pal.goldHex : pal.primaryHex;
    if (NS.rigs) {
      if (typeof NS.rigs.spawnRing3D === 'function') {
        NS.rigs.spawnRing3D(r.x, r.baseY, r.z, ringCol, isPerfect ? 3.0 : 2.3);
      }
      if (typeof NS.rigs.spawnShards3D === 'function') {
        NS.rigs.spawnShards3D(r.x, r.baseY + 0.25, r.z, ringCol, isPerfect ? 12 : 8, 0.95);
      }
    }
    playJumpLaunchSfx(isPerfect);
  }

  function isNodeActionHandled(node) {
    if (!node) return true;
    if (node.handled) return true;
    if (node.isTurn && game.handledTurns.has(node.index)) return true;
    if (node.isJump && game.handledJumps.has(node.index)) return true;
    return false;
  }

  function findActionCandidate(songTime) {
    const course = getCourse();
    const nodes = course && Array.isArray(course.nodes) ? course.nodes : null;
    if (!nodes || !nodes.length) return null;

    const centerIdx = clamp(Math.floor(game.beatFloat), 0, nodes.length - 1);
    const lo = Math.max(0, centerIdx - 3);
    const hi = Math.min(nodes.length - 1, centerIdx + 6);

    let best = null;
    let bestAbs = Infinity;

    for (let i = lo; i <= hi; i++) {
      const node = nodes[i];
      if (!node || (!node.isTurn && !node.isJump)) continue;
      if (isNodeActionHandled(node)) continue;
      const dtEv = node.time - songTime;
      if (dtEv < -0.17 || dtEv > 0.26) continue;
      const absD = Math.abs(dtEv);
      if (absD < bestAbs) {
        bestAbs = absD;
        best = { node, dtEv, kind: node.isTurn ? 'turn' : 'jump' };
      }
    }
    return best;
  }

  /* ------------------------------------------------------------------ *
   * 150ms Input-Buffered Beat Action (Space / W / ↑ / Left-Click)
   * ------------------------------------------------------------------ */
  function handleActionPress() {
    if (state.phase !== 'playing') return;

    const cand = findActionCandidate(game.songTime);
    if (cand) {
      const { node, dtEv, kind } = cand;
      // Immediate execution within [-0.17s, +0.165s]
      if (dtEv >= -0.17 && dtEv <= 0.165) {
        const isPerfect = Math.abs(dtEv) <= 0.078;
        game.actionBuffer = null;
        if (kind === 'turn') executeTurnAction(node, isPerfect);
        else executeJumpAction(node, isPerfect);
        return;
      }
      // Slightly early (+0.165s to +0.26s): buffer and auto-fire as PERFECT on beat!
      if (dtEv > 0.165 && dtEv <= 0.26) {
        game.actionBuffer = {
          targetIdx: node.index,
          kind,
          targetTime: node.time,
          expiresAt: node.time + 0.12,
        };
        // Subtle tactile anticipation tick
        game.runner.squash = -0.12;
        return;
      }
    }

    // Free Rhythmic Hop on flat bridge so Space never feels dead or ignored!
    const r = game.runner;
    if (!r.jumping) {
      r.jumping = true;
      r.jumpIsFreeHop = true;
      r.freeHopT = 0;
      r.freeHopDur = 0.38;
      r.jumpPeakH = 1.2;
      r.squash = 0.24;
      playFreeHopSfx();
    }
  }

  /* ------------------------------------------------------------------ *
   * Fair Forgiving Collision & Dual Modes (Chill vs Hardcore)
   * ------------------------------------------------------------------ */
  function triggerMissHit(reason) {
    const r = game.runner;
    const pal = getPal();

    // Active 2-beat shield absorbs impacts cleanly!
    if (r.invulnBeats > 0 || r.invulnTimer > 0) {
      if (reason === 'IMPACT') {
        spawnPopup(r.x, r.baseY + r.y + 1.4, r.z, 'SHIELD', 'DEFLECTED', pal.gold, pal.ink, false);
        if (NS.rigs && typeof NS.rigs.spawnRing3D === 'function') {
          NS.rigs.spawnRing3D(r.x, r.baseY, r.z, pal.goldHex, 2.3);
        }
      }
      return;
    }

    game.combo = 0;
    game.mult = 1;
    game.missCount++;
    game.camShake = 0.78;
    game.hurtFlash = 0.56;
    r.hitFlash = 0.25;
    r.squash = -0.32;

    playMissSfx();
    addRailPulse(pal.primary, reason || 'MISS');
    spawnPopup(
      r.x,
      r.baseY + r.y + 1.5,
      r.z,
      reason || 'MISS',
      state.mode === 'hardcore' ? `SHIELD ${Math.max(0, game.hp - 1)}/${game.maxHp}` : '2-BEAT SHIELD',
      pal.paper,
      pal.primary,
      true
    );

    const bi = (state.chart && state.chart.beatInterval) || 0.5;
    if (state.mode === 'hardcore') {
      game.hp = Math.max(0, game.hp - 1);
      r.invulnBeats = 2;
      r.invulnTimer = Math.max(0.75, bi * 2.05);
      if (NS.ui && typeof NS.ui.syncHud === 'function') {
        NS.ui.syncHud(true);
      }
      if (game.hp <= 0) {
        game.failed = true;
        if (NS.ui && typeof NS.ui.finishRun === 'function') {
          NS.ui.finishRun(true);
        }
      }
    } else {
      // 畅玩不断歌 (chill): 2 beats of Prism Shield & NEVER stops the music!
      r.invulnBeats = 2;
      r.invulnTimer = Math.max(0.75, bi * 2.05);
      if (NS.ui && typeof NS.ui.syncHud === 'function') {
        NS.ui.syncHud(true);
      }
    }
  }

  /* ------------------------------------------------------------------ *
   * Song Beat Callback
   * ------------------------------------------------------------------ */
  function onSongBeat(beat, beatIdx) {
    game.beatPulse = 1.0;
    if (beat && beat.isDownbeat) game.downbeatPulse = 1.0;
    game.beatParity = beatIdx & 1;

    const course = getCourse();
    const node = (course && Array.isArray(course.nodes) && course.nodes[beatIdx]) ? course.nodes[beatIdx] : null;
    const section = (node && node.section) || (beat && beat.section) || game.section || 'verse';
    game.section = section;
    game.isFever = !!(
      (node && node.isFever) ||
      (beat && beat.isFever) ||
      section === 'drop'
    );
    game.energy = clamp(
      Number((node && node.energy) != null ? node.energy : (beat && beat.energy) != null ? beat.energy : 0.55),
      0,
      1
    );

    if (game.runner.invulnBeats > 0) {
      game.runner.invulnBeats--;
      if (game.runner.invulnBeats <= 0) {
        game.runner.invulnTimer = 0;
      }
      if (NS.ui && typeof NS.ui.syncHud === 'function') {
        NS.ui.syncHud(true);
      }
    }

    if (NS.ui && typeof NS.ui.syncHud === 'function') {
      NS.ui.syncHud(false);
    }
  }

  /* ------------------------------------------------------------------ *
   * Per-Frame Gameplay Simulation (Audio-Locked, Zero-Drift)
   * ------------------------------------------------------------------ */
  function stepGameplay(dt) {
    const safeDt = clamp(dt || 0.016, 0.001, 0.05);
    const r = game.runner;
    const pal = getPal();
    const course = getCourse();
    const nodes = course && Array.isArray(course.nodes) ? course.nodes : null;

    // 1. Exact Audio-Clock Locked Beat Float & Phase
    game.beatFloat = computeBeatFloat(game.songTime);
    game.beatPhase = ((game.beatFloat % 1) + 1) % 1;
    const dur = Math.max(1, (course && course.duration) || state.duration || 180);
    game.progress = clamp(game.songTime / dur, 0, 1);

    // 2. Smooth 0.092s Ease-Out-Back Lane Spring Transition
    if (r.laneAnimT < 1) {
      r.laneAnimT = Math.min(1, r.laneAnimT + safeDt / r.laneAnimDur);
      const u = r.laneAnimT - 1;
      const c1 = 1.45;
      const c3 = c1 + 1;
      const ease = 1 + c3 * u * u * u + c1 * u * u;
      r.laneVisual = r.laneFrom + (r.lane - r.laneFrom) * ease;
      if (r.laneAnimT >= 1) r.laneVisual = r.lane;
    } else {
      r.laneVisual = r.lane;
    }

    // 3. Synchronize World Coordinates to Exact Track Centerline + Lane
    syncRunnerWorldPosition(game.beatFloat);

    // 4. Fire Buffered Early Input the Instant Perfect Window Arrives
    if (game.actionBuffer) {
      const buf = game.actionBuffer;
      if (game.songTime > buf.expiresAt) {
        game.actionBuffer = null;
      } else if (game.songTime >= buf.targetTime - 0.048) {
        const targetNode = nodes && nodes[buf.targetIdx];
        game.actionBuffer = null;
        if (targetNode && !isNodeActionHandled(targetNode)) {
          if (buf.kind === 'turn') executeTurnAction(targetNode, true);
          else executeJumpAction(targetNode, true);
        }
      }
    }

    // 5. Jump Physics (Parabolic Beat-Locked Jump Pad Arc + Free Rhythmic Hop)
    if (r.jumping) {
      if (!r.jumpIsFreeHop) {
        const span = Math.max(0.35, r.jumpEndBeat - r.jumpStartBeat);
        const t = clamp((game.beatFloat - r.jumpStartBeat) / span, 0, 1);
        if (game.beatFloat >= r.jumpEndBeat || t >= 1) {
          r.jumping = false;
          r.y = 0;
          r.pitchLean = 0;
          r.squash = -0.34;
          if (NS.rigs) {
            if (typeof NS.rigs.spawnRing3D === 'function') {
              NS.rigs.spawnRing3D(r.x, r.baseY, r.z, pal.primaryHex, 2.55);
            }
            if (typeof NS.rigs.spawnShards3D === 'function') {
              NS.rigs.spawnShards3D(r.x, r.baseY + 0.15, r.z, pal.paperHex, 7, 0.72);
            }
          }
          playLandingThumpSfx();
        } else {
          r.y = 4 * t * (1 - t) * r.jumpPeakH;
          r.pitchLean = (0.5 - t) * 0.46;
        }
      } else {
        r.freeHopT += safeDt / Math.max(0.12, r.freeHopDur);
        if (r.freeHopT >= 1) {
          r.jumping = false;
          r.jumpIsFreeHop = false;
          r.y = 0;
          r.pitchLean = 0;
          r.squash = -0.18;
        } else {
          const t = r.freeHopT;
          r.y = 4 * t * (1 - t) * r.jumpPeakH;
          r.pitchLean = (0.5 - t) * 0.24;
        }
      }
    } else {
      r.y = 0;
      r.pitchLean = lerp(r.pitchLean, 0, Math.min(1, safeDt * 14));
    }

    // 6. Spring Decay for Runner Squash, Bank Roll & Shield Timer
    r.squash = lerp(r.squash, 0, Math.min(1, safeDt * 15));
    r.bankRoll = lerp(r.bankRoll, 0, Math.min(1, safeDt * 13));
    if (r.hitFlash > 0) r.hitFlash = Math.max(0, r.hitFlash - safeDt);
    if (r.invulnTimer > 0) {
      r.invulnTimer = Math.max(0, r.invulnTimer - safeDt);
    }

    // 7. Check Missed 90° Turns & Chasm Gap Saves
    if (nodes && nodes.length) {
      const curIdx = clamp(Math.floor(game.beatFloat), 0, nodes.length - 1);
      const scanLo = Math.max(0, curIdx - 2);
      const scanHi = Math.min(nodes.length - 1, curIdx + 1);

      for (let i = scanLo; i <= scanHi; i++) {
        const nd = nodes[i];
        if (!nd) continue;

        // Missed 90-degree turn: gracefully stay on track + register miss
        if (nd.isTurn && !isNodeActionHandled(nd) && game.beatFloat > nd.index + 0.32) {
          nd.handled = true;
          game.handledTurns.add(nd.index);
          r.justTurned = true;
          game.turnWhipBoost = 0.75;
          triggerMissHit('MISSED TURN');
        }
      }

      // Chasm gap check
      const nearestIdx = clamp(Math.round(game.beatFloat), 0, nodes.length - 1);
      const curNode = nodes[nearestIdx];
      r.overGap = !!(curNode && curNode.isGap);

      if (curNode && curNode.isGap && !r.jumping && r.y < 0.28 && r.gapSavedBeat !== curNode.index) {
        r.gapSavedBeat = curNode.index;
        // Find next solid landing tile so runner bounces safely onto the bridge
        let landIdx = curNode.index + 1;
        while (landIdx < nodes.length - 1 && nodes[landIdx].isGap) landIdx++;
        r.jumping = true;
        r.jumpIsFreeHop = false;
        r.jumpStartBeat = game.beatFloat;
        r.jumpEndBeat = Math.max(game.beatFloat + 0.78, landIdx);
        r.jumpPeakH = 2.05;
        triggerMissHit('CHASM');
      }
    }

    // 8. Obstacle Collision Check
    if (course) {
      const obsList = Array.isArray(course.obstacles) ? course.obstacles : null;
      if (obsList && obsList.length) {
        for (let i = 0; i < obsList.length; i++) {
          const obs = obsList[i];
          if (!obs) continue;
          const bIdx = obs.beatIdx != null ? obs.beatIdx : obs.nodeIndex;
          if (Math.abs(bIdx - game.beatFloat) >= 0.24) continue;
          const obsId = obs.id != null ? obs.id : `${bIdx}:${obs.lane}`;
          if (game.hitObstacles.has(obsId)) continue;
          if (Math.abs(r.laneVisual - obs.lane) < 0.42 && r.y < 1.35) {
            game.hitObstacles.add(obsId);
            if (NS.stage && typeof NS.stage.shatterObstacleMesh === 'function') {
              NS.stage.shatterObstacleMesh(obs.id);
            }
            if (NS.rigs) {
              if (typeof NS.rigs.spawnShards3D === 'function') {
                NS.rigs.spawnShards3D(r.x, r.baseY + 0.65, r.z, pal.primaryHex, 18, 1.35);
              }
              if (typeof NS.rigs.spawnRing3D === 'function') {
                NS.rigs.spawnRing3D(r.x, r.baseY, r.z, pal.primaryHex, 2.7);
              }
            }
            triggerMissHit('IMPACT');
          }
        }
      }

      // 9. Resonance Crystal Pickup + Pentatonic Harmonic Chime
      const crystals = Array.isArray(course.crystals) ? course.crystals : null;
      if (crystals && crystals.length) {
        for (let i = 0; i < crystals.length; i++) {
          const c = crystals[i];
          if (!c) continue;
          const bIdx = c.beatIdx != null ? c.beatIdx : c.nodeIndex;
          if (Math.abs(bIdx - game.beatFloat) >= 0.38) continue;
          const cId = c.id != null ? c.id : `${bIdx}:${c.lane}`;
          if (game.collectedCrystals.has(cId)) continue;
          if (Math.abs(r.laneVisual - c.lane) >= 0.62) continue;

          // Elevated apex crystals require runner to be airborne
          const elev = Number(c.yOffset != null ? c.yOffset : (c.isApex ? 2.2 : 0));
          if (elev > 1.0 && r.y < 0.68) continue;

          game.collectedCrystals.add(cId);
          if (NS.stage && typeof NS.stage.collectCrystalMesh === 'function') {
            NS.stage.collectCrystalMesh(c.id);
          }

          game.combo++;
          if (game.combo > game.maxCombo) game.maxCombo = game.combo;
          game.mult = computeMultiplier(game.combo);
          game.crystalsCollected++;

          const feverMult = game.isFever ? 1.5 : 1;
          const pts = Math.round(80 * game.mult * feverMult);
          game.score += pts;

          if (NS.rigs) {
            if (typeof NS.rigs.spawnRing3D === 'function') {
              NS.rigs.spawnRing3D(r.x, r.baseY + r.y, r.z, pal.goldHex, 1.85);
            }
            if (typeof NS.rigs.spawnShards3D === 'function') {
              NS.rigs.spawnShards3D(r.x, r.baseY + r.y + 0.45, r.z, pal.goldHex, 8, 0.85);
            }
          }

          spawnPopup(
            r.x,
            r.baseY + r.y + 1.25,
            r.z,
            `+${pts}`,
            '',
            pal.gold,
            pal.ink,
            false
          );
          playCrystalChimeSfx(game.combo);

          if (NS.ui && typeof NS.ui.bumpComboDom === 'function') {
            NS.ui.bumpComboDom();
          }
          if (NS.ui && typeof NS.ui.syncHud === 'function') {
            NS.ui.syncHud(false);
          }
        }
      }
    }
  }

  /* ------------------------------------------------------------------ *
   * Per-Frame Visual FX & Camera Impulse Decay
   * ------------------------------------------------------------------ */
  function stepFX(dt) {
    const safeDt = clamp(dt || 0.016, 0.001, 0.05);

    if (game.beatPulse > 0) game.beatPulse = Math.max(0, game.beatPulse - safeDt * 3.6);
    if (game.downbeatPulse > 0) game.downbeatPulse = Math.max(0, game.downbeatPulse - safeDt * 2.8);
    if (game.camShake > 0) game.camShake = Math.max(0, game.camShake - safeDt * 2.9);
    if (game.camZoomPunch > 0) game.camZoomPunch = Math.max(0, game.camZoomPunch - safeDt * 3.8);
    if (game.turnWhipBoost > 0) game.turnWhipBoost = Math.max(0, game.turnWhipBoost - safeDt * 2.4);
    if (game.hurtFlash > 0) game.hurtFlash = Math.max(0, game.hurtFlash - safeDt * 1.9);
    if (game.impactFlash > 0) game.impactFlash = Math.max(0, game.impactFlash - safeDt * 2.8);
    if (game.perfectFlash > 0) game.perfectFlash = Math.max(0, game.perfectFlash - safeDt * 2.2);
    game.camRollTarget = lerp(game.camRollTarget, 0, Math.min(1, safeDt * 7.5));

    // Advance floating editorial popups
    for (let i = game.popups.length - 1; i >= 0; i--) {
      const p = game.popups[i];
      p.life -= safeDt;
      if (p.life <= 0) {
        game.popups.splice(i, 1);
        continue;
      }
      p.y += safeDt * 1.45;
      p.scale = lerp(p.scale, 1.0, Math.min(1, safeDt * 14));
    }

    // Advance beat bar pulses
    for (let i = game.railPulses.length - 1; i >= 0; i--) {
      const rp = game.railPulses[i];
      rp.life -= safeDt;
      if (rp.life <= 0) game.railPulses.splice(i, 1);
    }
  }

  NS.game = game;
  NS.combat = {
    game,
    keysHeld,
    resetGameWorld,
    onCourseBuilt,
    handleLaneMove,
    handleActionPress,
    onSongBeat,
    stepGameplay,
    stepFX,
    computeAccuracy,
    computeGrade,
    computeMultiplier,
  };

})(window.__LIZI_GAME_NS = window.__LIZI_GAME_NS || {});

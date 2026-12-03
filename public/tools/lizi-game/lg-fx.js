(function (NS) {
  'use strict';

  const util = NS.util || {};
  const clamp = util.clamp || ((v, lo, hi) => (v < lo ? lo : v > hi ? hi : v));
  const lerp = util.lerp || ((a, b, t) => a + (b - a) * t);
  const lerpAngle = util.lerpAngle || ((a, b, t) => {
    let diff = ((b - a + Math.PI) % (Math.PI * 2)) - Math.PI;
    if (diff < -Math.PI) diff += Math.PI * 2;
    return a + diff * t;
  });

  const state = NS.state || {};
  const game = NS.game;

  /* ------------------------------------------------------------------ *
   * LIZI PULSE · 折光轨迹 — Cinematic Whip-Pan 3D Camera &
   * Clean Minimalist Architectural 2D Overlay (Zero Neon, Zero Blur)
   * ------------------------------------------------------------------ */

  const FONT_DISPLAY = '"Bahnschrift", "DIN Condensed", "Helvetica Neue", "PingFang SC", "Microsoft YaHei", sans-serif';
  const FONT_MONO = '"Cascadia Mono", "SFMono-Regular", Consolas, monospace';

  let rafId = 0;
  let lastFramePerf = 0;
  let viewW = 1280;
  let viewH = 720;
  let viewDpr = 1;
  let fxCtx = null;

  const cam = {
    initialized: false,
    heading: Math.PI,
    posX: 0,
    posY: 6.8,
    posZ: 10.2,
    lookX: 0,
    lookY: 0.9,
    lookZ: -5.5,
    roll: 0,
    fov: 50,
  };

  function getGfx() {
    return (NS.shader && NS.shader.gfx) || NS.gfx || null;
  }

  function getPal() {
    const cur = (NS.palette && NS.palette.current) || {};
    const p5 = (NS.palette && NS.palette.P5) || {};
    return {
      primary: cur.primary || p5.red || '#D94E3B',
      primaryDark: cur.primaryDark || p5.redDark || '#A83324',
      gold: cur.gold || cur.yellow || p5.yellow || '#D9B35C',
      ink: cur.ink || p5.black || '#161820',
      paper: cur.paper || p5.white || '#F4F1EA',
      stone: cur.stone || p5.stone || '#D6D1C7',
      muted: cur.muted || '#8A8D98',
    };
  }

  function worldToScreen(x, y, z) {
    if (NS.stage && typeof NS.stage.worldToScreen === 'function') {
      return NS.stage.worldToScreen(x, y, z);
    }
    const gfx = getGfx();
    if (!gfx || !gfx.camera || !window.THREE) return null;
    if (!gfx.projVec) gfx.projVec = new window.THREE.Vector3();
    gfx.projVec.set(x, y, z).project(gfx.camera);
    if (gfx.projVec.z > 1 || gfx.projVec.z < -1) return null;
    return {
      x: (gfx.projVec.x * 0.5 + 0.5) * viewW,
      y: (-gfx.projVec.y * 0.5 + 0.5) * viewH,
      depth: gfx.projVec.z,
    };
  }

  /* ------------------------------------------------------------------ *
   * HiDPI Canvas Resize
   * ------------------------------------------------------------------ */
  function resizeCanvases() {
    const root = NS.ui && NS.ui.root;
    const dom = NS.ui && NS.ui.dom;
    const gfx = getGfx();
    if (!root || !dom || !dom.glCanvas || !dom.fxCanvas) return;

    const rect = root.getBoundingClientRect();
    const w = Math.max(320, Math.round(rect.width || window.innerWidth));
    const h = Math.max(320, Math.round(rect.height || window.innerHeight));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    viewW = w;
    viewH = h;
    viewDpr = dpr;

    dom.fxCanvas.width = Math.round(w * dpr);
    dom.fxCanvas.height = Math.round(h * dpr);

    if (gfx && gfx.inited && gfx.renderer && gfx.camera) {
      gfx.renderer.setPixelRatio(dpr);
      gfx.renderer.setSize(w, h, false);
      gfx.camera.aspect = w / h;
      gfx.camera.updateProjectionMatrix();
    }
  }

  /* ------------------------------------------------------------------ *
   * 3D Scene & Cinematic Smooth Whip-Pan Follow Camera
   * ------------------------------------------------------------------ */
  function render3DScene(dt) {
    const gfx = getGfx();
    if (!gfx || !gfx.inited || !gfx.renderer || !gfx.scene || !gfx.camera) return;

    const safeDt = clamp(dt || 0.016, 0.001, 0.05);
    const nowS = performance.now() / 1000;
    const bass = (NS.audio && typeof NS.audio.readSpectrumBass === 'function')
      ? NS.audio.readSpectrumBass()
      : 0;
    const pulse = Math.max(game.beatPulse || 0, bass * 0.65);
    const r = game.runner || game.player;

    // 1. Update Living Architectural Bridge World Visuals
    if (NS.stage && typeof NS.stage.updateWorldVisuals === 'function') {
      NS.stage.updateWorldVisuals(game.beatFloat || 0, safeDt, pulse, !!game.isFever, bass);
    }

    // 2. Update Sculpted Prism Core Rig & 3D Extruded Ribbon Trail
    const runnerRig = gfx.runnerRig || gfx.playerRig || null;
    if (NS.rigs && typeof NS.rigs.updateRunnerRig === 'function' && runnerRig && r) {
      NS.rigs.updateRunnerRig(runnerRig, r, safeDt, game.beatPhase || 0, !!game.isFever, game.combo || 0);
    }

    // 3. Step 3D Floor Shockwave Rings & Shattering Shards
    if (NS.rigs && typeof NS.rigs.stepVfx3D === 'function') {
      NS.rigs.stepVfx3D(safeDt);
    }

    // 4. Camera Choreography
    const inLobby = state.phase === 'lobby' || state.phase === 'analyzing';
    if (inLobby || !r) {
      const cx = r ? (r.cx || 0) : 0;
      const cy = r ? (r.cy || 0) : 0;
      const cz = r ? (r.cz || 0) : 0;
      const orbitA = nowS * 0.16;
      const radius = 12.2;
      gfx.camera.position.set(
        cx + Math.sin(orbitA) * radius,
        cy + 7.4 + Math.sin(nowS * 0.6) * 0.3,
        cz + Math.cos(orbitA) * radius - 3.5
      );
      gfx.camera.lookAt(cx, cy + 1.0, cz - 5.0);
      gfx.camera.rotation.z = 0;
      cam.initialized = false;
    } else {
      const targetHeading = Math.atan2(r.dirX || 0, r.dirZ != null ? r.dirZ : -1);
      const isDrop = !!game.isFever || game.section === 'drop';

      if (!cam.initialized || game.cameraSnapNeeded) {
        cam.heading = targetHeading;
        const fx0 = Math.sin(cam.heading);
        const fz0 = Math.cos(cam.heading);
        cam.posX = r.cx - fx0 * 10.2;
        cam.posY = r.baseY + 6.8;
        cam.posZ = r.cz - fz0 * 10.2;
        cam.lookX = r.cx + fx0 * 5.5;
        cam.lookY = r.baseY + 0.9;
        cam.lookZ = r.cz + fz0 * 5.5;
        cam.roll = 0;
        cam.initialized = true;
        game.cameraSnapNeeded = false;
      } else {
        // Silky whip-pan spring (~6.5 base, surging to ~9.2 when nailing a 90° Turn!)
        const whipSpeed = 6.5 + (game.turnWhipBoost || 0) * 2.8;
        const headT = 1 - Math.exp(-whipSpeed * safeDt);
        cam.heading = lerpAngle(cam.heading, targetHeading, headT);
      }

      const fwdX = Math.sin(cam.heading);
      const fwdZ = Math.cos(cam.heading);
      const rightX = Math.cos(cam.heading);
      const rightZ = -Math.sin(cam.heading);

      // Anchor slightly biased toward centerline so lane hops look ultra-clean without horizon nausea
      const anchorX = lerp(r.cx, r.x, 0.36);
      const anchorZ = lerp(r.cz, r.z, 0.36);

      const zoomPunch = (game.camZoomPunch || 0) * 1.1;
      const dropPull = isDrop ? 0.38 : 0;
      const beatDist = pulse * 0.12;
      const dist = 10.2 - zoomPunch - dropPull - beatDist;
      const height = 6.8 + (r.y || 0) * 0.24 - zoomPunch * 0.22;

      const targetPosX = anchorX - fwdX * dist;
      const targetPosY = r.baseY + height;
      const targetPosZ = anchorZ - fwdZ * dist;

      // Look 5.5 units AHEAD along track for generous 2–3s sight-reading clarity
      const targetLookX = anchorX + fwdX * 5.5;
      const targetLookY = r.baseY + 0.85 + (r.y || 0) * 0.14;
      const targetLookZ = anchorZ + fwdZ * 5.5;

      const posLerp = 1 - Math.exp(-11.5 * safeDt);
      const lookLerp = 1 - Math.exp(-13.5 * safeDt);
      cam.posX = lerp(cam.posX, targetPosX, posLerp);
      cam.posY = lerp(cam.posY, targetPosY, posLerp);
      cam.posZ = lerp(cam.posZ, targetPosZ, posLerp);
      cam.lookX = lerp(cam.lookX, targetLookX, lookLerp);
      cam.lookY = lerp(cam.lookY, targetLookY, lookLerp);
      cam.lookZ = lerp(cam.lookZ, targetLookZ, lookLerp);

      // Crisp micro-shake on impact
      let shakeX = 0;
      let shakeY = 0;
      let shakeZ = 0;
      if (game.camShake > 0.001) {
        const amp = game.camShake * 0.36;
        const s1 = Math.sin(nowS * 64);
        const s2 = Math.cos(nowS * 78);
        shakeX = rightX * s1 * amp;
        shakeZ = rightZ * s1 * amp;
        shakeY = s2 * amp * 0.7;
      }

      // Subtle camera bank roll leaning gently into lane hops & 90° turns
      const desiredRoll = clamp((r.bankRoll || 0) * -0.09 + (game.camRollTarget || 0), -0.075, 0.075);
      cam.roll = lerp(cam.roll, desiredRoll, 1 - Math.exp(-10.0 * safeDt));

      // Subtle dynamic FOV breath during 'drop' sections
      const targetFov = 50 + (isDrop ? 2.6 : 0) + pulse * 0.75 - zoomPunch * 1.4;
      if (Math.abs(targetFov - cam.fov) > 0.04) {
        cam.fov = lerp(cam.fov, targetFov, 1 - Math.exp(-8.0 * safeDt));
        gfx.camera.fov = cam.fov;
        gfx.camera.updateProjectionMatrix();
      }

      gfx.camera.position.set(cam.posX + shakeX, cam.posY + shakeY, cam.posZ + shakeZ);
      gfx.camera.lookAt(cam.lookX, cam.lookY, cam.lookZ);
      gfx.camera.rotation.z += cam.roll;
    }

    gfx.renderer.render(gfx.scene, gfx.camera);
  }

  /* ------------------------------------------------------------------ *
   * Clean Minimalist 2D Overlay Helpers (Zero Blur, Crisp Geometry)
   * ------------------------------------------------------------------ */
  function traceDiamond(g, cx, cy, rx, ry) {
    g.beginPath();
    g.moveTo(cx, cy - ry);
    g.lineTo(cx + rx, cy);
    g.lineTo(cx, cy + ry);
    g.lineTo(cx - rx, cy);
    g.closePath();
  }

  function drawDropWindLines(g, pal) {
    const isDrop = !!game.isFever || game.section === 'drop';
    if (!isDrop && (game.energy || 0) < 0.76) return;

    const nowS = performance.now() / 1000;
    const strength = isDrop ? 1.0 : clamp(((game.energy || 0) - 0.76) / 0.24, 0, 0.65);
    const pulse = game.beatPulse || 0;
    const count = 8;

    g.save();
    g.lineCap = 'square';
    for (let i = 0; i < count; i++) {
      const side = (i % 2 === 0) ? -1 : 1;
      const laneFrac = ((i * 0.37 + nowS * (2.6 + pulse * 0.8)) % 1);
      const y = viewH * (0.14 + ((i * 0.113) % 0.72));
      const margin = 16 + (i % 3) * 18;
      const len = 36 + laneFrac * 72 + pulse * 18;
      const xStart = side < 0 ? margin : (viewW - margin);
      const xEnd = xStart - side * len;
      const alpha = Math.sin(laneFrac * Math.PI) * (0.18 + pulse * 0.14) * strength;
      if (alpha <= 0.01) continue;

      g.globalAlpha = alpha;
      g.strokeStyle = (i % 3 === 0) ? pal.primary : pal.paper;
      g.lineWidth = (i % 3 === 0) ? 1.5 : 1.0;
      g.beginPath();
      g.moveTo(xStart, y);
      g.lineTo(xEnd, y + (y - viewH * 0.5) * 0.08);
      g.stroke();
    }
    g.restore();
  }

  function drawFrameAccent(g, pal) {
    if (game.hurtFlash > 0.01) {
      const a = clamp(game.hurtFlash * 1.4, 0, 0.78);
      g.save();
      g.globalAlpha = a;
      g.strokeStyle = pal.primary;
      g.lineWidth = 3;
      g.strokeRect(4, 4, viewW - 8, viewH - 8);
      g.restore();
    } else if (game.perfectFlash > 0.01) {
      const a = clamp(game.perfectFlash * 1.8, 0, 0.48);
      const m = 18;
      const arm = 22;
      g.save();
      g.globalAlpha = a;
      g.strokeStyle = pal.gold;
      g.lineWidth = 1.75;
      g.beginPath();
      // Top-left
      g.moveTo(m + arm, m); g.lineTo(m, m); g.lineTo(m, m + arm);
      // Top-right
      g.moveTo(viewW - m - arm, m); g.lineTo(viewW - m, m); g.lineTo(viewW - m, m + arm);
      // Bottom-left
      g.moveTo(m + arm, viewH - m); g.lineTo(m, viewH - m); g.lineTo(m, viewH - m - arm);
      // Bottom-right
      g.moveTo(viewW - m - arm, viewH - m); g.lineTo(viewW - m, viewH - m); g.lineTo(viewW - m, viewH - m - arm);
      g.stroke();
      g.restore();
    }
  }

  /* ------------------------------------------------------------------ *
   * Upcoming 90° Turn / Jump Pad Projected Sight-Reading Cue
   * ------------------------------------------------------------------ */
  function drawUpcomingActionCues(g, pal) {
    const course = NS.course;
    const nodes = course && Array.isArray(course.nodes) ? course.nodes : null;
    if (!nodes || !nodes.length) return;

    const bf = game.beatFloat || 0;
    const startIdx = clamp(Math.floor(bf) - 1, 0, nodes.length - 1);
    const endIdx = clamp(Math.ceil(bf) + 3, 0, nodes.length - 1);

    for (let i = startIdx; i <= endIdx; i++) {
      const node = nodes[i];
      if (!node || (!node.isTurn && !node.isJump)) continue;
      if (node.handled) continue;
      if (node.isTurn && game.handledTurns && game.handledTurns.has(node.index)) continue;
      if (node.isJump && game.handledJumps && game.handledJumps.has(node.index)) continue;

      const deltaBeats = node.index - bf;
      if (deltaBeats < -0.15 || deltaBeats > 1.75) continue;

      const sc = worldToScreen(node.x, (node.y || 0) + 0.35, node.z);
      if (!sc || !Number.isFinite(sc.x) || !Number.isFinite(sc.y)) continue;

      // Fade in smoothly from 1.75 -> 1.45 beats away, stay crystal clear up to the beat
      const alpha = deltaBeats > 1.45
        ? clamp((1.75 - deltaBeats) / 0.30, 0, 1)
        : clamp((deltaBeats + 0.15) / 0.25, 0, 1);
      if (alpha <= 0.02) continue;

      const normT = clamp(deltaBeats / 1.6, 0, 1);
      const inSweetSpot = Math.abs(deltaBeats) <= 0.24;
      const accentCol = inSweetSpot ? pal.gold : (node.isJump ? pal.gold : pal.primary);

      g.save();
      g.translate(sc.x, sc.y);
      g.globalAlpha = alpha;

      // 1. Shrinking crisp architectural timing ring onto inner target circle
      const targetR = 16;
      const outerR = targetR + normT * 38;

      g.beginPath();
      g.arc(0, 0, targetR, 0, Math.PI * 2);
      g.strokeStyle = pal.paper;
      g.lineWidth = 1.4;
      g.stroke();

      g.beginPath();
      g.arc(0, 0, outerR, 0, Math.PI * 2);
      g.strokeStyle = pal.ink;
      g.lineWidth = 3.2;
      g.stroke();
      g.strokeStyle = accentCol;
      g.lineWidth = 1.6;
      g.stroke();

      // Inner tiny geometric diamond anchor
      traceDiamond(g, 0, 0, inSweetSpot ? 6.5 : 4.5, inSweetSpot ? 6.5 : 4.5);
      g.fillStyle = accentCol;
      g.fill();
      g.strokeStyle = pal.ink;
      g.lineWidth = 1.2;
      g.stroke();

      // 2. Minimal editorial prompt tag directly above the ring
      const label = node.isJump
        ? '⇪ JUMP'
        : ((node.turnDir || 1) < 0 ? '↰ TURN' : '↱ TURN');
      const showKeyHint = bf < 14;
      const pillW = showKeyHint ? 92 : 76;
      const pillH = showKeyHint ? 30 : 20;
      const pillY = -36;

      // Hard crisp offset shadow (no blur)
      g.fillStyle = pal.ink;
      g.fillRect(-pillW * 0.5 + 2, pillY - pillH * 0.5 + 2, pillW, pillH);

      // Matte obsidian tag surface + thin accent top rule
      g.fillStyle = pal.ink;
      g.fillRect(-pillW * 0.5, pillY - pillH * 0.5, pillW, pillH);
      g.fillStyle = accentCol;
      g.fillRect(-pillW * 0.5, pillY - pillH * 0.5, pillW, 2.5);
      g.strokeStyle = pal.paper;
      g.lineWidth = 1;
      g.strokeRect(-pillW * 0.5, pillY - pillH * 0.5, pillW, pillH);

      g.fillStyle = inSweetSpot ? pal.gold : pal.paper;
      g.font = `700 11px ${FONT_MONO}`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(label, 0, showKeyHint ? (pillY - 4) : (pillY + 1));

      if (showKeyHint) {
        g.fillStyle = pal.stone;
        g.font = `600 8.5px ${FONT_MONO}`;
        g.fillText('SPACE', 0, pillY + 8.5);
      }

      g.restore();
    }
  }

  /* ------------------------------------------------------------------ *
   * Floating Editorial Popups
   * ------------------------------------------------------------------ */
  function drawFloatingPopups(g, pal) {
    if (!Array.isArray(game.popups) || !game.popups.length) return;

    for (let i = 0; i < game.popups.length; i++) {
      const p = game.popups[i];
      const sc = worldToScreen(p.x, p.y, p.z);
      if (!sc || !Number.isFinite(sc.x) || !Number.isFinite(sc.y)) continue;

      const t = clamp(p.life / Math.max(0.001, p.maxLife), 0, 1);
      const alpha = t < 0.25 ? (t / 0.25) : 1;

      g.save();
      g.translate(sc.x, sc.y);
      g.scale(p.scale || 1, p.scale || 1);
      g.globalAlpha = clamp(alpha, 0, 1);

      if (p.isHighlight) {
        g.font = `800 13px ${FONT_DISPLAY}`;
        const textW = g.measureText(p.text).width;
        const padX = 12;
        const boxW = Math.max(76, textW + padX * 2);
        const boxH = p.sub ? 30 : 22;

        // Hard crisp offset rule
        g.fillStyle = pal.ink;
        g.fillRect(-boxW * 0.5 + 2.5, -boxH * 0.5 + 2.5, boxW, boxH);

        // Obsidian editorial plate + left razor accent strip
        g.fillStyle = p.bg || pal.ink;
        g.fillRect(-boxW * 0.5, -boxH * 0.5, boxW, boxH);
        g.fillStyle = p.color || pal.gold;
        g.fillRect(-boxW * 0.5, -boxH * 0.5, 3.5, boxH);
        g.strokeStyle = pal.paper;
        g.lineWidth = 1;
        g.strokeRect(-boxW * 0.5, -boxH * 0.5, boxW, boxH);

        g.fillStyle = p.color || pal.paper;
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText(p.text, 1.5, p.sub ? -4.5 : 0.5);

        if (p.sub) {
          g.fillStyle = pal.stone;
          g.font = `700 9.5px ${FONT_MONO}`;
          g.fillText(p.sub, 1.5, 8);
        }
      } else {
        // Minimal crisp floating score pip (+80 etc.)
        g.font = `700 13px ${FONT_MONO}`;
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillStyle = pal.ink;
        g.fillText(p.text, 1.2, 1.2);
        g.fillStyle = p.color || pal.gold;
        g.fillText(p.text, 0, 0);
      }

      g.restore();
    }
  }

  /* ------------------------------------------------------------------ *
   * Minimalist Bottom Architectural Beat Pulse Bar
   * ------------------------------------------------------------------ */
  function drawMinimalBeatBar(g, pal) {
    const cx = viewW * 0.5;
    const cy = viewH - 42;
    const halfW = Math.min(176, viewW * 0.20);
    const pulse = game.beatPulse || 0;
    const lookAheadSec = 1.35;

    g.save();
    g.translate(cx, cy);

    // 1. Subtle architectural track hairline & end ticks
    g.strokeStyle = 'rgba(22, 24, 32, 0.55)';
    g.lineWidth = 3;
    g.beginPath();
    g.moveTo(-halfW, 0);
    g.lineTo(halfW, 0);
    g.stroke();

    g.strokeStyle = 'rgba(244, 241, 234, 0.45)';
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(-halfW, 0);
    g.lineTo(halfW, 0);
    g.moveTo(-halfW, -5);
    g.lineTo(-halfW, 5);
    g.moveTo(halfW, -5);
    g.lineTo(halfW, 5);
    g.stroke();

    // 2. Symmetrical Gliding Beat Ticks synced strictly to chart.beats
    const beats = state.chart && Array.isArray(state.chart.beats) ? state.chart.beats : null;
    const nowT = state.phase === 'countdown'
      ? (game.virtualBeatTime || 0)
      : (game.songTime || 0);

    if (beats && beats.length && state.phase === 'playing') {
      // Binary search first beat >= nowT - 0.05
      let lo = 0;
      let hi = beats.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (beats[mid].time < nowT - 0.05) lo = mid + 1;
        else hi = mid;
      }

      for (let i = lo; i < beats.length; i++) {
        const b = beats[i];
        const dtB = b.time - nowT;
        if (dtB > lookAheadSec) break;
        if (dtB < -0.02) continue;

        const frac = clamp(dtB / lookAheadSec, 0, 1);
        const xOff = frac * halfW;
        const fade = Math.sin(clamp(1 - frac, 0, 1) * Math.PI * 0.5);
        const isDown = !!b.isDownbeat;
        const tickH = isDown ? 9.5 : 5.5;

        g.save();
        g.globalAlpha = clamp(fade * 0.92, 0.08, 0.95);
        g.strokeStyle = pal.ink;
        g.lineWidth = isDown ? 3.5 : 2.5;
        g.beginPath();
        g.moveTo(-xOff, -tickH);
        g.lineTo(-xOff, tickH);
        g.moveTo(xOff, -tickH);
        g.lineTo(xOff, tickH);
        g.stroke();

        g.strokeStyle = isDown ? pal.gold : pal.paper;
        g.lineWidth = isDown ? 1.8 : 1.1;
        g.beginPath();
        g.moveTo(-xOff, -tickH);
        g.lineTo(-xOff, tickH);
        g.moveTo(xOff, -tickH);
        g.lineTo(xOff, tickH);
        g.stroke();
        g.restore();
      }
    } else if (state.phase === 'countdown') {
      // Clean symmetrical countdown ticks
      const phase = clamp(game.beatPhase || 0, 0, 1);
      for (let k = 0; k < 2; k++) {
        const frac = clamp((1 - phase + k) / 2.2, 0, 1);
        const xOff = frac * halfW;
        g.strokeStyle = pal.paper;
        g.lineWidth = 1.4;
        g.beginPath();
        g.moveTo(-xOff, -6);
        g.lineTo(-xOff, 6);
        g.moveTo(xOff, -6);
        g.lineTo(xOff, 6);
        g.stroke();
      }
    }

    // 3. Expanding Rail Pulse Rings on Perfect/Great hits
    if (Array.isArray(game.railPulses)) {
      for (let i = 0; i < game.railPulses.length; i++) {
        const rp = game.railPulses[i];
        const t = clamp(rp.life / Math.max(0.001, rp.maxLife), 0, 1);
        const dSize = 9 + (1 - t) * 16;
        g.save();
        g.globalAlpha = t * 0.85;
        traceDiamond(g, 0, 0, dSize, dSize);
        g.strokeStyle = rp.color || pal.gold;
        g.lineWidth = 1.6;
        g.stroke();
        g.restore();
      }
    }

    // 4. Fine Geometric Center Diamond Pulse
    const outerD = 9.5 + pulse * 4.5;
    traceDiamond(g, 0, 0, outerD, outerD);
    g.strokeStyle = pal.ink;
    g.lineWidth = 3;
    g.stroke();
    g.strokeStyle = game.isFever ? pal.gold : pal.paper;
    g.lineWidth = 1.25;
    g.stroke();

    const coreD = 5.5 + pulse * 2.2;
    traceDiamond(g, 0, 0, coreD, coreD);
    g.fillStyle = game.isFever ? pal.gold : pal.primary;
    g.fill();
    g.strokeStyle = pal.ink;
    g.lineWidth = 1.2;
    g.stroke();

    traceDiamond(g, 0, 0, 2.0, 2.0);
    g.fillStyle = pal.paper;
    g.fill();

    g.restore();
  }

  /* ------------------------------------------------------------------ *
   * Master 2D Overlay Render Pass
   * ------------------------------------------------------------------ */
  function render2DOverlay() {
    if (!fxCtx) return;
    const g = fxCtx;
    g.save();
    g.setTransform(viewDpr, 0, 0, viewDpr, 0, 0);
    g.clearRect(0, 0, viewW, viewH);

    const activeStage = state.phase === 'playing' || state.phase === 'countdown' || state.phase === 'paused';
    if (!activeStage) {
      g.restore();
      return;
    }

    const pal = getPal();

    // 1. Subtle Crisp Edge Wind-Lines during Drop / High Energy
    drawDropWindLines(g, pal);

    // 2. Crisp Frame Accent on Hurt or Perfect
    drawFrameAccent(g, pal);

    // 3. Projected Upcoming 90° Turn / Jump Pad Prompts
    if (state.phase === 'playing') {
      drawUpcomingActionCues(g, pal);
    }

    // 4. Floating Editorial Popups
    drawFloatingPopups(g, pal);

    // 5. Minimalist Bottom Architectural Beat Pulse Bar
    drawMinimalBeatBar(g, pal);

    g.restore();
  }

  NS.fx = {
    resizeCanvases,
    render3DScene,
    render2DOverlay,
    get viewW() { return viewW; },
    set viewW(v) { if (Number.isFinite(v)) viewW = v; },
    get viewH() { return viewH; },
    set viewH(v) { if (Number.isFinite(v)) viewH = v; },
    get rafId() { return rafId; },
    set rafId(v) { rafId = v; },
    get lastFramePerf() { return lastFramePerf; },
    set lastFramePerf(v) { lastFramePerf = v; },
    get fxCtx() { return fxCtx; },
    set fxCtx(v) { fxCtx = v; },
  };

})(window.__LIZI_GAME_NS = window.__LIZI_GAME_NS || {});

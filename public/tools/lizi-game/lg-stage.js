(function (NS) {
  'use strict';

  const { TILE_LEN, LANE_WIDTH } = NS.CONST;
  const { gfx, makeArchitecturalMat, addCrispEdges } = NS.shader;

  /* ------------------------------------------------------------------ *
   * Safe Helpers & Deterministic PRNG
   * ------------------------------------------------------------------ */
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const lerp = (a, b, t) => a + (b - a) * t;

  function easeOutBack(t) {
    const x = clamp(t, 0, 1);
    const c1 = 1.32;
    const c3 = c1 + 1;
    return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
  }

  function createSeededRng(seedInt) {
    let s = (seedInt >>> 0) || 0x6D2B79F5;
    return function nextRand() {
      s = (s + 0x6D2B79F5) >>> 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function headingVectors(heading) {
    if (heading === 1) {
      return { dirX: 1, dirZ: 0, rightX: 0, rightZ: 1 };
    }
    return { dirX: 0, dirZ: -1, rightX: 1, rightZ: 0 };
  }

  function getSectionTheme(section) {
    if (NS.palette && typeof NS.palette.getSectionTheme === 'function') {
      return NS.palette.getSectionTheme(section);
    }
    return {
      name: section || 'intro',
      skyTopHex: 0xDCE5F0,
      skyBotHex: 0xF6EFE6,
      fogHex: 0xEAE5DD,
      tileAHex: 0xF6F3EC,
      tileBHex: 0xE6E0D5,
      sideHex: 0xB8B2A6,
      archHex: 0xFFFFFF,
      accentHex: 0xE84A27,
      accentDarkHex: 0xB83316,
      goldHex: 0xF5C443,
      sunHex: 0xFFF8EA,
      sunHaloHex: 0xF5DEC0,
      hemiSkyHex: 0xF0F5FC,
      hemiGroundHex: 0xD0C8BA,
      dirLightHex: 0xFFF9F0,
      dirIntensity: 1.18,
      hemiIntensity: 0.78,
      fogDensity: 0.0082,
      cloudHex: 0xFFFFFF,
      monumentAHex: 0xEFEAE0,
      monumentBHex: 0xD9D2C5,
      edgeHex: 0x262B36,
      edgeOpacity: 0.24,
      isDark: false,
    };
  }

  /* ------------------------------------------------------------------ *
   * A. Deterministic Monotonic Zig-Zag Course Generator
   * Strictly progresses along (+X, -Z) so it NEVER self-intersects.
   * ------------------------------------------------------------------ */
  function buildCourseFromChart(chart) {
    const rawBeats = (chart && Array.isArray(chart.beats) && chart.beats.length > 0)
      ? chart.beats
      : [];

    const bpm = (chart && Number.isFinite(chart.bpm) && chart.bpm > 0) ? chart.bpm : 120;
    const beatInterval = (chart && Number.isFinite(chart.beatInterval) && chart.beatInterval > 0)
      ? chart.beatInterval
      : (60 / bpm);

    // Build fallback minimal beats array if caller passes an empty chart
    const beats = rawBeats.length > 0 ? rawBeats : Array.from({ length: 32 }, (_, idx) => ({
      index: idx,
      time: idx * beatInterval,
      energy: 0.5,
      kick: idx % 4 === 0 ? 0.85 : 0.4,
      snare: idx % 2 === 1 ? 0.65 : 0.25,
      section: idx < 6 ? 'intro' : idx < 20 ? 'verse' : 'outro',
      isDownbeat: idx % 4 === 0,
      isStrong: idx % 4 === 0,
      isFever: false,
    }));

    const n = beats.length;
    const duration = (chart && Number.isFinite(chart.duration) && chart.duration > 0)
      ? chart.duration
      : n * beatInterval;

    // Seed PRNG deterministically from song properties
    let seed = (Math.round(bpm * 100) * 2654435761) ^ (n * 2246822519);
    for (let k = 0; k < Math.min(n, 16); k++) {
      seed = ((seed << 5) - seed + Math.round((beats[k].energy || 0.5) * 1000)) | 0;
    }
    const rng = createSeededRng(seed);

    // Pre-allocate node shells
    const nodes = new Array(n);
    for (let i = 0; i < n; i++) {
      const b = beats[i] || {};
      const sec = b.section || (b.isFever ? 'drop' : (i < 6 ? 'intro' : 'verse'));
      nodes[i] = {
        index: i,
        beatIdx: i,
        time: Number.isFinite(b.time) ? b.time : i * beatInterval,
        section: sec,
        energy: clamp(Number.isFinite(b.energy) ? b.energy : 0.5, 0, 1),
        kick: clamp(Number.isFinite(b.kick) ? b.kick : (i % 4 === 0 ? 0.8 : 0.35), 0, 1),
        snare: clamp(Number.isFinite(b.snare) ? b.snare : 0.35, 0, 1),
        isDownbeat: !!b.isDownbeat || (i % 4 === 0),
        isStrong: !!b.isStrong || (i % 4 === 0),
        isFever: !!b.isFever || sec === 'drop',
        inHeading: 0,
        outHeading: 0,
        heading: 0,
        dirX: 0,
        dirZ: -1,
        rightX: 1,
        rightZ: 0,
        x: 0,
        y: 0,
        z: 0,
        isTurn: false,
        turnDir: 0,
        isJump: false,
        jumpSpan: 0,
        isGap: false,
        isLanding: false,
        safeLane: 1,
        obstacles: [],
        obstacleObjs: [],
        crystalLane: -1,
        crystalObj: null,
        hasArch: false,
        scenerySeed: Math.floor(rng() * 100000),
      };
    }

    // Pass 1: Place 90° Phrase Pivot Corners on musical phrase boundaries
    const turnIndices = [];
    let lastTurn = 0;
    for (let i = 9; i <= n - 6; i++) {
      const node = nodes[i];
      const prevSec = nodes[i - 1].section;
      const sinceTurn = i - lastTurn;
      if (sinceTurn < 8) continue;

      const enteredKeySection = (node.section !== prevSec)
        && (node.section === 'verse' || node.section === 'drop');
      const phraseBoundary = (sinceTurn >= 16 && (node.isDownbeat || (i % 4 === 0) || sinceTurn >= 18))
        || (sinceTurn >= 12 && node.section === 'drop' && node.isDownbeat && rng() < 0.35);

      if (enteredKeySection || phraseBoundary) {
        node.isTurn = true;
        turnIndices.push(i);
        lastTurn = i;
      }
    }

    // Pass 2: Place Beat Jump Gaps (spaced >= 6 beats from turns & previous jumps)
    const jumps = [];
    let lastJump = -100;
    function isFarFromAllTurns(idx) {
      for (let t = 0; t < turnIndices.length; t++) {
        const ti = turnIndices[t];
        // Ensure takeoff (idx), chasm (idx+1), and landing (idx+2) stay cleanly clear of every turn
        if (Math.abs(idx - ti) < 6) return false;
        if (Math.abs((idx + 2) - ti) < 4) return false;
      }
      return true;
    }

    for (let i = 7; i <= n - 5; i++) {
      const node = nodes[i];
      if (node.isTurn) continue;
      const sinceJump = i - lastJump;
      if (sinceJump < 6) continue;
      if (!isFarFromAllTurns(i)) continue;

      const sec = node.section;
      if (sec === 'intro' || sec === 'outro') continue;

      const strongBeat = node.isDownbeat || node.kick >= 0.66 || node.isStrong;
      if (!strongBeat) continue;

      let shouldJump = false;
      if (sec === 'drop') {
        shouldJump = sinceJump >= 6 && (sinceJump >= 8 || node.kick >= 0.62 || rng() < 0.65);
      } else if (sec === 'verse') {
        shouldJump = sinceJump >= 8 && (sinceJump >= 12 || rng() < 0.55);
      } else if (sec === 'buildup') {
        shouldJump = sinceJump >= 10 && rng() < 0.45;
      }

      if (shouldJump) {
        node.isJump = true;
        node.jumpSpan = 2;
        nodes[i + 1].isGap = true;
        nodes[i + 2].isLanding = true;
        lastJump = i;
        jumps.push({ beatIdx: i, landBeatIdx: i + 2, x: 0, z: 0 });
      }
    }

    // Pass 3: Walk monotonic orthogonal coordinates (strictly +X or -Z)
    const turns = [];
    let curHeading = 0; // Starts heading North (-Z)
    let cx = 0;
    let cz = 0;
    for (let i = 0; i < n; i++) {
      const node = nodes[i];
      node.x = cx;
      node.y = 0;
      node.z = cz;
      node.inHeading = curHeading;

      if (node.isTurn) {
        const nextHeading = curHeading === 0 ? 1 : 0;
        node.turnDir = curHeading === 0 ? 1 : -1; // 0->1 Right (+1), 1->0 Left (-1)
        curHeading = nextHeading;
        turns.push({
          beatIdx: i,
          turnDir: node.turnDir,
          headingBefore: node.inHeading,
          headingAfter: curHeading,
          x: cx,
          z: cz,
        });
      } else {
        node.turnDir = 0;
      }

      node.outHeading = curHeading;
      node.heading = curHeading;
      const vecs = headingVectors(curHeading);
      node.dirX = vecs.dirX;
      node.dirZ = vecs.dirZ;
      node.rightX = vecs.rightX;
      node.rightZ = vecs.rightZ;

      cx += vecs.dirX * TILE_LEN;
      cz += vecs.dirZ * TILE_LEN;
    }

    // Fill jump world coordinates now that nodes have positions
    for (let j = 0; j < jumps.length; j++) {
      const jn = nodes[jumps[j].beatIdx];
      jumps[j].x = jn.x;
      jumps[j].z = jn.z;
    }

    // Pass 4: SafeLane Flow, Sculptural Monolith Obstacles & Resonance Crystals
    const obstacles = [];
    const crystals = [];
    const obstaclesByBeat = new Array(n);
    const crystalsByBeat = new Array(n);
    for (let i = 0; i < n; i++) {
      obstaclesByBeat[i] = [];
      crystalsByBeat[i] = null;
    }

    let safeLane = 1;
    let beatsSinceObs = 10;
    let obsIdSeq = 1;
    let crystalIdSeq = 1;
    let crystalBurstLeft = 0;
    let crystalRestLeft = 0;

    function isNearTurn(idx) {
      return nodes[idx].isTurn
        || (idx > 0 && nodes[idx - 1].isTurn)
        || (idx + 1 < n && nodes[idx + 1].isTurn);
    }

    function pickNextSafeLane(cur, preferChange) {
      const options = [];
      for (let lane = 0; lane <= 2; lane++) {
        if (Math.abs(lane - cur) <= 1) options.push(lane);
      }
      if (preferChange && options.length > 1) {
        const shifted = options.filter((l) => l !== cur);
        return shifted[Math.floor(rng() * shifted.length)];
      }
      return options[Math.floor(rng() * options.length)];
    }

    function pickObstacleKind(section, energy, laneIdx) {
      const r = rng();
      if (section === 'intro' || section === 'outro') {
        return r < 0.72 ? 'monolith' : 'prism';
      }
      if (section === 'buildup') {
        return r < 0.55 ? 'gate' : 'monolith';
      }
      if (section === 'drop') {
        if (r < 0.38) return 'prism';
        if (r < 0.72) return 'gate';
        return 'monolith';
      }
      // verse
      if (energy > 0.65 && laneIdx === 1) return 'prism';
      return r < 0.52 ? 'monolith' : (r < 0.80 ? 'prism' : 'gate');
    }

    function addCrystal(node, lane, yPos) {
      const lat = (lane - 1) * LANE_WIDTH;
      const obj = {
        id: `cry_${crystalIdSeq++}`,
        beatIdx: node.beatIdx,
        lane,
        x: node.x + node.rightX * lat,
        y: yPos,
        z: node.z + node.rightZ * lat,
        collected: false,
        mesh: null,
      };
      node.crystalLane = lane;
      node.crystalObj = obj;
      crystals.push(obj);
      crystalsByBeat[node.beatIdx] = obj;
    }

    function addObstacle(node, lane, kind) {
      const lat = (lane - 1) * LANE_WIDTH;
      const obj = {
        id: `obs_${obsIdSeq++}`,
        beatIdx: node.beatIdx,
        lane,
        kind,
        x: node.x + node.rightX * lat,
        y: 0,
        z: node.z + node.rightZ * lat,
        hit: false,
        mesh: null,
      };
      node.obstacles.push(lane);
      node.obstacleObjs.push(obj);
      obstacles.push(obj);
      obstaclesByBeat[node.beatIdx].push(obj);
    }

    for (let i = 0; i < n; i++) {
      const node = nodes[i];
      const sec = node.section;

      // Determine portal arches (every 8 beats on clean straight sections)
      if (
        i >= 8
        && i % 8 === 0
        && !node.isTurn
        && !node.isGap
        && !node.isJump
        && !isNearTurn(i)
      ) {
        node.hasArch = true;
      }

      // Warmup runway (beats 0..5): open center groove with welcoming golden crystals
      if (i <= 5) {
        safeLane = 1;
        node.safeLane = 1;
        if (i >= 1) {
          addCrystal(node, 1, 0.88);
        }
        beatsSinceObs++;
        continue;
      }

      // Around 90° pivot turns: guide safeLane smoothly to center (1), zero obstacles
      const turnApproaching = (i + 2 < n && nodes[i + 2].isTurn) || (i + 1 < n && nodes[i + 1].isTurn);
      if (turnApproaching || isNearTurn(i)) {
        if (safeLane < 1) safeLane = 1;
        else if (safeLane > 1) safeLane = 1;
        node.safeLane = safeLane;
        if (node.isTurn) {
          addCrystal(node, 1, 0.96);
        }
        beatsSinceObs++;
        continue;
      }

      // Around Beat Jump Gaps (takeoff, chasm, landing): zero obstacles, floating apex crystal!
      if (node.isJump || node.isGap || node.isLanding) {
        node.safeLane = safeLane;
        if (node.isGap) {
          addCrystal(node, safeLane, 2.38);
        }
        beatsSinceObs++;
        continue;
      }

      // Normal gameplay beat: decide obstacle placement & smooth safeLane weave (|delta| <= 1)
      let wantObsCount = 0;
      if (sec === 'intro' || sec === 'outro') {
        if (beatsSinceObs >= 6 || (beatsSinceObs >= 4 && rng() < 0.45)) {
          wantObsCount = 1;
        }
      } else if (sec === 'verse') {
        if (beatsSinceObs >= 3 || (beatsSinceObs >= 2 && (node.isStrong || rng() < 0.55))) {
          wantObsCount = 1;
        }
      } else if (sec === 'buildup') {
        if (beatsSinceObs >= 2) {
          wantObsCount = 2; // Dramatic 1-lane crystal corridor building tension!
        }
      } else if (sec === 'drop') {
        if (beatsSinceObs >= 2) {
          wantObsCount = (node.energy >= 0.70 || node.isDownbeat || rng() < 0.52) ? 2 : 1;
        }
      } else {
        if (beatsSinceObs >= 3) wantObsCount = 1;
      }

      if (wantObsCount > 0) {
        // Step safeLane by at most ±1 so every move is a crisp, fair 1-tap weave
        const preferShift = (sec === 'drop' || sec === 'verse' || sec === 'buildup') && rng() < 0.74;
        safeLane = pickNextSafeLane(safeLane, preferShift);
        node.safeLane = safeLane;

        const blockedCandidates = [0, 1, 2].filter((l) => l !== safeLane);
        if (wantObsCount >= 2) {
          for (let bIdx = 0; bIdx < blockedCandidates.length; bIdx++) {
            const lane = blockedCandidates[bIdx];
            addObstacle(node, lane, pickObstacleKind(sec, node.energy, lane));
          }
        } else {
          // Pick 1 blocked lane (prefer the lane player was previously on or adjacent for crisp weaving)
          const lane = blockedCandidates[Math.floor(rng() * blockedCandidates.length)];
          addObstacle(node, lane, pickObstacleKind(sec, node.energy, lane));
        }
        beatsSinceObs = 0;
      } else {
        node.safeLane = safeLane;
        beatsSinceObs++;
      }

      // Resonance Crystal rhythmic clusters (3–5 beats ON, 2–3 beats OFF, always ON in buildup!)
      if (sec === 'buildup') {
        addCrystal(node, safeLane, 0.88);
      } else {
        if (crystalBurstLeft > 0) {
          addCrystal(node, safeLane, 0.88);
          crystalBurstLeft--;
          if (crystalBurstLeft === 0) {
            crystalRestLeft = 2 + Math.floor(rng() * 2); // 2..3 beat rest
          }
        } else if (crystalRestLeft > 0) {
          crystalRestLeft--;
        } else {
          crystalBurstLeft = 3 + Math.floor(rng() * 3); // 3..5 beat cluster
          addCrystal(node, safeLane, 0.88);
          crystalBurstLeft--;
        }
      }
    }

    const course = {
      bpm,
      beatInterval,
      duration,
      totalBeats: n,
      nodes,
      obstacles,
      crystals,
      turns,
      jumps,
      obstaclesByBeat,
      crystalsByBeat,
    };

    NS.course = course;

    // If Three.js scene is live, reset meshes and mount the initial visible horizon immediately
    if (gfx.inited) {
      clearCourseMeshes();
      const firstSec = nodes[0] ? nodes[0].section : 'intro';
      snapAtmosphereToSection(firstSec);
      updateWorldVisuals(0, 0.016, 0, 0, firstSec);
    }

    return course;
  }

  /* ------------------------------------------------------------------ *
   * B. Smooth Course Sampler (Zero NaNs, Guaranteed Finite)
   * ------------------------------------------------------------------ */
  function sampleCourseAtBeat(beatFloat) {
    const course = NS.course;
    if (!course || !Array.isArray(course.nodes) || course.nodes.length === 0) {
      return {
        x: 0,
        y: 0,
        z: 0,
        dirX: 0,
        dirZ: -1,
        rightX: 1,
        rightZ: 0,
        nodeIdx: 0,
        frac: 0,
        section: 'intro',
        isGap: false,
        isTurn: false,
        isJump: false,
        heading: 0,
      };
    }

    const nodes = course.nodes;
    const maxIdx = nodes.length - 1;
    const safeBeat = Number.isFinite(beatFloat) ? clamp(beatFloat, 0, maxIdx) : 0;
    const i = Math.min(Math.floor(safeBeat), maxIdx);
    const iNext = Math.min(i + 1, maxIdx);
    const frac = safeBeat - i;

    const n0 = nodes[i];
    const n1 = nodes[iNext];

    return {
      x: lerp(n0.x, n1.x, frac),
      y: lerp(n0.y, n1.y, frac),
      z: lerp(n0.z, n1.z, frac),
      dirX: n0.dirX,
      dirZ: n0.dirZ,
      rightX: n0.rightX,
      rightZ: n0.rightZ,
      nodeIdx: i,
      frac,
      section: n0.section,
      isGap: !!n0.isGap,
      isTurn: !!n0.isTurn,
      isJump: !!n0.isJump,
      heading: n0.outHeading,
    };
  }

  /* ------------------------------------------------------------------ *
   * Shared Geometries & Architectural Materials Cache
   * ------------------------------------------------------------------ */
  let geoCache = null;

  function ensureGeoCache(THREE) {
    if (geoCache) return geoCache;
    const bridgeW = LANE_WIDTH * 3 + 0.08; // 5.33
    const fullLen = TILE_LEN;              // 3.40
    const trimLen = 2.30;                  // seamlessly butts against 5.6x5.6 pivot plaza!

    const mk = (geo, threshold = 25) => ({
      geo,
      edges: new THREE.EdgesGeometry(geo, threshold),
    });

    geoCache = {
      // Bridge decks
      tileFull: mk(new THREE.BoxGeometry(bridgeW, 0.46, fullLen)),
      tileTrim: mk(new THREE.BoxGeometry(bridgeW, 0.46, trimLen)),
      tileKeelFull: mk(new THREE.BoxGeometry(bridgeW - 0.64, 0.42, fullLen - 0.04)),
      tileKeelTrim: mk(new THREE.BoxGeometry(bridgeW - 0.64, 0.42, trimLen - 0.04)),
      curbFull: mk(new THREE.BoxGeometry(0.14, 0.11, fullLen)),
      curbTrim: mk(new THREE.BoxGeometry(0.14, 0.11, trimLen)),
      laneStripFull: new THREE.BoxGeometry(0.055, 0.016, fullLen - 0.12),
      laneStripTrim: new THREE.BoxGeometry(0.055, 0.016, trimLen - 0.12),

      // 90° Pivot Plaza (5.6 x 5.6)
      plazaTop: mk(new THREE.BoxGeometry(5.6, 0.54, 5.6)),
      plazaUnder: mk(new THREE.BoxGeometry(4.6, 0.52, 4.6)),
      plazaInlay: new THREE.BoxGeometry(4.3, 0.02, 4.3),
      chevronArm: new THREE.BoxGeometry(0.28, 0.032, 1.35),
      cornerPillarBase: mk(new THREE.BoxGeometry(0.76, 0.9, 0.76)),
      cornerPillarShaft: mk(new THREE.BoxGeometry(0.52, 3.3, 0.52)),
      cornerFinial: mk(new THREE.OctahedronGeometry(0.32, 0), 15),

      // Spring-Ramp Jump Pad
      rampDeck: mk(new THREE.BoxGeometry(bridgeW - 0.34, 0.18, 2.45)),
      rampBar: new THREE.BoxGeometry(bridgeW - 0.56, 0.045, 0.22),
      gapDepthRing: mk(new THREE.BoxGeometry(3.2, 0.22, 1.2)),

      // Grand Portal Arch (spans cleanly over all 3 lanes!)
      archCol: mk(new THREE.BoxGeometry(0.72, 6.2, 0.86)),
      archBase: mk(new THREE.BoxGeometry(1.12, 0.95, 1.18)),
      archLintel: mk(new THREE.BoxGeometry(7.9, 0.74, 0.94)),
      archCrown: mk(new THREE.BoxGeometry(8.35, 0.24, 1.12)),
      archKeystone: mk(new THREE.OctahedronGeometry(0.46, 0), 15),

      // Sculptural Obstacles
      obsMonolithBase: mk(new THREE.BoxGeometry(1.32, 0.32, 0.98)),
      obsMonolithBody: mk(new THREE.BoxGeometry(1.14, 1.95, 0.78)),
      obsMonolithCrown: mk(new THREE.BoxGeometry(0.88, 0.38, 0.62)),
      obsMonolithSash: new THREE.BoxGeometry(1.18, 0.22, 0.82),

      obsGatePillar: mk(new THREE.BoxGeometry(0.34, 2.25, 0.66)),
      obsGateLintel: mk(new THREE.BoxGeometry(1.36, 0.38, 0.74)),
      obsGateCore: new THREE.BoxGeometry(0.62, 1.65, 0.24),

      obsPrismBase: mk(new THREE.BoxGeometry(1.24, 0.34, 1.10)),
      obsPrismBody: mk(new THREE.CylinderGeometry(0.18, 0.64, 2.05, 4), 15),
      obsPrismCollar: new THREE.BoxGeometry(0.96, 0.16, 0.96),

      // Resonance Crystal
      crystalCore: mk(new THREE.OctahedronGeometry(0.40, 0), 15),
      crystalHalo: new THREE.TorusGeometry(0.56, 0.028, 4, 4),

      // Flanking Monument-Valley Scenery
      obeliskPlinth: mk(new THREE.BoxGeometry(2.6, 1.2, 2.6)),
      obeliskShaft: mk(new THREE.BoxGeometry(1.7, 7.6, 1.7)),
      obeliskTip: mk(new THREE.ConeGeometry(1.2, 2.1, 4), 15),
      terraceSlab: mk(new THREE.BoxGeometry(4.4, 0.56, 3.8)),
      terraceLeg: mk(new THREE.BoxGeometry(0.74, 8.5, 0.74)),
      eqColumn: mk(new THREE.BoxGeometry(1.35, 4.2, 1.35)),

      // FX Shards & Pulse Rings
      shardCube: new THREE.BoxGeometry(0.28, 0.28, 0.28),
      shardGem: new THREE.OctahedronGeometry(0.16, 0),
      pulseRing: new THREE.RingGeometry(0.45, 0.62, 4),
    };

    return geoCache;
  }

  function createSharedSectionMaterials(THREE, theme) {
    const mats = {
      tileA: makeArchitecturalMat(THREE, theme.tileAHex, { roughness: 0.72, metalness: 0.04 }),
      tileB: makeArchitecturalMat(THREE, theme.tileBHex, { roughness: 0.74, metalness: 0.04 }),
      side: makeArchitecturalMat(THREE, theme.sideHex, { roughness: 0.78, metalness: 0.05 }),
      arch: makeArchitecturalMat(THREE, theme.archHex, { roughness: 0.62, metalness: 0.06 }),
      accent: makeArchitecturalMat(THREE, theme.accentHex, {
        roughness: 0.56,
        metalness: 0.10,
        emissive: theme.accentHex,
        emissiveIntensity: 0.12,
      }),
      accentDark: makeArchitecturalMat(THREE, theme.accentDarkHex, { roughness: 0.66, metalness: 0.08 }),
      gold: makeArchitecturalMat(THREE, theme.goldHex, {
        roughness: 0.36,
        metalness: 0.42,
        emissive: theme.goldHex,
        emissiveIntensity: 0.18,
      }),
      monumentA: makeArchitecturalMat(THREE, theme.monumentAHex, { roughness: 0.72, metalness: 0.05 }),
      monumentB: makeArchitecturalMat(THREE, theme.monumentBHex, { roughness: 0.76, metalness: 0.05 }),
      obsBody: makeArchitecturalMat(THREE, 0x262B3A, { roughness: 0.58, metalness: 0.14 }),
      obsStone: makeArchitecturalMat(THREE, 0x3A3F52, { roughness: 0.62, metalness: 0.10 }),
      laneStrip: makeArchitecturalMat(THREE, 0xA8A092, { roughness: 0.80, metalness: 0.04, polygonOffset: false }),
      cloud: makeArchitecturalMat(THREE, theme.cloudHex, { roughness: 0.90, metalness: 0.0, flatShading: true }),
      edgeLine: new THREE.LineBasicMaterial({
        color: theme.edgeHex,
        transparent: true,
        opacity: theme.edgeOpacity,
        depthWrite: false,
      }),
      goldEdgeLine: new THREE.LineBasicMaterial({
        color: theme.goldHex,
        transparent: true,
        opacity: 0.52,
        depthWrite: false,
      }),
    };

    gfx.sectionMats = mats;
    gfx.themeAccentMats = [mats.accent];
    return mats;
  }

  /* ------------------------------------------------------------------ *
   * Sky Dome, Sun/Moon Disc, and 18 Stylized Floating Cloud Slabs
   * ------------------------------------------------------------------ */
  const SKY_VERT_GLSL = [
    'varying vec3 vWorldDir;',
    'void main() {',
    '  vWorldDir = normalize(position);',
    '  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);',
    '}',
  ].join('\n');

  const SKY_FRAG_GLSL = [
    'precision mediump float;',
    'uniform vec3 uTopColor;',
    'uniform vec3 uBotColor;',
    'uniform vec3 uFogColor;',
    'varying vec3 vWorldDir;',
    'void main() {',
    '  float h = normalize(vWorldDir).y;',
    '  float skyT = smoothstep(-0.05, 0.56, h);',
    '  vec3 col = mix(uBotColor, uTopColor, pow(skyT, 0.85));',
    '  float horizonFade = 1.0 - smoothstep(-0.14, 0.13, h);',
    '  col = mix(col, uFogColor, horizonFade * 0.72);',
    '  gl_FragColor = vec4(col, 1.0);',
    '  #include <colorspace_fragment>',
    '}',
  ].join('\n');

  function buildSkyAndClouds(THREE, theme, mats) {
    // 1. Procedural Gradient Sky Dome (follows runner X/Z seamlessly)
    const skyGeo = new THREE.SphereGeometry(165, 24, 16);
    const skyMat = new THREE.ShaderMaterial({
      uniforms: {
        uTopColor: { value: new THREE.Color(theme.skyTopHex) },
        uBotColor: { value: new THREE.Color(theme.skyBotHex) },
        uFogColor: { value: new THREE.Color(theme.fogHex) },
      },
      vertexShader: SKY_VERT_GLSL,
      fragmentShader: SKY_FRAG_GLSL,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
    });
    const skyMesh = new THREE.Mesh(skyGeo, skyMat);
    skyMesh.renderOrder = -10;
    gfx.scene.add(skyMesh);
    gfx.skyMesh = skyMesh;
    gfx.skyMat = skyMat;

    // 2. Crisp Sun / Moon Architectural Disc + Concentric Halo Ring
    const sunGroup = new THREE.Group();
    const sunDiscMat = new THREE.MeshBasicMaterial({
      color: theme.sunHex,
      fog: false,
      depthWrite: false,
    });
    const sunDisc = new THREE.Mesh(new THREE.CircleGeometry(10.5, 40), sunDiscMat);
    sunGroup.add(sunDisc);

    const sunHaloMat = new THREE.MeshBasicMaterial({
      color: theme.sunHaloHex,
      transparent: true,
      opacity: 0.42,
      side: THREE.DoubleSide,
      fog: false,
      depthWrite: false,
    });
    const sunHalo = new THREE.Mesh(new THREE.RingGeometry(12.6, 13.5, 48), sunHaloMat);
    sunGroup.add(sunHalo);

    const sunHaloOuter = new THREE.Mesh(new THREE.RingGeometry(16.2, 16.6, 48), sunHaloMat);
    sunGroup.add(sunHaloOuter);

    sunGroup.position.set(42, 34, -92);
    gfx.scene.add(sunGroup);
    gfx.sunGroup = sunGroup;
    gfx.sunDisc = sunDisc;
    gfx.sunHalo = sunHalo;

    // 3. 18 Layered Flat-Shaded Stylized Floating Cloud Slabs
    const cloudsGroup = new THREE.Group();
    gfx.scene.add(cloudsGroup);
    gfx.cloudsGroup = cloudsGroup;
    gfx.clouds = [];

    const cloudRng = createSeededRng(20261128);
    const slabGeo = new THREE.BoxGeometry(1, 1, 1);
    const CLOUD_COUNT = 18;

    for (let i = 0; i < CLOUD_COUNT; i++) {
      const cGroup = new THREE.Group();
      const tierCount = 2 + (i % 2);
      const baseW = 7 + cloudRng() * 10;
      const baseD = 3.2 + cloudRng() * 4.5;
      const baseH = 0.65 + cloudRng() * 0.55;

      for (let t = 0; t < tierCount; t++) {
        const w = baseW * (1 - t * 0.28);
        const h = baseH * (1 - t * 0.15);
        const d = baseD * (1 - t * 0.22);
        const m = new THREE.Mesh(slabGeo, mats.cloud);
        m.scale.set(w, h, d);
        m.position.set(
          (t === 0 ? 0 : (cloudRng() - 0.5) * baseW * 0.35),
          t * baseH * 0.72,
          (t === 0 ? 0 : (cloudRng() - 0.5) * baseD * 0.25)
        );
        cGroup.add(m);
      }

      const angle = (i / CLOUD_COUNT) * Math.PI * 2 + (cloudRng() - 0.5) * 0.22;
      const radius = 38 + cloudRng() * 68;
      const elevY = -6 + cloudRng() * 34;
      const driftSpeed = 0.008 + cloudRng() * 0.014;

      cGroup.position.set(Math.cos(angle) * radius, elevY, Math.sin(angle) * radius);
      cGroup.rotation.y = cloudRng() * Math.PI;
      cloudsGroup.add(cGroup);

      gfx.clouds.push({
        group: cGroup,
        angle,
        radius,
        elevY,
        driftSpeed,
        bobPhase: cloudRng() * Math.PI * 2,
      });
    }
  }

  /* ------------------------------------------------------------------ *
   * Per-Beat Architectural Chunk Builder (Sliding-Window Mounted)
   * ------------------------------------------------------------------ */
  function addEdgedMesh(THREE, parent, pair, mat, edgeMat, pos, rot) {
    const mesh = new THREE.Mesh(pair.geo, mat);
    if (pos) mesh.position.set(pos[0], pos[1], pos[2]);
    if (rot) mesh.rotation.set(rot[0], rot[1], rot[2]);
    if (pair.edges && edgeMat) {
      addCrispEdges(THREE, mesh, 0x1A1E29, 0.28, { edgesGeo: pair.edges, material: edgeMat });
    }
    parent.add(mesh);
    return mesh;
  }

  function buildObstacleMesh(THREE, obs, mats, geos) {
    const g = new THREE.Group();
    const lat = (obs.lane - 1) * LANE_WIDTH;
    g.position.set(lat, 0, 0);

    if (obs.kind === 'gate') {
      // Sculptural twin-pillar slotted architectural gate blocker
      addEdgedMesh(THREE, g, geos.obsGatePillar, mats.obsBody, mats.edgeLine, [-0.46, 1.125, 0]);
      addEdgedMesh(THREE, g, geos.obsGatePillar, mats.obsBody, mats.edgeLine, [0.46, 1.125, 0]);
      addEdgedMesh(THREE, g, geos.obsGateLintel, mats.accent, mats.edgeLine, [0, 2.32, 0]);
      const core = new THREE.Mesh(geos.obsGateCore, mats.obsStone);
      core.position.set(0, 0.96, 0);
      g.add(core);
    } else if (obs.kind === 'prism') {
      // Faceted geometric obelisk prism on architectural plinth
      addEdgedMesh(THREE, g, geos.obsPrismBase, mats.obsStone, mats.edgeLine, [0, 0.17, 0]);
      addEdgedMesh(THREE, g, geos.obsPrismBody, mats.accent, mats.edgeLine, [0, 1.36, 0], [0, Math.PI * 0.25, 0]);
      const collar = new THREE.Mesh(geos.obsPrismCollar, mats.gold);
      collar.position.set(0, 0.42, 0);
      g.add(collar);
    } else {
      // Sculptural stepped monolith stele with vibrant accent sash
      addEdgedMesh(THREE, g, geos.obsMonolithBase, mats.obsStone, mats.edgeLine, [0, 0.16, 0]);
      addEdgedMesh(THREE, g, geos.obsMonolithBody, mats.obsBody, mats.edgeLine, [0, 1.29, 0]);
      addEdgedMesh(THREE, g, geos.obsMonolithCrown, mats.arch, mats.edgeLine, [0, 2.45, 0]);
      const sash = new THREE.Mesh(geos.obsMonolithSash, mats.accent);
      sash.position.set(0, 1.42, 0);
      g.add(sash);
    }

    g.visible = !obs.hit;
    g.userData.obstacle = obs;
    obs.mesh = g;
    return g;
  }

  function buildCrystalMesh(THREE, cry, mats, geos) {
    const g = new THREE.Group();
    const lat = (cry.lane - 1) * LANE_WIDTH;
    g.position.set(lat, cry.y, 0);

    const gem = addEdgedMesh(THREE, g, geos.crystalCore, mats.gold, mats.goldEdgeLine);
    gem.scale.set(0.86, 1.28, 0.86);

    const halo = new THREE.Mesh(geos.crystalHalo, mats.arch);
    halo.rotation.x = Math.PI * 0.35;
    halo.rotation.z = Math.PI * 0.25;
    g.add(halo);

    g.visible = !cry.collected;
    g.userData.crystal = cry;
    g.userData.baseY = cry.y;
    cry.mesh = g;
    return g;
  }

  function buildFlankingMonument(THREE, parent, node, mats, geos) {
    // Place sculptural Monument Valley architecture every 4 beats on alternating sides
    if (node.index < 2 || node.index % 4 !== 0 || node.isTurn) return;

    const sideSign = ((node.index >> 2) % 2 === 0) ? 1 : -1;
    const dist = 6.8 + ((node.scenerySeed % 5) * 0.95);
    const kind = node.scenerySeed % 3;
    const xPos = sideSign * dist;

    if (kind === 0) {
      // Stepped Monument Valley Obelisk Tower
      const tower = new THREE.Group();
      tower.position.set(xPos, -3.4, 0);
      addEdgedMesh(THREE, tower, geos.obeliskPlinth, mats.monumentB, mats.edgeLine, [0, 0.6, 0]);
      addEdgedMesh(THREE, tower, geos.obeliskShaft, mats.monumentA, mats.edgeLine, [0, 4.9, 0]);
      addEdgedMesh(THREE, tower, geos.obeliskTip, mats.arch, mats.edgeLine, [0, 9.75, 0], [0, Math.PI * 0.25, 0]);
      parent.add(tower);
    } else if (kind === 1) {
      // Cantilevered Floating Terrace Platform
      const terrace = new THREE.Group();
      const yOff = -1.2 + ((node.scenerySeed % 4) * 0.65);
      terrace.position.set(xPos + sideSign * 1.1, yOff, 0);
      addEdgedMesh(THREE, terrace, geos.terraceSlab, mats.monumentA, mats.edgeLine, [0, 0, 0]);
      addEdgedMesh(THREE, terrace, geos.terraceLeg, mats.monumentB, mats.edgeLine, [0, -4.5, 0]);
      const finial = addEdgedMesh(THREE, terrace, geos.cornerFinial, mats.gold, mats.goldEdgeLine, [0, 0.85, 0]);
      finial.scale.setScalar(1.1);
      parent.add(terrace);
    } else {
      // Drop Equalizer Monolith Column (stretches dynamically with bassLevel & beatPulse!)
      const eqRoot = new THREE.Group();
      eqRoot.position.set(xPos, -3.2, 0);
      const colMesh = addEdgedMesh(THREE, eqRoot, geos.eqColumn, mats.monumentA, mats.edgeLine, [0, 2.1, 0]);
      // Accent top cap
      const cap = new THREE.Mesh(geos.obsPrismCollar, mats.accent);
      cap.scale.set(1.45, 1.4, 1.45);
      cap.position.set(0, 4.3, 0);
      eqRoot.add(cap);
      parent.add(eqRoot);

      gfx.equalizerCols.push({
        beatIdx: node.index,
        group: eqRoot,
        mesh: colMesh,
        phase: (node.index * 0.65) % (Math.PI * 2),
      });
    }
  }

  function buildBeatChunk(THREE, node, course) {
    const geos = ensureGeoCache(THREE);
    const mats = gfx.sectionMats;
    const nodes = course.nodes;
    const i = node.index;

    const group = new THREE.Group();
    group.position.set(node.x, 0, node.z);
    group.rotation.y = node.outHeading === 1 ? -Math.PI * 0.5 : 0;

    const tileMat = (i % 2 === 0) ? mats.tileA : mats.tileB;
    const prevIsTurn = i > 0 && nodes[i - 1].isTurn;
    const nextIsTurn = i + 1 < nodes.length && nodes[i + 1].isTurn;

    if (node.isTurn) {
      // Spacious 5.6 x 5.6 90° Architectural Pivot Plaza
      addEdgedMesh(THREE, group, geos.plazaTop, mats.arch, mats.edgeLine, [0, -0.27, 0]);
      addEdgedMesh(THREE, group, geos.plazaUnder, mats.side, mats.edgeLine, [0, -0.78, 0]);

      // Subtle ceramic inlay square
      const inlay = new THREE.Mesh(geos.plazaInlay, tileMat);
      inlay.position.set(0, 0.012, 0);
      group.add(inlay);

      // Crisp painted directional chevron pointing cleanly along outgoing heading (-Z)
      const chevL = new THREE.Mesh(geos.chevronArm, mats.accent);
      chevL.position.set(-0.46, 0.026, -0.18);
      chevL.rotation.y = Math.PI * 0.25;
      group.add(chevL);

      const chevR = new THREE.Mesh(geos.chevronArm, mats.accent);
      chevR.position.set(0.46, 0.026, -0.18);
      chevR.rotation.y = -Math.PI * 0.25;
      group.add(chevR);

      // Secondary brushed-gold lead chevron ahead
      const chevL2 = new THREE.Mesh(geos.chevronArm, mats.gold);
      chevL2.scale.set(0.75, 1, 0.72);
      chevL2.position.set(-0.34, 0.028, -1.12);
      chevL2.rotation.y = Math.PI * 0.25;
      group.add(chevL2);

      const chevR2 = new THREE.Mesh(geos.chevronArm, mats.gold);
      chevR2.scale.set(0.75, 1, 0.72);
      chevR2.position.set(0.34, 0.028, -1.12);
      chevR2.rotation.y = -Math.PI * 0.25;
      group.add(chevR2);

      // Sculptural outer corner monument pillars (strictly outside the 5.6x5.6 deck!)
      const outerX = -node.turnDir; // +1 or -1 on the open outside edge of the L-turn
      const pillarPositions = [
        [outerX * 3.15, 0, 3.15],
        [outerX * 3.15, 0, 0.85],
        [outerX * 0.85, 0, 3.15],
      ];
      for (let p = 0; p < pillarPositions.length; p++) {
        const [px, , pz] = pillarPositions[p];
        const isApex = (p === 0);
        const hScale = isApex ? 1.25 : 0.72;
        addEdgedMesh(THREE, group, geos.cornerPillarBase, mats.side, mats.edgeLine, [px, -0.05, pz]);
        const shaft = addEdgedMesh(
          THREE, group, geos.cornerPillarShaft, mats.arch, mats.edgeLine,
          [px, 0.4 + 1.65 * hScale, pz]
        );
        shaft.scale.y = hScale;
        const fin = addEdgedMesh(
          THREE, group, geos.cornerFinial, isApex ? mats.gold : mats.accent, mats.edgeLine,
          [px, 0.75 + 3.3 * hScale, pz]
        );
        if (isApex) {
          gfx.equalizerCols.push({
            beatIdx: i,
            group: fin,
            mesh: fin,
            phase: i * 0.5,
            isFinial: true,
          });
        }
      }
    } else if (node.isGap) {
      // Dramatic Open Sky Chasm — ZERO floor tiles! Only distant underside depth motif
      addEdgedMesh(THREE, group, geos.gapDepthRing, mats.side, mats.edgeLine, [0, -4.4, 0]);
    } else {
      // Standard 3-Lane Architectural Sky-Bridge Tile (trimmed cleanly when adjacent to plaza)
      const isTrim = prevIsTurn || nextIsTurn;
      const zCenter = nextIsTurn ? 0.55 : (prevIsTurn ? -0.55 : 0);

      addEdgedMesh(
        THREE, group,
        isTrim ? geos.tileTrim : geos.tileFull,
        tileMat, mats.edgeLine,
        [0, -0.23, zCenter]
      );
      addEdgedMesh(
        THREE, group,
        isTrim ? geos.tileKeelTrim : geos.tileKeelFull,
        mats.side, mats.edgeLine,
        [0, -0.66, zCenter]
      );

      // Outer architectural low curbs
      const curbX = LANE_WIDTH * 1.5 + 0.04;
      addEdgedMesh(
        THREE, group,
        isTrim ? geos.curbTrim : geos.curbFull,
        mats.arch, mats.edgeLine,
        [-curbX, 0.055, zCenter]
      );
      addEdgedMesh(
        THREE, group,
        isTrim ? geos.curbTrim : geos.curbFull,
        mats.arch, mats.edgeLine,
        [curbX, 0.055, zCenter]
      );

      // Subtle inlaid 3-lane divider hairlines (x = ±LANE_WIDTH * 0.5)
      const stripGeo = isTrim ? geos.laneStripTrim : geos.laneStripFull;
      const stripL = new THREE.Mesh(stripGeo, mats.laneStrip);
      stripL.position.set(-LANE_WIDTH * 0.5, 0.008, zCenter);
      group.add(stripL);

      const stripR = new THREE.Mesh(stripGeo, mats.laneStrip);
      stripR.position.set(LANE_WIDTH * 0.5, 0.008, zCenter);
      group.add(stripR);

      // Full-Width Gold & Accent Architectural Spring-Ramp Pad
      if (node.isJump) {
        const ramp = addEdgedMesh(
          THREE, group, geos.rampDeck, mats.gold, mats.edgeLine,
          [0, 0.22, -0.25], [0.18, 0, 0]
        );
        ramp.renderOrder = 2;

        const bar1 = new THREE.Mesh(geos.rampBar, mats.accent);
        bar1.position.set(0, 0.24, 0.35);
        bar1.rotation.x = 0.18;
        group.add(bar1);

        const bar2 = new THREE.Mesh(geos.rampBar, mats.arch);
        bar2.position.set(0, 0.36, -0.45);
        bar2.rotation.x = 0.18;
        group.add(bar2);
      }
    }

    // Grand Architectural Portal Arch spanning cleanly over all 3 lanes (every 8 beats)
    if (node.hasArch) {
      const archX = 3.58;
      addEdgedMesh(THREE, group, geos.archBase, mats.side, mats.edgeLine, [-archX, 0.45, 0]);
      addEdgedMesh(THREE, group, geos.archBase, mats.side, mats.edgeLine, [archX, 0.45, 0]);
      addEdgedMesh(THREE, group, geos.archCol, mats.arch, mats.edgeLine, [-archX, 3.1, 0]);
      addEdgedMesh(THREE, group, geos.archCol, mats.arch, mats.edgeLine, [archX, 3.1, 0]);
      addEdgedMesh(THREE, group, geos.archLintel, mats.arch, mats.edgeLine, [0, 6.32, 0]);
      addEdgedMesh(THREE, group, geos.archCrown, mats.side, mats.edgeLine, [0, 6.82, 0]);
      addEdgedMesh(THREE, group, geos.archKeystone, mats.gold, mats.goldEdgeLine, [0, 6.32, 0.46]);
    }

    // Sculptural Monolith Obstacles
    for (let o = 0; o < node.obstacleObjs.length; o++) {
      const obsMesh = buildObstacleMesh(THREE, node.obstacleObjs[o], mats, geos);
      group.add(obsMesh);
    }

    // Resonance Crystal
    let crystalMesh = null;
    if (node.crystalObj) {
      crystalMesh = buildCrystalMesh(THREE, node.crystalObj, mats, geos);
      group.add(crystalMesh);
    }

    // Flanking Monument-Valley Scenery
    buildFlankingMonument(THREE, group, node, mats, geos);

    group.userData.beatIdx = i;
    group.userData.crystalMesh = crystalMesh;
    return group;
  }

  /* ------------------------------------------------------------------ *
   * Sliding-Window Mount / Unmount Management
   * ------------------------------------------------------------------ */
  const WINDOW_BEHIND = 8;
  const WINDOW_AHEAD = 24;

  function unmountBeatChunk(beatIdx) {
    const group = gfx.activeBeatGroups.get(beatIdx);
    if (!group) return;
    if (gfx.courseGroup) gfx.courseGroup.remove(group);
    gfx.activeBeatGroups.delete(beatIdx);

    // Clear mesh references on course items cleanly
    const course = NS.course;
    if (course && course.nodes[beatIdx]) {
      const node = course.nodes[beatIdx];
      for (let o = 0; o < node.obstacleObjs.length; o++) {
        node.obstacleObjs[o].mesh = null;
      }
      if (node.crystalObj) {
        node.crystalObj.mesh = null;
      }
    }

    // Prune equalizer column handles belonging to this beat
    for (let e = gfx.equalizerCols.length - 1; e >= 0; e--) {
      if (gfx.equalizerCols[e].beatIdx === beatIdx) {
        gfx.equalizerCols.splice(e, 1);
      }
    }
  }

  function syncSlidingWindow(THREE, beatFloat) {
    const course = NS.course;
    if (!course || !course.nodes.length || !gfx.courseGroup) return;

    const curIdx = Math.floor(Number.isFinite(beatFloat) ? beatFloat : 0);
    const minBeat = Math.max(0, curIdx - WINDOW_BEHIND);
    const maxBeat = Math.min(course.nodes.length - 1, curIdx + WINDOW_AHEAD);

    // Unmount out-of-window beat chunks
    for (const beatIdx of gfx.activeBeatGroups.keys()) {
      if (beatIdx < minBeat || beatIdx > maxBeat) {
        unmountBeatChunk(beatIdx);
      }
    }

    // Mount newly visible beat chunks
    for (let i = minBeat; i <= maxBeat; i++) {
      if (!gfx.activeBeatGroups.has(i)) {
        const chunk = buildBeatChunk(THREE, course.nodes[i], course);
        gfx.courseGroup.add(chunk);
        gfx.activeBeatGroups.set(i, chunk);
      }
    }

    gfx.activeBeatMin = minBeat;
    gfx.activeBeatMax = maxBeat;
  }

  /* ------------------------------------------------------------------ *
   * Section Atmosphere Smooth Morphing
   * ------------------------------------------------------------------ */
  let tmpTargetColor = null;

  function snapAtmosphereToSection(section) {
    const THREE = typeof window !== 'undefined' ? window.THREE : null;
    if (!THREE || !gfx.inited) return;
    const t = getSectionTheme(section);
    const mats = gfx.sectionMats;

    if (gfx.scene) {
      if (gfx.scene.background && gfx.scene.background.setHex) gfx.scene.background.setHex(t.fogHex);
      if (gfx.scene.fog && gfx.scene.fog.color) {
        gfx.scene.fog.color.setHex(t.fogHex);
        gfx.scene.fog.density = t.fogDensity;
      }
    }
    if (gfx.renderer && gfx.renderer.setClearColor) {
      gfx.renderer.setClearColor(t.fogHex, 1);
    }
    if (gfx.skyMat && gfx.skyMat.uniforms) {
      gfx.skyMat.uniforms.uTopColor.value.setHex(t.skyTopHex);
      gfx.skyMat.uniforms.uBotColor.value.setHex(t.skyBotHex);
      gfx.skyMat.uniforms.uFogColor.value.setHex(t.fogHex);
    }
    if (gfx.sunDisc && gfx.sunDisc.material) gfx.sunDisc.material.color.setHex(t.sunHex);
    if (gfx.sunHalo && gfx.sunHalo.material) gfx.sunHalo.material.color.setHex(t.sunHaloHex);
    if (gfx.hemiLight) {
      gfx.hemiLight.color.setHex(t.hemiSkyHex);
      gfx.hemiLight.groundColor.setHex(t.hemiGroundHex);
      gfx.hemiLight.intensity = t.hemiIntensity;
    }
    if (gfx.keyLight) {
      gfx.keyLight.color.setHex(t.dirLightHex);
      gfx.keyLight.intensity = t.dirIntensity;
    }
    if (mats) {
      mats.tileA.color.setHex(t.tileAHex);
      mats.tileB.color.setHex(t.tileBHex);
      mats.side.color.setHex(t.sideHex);
      mats.arch.color.setHex(t.archHex);
      mats.gold.color.setHex(t.goldHex);
      if (mats.gold.emissive) mats.gold.emissive.setHex(t.goldHex);
      mats.monumentA.color.setHex(t.monumentAHex);
      mats.monumentB.color.setHex(t.monumentBHex);
      mats.cloud.color.setHex(t.cloudHex);
      mats.edgeLine.color.setHex(t.edgeHex);
      mats.edgeLine.opacity = t.edgeOpacity;
      mats.goldEdgeLine.color.setHex(t.goldHex);
    }
  }

  function lerpColorHex(THREE, colorObj, targetHex, alpha) {
    if (!colorObj || typeof colorObj.lerp !== 'function') return;
    if (!tmpTargetColor) tmpTargetColor = new THREE.Color();
    tmpTargetColor.setHex(targetHex);
    colorObj.lerp(tmpTargetColor, alpha);
  }

  function morphAtmosphere(THREE, section, dt) {
    const t = getSectionTheme(section);
    const mats = gfx.sectionMats;
    const alpha = clamp(1 - Math.exp(-dt * 2.8), 0.01, 1);

    if (gfx.scene) {
      lerpColorHex(THREE, gfx.scene.background, t.fogHex, alpha);
      if (gfx.scene.fog && gfx.scene.fog.color) {
        lerpColorHex(THREE, gfx.scene.fog.color, t.fogHex, alpha);
        gfx.scene.fog.density = lerp(gfx.scene.fog.density, t.fogDensity, alpha);
      }
    }
    if (gfx.skyMat && gfx.skyMat.uniforms) {
      lerpColorHex(THREE, gfx.skyMat.uniforms.uTopColor.value, t.skyTopHex, alpha);
      lerpColorHex(THREE, gfx.skyMat.uniforms.uBotColor.value, t.skyBotHex, alpha);
      lerpColorHex(THREE, gfx.skyMat.uniforms.uFogColor.value, t.fogHex, alpha);
    }
    if (gfx.sunDisc && gfx.sunDisc.material) {
      lerpColorHex(THREE, gfx.sunDisc.material.color, t.sunHex, alpha);
    }
    if (gfx.sunHalo && gfx.sunHalo.material) {
      lerpColorHex(THREE, gfx.sunHalo.material.color, t.sunHaloHex, alpha);
    }
    if (gfx.hemiLight) {
      lerpColorHex(THREE, gfx.hemiLight.color, t.hemiSkyHex, alpha);
      lerpColorHex(THREE, gfx.hemiLight.groundColor, t.hemiGroundHex, alpha);
      gfx.hemiLight.intensity = lerp(gfx.hemiLight.intensity, t.hemiIntensity, alpha);
    }
    if (gfx.keyLight) {
      lerpColorHex(THREE, gfx.keyLight.color, t.dirLightHex, alpha);
      gfx.keyLight.intensity = lerp(gfx.keyLight.intensity, t.dirIntensity, alpha);
    }
    if (mats) {
      lerpColorHex(THREE, mats.tileA.color, t.tileAHex, alpha);
      lerpColorHex(THREE, mats.tileB.color, t.tileBHex, alpha);
      lerpColorHex(THREE, mats.side.color, t.sideHex, alpha);
      lerpColorHex(THREE, mats.arch.color, t.archHex, alpha);
      lerpColorHex(THREE, mats.gold.color, t.goldHex, alpha);
      if (mats.gold.emissive) lerpColorHex(THREE, mats.gold.emissive, t.goldHex, alpha);
      lerpColorHex(THREE, mats.monumentA.color, t.monumentAHex, alpha);
      lerpColorHex(THREE, mats.monumentB.color, t.monumentBHex, alpha);
      lerpColorHex(THREE, mats.cloud.color, t.cloudHex, alpha);
      lerpColorHex(THREE, mats.edgeLine.color, t.edgeHex, alpha);
      mats.edgeLine.opacity = lerp(mats.edgeLine.opacity, t.edgeOpacity, alpha);
      lerpColorHex(THREE, mats.goldEdgeLine.color, t.goldHex, alpha);
      // Keep lane divider legible in both light stone & dark obsidian drop
      lerpColorHex(THREE, mats.laneStrip.color, t.isDark ? 0x454D66 : 0xA8A092, alpha);
    }
  }

  /* ------------------------------------------------------------------ *
   * Living World Frame Update (Dancing Line Rise + Beat Equalizers + FX)
   * ------------------------------------------------------------------ */
  let worldClock = 0;

  function updateWorldVisuals(beatFloat, dt, beatPulse, bassLevel, section) {
    const THREE = typeof window !== 'undefined' ? window.THREE : null;
    if (!THREE || !gfx.inited) return;

    const safeDt = clamp(Number.isFinite(dt) ? dt : 0.016, 0.001, 0.1);
    worldClock += safeDt;

    const bf = Number.isFinite(beatFloat)
      ? beatFloat
      : ((NS.game && Number.isFinite(NS.game.beatFloat)) ? NS.game.beatFloat : 0);
    const pulse = clamp(
      Number.isFinite(beatPulse) ? beatPulse : ((NS.game && NS.game.beatPulse) || 0),
      0, 1.5
    );
    const bass = clamp(
      Number.isFinite(bassLevel) ? bassLevel : ((NS.game && NS.game.bassLevel) || 0),
      0, 1.5
    );

    const sample = sampleCourseAtBeat(bf);
    const activeSection = section || sample.section || 'intro';

    // 1. Update Sliding-Window Meshes
    syncSlidingWindow(THREE, bf);

    // 2. Signature Dancing Line Rising-World Animation (rise from y = -6.5 to 0 with easeOutBack)
    for (const [beatIdx, group] of gfx.activeBeatGroups.entries()) {
      const ahead = beatIdx - bf;
      if (ahead > 6) {
        const t = clamp((18 - ahead) / 12, 0, 1);
        const eased = easeOutBack(t);
        group.position.y = lerp(-6.5, 0, eased);
        const sc = lerp(0.84, 1.0, clamp(t * 1.15, 0, 1));
        group.scale.set(sc, sc, sc);
        group.visible = ahead <= 20;
      } else if (ahead < -5) {
        const tBack = clamp((-5 - ahead) / 3.2, 0, 1);
        group.position.y = -7.2 * tBack * tBack;
        const sc = lerp(1.0, 0.85, tBack);
        group.scale.set(sc, sc, sc);
        group.visible = tBack < 0.99;
      } else {
        group.position.y = 0;
        group.scale.set(1, 1, 1);
        group.visible = true;
      }

      // Hover & spin active Resonance Crystals smoothly
      const cryMesh = group.userData.crystalMesh;
      if (cryMesh && cryMesh.visible) {
        cryMesh.rotation.y = worldClock * 2.1 + beatIdx * 0.55;
        const baseY = cryMesh.userData.baseY || 0.88;
        cryMesh.position.y = baseY + Math.sin(worldClock * 3.4 + beatIdx * 0.7) * 0.14 + pulse * 0.09;
        const cScale = 1 + pulse * 0.14;
        cryMesh.scale.set(cScale, cScale, cScale);
      }
    }

    // 3. Equalizer Monolith Columns (Stretch upward with bassLevel & beatPulse)
    const eqBoost = activeSection === 'drop' ? 1.55 : (activeSection === 'buildup' ? 1.05 : 0.62);
    for (let e = 0; e < gfx.equalizerCols.length; e++) {
      const item = gfx.equalizerCols[e];
      if (!item || !item.group) continue;
      const wave = 0.65 + 0.35 * Math.sin(worldClock * 4.5 + item.phase);
      if (item.isFinial) {
        const s = 1 + pulse * 0.28 + bass * 0.22;
        item.group.scale.set(s, s, s);
        item.group.rotation.y = worldClock * 1.4 + item.phase;
      } else {
        const targetSy = 1 + (bass * eqBoost + pulse * 0.38) * wave;
        item.group.scale.y = lerp(item.group.scale.y, targetSy, clamp(safeDt * 14, 0.05, 1));
      }
    }

    // 4. Smoothly Morph Section Atmosphere
    morphAtmosphere(THREE, activeSection, safeDt);

    // 5. Recenter Sky Dome, Sun/Moon Disc, and Calmly Drifting Cloud Slabs around Runner
    const centerX = sample.x;
    const centerZ = sample.z;

    if (gfx.skyMesh) {
      gfx.skyMesh.position.set(centerX, 0, centerZ);
    }
    if (gfx.sunGroup) {
      const targetSunY = activeSection === 'intro' || activeSection === 'outro'
        ? 40
        : (activeSection === 'verse' ? 30 : (activeSection === 'buildup' ? 20 : 26));
      gfx.sunGroup.position.set(
        centerX + 52,
        lerp(gfx.sunGroup.position.y, targetSunY, clamp(safeDt * 2.2, 0.01, 1)),
        centerZ - 92
      );
      if (gfx.camera) {
        gfx.sunGroup.lookAt(gfx.camera.position);
      }
      const haloScale = 1 + pulse * 0.06 + bass * 0.05;
      if (gfx.sunHalo) gfx.sunHalo.scale.set(haloScale, haloScale, 1);
    }
    if (gfx.cloudsGroup) {
      gfx.cloudsGroup.position.set(centerX, 0, centerZ);
      for (let c = 0; c < gfx.clouds.length; c++) {
        const cl = gfx.clouds[c];
        cl.angle += cl.driftSpeed * safeDt;
        cl.group.position.set(
          Math.cos(cl.angle) * cl.radius,
          cl.elevY + Math.sin(worldClock * 0.55 + cl.bobPhase) * 0.45,
          Math.sin(cl.angle) * cl.radius
        );
      }
    }

    // 6. Step Shatter Fragments & Crystal Collect Pulses
    stepStageFx(safeDt);
  }

  function stepStageFx(dt) {
    // Obstacle architectural debris shards
    for (let i = gfx.shatterFragments.length - 1; i >= 0; i--) {
      const f = gfx.shatterFragments[i];
      f.life -= dt;
      if (f.life <= 0) {
        if (gfx.fxGroup) gfx.fxGroup.remove(f.mesh);
        gfx.shatterFragments.splice(i, 1);
        continue;
      }
      f.vy -= 18.5 * dt;
      f.mesh.position.x += f.vx * dt;
      f.mesh.position.y += f.vy * dt;
      f.mesh.position.z += f.vz * dt;
      f.mesh.rotation.x += f.rx * dt;
      f.mesh.rotation.y += f.ry * dt;
      f.mesh.rotation.z += f.rz * dt;
      const ratio = clamp(f.life / f.maxLife, 0, 1);
      f.mesh.scale.setScalar(f.baseScale * ratio);
    }

    // Crystal golden collect rings & rising diamond sparks
    for (let i = gfx.collectPulses.length - 1; i >= 0; i--) {
      const p = gfx.collectPulses[i];
      p.life -= dt;
      if (p.life <= 0) {
        if (gfx.fxGroup) gfx.fxGroup.remove(p.mesh);
        if (p.disposeMat && p.mesh.material) p.mesh.material.dispose();
        gfx.collectPulses.splice(i, 1);
        continue;
      }
      const progress = 1 - clamp(p.life / p.maxLife, 0, 1);
      if (p.isRing) {
        const s = 0.9 + progress * 2.6;
        p.mesh.scale.set(s, s, s);
        p.mesh.position.y += dt * 1.2;
        if (p.mesh.material) p.mesh.material.opacity = (1 - progress) * 0.85;
      } else {
        p.mesh.position.x += p.vx * dt;
        p.mesh.position.y += p.vy * dt;
        p.mesh.position.z += p.vz * dt;
        p.mesh.rotation.y += dt * 5.0;
        p.mesh.scale.setScalar(Math.max(0.01, (1 - progress) * 1.1));
      }
    }
  }

  /* ------------------------------------------------------------------ *
   * Crystal Collection & Obstacle Shatter Effects
   * ------------------------------------------------------------------ */
  function collectCrystalMesh(crystalOrId) {
    if (!crystalOrId) return;
    let crystal = crystalOrId;
    if (typeof crystalOrId !== 'object') {
      const list = NS.course && Array.isArray(NS.course.crystals) ? NS.course.crystals : null;
      crystal = list ? list.find((c) => c && c.id === crystalOrId) : null;
    }
    if (!crystal) return;
    crystal.collected = true;
    if (crystal.mesh) {
      crystal.mesh.visible = false;
    }

    const THREE = typeof window !== 'undefined' ? window.THREE : null;
    if (!THREE || !gfx.inited || !gfx.fxGroup) return;

    const geos = ensureGeoCache(THREE);
    const mats = gfx.sectionMats;
    const cx = Number.isFinite(crystal.x) ? crystal.x : 0;
    const cy = Number.isFinite(crystal.y) ? crystal.y : 0.9;
    const cz = Number.isFinite(crystal.z) ? crystal.z : 0;

    // Expanding crisp diamond halo ring
    const ringMat = new THREE.MeshBasicMaterial({
      color: (mats && mats.gold) ? mats.gold.color.getHex() : 0xF5C443,
      transparent: true,
      opacity: 0.85,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const ring = new THREE.Mesh(geos.pulseRing, ringMat);
    ring.position.set(cx, cy, cz);
    ring.rotation.x = -Math.PI * 0.5;
    gfx.fxGroup.add(ring);
    gfx.collectPulses.push({
      mesh: ring,
      isRing: true,
      disposeMat: true,
      life: 0.36,
      maxLife: 0.36,
    });

    // 6 ascending golden octahedral facets
    const gemMat = (mats && mats.gold) ? mats.gold : ringMat;
    for (let k = 0; k < 6; k++) {
      const ang = (k / 6) * Math.PI * 2;
      const spark = new THREE.Mesh(geos.shardGem, gemMat);
      spark.position.set(cx, cy, cz);
      gfx.fxGroup.add(spark);
      gfx.collectPulses.push({
        mesh: spark,
        isRing: false,
        disposeMat: false,
        vx: Math.cos(ang) * 2.4,
        vy: 3.1 + (k % 2) * 1.1,
        vz: Math.sin(ang) * 2.4,
        life: 0.42,
        maxLife: 0.42,
      });
    }
  }

  function shatterObstacleMesh(obstacleOrId) {
    if (!obstacleOrId) return;
    let obstacle = obstacleOrId;
    if (typeof obstacleOrId !== 'object') {
      const list = NS.course && Array.isArray(NS.course.obstacles) ? NS.course.obstacles : null;
      obstacle = list ? list.find((o) => o && o.id === obstacleOrId) : null;
    }
    if (!obstacle) return;
    obstacle.hit = true;
    if (obstacle.mesh) {
      obstacle.mesh.visible = false;
    }

    const THREE = typeof window !== 'undefined' ? window.THREE : null;
    if (!THREE || !gfx.inited || !gfx.fxGroup) return;

    const geos = ensureGeoCache(THREE);
    const mats = gfx.sectionMats;
    const ox = Number.isFinite(obstacle.x) ? obstacle.x : 0;
    const oy = (Number.isFinite(obstacle.y) ? obstacle.y : 0) + 1.15;
    const oz = Number.isFinite(obstacle.z) ? obstacle.z : 0;

    const shardMats = [mats.accent, mats.obsBody, mats.arch, mats.gold];
    for (let k = 0; k < 10; k++) {
      const ang = (k / 10) * Math.PI * 2 + 0.3;
      const spd = 2.8 + (k % 3) * 1.45;
      const m = new THREE.Mesh(geos.shardCube, shardMats[k % shardMats.length]);
      m.position.set(ox + Math.cos(ang) * 0.25, oy + ((k % 3) - 1) * 0.35, oz + Math.sin(ang) * 0.25);
      const baseScale = 0.75 + (k % 3) * 0.38;
      m.scale.setScalar(baseScale);
      gfx.fxGroup.add(m);
      gfx.shatterFragments.push({
        mesh: m,
        vx: Math.cos(ang) * spd,
        vy: 4.5 + (k % 4) * 1.3,
        vz: Math.sin(ang) * spd,
        rx: (k % 2 ? 1 : -1) * 6.5,
        ry: (k % 3 ? -1 : 1) * 5.2,
        rz: 4.1,
        baseScale,
        life: 0.62,
        maxLife: 0.62,
      });
    }
  }

  /* ------------------------------------------------------------------ *
   * Rebuild Theme Accent Colors (Called on Track Switch / Cover Sample)
   * ------------------------------------------------------------------ */
  function rebuildThemeColors() {
    if (!gfx.inited || !gfx.sectionMats) return;
    const cur = (NS.palette && NS.palette.current) || {};
    const primaryHex = cur.primaryHex !== undefined ? cur.primaryHex : 0xE84A27;
    const primaryDarkHex = cur.primaryDarkHex !== undefined ? cur.primaryDarkHex : 0xB83316;

    const mats = gfx.sectionMats;
    if (mats.accent) {
      mats.accent.color.setHex(primaryHex);
      if (mats.accent.emissive) mats.accent.emissive.setHex(primaryHex);
    }
    if (mats.accentDark) {
      mats.accentDark.color.setHex(primaryDarkHex);
    }
    if (Array.isArray(gfx.themeAccentMats)) {
      for (let i = 0; i < gfx.themeAccentMats.length; i++) {
        const m = gfx.themeAccentMats[i];
        if (m && m.color) m.color.setHex(primaryHex);
        if (m && m.emissive) m.emissive.setHex(primaryHex);
      }
    }
  }

  /* ------------------------------------------------------------------ *
   * Clear All Active Course & Stage FX Meshes
   * ------------------------------------------------------------------ */
  function clearCourseMeshes() {
    if (gfx.courseGroup) {
      for (const group of gfx.activeBeatGroups.values()) {
        gfx.courseGroup.remove(group);
      }
    }
    gfx.activeBeatGroups.clear();
    gfx.equalizerCols.length = 0;
    gfx.activeBeatMin = 1;
    gfx.activeBeatMax = 0;

    if (gfx.fxGroup) {
      for (let i = 0; i < gfx.shatterFragments.length; i++) {
        gfx.fxGroup.remove(gfx.shatterFragments[i].mesh);
      }
      for (let i = 0; i < gfx.collectPulses.length; i++) {
        const p = gfx.collectPulses[i];
        gfx.fxGroup.remove(p.mesh);
        if (p.disposeMat && p.mesh.material) p.mesh.material.dispose();
      }
    }
    gfx.shatterFragments.length = 0;
    gfx.collectPulses.length = 0;

    if (NS.course && Array.isArray(NS.course.nodes)) {
      for (let i = 0; i < NS.course.nodes.length; i++) {
        const node = NS.course.nodes[i];
        for (let o = 0; o < node.obstacleObjs.length; o++) {
          node.obstacleObjs[o].mesh = null;
        }
        if (node.crystalObj) {
          node.crystalObj.mesh = null;
        }
      }
    }
  }

  /* ------------------------------------------------------------------ *
   * World-to-Screen Projection Helper
   * ------------------------------------------------------------------ */
  function worldToScreen(x, y, z) {
    if (!gfx.inited || !gfx.camera || !gfx.projVec) return null;
    gfx.projVec.set(x, y, z);
    gfx.projVec.project(gfx.camera);
    if (gfx.projVec.z > 1.05) return null;

    const vw = (NS.fx && NS.fx.viewW)
      || (gfx.renderer && gfx.renderer.domElement && gfx.renderer.domElement.clientWidth)
      || (typeof window !== 'undefined' ? window.innerWidth : 1280);
    const vh = (NS.fx && NS.fx.viewH)
      || (gfx.renderer && gfx.renderer.domElement && gfx.renderer.domElement.clientHeight)
      || (typeof window !== 'undefined' ? window.innerHeight : 720);

    return {
      x: (gfx.projVec.x * 0.5 + 0.5) * vw,
      y: (-gfx.projVec.y * 0.5 + 0.5) * vh,
      z: gfx.projVec.z,
    };
  }

  /* ------------------------------------------------------------------ *
   * Initialize Three.js Sunlit Architectural Sky World
   * ------------------------------------------------------------------ */
  function initThreeScene() {
    if (gfx.inited) return true;
    const THREE = typeof window !== 'undefined' ? window.THREE : null;
    const glCanvas = NS.ui && NS.ui.dom && NS.ui.dom.glCanvas;
    if (!THREE || !glCanvas) return false;

    try {
      const theme = getSectionTheme('intro');

      const renderer = new THREE.WebGLRenderer({
        canvas: glCanvas,
        antialias: true,
        alpha: false,
        powerPreference: 'high-performance',
      });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      if (THREE.ACESFilmicToneMapping !== undefined) {
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        renderer.toneMappingExposure = 1.04;
      }
      renderer.setClearColor(theme.fogHex, 1);

      const scene = new THREE.Scene();
      scene.background = new THREE.Color(theme.fogHex);
      scene.fog = new THREE.FogExp2(theme.fogHex, theme.fogDensity);

      const camera = new THREE.PerspectiveCamera(48, 16 / 9, 0.2, 240);
      camera.position.set(0, 7.6, 11.4);
      camera.lookAt(0, 0.8, -10);

      gfx.renderer = renderer;
      gfx.scene = scene;
      gfx.camera = camera;
      gfx.projVec = new THREE.Vector3();

      // Lighting: Crisp Sunlit DirectionalLight + Soft Sky/Ground HemisphereLight + Architectural Fill
      const keyLight = new THREE.DirectionalLight(theme.dirLightHex, theme.dirIntensity);
      keyLight.position.set(18, 32, 16);
      scene.add(keyLight);
      gfx.keyLight = keyLight;

      const hemiLight = new THREE.HemisphereLight(
        theme.hemiSkyHex,
        theme.hemiGroundHex,
        theme.hemiIntensity
      );
      scene.add(hemiLight);
      gfx.hemiLight = hemiLight;

      const rimLight = new THREE.DirectionalLight(0xD8E4F8, 0.30);
      rimLight.position.set(-16, 14, -20);
      scene.add(rimLight);
      gfx.rimLight = rimLight;

      // Shared architectural material set & geometries
      ensureGeoCache(THREE);
      const mats = createSharedSectionMaterials(THREE, theme);

      // Sky Dome, Sun/Moon Disc, and 18 Stylized Floating Cloud Slabs
      buildSkyAndClouds(THREE, theme, mats);

      // Core Scene Hierarchy Groups
      gfx.courseGroup = new THREE.Group();
      scene.add(gfx.courseGroup);

      gfx.runnerGroup = new THREE.Group();
      scene.add(gfx.runnerGroup);

      gfx.fxGroup = new THREE.Group();
      scene.add(gfx.fxGroup);

      // Mount Abstract Geometric Runner Rig (zero humanoid characters!)
      if (NS.rigs && typeof NS.rigs.createRunnerRig === 'function') {
        gfx.runnerRig = NS.rigs.createRunnerRig(THREE);
        if (gfx.runnerRig && gfx.runnerRig.root) {
          gfx.runnerGroup.add(gfx.runnerRig.root);
        }
      }

      gfx.inited = true;

      if (NS.fx && typeof NS.fx.resizeCanvases === 'function') {
        NS.fx.resizeCanvases();
      }

      // If a course was already built before scene init, mount its opening window now
      if (NS.course && Array.isArray(NS.course.nodes) && NS.course.nodes.length > 0) {
        updateWorldVisuals(0, 0.016, 0, 0, NS.course.nodes[0].section);
      }

      return true;
    } catch (err) {
      if (NS.state) {
        NS.state.threeError = (err && err.message) ? err.message : 'WebGL 3D 渲染初始化失败';
      }
      if (NS.ui && typeof NS.ui.showErrorBanner === 'function') {
        NS.ui.showErrorBanner((err && err.message) || 'WebGL 3D 渲染初始化失败');
      }
      return false;
    }
  }

  NS.course = NS.course || null;
  NS.stage = {
    initThreeScene,
    buildCourseFromChart,
    sampleCourseAtBeat,
    updateWorldVisuals,
    collectCrystalMesh,
    shatterObstacleMesh,
    rebuildThemeColors,
    worldToScreen,
    clearCourseMeshes,
  };

})(typeof window !== 'undefined'
  ? (window.__LIZI_GAME_NS = window.__LIZI_GAME_NS || {})
  : (globalThis.__LIZI_GAME_NS = globalThis.__LIZI_GAME_NS || {}));

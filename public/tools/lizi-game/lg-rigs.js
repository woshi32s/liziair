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

  /* ------------------------------------------------------------------ *
   * LIZI PULSE · 折光轨迹 — Sculpted Prism Core, 3D Extruded Ribbon Trail
   * & Architectural 3D VFX (Floor Shockwave Rings + Tumbling Shards)
   * ------------------------------------------------------------------ */

  const MAX_TRAIL_POINTS = 160;
  const TRAIL_MIN_DIST = 0.18;
  const MAX_ACTIVE_RINGS = 28;
  const MAX_ACTIVE_SHARDS = 128;

  let activeRunnerRig = null;

  /* ------------------------------------------------------------------ *
   * Theme & Material Helpers
   * ------------------------------------------------------------------ */
  function getTheme() {
    const cur = (NS.palette && NS.palette.current) || {};
    const p5 = (NS.palette && NS.palette.P5) || {};
    return {
      primaryHex: cur.primaryHex != null ? cur.primaryHex : (p5.redHex != null ? p5.redHex : 0xD94E3B),
      primaryDarkHex: cur.primaryDarkHex != null ? cur.primaryDarkHex : (p5.redDarkHex != null ? p5.redDarkHex : 0xA83324),
      goldHex: cur.goldHex != null ? cur.goldHex : (cur.yellowHex != null ? cur.yellowHex : 0xD9B35C),
      inkHex: cur.inkHex != null ? cur.inkHex : 0x161820,
      paperHex: cur.paperHex != null ? cur.paperHex : 0xF4F1EA,
    };
  }

  function getGfx() {
    return (NS.shader && NS.shader.gfx) || NS.gfx || null;
  }

  function getThree() {
    return (typeof window !== 'undefined' && window.THREE) ? window.THREE : null;
  }

  function makeArchMat(THREE, hex, opts) {
    if (NS.shader && typeof NS.shader.makeArchitecturalMat === 'function') {
      return NS.shader.makeArchitecturalMat(THREE, hex, opts || {});
    }
    const o = opts || {};
    return new THREE.MeshStandardMaterial({
      color: hex,
      roughness: o.roughness != null ? o.roughness : 0.42,
      metalness: o.metalness != null ? o.metalness : 0.18,
      flatShading: o.flatShading !== undefined ? o.flatShading : true,
      transparent: !!o.transparent,
      opacity: o.opacity != null ? o.opacity : 1.0,
      side: o.side != null ? o.side : THREE.FrontSide,
    });
  }

  function addEdges(THREE, mesh, hex, opacity) {
    if (!mesh || !mesh.geometry) return null;
    if (NS.shader && typeof NS.shader.addCrispEdges === 'function') {
      return NS.shader.addCrispEdges(THREE, mesh, hex, opacity);
    }
    const edgeGeom = new THREE.EdgesGeometry(mesh.geometry, 18);
    const edgeMat = new THREE.LineBasicMaterial({
      color: hex != null ? hex : 0x161820,
      transparent: opacity != null && opacity < 1,
      opacity: opacity != null ? opacity : 0.72,
    });
    const lines = new THREE.LineSegments(edgeGeom, edgeMat);
    mesh.add(lines);
    return lines;
  }

  function setMaterialHex(mat, hex) {
    if (!mat) return;
    if (mat.uniforms && mat.uniforms.uColor && mat.uniforms.uColor.value) {
      mat.uniforms.uColor.value.set(hex);
    } else if (mat.color && typeof mat.color.set === 'function') {
      mat.color.set(hex);
    }
  }

  /* ------------------------------------------------------------------ *
   * Continuous 3D Extruded Ribbon Trail (World-Space BufferGeometry)
   * ------------------------------------------------------------------ */
  const trailState = {
    scene: null,
    group: null,
    mainMesh: null,
    borderMesh: null,
    mainGeom: null,
    borderGeom: null,
    mainPos: null,
    borderPos: null,
    mainMat: null,
    borderMat: null,
    points: [], // [{ x, y, z, rx, rz, hw }]
  };

  function ensureTrailInScene(THREE) {
    const gfx = getGfx();
    const scene = gfx && gfx.scene;
    if (!THREE || !scene) return false;

    if (trailState.scene === scene && trailState.group && trailState.mainMesh) {
      if (trailState.group.parent !== scene) scene.add(trailState.group);
      return true;
    }

    // Dispose old trail buffers if scene was recreated
    if (trailState.group && trailState.group.parent) {
      trailState.group.parent.remove(trailState.group);
    }
    if (trailState.mainGeom) trailState.mainGeom.dispose();
    if (trailState.borderGeom) trailState.borderGeom.dispose();
    if (trailState.mainMat) trailState.mainMat.dispose();
    if (trailState.borderMat) trailState.borderMat.dispose();

    const theme = getTheme();
    const maxVerts = MAX_TRAIL_POINTS * 2;
    const maxIndices = (MAX_TRAIL_POINTS - 1) * 6;

    const indices = new Uint16Array(maxIndices);
    for (let i = 0; i < MAX_TRAIL_POINTS - 1; i++) {
      const v = i * 2;
      const idx = i * 6;
      indices[idx] = v;
      indices[idx + 1] = v + 1;
      indices[idx + 2] = v + 2;
      indices[idx + 3] = v + 1;
      indices[idx + 4] = v + 3;
      indices[idx + 5] = v + 2;
    }

    // Primary ceramic matte ribbon
    const mainPos = new Float32Array(maxVerts * 3);
    const mainGeom = new THREE.BufferGeometry();
    const mainAttr = new THREE.BufferAttribute(mainPos, 3);
    if (typeof mainAttr.setUsage === 'function' && THREE.DynamicDrawUsage !== undefined) {
      mainAttr.setUsage(THREE.DynamicDrawUsage);
    }
    mainGeom.setAttribute('position', mainAttr);
    mainGeom.setIndex(new THREE.BufferAttribute(indices, 1));
    mainGeom.setDrawRange(0, 0);

    const mainMat = new THREE.MeshBasicMaterial({
      color: theme.primaryHex,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    const mainMesh = new THREE.Mesh(mainGeom, mainMat);
    mainMesh.frustumCulled = false;
    mainMesh.renderOrder = 2;

    // Crisp architectural ink border under-strip (frames the ribbon with razor edges)
    const borderPos = new Float32Array(maxVerts * 3);
    const borderGeom = new THREE.BufferGeometry();
    const borderAttr = new THREE.BufferAttribute(borderPos, 3);
    if (typeof borderAttr.setUsage === 'function' && THREE.DynamicDrawUsage !== undefined) {
      borderAttr.setUsage(THREE.DynamicDrawUsage);
    }
    borderGeom.setAttribute('position', borderAttr);
    borderGeom.setIndex(new THREE.BufferAttribute(indices, 1));
    borderGeom.setDrawRange(0, 0);

    const borderMat = new THREE.MeshBasicMaterial({
      color: theme.inkHex,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    const borderMesh = new THREE.Mesh(borderGeom, borderMat);
    borderMesh.frustumCulled = false;
    borderMesh.renderOrder = 1;

    const group = new THREE.Group();
    group.name = 'lizi_ribbon_trail';
    group.add(borderMesh);
    group.add(mainMesh);
    scene.add(group);

    trailState.scene = scene;
    trailState.group = group;
    trailState.mainMesh = mainMesh;
    trailState.borderMesh = borderMesh;
    trailState.mainGeom = mainGeom;
    trailState.borderGeom = borderGeom;
    trailState.mainPos = mainPos;
    trailState.borderPos = borderPos;
    trailState.mainMat = mainMat;
    trailState.borderMat = borderMat;
    trailState.points = [];
    return true;
  }

  function rebuildTrailBuffers() {
    const pts = trailState.points;
    const count = pts.length;
    if (!trailState.mainGeom || !trailState.borderGeom) return;
    if (count < 2) {
      trailState.mainGeom.setDrawRange(0, 0);
      trailState.borderGeom.setDrawRange(0, 0);
      return;
    }

    const mPos = trailState.mainPos;
    const bPos = trailState.borderPos;
    const borderPad = 0.068;

    for (let i = 0; i < count; i++) {
      const p = pts[i];
      // Taper gently at the very oldest tail end so the ribbon dissolves cleanly behind the camera
      const tailFrac = i < 14 ? (i / 14) : 1.0;
      const taper = 0.18 + 0.82 * tailFrac;
      const hw = p.hw * taper;
      const bhw = (p.hw + borderPad) * taper;

      const lx = p.x - p.rx * hw;
      const lz = p.z - p.rz * hw;
      const rx = p.x + p.rx * hw;
      const rz = p.z + p.rz * hw;

      const blx = p.x - p.rx * bhw;
      const blz = p.z - p.rz * bhw;
      const brx = p.x + p.rx * bhw;
      const brz = p.z + p.rz * bhw;

      const mainY = p.y + 0.048;
      const borderY = p.y + 0.036;

      const vi = i * 6;
      mPos[vi] = lx;
      mPos[vi + 1] = mainY;
      mPos[vi + 2] = lz;
      mPos[vi + 3] = rx;
      mPos[vi + 4] = mainY;
      mPos[vi + 5] = rz;

      bPos[vi] = blx;
      bPos[vi + 1] = borderY;
      bPos[vi + 2] = blz;
      bPos[vi + 3] = brx;
      bPos[vi + 4] = borderY;
      bPos[vi + 5] = brz;
    }

    const drawCount = (count - 1) * 6;
    trailState.mainGeom.setDrawRange(0, drawCount);
    trailState.borderGeom.setDrawRange(0, drawCount);
    trailState.mainGeom.attributes.position.needsUpdate = true;
    trailState.borderGeom.attributes.position.needsUpdate = true;
  }

  function updateTrail(x, y, z, rightX, rightZ, halfWidth, forceCorner) {
    const THREE = getThree();
    if (!ensureTrailInScene(THREE)) return;

    const rLen = Math.hypot(rightX, rightZ) || 1;
    const rx = rightX / rLen;
    const rz = rightZ / rLen;
    const hw = halfWidth != null ? halfWidth : 0.34;
    const pts = trailState.points;

    if (pts.length === 0) {
      pts.push({ x, y, z, rx, rz, hw });
      pts.push({ x, y, z, rx, rz, hw });
      rebuildTrailBuffers();
      return;
    }

    const prevCommitted = pts[pts.length - 2];
    const head = pts[pts.length - 1];
    const dx = x - prevCommitted.x;
    const dy = y - prevCommitted.y;
    const dz = z - prevCommitted.z;
    const dist = Math.hypot(dx, dy, dz);

    // If runner teleported (e.g. course restart / seek), reset trail cleanly
    if (dist > 14.0) {
      pts.length = 0;
      pts.push({ x, y, z, rx, rz, hw });
      pts.push({ x, y, z, rx, rz, hw });
      rebuildTrailBuffers();
      return;
    }

    const dotRight = prevCommitted.rx * rx + prevCommitted.rz * rz;
    const isSharpCorner = !!forceCorner || dotRight < 0.72;

    if (isSharpCorner && dist > 0.03) {
      // Crisp 90-degree architectural ribbon fold: anchor diagonal miter transition then start new run cleanly
      const mx = prevCommitted.rx + rx;
      const mz = prevCommitted.rz + rz;
      const mLen = Math.hypot(mx, mz);
      if (mLen > 0.15) {
        const miterRx = mx / mLen;
        const miterRz = mz / mLen;
        // Scale half-width slightly by sqrt(2) on 90-deg miter so ribbon thickness stays razor-uniform!
        const miterScale = clamp(1 / Math.max(0.65, Math.abs(miterRx * rx + miterRz * rz)), 1.0, 1.42);
        head.x = x;
        head.y = y;
        head.z = z;
        head.rx = miterRx;
        head.rz = miterRz;
        head.hw = hw * miterScale;
      } else {
        head.x = x;
        head.y = y;
        head.z = z;
        head.rx = rx;
        head.rz = rz;
        head.hw = hw;
      }
      pts.push({ x, y, z, rx, rz, hw });
      while (pts.length > MAX_TRAIL_POINTS) pts.shift();
    } else if (dist >= TRAIL_MIN_DIST) {
      head.x = x;
      head.y = y;
      head.z = z;
      head.rx = rx;
      head.rz = rz;
      head.hw = hw;
      pts.push({ x, y, z, rx, rz, hw });
      while (pts.length > MAX_TRAIL_POINTS) pts.shift();
    } else {
      // Keep live head vertex glued directly under the prism core every single frame
      head.x = x;
      head.y = y;
      head.z = z;
      head.rx = rx;
      head.rz = rz;
      head.hw = hw;
    }

    rebuildTrailBuffers();
  }

  function resetTrail() {
    trailState.points.length = 0;
    if (trailState.mainGeom) trailState.mainGeom.setDrawRange(0, 0);
    if (trailState.borderGeom) trailState.borderGeom.setDrawRange(0, 0);
    clearVfx3D();
  }

  /* ------------------------------------------------------------------ *
   * 3D World-Space VFX (Floor Shockwave Rings + Shattering Faceted Shards)
   * ------------------------------------------------------------------ */
  const vfxState = {
    scene: null,
    group: null,
    ringGeomOuter: null,
    ringGeomInner: null,
    shardGeom: null,
    rings: [],
    shards: [],
  };

  function ensureVfxGroup(THREE) {
    const gfx = getGfx();
    const scene = gfx && gfx.scene;
    if (!THREE || !scene) return false;

    if (vfxState.scene === scene && vfxState.group) {
      if (vfxState.group.parent !== scene) scene.add(vfxState.group);
      return true;
    }

    clearVfx3D();
    if (vfxState.group && vfxState.group.parent) {
      vfxState.group.parent.remove(vfxState.group);
    }

    const group = new THREE.Group();
    group.name = 'lizi_vfx_3d';
    scene.add(group);

    if (!vfxState.ringGeomOuter) {
      vfxState.ringGeomOuter = new THREE.RingGeometry(0.80, 1.0, 36);
      vfxState.ringGeomOuter.rotateX(-Math.PI / 2);
    }
    if (!vfxState.ringGeomInner) {
      vfxState.ringGeomInner = new THREE.RingGeometry(0.58, 0.65, 32);
      vfxState.ringGeomInner.rotateX(-Math.PI / 2);
    }
    if (!vfxState.shardGeom) {
      vfxState.shardGeom = new THREE.OctahedronGeometry(0.14, 0);
    }

    vfxState.scene = scene;
    vfxState.group = group;
    return true;
  }

  function clearVfx3D() {
    for (let i = 0; i < vfxState.rings.length; i++) {
      const r = vfxState.rings[i];
      if (r.group && r.group.parent) r.group.parent.remove(r.group);
      if (r.outerMat) r.outerMat.dispose();
      if (r.innerMat) r.innerMat.dispose();
    }
    vfxState.rings.length = 0;

    for (let i = 0; i < vfxState.shards.length; i++) {
      const s = vfxState.shards[i];
      if (s.mesh && s.mesh.parent) s.mesh.parent.remove(s.mesh);
      if (s.mat) s.mat.dispose();
    }
    vfxState.shards.length = 0;
  }

  function spawnRing3D(x, y, z, colorHex, maxRadius) {
    const THREE = getThree();
    if (!ensureVfxGroup(THREE)) return;

    const theme = getTheme();
    const col = colorHex != null ? colorHex : theme.goldHex;
    const targetR = maxRadius != null ? maxRadius : 2.6;

    // Recycle oldest ring if over budget
    while (vfxState.rings.length >= MAX_ACTIVE_RINGS) {
      const old = vfxState.rings.shift();
      if (old.group && old.group.parent) old.group.parent.remove(old.group);
      if (old.outerMat) old.outerMat.dispose();
      if (old.innerMat) old.innerMat.dispose();
    }

    const group = new THREE.Group();
    group.position.set(x, y + 0.065, z);

    const outerMat = new THREE.MeshBasicMaterial({
      color: col,
      transparent: true,
      opacity: 0.92,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const outerMesh = new THREE.Mesh(vfxState.ringGeomOuter, outerMat);
    outerMesh.renderOrder = 4;
    group.add(outerMesh);

    const innerMat = new THREE.MeshBasicMaterial({
      color: theme.paperHex,
      transparent: true,
      opacity: 0.72,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const innerMesh = new THREE.Mesh(vfxState.ringGeomInner, innerMat);
    innerMesh.renderOrder = 4;
    group.add(innerMesh);

    group.scale.setScalar(0.28);
    vfxState.group.add(group);

    vfxState.rings.push({
      group,
      outerMat,
      innerMat,
      age: 0,
      maxAge: 0.44,
      startR: 0.28,
      maxR: targetR,
    });
  }

  function spawnShards3D(x, y, z, colorHex, count, power) {
    const THREE = getThree();
    if (!ensureVfxGroup(THREE)) return;

    const theme = getTheme();
    const mainCol = colorHex != null ? colorHex : theme.primaryHex;
    const num = clamp(Math.round(count != null ? count : 10), 1, 28);
    const pwr = power != null ? power : 1.0;
    const paletteSet = [mainCol, theme.goldHex, theme.paperHex, theme.inkHex];

    for (let i = 0; i < num; i++) {
      while (vfxState.shards.length >= MAX_ACTIVE_SHARDS) {
        const old = vfxState.shards.shift();
        if (old.mesh && old.mesh.parent) old.mesh.parent.remove(old.mesh);
        if (old.mat) old.mat.dispose();
      }

      const shardCol = i % 4 === 0 ? theme.goldHex : (i % 5 === 0 ? theme.paperHex : (i % 7 === 0 ? theme.inkHex : mainCol));
      const mat = makeArchMat(THREE, shardCol, {
        roughness: 0.30,
        metalness: shardCol === theme.goldHex ? 0.55 : 0.16,
        flatShading: true,
      });
      const mesh = new THREE.Mesh(vfxState.shardGeom, mat);
      const ang = (i / num) * Math.PI * 2 + (Math.random() - 0.5) * 0.6;
      const spd = (2.6 + Math.random() * 4.8) * pwr;
      const sc = 0.55 + Math.random() * 0.95;

      mesh.position.set(
        x + (Math.random() - 0.5) * 0.35,
        y + 0.15 + Math.random() * 0.35,
        z + (Math.random() - 0.5) * 0.35
      );
      mesh.scale.set(sc, sc * (0.75 + Math.random() * 0.6), sc);
      mesh.rotation.set(Math.random() * 6, Math.random() * 6, Math.random() * 6);
      vfxState.group.add(mesh);

      vfxState.shards.push({
        mesh,
        mat,
        vx: Math.cos(ang) * spd,
        vy: (3.2 + Math.random() * 4.4) * pwr,
        vz: Math.sin(ang) * spd,
        rx: (Math.random() - 0.5) * 14,
        ry: (Math.random() - 0.5) * 14,
        rz: (Math.random() - 0.5) * 14,
        floorY: y + 0.08,
        baseScale: sc,
        age: 0,
        maxAge: 0.48 + Math.random() * 0.34,
        col: paletteSet[i % paletteSet.length],
      });
    }
  }

  function stepVfx3D(dt) {
    const safeDt = clamp(dt || 0.016, 0.001, 0.05);

    // Advance 3D floor shockwave rings
    for (let i = vfxState.rings.length - 1; i >= 0; i--) {
      const r = vfxState.rings[i];
      r.age += safeDt;
      if (r.age >= r.maxAge) {
        if (r.group && r.group.parent) r.group.parent.remove(r.group);
        if (r.outerMat) r.outerMat.dispose();
        if (r.innerMat) r.innerMat.dispose();
        vfxState.rings.splice(i, 1);
        continue;
      }
      const u = clamp(r.age / r.maxAge, 0, 1);
      const easeOut = 1 - Math.pow(1 - u, 3);
      const curR = lerp(r.startR, r.maxR, easeOut);
      r.group.scale.setScalar(curR);
      const fade = Math.pow(1 - u, 1.5);
      r.outerMat.opacity = 0.92 * fade;
      r.innerMat.opacity = 0.68 * fade;
    }

    // Advance tumbling faceted shards with gravity + crisp floor bounce
    for (let i = vfxState.shards.length - 1; i >= 0; i--) {
      const s = vfxState.shards[i];
      s.age += safeDt;
      if (s.age >= s.maxAge) {
        if (s.mesh && s.mesh.parent) s.mesh.parent.remove(s.mesh);
        if (s.mat) s.mat.dispose();
        vfxState.shards.splice(i, 1);
        continue;
      }

      s.vy -= 18.8 * safeDt;
      s.mesh.position.x += s.vx * safeDt;
      s.mesh.position.y += s.vy * safeDt;
      s.mesh.position.z += s.vz * safeDt;

      if (s.mesh.position.y < s.floorY && s.vy < 0) {
        s.mesh.position.y = s.floorY;
        s.vy = -s.vy * 0.42;
        s.vx *= 0.72;
        s.vz *= 0.72;
      }

      s.mesh.rotation.x += s.rx * safeDt;
      s.mesh.rotation.y += s.ry * safeDt;
      s.mesh.rotation.z += s.rz * safeDt;

      const u = clamp(s.age / s.maxAge, 0, 1);
      const shrink = u > 0.55 ? Math.max(0.01, 1 - (u - 0.55) / 0.45) : 1;
      s.mesh.scale.setScalar(s.baseScale * shrink);
    }
  }

  /* ------------------------------------------------------------------ *
   * Sculpted Prism Core Runner Rig (Monument Valley × Ceramic Luxury)
   * ------------------------------------------------------------------ */
  function createRunnerRig(THREE) {
    const theme = getTheme();
    const root = new THREE.Group();
    root.name = 'lizi_prism_runner';

    const themeMats = [];
    const goldMats = [];
    const flashMats = [];

    // 1. Soft dark circular contact shadow disc anchored on bridge floor
    const shadowGeom = new THREE.CircleGeometry(0.56, 28);
    shadowGeom.rotateX(-Math.PI / 2);
    const shadowMat = new THREE.MeshBasicMaterial({
      color: theme.inkHex,
      transparent: true,
      opacity: 0.44,
      depthWrite: false,
    });
    const shadowDisc = new THREE.Mesh(shadowGeom, shadowMat);
    shadowDisc.position.y = 0.032;
    shadowDisc.renderOrder = 3;
    root.add(shadowDisc);

    // 2. Elevated Prism Body Pivot (hovers cleanly & lifts during parabolic jumps)
    const bodyGroup = new THREE.Group();
    bodyGroup.position.y = 0.64;
    root.add(bodyGroup);

    // Sculpted inner core spin group
    const coreSpinGroup = new THREE.Group();
    bodyGroup.add(coreSpinGroup);

    // Primary faceted ceramic-obsidian Icosahedron Core (~0.46 radius)
    const obsidianMat = makeArchMat(THREE, theme.inkHex, {
      roughness: 0.26,
      metalness: 0.24,
      flatShading: true,
    });
    flashMats.push(obsidianMat);
    const coreMesh = new THREE.Mesh(new THREE.IcosahedronGeometry(0.45, 0), obsidianMat);
    addEdges(THREE, coreMesh, theme.goldHex, 0.82);
    coreSpinGroup.add(coreMesh);

    // Equatorial theme-primary faceted diamond collar inlaid around the obsidian core
    const primaryBandMat = makeArchMat(THREE, theme.primaryHex, {
      roughness: 0.30,
      metalness: 0.16,
      flatShading: true,
    });
    themeMats.push(primaryBandMat);
    flashMats.push(primaryBandMat);
    const eqBand = new THREE.Mesh(new THREE.OctahedronGeometry(0.495, 0), primaryBandMat);
    eqBand.scale.set(1.02, 0.28, 1.02);
    addEdges(THREE, eqBand, theme.inkHex, 0.72);
    coreSpinGroup.add(eqBand);

    // Upper & lower pearl-ivory faceted architectural crown tips
    const pearlMat = makeArchMat(THREE, theme.paperHex, {
      roughness: 0.22,
      metalness: 0.10,
      flatShading: true,
    });
    flashMats.push(pearlMat);
    const innerCrystal = new THREE.Mesh(new THREE.OctahedronGeometry(0.35, 0), pearlMat);
    innerCrystal.scale.set(0.66, 1.56, 0.66);
    addEdges(THREE, innerCrystal, theme.inkHex, 0.52);
    coreSpinGroup.add(innerCrystal);

    // 3. Dual Nested Thin Brushed-Gold & Theme-Primary Orbiting Gyroscope Halo Rings
    const goldMat = makeArchMat(THREE, theme.goldHex, {
      roughness: 0.24,
      metalness: 0.62,
      flatShading: false,
    });
    goldMats.push(goldMat);

    const haloOuter = new THREE.Group();
    haloOuter.rotation.set(0.56, 0.20, 0.28);
    bodyGroup.add(haloOuter);

    const outerRingMesh = new THREE.Mesh(new THREE.TorusGeometry(0.70, 0.024, 10, 40), goldMat);
    haloOuter.add(outerRingMesh);

    // Twin delicate gold diamond satellite pips on outer gyroscope ring
    const pipGeom = new THREE.OctahedronGeometry(0.068, 0);
    const pipA = new THREE.Mesh(pipGeom, goldMat);
    pipA.position.set(0.70, 0, 0);
    haloOuter.add(pipA);
    const pipB = new THREE.Mesh(pipGeom, pearlMat);
    pipB.position.set(-0.70, 0, 0);
    haloOuter.add(pipB);

    const haloInnerMat = makeArchMat(THREE, theme.primaryHex, {
      roughness: 0.30,
      metalness: 0.28,
      flatShading: false,
    });
    themeMats.push(haloInnerMat);

    const haloInner = new THREE.Group();
    haloInner.rotation.set(-0.68, -0.35, 0.42);
    bodyGroup.add(haloInner);

    const innerRingMesh = new THREE.Mesh(new THREE.TorusGeometry(0.58, 0.019, 8, 36), haloInnerMat);
    haloInner.add(innerRingMesh);

    // 4. 2-Beat Shield Shell (subtle translucent geometric wireframe shell for invulnBeats > 0)
    const shieldShell = new THREE.Group();
    shieldShell.visible = false;
    bodyGroup.add(shieldShell);

    const shieldBaseGeom = new THREE.IcosahedronGeometry(0.86, 1);
    const shieldWireMat = new THREE.LineBasicMaterial({
      color: theme.goldHex,
      transparent: true,
      opacity: 0.78,
    });
    goldMats.push(shieldWireMat);
    const shieldWire = new THREE.LineSegments(new THREE.EdgesGeometry(shieldBaseGeom, 1), shieldWireMat);
    shieldShell.add(shieldWire);

    const shieldInnerMat = new THREE.MeshBasicMaterial({
      color: theme.paperHex,
      transparent: true,
      opacity: 0.11,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const shieldInnerMesh = new THREE.Mesh(shieldBaseGeom, shieldInnerMat);
    shieldShell.add(shieldInnerMesh);

    // Ensure trail & VFX containers are ready in the active scene
    ensureTrailInScene(THREE);
    ensureVfxGroup(THREE);

    const rig = {
      root,
      bodyGroup,
      coreSpinGroup,
      coreMesh,
      eqBand,
      innerCrystal,
      haloOuter,
      haloInner,
      shieldShell,
      shieldWireMat,
      shieldInnerMat,
      shadowDisc,
      shadowMat,
      themeMats,
      goldMats,
      flashMats,
      smoothHeading: Math.PI,
      headingInit: false,
    };

    activeRunnerRig = rig;
    return rig;
  }

  /* ------------------------------------------------------------------ *
   * Live Theme Recoloring (Song Album Accent)
   * ------------------------------------------------------------------ */
  function recolorRunnerForTheme(rig) {
    const targetRig = rig || activeRunnerRig || (getGfx() && (getGfx().runnerRig || getGfx().playerRig));
    const theme = getTheme();

    if (targetRig && Array.isArray(targetRig.themeMats)) {
      for (let i = 0; i < targetRig.themeMats.length; i++) {
        setMaterialHex(targetRig.themeMats[i], theme.primaryHex);
      }
    }
    if (targetRig && Array.isArray(targetRig.goldMats)) {
      for (let i = 0; i < targetRig.goldMats.length; i++) {
        setMaterialHex(targetRig.goldMats[i], theme.goldHex);
      }
    }
    if (trailState.mainMat) {
      setMaterialHex(trailState.mainMat, theme.primaryHex);
    }
    if (trailState.borderMat) {
      setMaterialHex(trailState.borderMat, theme.inkHex);
    }
  }

  /* ------------------------------------------------------------------ *
   * Per-Frame Prism Core Pose, Gyroscope Spin, Shadow & Trail Sync
   * ------------------------------------------------------------------ */
  function updateRunnerRig(rig, runner, dt, beatPhase, isFever, combo) {
    const targetRig = rig || activeRunnerRig;
    if (!targetRig || !runner) return;

    const safeDt = clamp(dt || 0.016, 0.001, 0.05);
    const phase = Number.isFinite(beatPhase) ? beatPhase : 0;
    const comboVal = Math.max(0, Number(combo) || 0);
    const fever = !!isFever;
    const jumpH = Math.max(0, Number(runner.y) || 0);
    const baseY = Number(runner.baseY) || 0;

    // 1. Anchor root directly on track floor elevation (x, baseY, z)
    targetRig.root.position.set(runner.x || 0, baseY, runner.z || 0);

    // Smooth travel heading rotation
    const desiredHeading = Number.isFinite(runner.heading)
      ? runner.heading
      : Math.atan2(runner.dirX || 0, runner.dirZ != null ? runner.dirZ : -1);
    if (!targetRig.headingInit) {
      targetRig.smoothHeading = desiredHeading;
      targetRig.headingInit = true;
    } else {
      const hFactor = 1 - Math.exp(-(runner.justTurned ? 22 : 14) * safeDt);
      targetRig.smoothHeading = lerpAngle(targetRig.smoothHeading, desiredHeading, hFactor);
    }
    targetRig.root.rotation.y = targetRig.smoothHeading;

    // 2. Contact Shadow Disc shrinks & softens gracefully with jump height
    if (targetRig.shadowDisc && targetRig.shadowMat) {
      if (runner.overGap) {
        targetRig.shadowDisc.visible = false;
      } else {
        targetRig.shadowDisc.visible = true;
        const sc = 1 / (1 + jumpH * 0.38);
        targetRig.shadowDisc.scale.setScalar(sc);
        targetRig.shadowMat.opacity = 0.44 / (1 + jumpH * 0.52);
      }
    }

    // 3. Elevated Prism Body Pose (subtle beat hover + jump arc + squash/stretch + bank roll)
    const grounded = jumpH < 0.04;
    const hoverBob = grounded ? Math.sin(phase * Math.PI * 2) * 0.048 : 0;
    targetRig.bodyGroup.position.y = 0.62 + jumpH + hoverBob;

    const sq = clamp(Number(runner.squash) || 0, -0.42, 0.45);
    const beatBump = Math.pow(1 - clamp(phase, 0, 1), 3) * (fever ? 0.08 : 0.045);
    const sy = 1 + sq + beatBump;
    const sxz = 1 - sq * 0.48 + beatBump * 0.4;
    targetRig.bodyGroup.scale.set(sxz, sy, sxz);

    targetRig.bodyGroup.rotation.z = Number(runner.bankRoll) || 0;
    targetRig.bodyGroup.rotation.x = Number(runner.pitchLean) || 0;

    // 4. Sculpted Core Forward Roll & Dual Gyroscope Halo Acceleration
    const spinBoost = 1 + Math.min(2.4, comboVal * 0.05) + (fever ? 0.85 : 0);
    if (targetRig.coreSpinGroup) {
      targetRig.coreSpinGroup.rotation.x += safeDt * (2.6 * spinBoost);
      targetRig.coreSpinGroup.rotation.y += safeDt * (0.95 * spinBoost);
    }
    if (targetRig.innerCrystal) {
      targetRig.innerCrystal.rotation.y -= safeDt * (2.2 * spinBoost);
    }
    if (targetRig.haloOuter) {
      targetRig.haloOuter.rotation.z += safeDt * (1.85 * spinBoost);
      targetRig.haloOuter.rotation.x = 0.56 + Math.sin(phase * Math.PI * 2) * (fever ? 0.24 : 0.12);
    }
    if (targetRig.haloInner) {
      targetRig.haloInner.rotation.y -= safeDt * (2.45 * spinBoost);
      targetRig.haloInner.rotation.z -= safeDt * (1.15 * spinBoost);
    }

    // 5. 2-Beat Shield Wireframe Shell (visible when invulnBeats > 0 or invulnTimer > 0)
    const shielded = (Number(runner.invulnBeats) || 0) > 0 || (Number(runner.invulnTimer) || 0) > 0;
    if (targetRig.shieldShell) {
      targetRig.shieldShell.visible = shielded;
      if (shielded) {
        targetRig.shieldShell.rotation.y += safeDt * 1.65;
        targetRig.shieldShell.rotation.x -= safeDt * 0.85;
        const pulse = 0.5 + 0.5 * Math.sin(performance.now() * 0.014);
        if (targetRig.shieldWireMat) targetRig.shieldWireMat.opacity = 0.45 + pulse * 0.42;
        if (targetRig.shieldInnerMat) targetRig.shieldInnerMat.opacity = 0.07 + pulse * 0.08;
      }
    }

    // 6. Update World-Space Continuous 3D Extruded Ribbon Trail during active gameplay
    const phaseState = NS.state && NS.state.phase;
    if (phaseState === 'playing') {
      const rx = Number.isFinite(runner.rightX) ? runner.rightX : 1;
      const rz = Number.isFinite(runner.rightZ) ? runner.rightZ : 0;
      const trailY = baseY + jumpH;
      const hw = runner.trailWidth != null ? runner.trailWidth : 0.34;
      updateTrail(runner.x || 0, trailY, runner.z || 0, rx, rz, hw, !!runner.justTurned);
      runner.justTurned = false;
    }
  }

  NS.rigs = {
    createRunnerRig,
    updateRunnerRig,
    recolorRunnerForTheme,
    spawnRing3D,
    spawnShards3D,
    stepVfx3D,
    resetTrail,
  };

})(window.__LIZI_GAME_NS = window.__LIZI_GAME_NS || {});

(function (NS) {
  'use strict';

  const { THREE_SCRIPT_SRC } = NS.CONST;

  /* ------------------------------------------------------------------ *
   * Lazy-Load Local Three.js (Exact Reliable Loader)
   * ------------------------------------------------------------------ */
  let threeLoadPromise = null;

  function ensureThreeLoaded() {
    if (typeof window !== 'undefined' && window.THREE) return Promise.resolve(window.THREE);
    if (threeLoadPromise) return threeLoadPromise;
    threeLoadPromise = new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[src="${THREE_SCRIPT_SRC}"]`);
      if (existing) {
        if (window.THREE) {
          resolve(window.THREE);
          return;
        }
        existing.addEventListener('load', () => {
          if (window.THREE) resolve(window.THREE);
          else reject(new Error('Three.js 加载后未挂载全局对象'));
        }, { once: true });
        existing.addEventListener('error', () => {
          threeLoadPromise = null;
          reject(new Error('无法加载本地 Three.js 引擎'));
        }, { once: true });
        return;
      }
      const script = document.createElement('script');
      script.src = THREE_SCRIPT_SRC;
      script.async = true;
      script.onload = () => {
        if (window.THREE) resolve(window.THREE);
        else {
          threeLoadPromise = null;
          reject(new Error('Three.js 初始化失败'));
        }
      };
      script.onerror = () => {
        threeLoadPromise = null;
        reject(new Error(`加载 ${THREE_SCRIPT_SRC} 失败`));
      };
      document.head.appendChild(script);
    });
    return threeLoadPromise;
  }

  /* ------------------------------------------------------------------ *
   * Shared 3D Architectural Scene State (LIZI PULSE · 折光轨迹)
   * ------------------------------------------------------------------ */
  const gfx = {
    inited: false,
    renderer: null,
    scene: null,
    camera: null,
    keyLight: null,
    hemiLight: null,
    rimLight: null,
    skyMesh: null,
    skyMat: null,
    sunGroup: null,
    sunDisc: null,
    sunHalo: null,
    cloudsGroup: null,
    clouds: [],
    courseGroup: null,
    runnerGroup: null,
    fxGroup: null,
    runnerRig: null,
    projVec: null,
    // Shared materials & registries for zero-rebuild theme/section morphing
    themeAccentMats: [],
    sectionMats: null,
    activeBeatGroups: new Map(),
    activeBeatMin: 1,
    activeBeatMax: 0,
    equalizerCols: [],
    shatterFragments: [],
    collectPulses: [],
    currentThemeState: null,
  };

  /* ------------------------------------------------------------------ *
   * Matte-Ceramic Architectural Material Factory
   * Clean daylight/twilight response under Directional + HemisphereLight
   * ------------------------------------------------------------------ */
  function makeArchitecturalMat(THREE, hex, opts = {}) {
    const colorVal = hex !== undefined ? hex : 0xF6F3EC;
    const roughness = opts.roughness !== undefined ? opts.roughness : 0.68;
    const metalness = opts.metalness !== undefined ? opts.metalness : 0.06;
    const flatShading = !!opts.flatShading;
    const transparent = !!opts.transparent;
    const opacity = opts.opacity !== undefined ? opts.opacity : 1.0;
    const side = opts.side !== undefined ? opts.side : THREE.FrontSide;
    const usePolyOffset = opts.polygonOffset !== false;

    const params = {
      color: colorVal,
      flatShading,
      side,
      transparent,
      opacity,
      depthWrite: opts.depthWrite !== undefined ? opts.depthWrite : !transparent,
    };

    if (usePolyOffset) {
      params.polygonOffset = true;
      params.polygonOffsetFactor = 1;
      params.polygonOffsetUnits = 1;
    }

    if (opts.map) {
      params.map = opts.map;
    }

    if (opts.emissive !== undefined) {
      params.emissive = opts.emissive;
      const rawIntensity = opts.emissiveIntensity !== undefined ? opts.emissiveIntensity : 0.14;
      // Strictly restrained architectural tint — never neon bloom
      params.emissiveIntensity = Math.max(0, Math.min(0.45, Number(rawIntensity) || 0));
    }

    if (typeof THREE.MeshStandardMaterial === 'function') {
      params.roughness = roughness;
      params.metalness = metalness;
      return new THREE.MeshStandardMaterial(params);
    }

    return new THREE.MeshLambertMaterial(params);
  }

  /* ------------------------------------------------------------------ *
   * Crisp Architectural Model Edge Lines (Monument Valley Contour)
   * ------------------------------------------------------------------ */
  function addCrispEdges(THREE, mesh, hex = 0x1A1E29, opacity = 0.28, opts = {}) {
    if (!THREE || !mesh || !mesh.geometry) return null;
    const threshold = (opts && typeof opts.thresholdAngle === 'number') ? opts.thresholdAngle : 25;
    const edgesGeo = (opts && opts.edgesGeo)
      ? opts.edgesGeo
      : new THREE.EdgesGeometry(mesh.geometry, threshold);

    const lineMat = (opts && opts.material)
      ? opts.material
      : new THREE.LineBasicMaterial({
          color: hex,
          transparent: true,
          opacity,
          depthWrite: opacity >= 0.99,
        });

    const lines = new THREE.LineSegments(edgesGeo, lineMat);
    lines.userData.isCrispEdge = true;
    lines.renderOrder = 1;
    mesh.add(lines);
    return lines;
  }

  NS.gfx = gfx;
  NS.shader = {
    gfx,
    ensureThreeLoaded,
    makeArchitecturalMat,
    addCrispEdges,
  };

})(typeof window !== 'undefined'
  ? (window.__LIZI_GAME_NS = window.__LIZI_GAME_NS || {})
  : (globalThis.__LIZI_GAME_NS = globalThis.__LIZI_GAME_NS || {}));

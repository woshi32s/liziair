(function (global) {
  'use strict';

  var DEFAULT_BPM = 120;
  var DEFAULT_DURATION = 180;
  var TARGET_HOP_SEC = 0.010;
  var MIN_BPM = 60;
  var MAX_BPM = 180;
  var PRIOR_CENTER_BPM = 122;
  var PRIOR_SIGMA_OCTAVES = 0.78;
  var LPF_CUTOFF_HZ = 150;
  var MID_HPF_HZ = 250;
  var MID_LPF_HZ = 2500;
  var KICK_HPF_HZ = 45;
  var PHASE_STEP_SEC = 0.002;
  var PHASE_WINDOW_SEC = 0.020;
  var BEAT_FEATURE_WINDOW_SEC = 0.030;
  var MAX_ACF_FRAMES = 18000;
  var STRUCTURE_WINDOW_BEATS = 8;
  var VALID_SECTIONS = ['intro', 'verse', 'buildup', 'drop', 'outro'];

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function safeProgress(onProgress, p, msg) {
    if (typeof onProgress === 'function') {
      try {
        onProgress(clamp(p, 0, 1), msg);
      } catch (_) {
        // Ignore progress listener errors
      }
    }
  }

  function isValidBpm(bpm, lo, hi) {
    return typeof bpm === 'number' && Number.isFinite(bpm) && bpm >= lo && bpm <= hi;
  }

  function isValidSection(section) {
    return VALID_SECTIONS.indexOf(section) !== -1;
  }

  function safeNumber(v, fallback) {
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  }

  function snareOf(beat) {
    if (!beat) return 0.5;
    return clamp(safeNumber(beat.snare, safeNumber(beat.kick, 0.5) * 0.5), 0, 1);
  }

  function percentile(values, p) {
    var n = values.length;
    if (n === 0) return 0;
    var sorted = new Float64Array(n);
    for (var i = 0; i < n; i++) sorted[i] = values[i];
    sorted.sort();
    var idx = clamp(Math.floor(n * p), 0, n - 1);
    return sorted[idx];
  }

  function medianOf(values) {
    if (!values || values.length === 0) return 0;
    var sorted = new Float64Array(values.length);
    for (var i = 0; i < values.length; i++) sorted[i] = values[i];
    sorted.sort();
    var mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
  }

  /**
   * Build a musical fallback chart when audio fetch or decoding fails.
   */
  function buildFallbackChart(bpm, duration) {
    var safeBpm = isValidBpm(bpm, 40, 240) ? Math.round(bpm * 2) / 2 : DEFAULT_BPM;
    var safeDuration =
      typeof duration === 'number' && Number.isFinite(duration) && duration > 0
        ? duration
        : DEFAULT_DURATION;
    var beatInterval = 60 / safeBpm;
    var beatOffset = 0;
    var count = Math.max(1, Math.floor(safeDuration / beatInterval));
    var beats = new Array(count);

    var dropStart = count >= 32 ? 20 : -1;
    var dropEnd = count >= 32 ? Math.min(count, 46) : -1;

    for (var i = 0; i < count; i++) {
      var isDownbeat = i % 4 === 0;
      var inBar = i % 4;
      var isDrop = dropStart >= 0 && i >= dropStart && i < dropEnd;
      var isPreDrop = dropStart >= 0 && i >= dropStart - 4 && i < dropStart;
      var section = 'verse';
      if (i < Math.max(4, Math.round(count * 0.1))) {
        section = 'intro';
      } else if (isPreDrop) {
        section = 'buildup';
      } else if (isDrop) {
        section = 'drop';
      } else if (i >= Math.round(count * 0.9)) {
        section = 'outro';
      }
      var isFever = isDrop;
      var baseEnergy = isDrop ? 0.78 : isPreDrop ? 0.62 : 0.46;
      var energy = clamp(baseEnergy + (isDownbeat ? 0.1 : inBar === 2 ? 0.04 : -0.04), 0, 1);
      var kick = isDownbeat ? 0.88 : inBar === 2 ? 0.64 : 0.34;
      var snare = inBar === 1 || inBar === 3 ? 0.72 : isPreDrop ? 0.5 : 0.26;
      var isStrong = kick >= 0.58 || (isDownbeat && energy >= 0.45);

      beats[i] = {
        index: i,
        time: beatOffset + i * beatInterval,
        energy: energy,
        kick: kick,
        snare: snare,
        section: section,
        isPreDrop: isPreDrop,
        isDownbeat: isDownbeat,
        isStrong: isStrong,
        isFever: isFever,
      };
    }

    return {
      analyzed: false,
      bpm: safeBpm,
      beatInterval: beatInterval,
      beatOffset: beatOffset,
      duration: safeDuration,
      beats: beats,
    };
  }

  /**
   * Decode an ArrayBuffer using a temporary AudioContext / OfflineAudioContext
   * and guarantee cleanup to avoid AudioContext leaks.
   */
  function decodeAudioArrayBuffer(arrayBuffer) {
    var OfflineCtx = global.OfflineAudioContext || global.webkitOfflineAudioContext;
    var LiveCtx = global.AudioContext || global.webkitAudioContext;
    var ctx = null;

    if (typeof OfflineCtx === 'function') {
      try {
        ctx = new OfflineCtx(1, 1, 44100);
      } catch (_) {
        ctx = null;
      }
    }
    if (!ctx && typeof LiveCtx === 'function') {
      ctx = new LiveCtx();
    }
    if (!ctx || typeof ctx.decodeAudioData !== 'function') {
      return Promise.reject(new Error('WebAudio decodeAudioData unavailable'));
    }

    var closeCtx = function () {
      if (ctx && typeof ctx.close === 'function') {
        try {
          var p = ctx.close();
          if (p && typeof p.catch === 'function') p.catch(function () {});
        } catch (_) {
          // Ignore close errors
        }
      }
    };

    return new Promise(function (resolve, reject) {
      var settled = false;
      var done = function (buf) {
        if (!settled) {
          settled = true;
          closeCtx();
          resolve(buf);
        }
      };
      var fail = function (err) {
        if (!settled) {
          settled = true;
          closeCtx();
          reject(err || new Error('Audio decode failed'));
        }
      };

      try {
        var ret = ctx.decodeAudioData(arrayBuffer, done, fail);
        if (ret && typeof ret.then === 'function') {
          ret.then(done, fail);
        }
      } catch (err) {
        fail(err);
      }
    });
  }

  function createBiquadCoefficients(type, cutoffHz, sampleRate, q) {
    var fc = Math.min(cutoffHz, sampleRate * 0.45);
    var w0 = (2 * Math.PI * fc) / sampleRate;
    var cosW0 = Math.cos(w0);
    var sinW0 = Math.sin(w0);
    var alpha = sinW0 / (2 * (q || Math.SQRT1_2));
    var invA0 = 1 / (1 + alpha);
    var b0;
    var b1;
    var b2;
    var a1;
    var a2;

    if (type === 'highpass') {
      b0 = ((1 + cosW0) * 0.5) * invA0;
      b1 = -(1 + cosW0) * invA0;
      b2 = b0;
      a1 = (-2 * cosW0) * invA0;
      a2 = (1 - alpha) * invA0;
    } else {
      b0 = ((1 - cosW0) * 0.5) * invA0;
      b1 = (1 - cosW0) * invA0;
      b2 = b0;
      a1 = (-2 * cosW0) * invA0;
      a2 = (1 - alpha) * invA0;
    }

    return { b0: b0, b1: b1, b2: b2, a1: a1, a2: a2 };
  }

  /**
   * Step 2: Downmix multi-channel AudioBuffer to mono and extract:
   * - lowEnergy (150Hz 2nd-order Butterworth LPF RMS per ~10ms frame)
   * - midEnergy (250~2500Hz 2nd-order Butterworth BPF RMS per frame)
   * - fullEnergy (fullband RMS per frame)
   * - kickFlux / snareFlux (positive differentials of low and mid envelopes)
   * - onset (adaptive-thresholded composite onset flux)
   */
  function extractEnvelopes(audioBuffer) {
    var sampleRate = audioBuffer.sampleRate || 44100;
    var totalSamples = audioBuffer.length | 0;
    var numChannels = Math.max(1, audioBuffer.numberOfChannels | 0);

    var channels = new Array(numChannels);
    for (var c = 0; c < numChannels; c++) {
      channels[c] = audioBuffer.getChannelData(c);
    }

    // Mono mix into a single Float32Array (zero-copy if already mono)
    var mono;
    if (numChannels === 1) {
      mono = channels[0];
    } else {
      mono = new Float32Array(totalSamples);
      var invCh = 1 / numChannels;
      if (numChannels === 2) {
        var ch0 = channels[0];
        var ch1 = channels[1];
        for (var s2 = 0; s2 < totalSamples; s2++) {
          mono[s2] = (ch0[s2] + ch1[s2]) * 0.5;
        }
      } else {
        for (var sm = 0; sm < totalSamples; sm++) {
          var acc = 0;
          for (var cm = 0; cm < numChannels; cm++) acc += channels[cm][sm];
          mono[sm] = acc * invCh;
        }
      }
    }

    var hopSamples = Math.max(1, Math.round(sampleRate * TARGET_HOP_SEC));
    var hopSec = hopSamples / sampleRate;
    var numFrames = Math.floor(totalSamples / hopSamples);

    var lowEnergy = new Float32Array(numFrames);
    var midEnergy = new Float32Array(numFrames);
    var fullEnergy = new Float32Array(numFrames);
    var hfEnergy = new Float32Array(numFrames);

    var lowHpCoeff = createBiquadCoefficients('highpass', KICK_HPF_HZ, sampleRate, Math.SQRT1_2);
    var lowCoeff = createBiquadCoefficients('lowpass', LPF_CUTOFF_HZ, sampleRate, Math.SQRT1_2);
    var midHpCoeff = createBiquadCoefficients('highpass', MID_HPF_HZ, sampleRate, 0.8);
    var midLpCoeff = createBiquadCoefficients('lowpass', MID_LPF_HZ, sampleRate, 0.8);

    var lowZ1 = 0;
    var lowZ2 = 0;
    var lowHpZ1 = 0;
    var lowHpZ2 = 0;
    var midHpZ1 = 0;
    var midHpZ2 = 0;
    var midHp2Z1 = 0;
    var midHp2Z2 = 0;
    var midLpZ1 = 0;
    var midLpZ2 = 0;
    var midLp2Z1 = 0;
    var midLp2Z2 = 0;
    var invHop = 1 / hopSamples;

    for (var f = 0; f < numFrames; f++) {
      var base = f * hopSamples;
      var lowSq = 0;
      var midSq = 0;
      var fullSq = 0;
      var hfSq = 0;

      for (var k = 0; k < hopSamples; k++) {
        var x = mono[base + k];
        var lowHp = lowHpCoeff.b0 * x + lowHpZ1;
        lowHpZ1 = lowHpCoeff.b1 * x - lowHpCoeff.a1 * lowHp + lowHpZ2;
        lowHpZ2 = lowHpCoeff.b2 * x - lowHpCoeff.a2 * lowHp;
        var y = lowCoeff.b0 * lowHp + lowZ1;
        lowZ1 = lowCoeff.b1 * lowHp - lowCoeff.a1 * y + lowZ2;
        lowZ2 = lowCoeff.b2 * lowHp - lowCoeff.a2 * y;

        var midHp = midHpCoeff.b0 * x + midHpZ1;
        midHpZ1 = midHpCoeff.b1 * x - midHpCoeff.a1 * midHp + midHpZ2;
        midHpZ2 = midHpCoeff.b2 * x - midHpCoeff.a2 * midHp;
        var midHp2 = midHpCoeff.b0 * midHp + midHp2Z1;
        midHp2Z1 = midHpCoeff.b1 * midHp - midHpCoeff.a1 * midHp2 + midHp2Z2;
        midHp2Z2 = midHpCoeff.b2 * midHp - midHpCoeff.a2 * midHp2;
        var mid = midLpCoeff.b0 * midHp2 + midLpZ1;
        midLpZ1 = midLpCoeff.b1 * midHp2 - midLpCoeff.a1 * mid + midLpZ2;
        midLpZ2 = midLpCoeff.b2 * midHp2 - midLpCoeff.a2 * mid;
        var mid2 = midLpCoeff.b0 * mid + midLp2Z1;
        midLp2Z1 = midLpCoeff.b1 * mid - midLpCoeff.a1 * mid2 + midLp2Z2;
        midLp2Z2 = midLpCoeff.b2 * mid - midLpCoeff.a2 * mid2;

        var hf = x - y;
        lowSq += y * y;
        midSq += mid2 * mid2;
        fullSq += x * x;
        hfSq += hf * hf;
      }

      lowEnergy[f] = Math.sqrt(lowSq * invHop);
      midEnergy[f] = Math.sqrt(midSq * invHop);
      fullEnergy[f] = Math.sqrt(fullSq * invHop);
      hfEnergy[f] = Math.sqrt(hfSq * invHop);
    }

    // Positive first-order flux
    var kickFlux = new Float32Array(numFrames);
    var snareFlux = new Float32Array(numFrames);
    var fullFlux = new Float32Array(numFrames);
    var kickFluxSqSum = 0;
    var snareFluxSqSum = 0;
    var fullFluxSqSum = 0;

    for (var i = 1; i < numFrames; i++) {
      var dk = lowEnergy[i] - lowEnergy[i - 1];
      if (dk > 0) {
        kickFlux[i] = dk;
        kickFluxSqSum += dk * dk;
      }

      var dm = midEnergy[i] - midEnergy[i - 1];
      if (dm > 0) {
        snareFlux[i] = dm;
        snareFluxSqSum += dm * dm;
      }

      var df = fullEnergy[i] - fullEnergy[i - 1];
      var dh = hfEnergy[i] - hfEnergy[i - 1];
      var combinedFull = (df > 0 ? df : 0) + 0.45 * (dh > 0 ? dh : 0);
      if (combinedFull > 0) {
        fullFlux[i] = combinedFull;
        fullFluxSqSum += combinedFull * combinedFull;
      }
    }

    var kickFluxRms = Math.sqrt(kickFluxSqSum / Math.max(1, numFrames));
    var snareFluxRms = Math.sqrt(snareFluxSqSum / Math.max(1, numFrames));
    var fullFluxRms = Math.sqrt(fullFluxSqSum / Math.max(1, numFrames));
    var invKickNorm = kickFluxRms > 1e-7 ? 1 / kickFluxRms : 0;
    var invSnareNorm = snareFluxRms > 1e-7 ? 1 / snareFluxRms : 0;
    var invFullNorm = fullFluxRms > 1e-7 ? 1 / fullFluxRms : 0;

    var rawOnset = new Float32Array(numFrames);
    for (var j = 0; j < numFrames; j++) {
      rawOnset[j] =
        kickFlux[j] * invKickNorm * 0.58 +
        snareFlux[j] * invSnareNorm * 0.27 +
        fullFlux[j] * invFullNorm * 0.15;
    }

    // Local mean subtraction (adaptive threshold) using O(N) prefix sum
    var prefix = new Float64Array(numFrames + 1);
    for (var p = 0; p < numFrames; p++) {
      prefix[p + 1] = prefix[p] + rawOnset[p];
    }

    var halfWin = Math.max(4, Math.round(0.35 / hopSec));
    var onset = new Float32Array(numFrames);
    var maxOnset = 0;
    for (var m = 0; m < numFrames; m++) {
      var lo = m - halfWin;
      if (lo < 0) lo = 0;
      var hi = m + halfWin + 1;
      if (hi > numFrames) hi = numFrames;
      var localMean = (prefix[hi] - prefix[lo]) / (hi - lo);
      var val = rawOnset[m] - localMean;
      if (val > 0) {
        onset[m] = val;
        if (val > maxOnset) maxOnset = val;
      }
    }

    return {
      hopSec: hopSec,
      numFrames: numFrames,
      duration: audioBuffer.duration || totalSamples / sampleRate,
      lowEnergy: lowEnergy,
      midEnergy: midEnergy,
      fullEnergy: fullEnergy,
      kickFlux: kickFlux,
      snareFlux: snareFlux,
      onset: onset,
      maxOnset: maxOnset,
    };
  }

  /**
   * Compute normalized autocorrelation at a single integer lag over [start, end).
   */
  function acfAtIntLag(onset, start, len, lag) {
    if (lag <= 0 || lag >= len) return 0;
    var limit = len - lag;
    var sum = 0;
    for (var i = 0; i < limit; i++) {
      sum += onset[start + i] * onset[start + i + lag];
    }
    return sum / limit;
  }

  /**
   * Compute linearly interpolated autocorrelation at a fractional lag.
   */
  function acfAtFracLag(onset, start, len, fracLag, cache) {
    var lo = Math.floor(fracLag);
    var hi = lo + 1;
    if (lo <= 0 || hi >= len) return 0;
    var vLo = cache && lo < cache.length ? cache[lo] : acfAtIntLag(onset, start, len, lo);
    var vHi = cache && hi < cache.length ? cache[hi] : acfAtIntLag(onset, start, len, hi);
    var t = fracLag - lo;
    return vLo + (vHi - vLo) * t;
  }

  function collectOnsetPeaks(onset, start, len) {
    var peaks = [];
    var maxValue = 0;
    for (var i = 1; i < len - 1; i++) {
      var v = onset[start + i];
      if (v > onset[start + i - 1] && v >= onset[start + i + 1] && v > 1e-12) {
        peaks.push({ rel: i, value: v });
        if (v > maxValue) maxValue = v;
      }
    }
    if (maxValue > 0) {
      var threshold = maxValue * 0.04;
      peaks = peaks.filter(function (peak) {
        return peak.value >= threshold;
      });
    }
    return peaks;
  }

  /**
   * Fraction of a candidate beat grid that actually contains an onset peak.
   * This rejects doubled tempo: when only every other grid slot has a hit, coverage
   * falls near 0.5. The phase is folded onto a circle so no initial offset is needed.
   */
  function beatGridCoverage(peaks, len, periodFrames) {
    var expected = Math.min(64, Math.floor(len / Math.max(1, periodFrames)));
    if (expected < 6 || peaks.length < 4) return 0;

    var bins = 72;
    var phaseCount = new Uint16Array(bins);
    var usable = Math.min(len, expected * periodFrames + periodFrames * 0.5);
    for (var p = 0; p < peaks.length; p++) {
      var rel = peaks[p].rel;
      if (rel > usable) continue;
      var phase = (rel / periodFrames) % 1;
      if (phase < 0) phase += 1;
      var bin = Math.floor(phase * bins);
      if (bin >= bins) bin = bins - 1;
      phaseCount[bin]++;
    }

    var halfWindow = 3;
    var bestWindow = 0;
    for (var center = 0; center < bins; center++) {
      var windowSum = 0;
      for (var d = -halfWindow; d <= halfWindow; d++) {
        windowSum += phaseCount[(center + d + bins) % bins];
      }
      if (windowSum > bestWindow) bestWindow = windowSum;
    }

    return clamp(bestWindow / expected, 0, 1);
  }

  function tempoPrior(bpm) {
    var oct = Math.log(bpm / PRIOR_CENTER_BPM) / Math.LN2;
    return Math.exp(-0.5 * (oct / PRIOR_SIGMA_OCTAVES) * (oct / PRIOR_SIGMA_OCTAVES));
  }

  function slowTempoGuard(bpm) {
    if (bpm < 65 || bpm > 85) return 1;
    var delta = (bpm - 75) / 7;
    return 1 + 0.22 * Math.exp(-0.5 * delta * delta);
  }

  function fastTempoGuard(bpm) {
    if (bpm < 150 || bpm > 175) return 1;
    var delta = (bpm - 162.5) / 8;
    return 1 + 0.20 * Math.exp(-0.5 * delta * delta);
  }

  function halfBeatPenalty(halfScore, beatScore) {
    if (halfScore > beatScore * 1.02) return 0.66;
    if (halfScore > beatScore * 0.86) return 0.82;
    return 1;
  }

  /**
   * Step 3: BPM estimation via multi-harmonic autocorrelation + log-Gaussian prior
   * centered at 122 BPM + beat-grid coverage + half-beat and double-tempo rejection.
   */
  function estimateBpm(env, fallbackBpm) {
    var onset = env.onset;
    var numFrames = env.numFrames;
    var hopSec = env.hopSec;
    var fallback = isValidBpm(fallbackBpm, 50, 210) ? fallbackBpm : null;

    if (numFrames < 60 || env.maxOnset <= 1e-7) {
      return fallback ? Math.round(fallback * 4) / 4 : DEFAULT_BPM;
    }

    // Use up to MAX_ACF_FRAMES from the center of the track for fast, steady estimation
    var acfLen = Math.min(numFrames, MAX_ACF_FRAMES);
    var acfStart = Math.floor((numFrames - acfLen) * 0.5);
    var onsetPeaks = collectOnsetPeaks(onset, acfStart, acfLen);

    // Precompute coarse integer-lag ACF up to 6 beats of MIN_BPM
    var maxBeatLag = Math.ceil(60 / MIN_BPM / hopSec);
    var maxCoarseLag = Math.min(acfLen - 2, maxBeatLag * 6 + 4);
    var acfCache = new Float64Array(maxCoarseLag + 1);

    for (var lag = 1; lag <= maxCoarseLag; lag++) {
      acfCache[lag] = acfAtIntLag(onset, acfStart, acfLen, lag);
    }

    function fallbackBoost(bpm) {
      if (fallback === null) return 1;
      var best = 1;
      var diff1 = bpm - fallback;
      if (Math.abs(diff1) <= 4.5) {
        best = Math.max(best, 1 + 0.35 * Math.exp(-0.5 * (diff1 / 1.5) * (diff1 / 1.5)));
      }
      var half = fallback * 0.5;
      if (half >= MIN_BPM && half <= MAX_BPM) {
        var diffH = bpm - half;
        if (Math.abs(diffH) <= 4.5) {
          best = Math.max(best, 1 + 0.18 * Math.exp(-0.5 * (diffH / 1.5) * (diffH / 1.5)));
        }
      }
      var dbl = fallback * 2;
      if (dbl >= MIN_BPM && dbl <= MAX_BPM) {
        var diffD = bpm - dbl;
        if (Math.abs(diffD) <= 4.5) {
          best = Math.max(best, 1 + 0.18 * Math.exp(-0.5 * (diffD / 1.5) * (diffD / 1.5)));
        }
      }
      return best;
    }

    function coarseScore(candBpm) {
      var periodFrames = 60 / candBpm / hopSec;
      var s1 = acfAtFracLag(onset, acfStart, acfLen, periodFrames, acfCache);
      var s2 = acfAtFracLag(onset, acfStart, acfLen, periodFrames * 2, acfCache);
      var s4 = acfAtFracLag(onset, acfStart, acfLen, periodFrames * 4, acfCache);
      var s6 = acfAtFracLag(onset, acfStart, acfLen, periodFrames * 6, acfCache);
      var half = acfAtFracLag(onset, acfStart, acfLen, periodFrames * 0.5, acfCache);
      var coverage = beatGridCoverage(onsetPeaks, acfLen, periodFrames);
      var comb = s1 * 0.66 + s2 * 0.48 + s4 * 0.30 + s6 * 0.12;
      return (
        comb *
        (0.24 + coverage * 0.76) *
        halfBeatPenalty(half, s1) *
        tempoPrior(candBpm) *
        slowTempoGuard(candBpm) *
        fastTempoGuard(candBpm) *
        fallbackBoost(candBpm)
      );
    }

    // Coarse scan in 0.5 BPM steps over [60, 180]
    var numSteps = Math.round((MAX_BPM - MIN_BPM) * 2) + 1;
    var coarseScores = new Float64Array(numSteps);
    var maxCoarseScore = 0;

    for (var idx = 0; idx < numSteps; idx++) {
      var candBpm = MIN_BPM + idx * 0.5;
      var score = coarseScore(candBpm);
      coarseScores[idx] = score;
      if (score > maxCoarseScore) maxCoarseScore = score;
    }

    if (maxCoarseScore <= 1e-12) {
      return fallback ? Math.round(fallback * 4) / 4 : DEFAULT_BPM;
    }

    // Collect top 5 distinct local peaks (separated by >= 3 BPM)
    var peaks = [];
    for (var p = 0; p < numSteps; p++) {
      var sc = coarseScores[p];
      var left = p > 0 ? coarseScores[p - 1] : -1;
      var right = p < numSteps - 1 ? coarseScores[p + 1] : -1;
      if (sc >= left && sc >= right && sc >= maxCoarseScore * 0.58) {
        peaks.push({ bpm: MIN_BPM + p * 0.5, score: sc });
      }
    }
    peaks.sort(function (a, b) {
      return b.score - a.score;
    });

    var topPeaks = [];
    for (var q = 0; q < peaks.length && topPeaks.length < 5; q++) {
      var tooClose = false;
      for (var r = 0; r < topPeaks.length; r++) {
        if (Math.abs(peaks[q].bpm - topPeaks[r].bpm) < 3.0) {
          tooClose = true;
          break;
        }
      }
      if (!tooClose) topPeaks.push(peaks[q]);
    }
    if (topPeaks.length === 0) {
      return fallback ? Math.round(fallback * 4) / 4 : DEFAULT_BPM;
    }

    // Fine 0.25 BPM verification using long beat harmonics (k = 1, 2, 4, 8, 12, 16)
    var harmonics = [
      { k: 1, w: 1.0 },
      { k: 2, w: 0.85 },
      { k: 4, w: 0.75 },
      { k: 8, w: 0.65 },
      { k: 12, w: 0.45 },
      { k: 16, w: 0.55 },
    ];

    function fineScore(testBpm) {
      var period = 60 / testBpm / hopSec;
      var wSum = 0;
      var valSum = 0;
      var s1 = acfAtFracLag(onset, acfStart, acfLen, period, acfCache);

      for (var hi = 0; hi < harmonics.length; hi++) {
        var fLag = period * harmonics[hi].k;
        if (fLag < acfLen * 0.72) {
          valSum += acfAtFracLag(onset, acfStart, acfLen, fLag, acfCache) * harmonics[hi].w;
          wSum += harmonics[hi].w;
        }
      }

      var fineComb = wSum > 0 ? valSum / wSum : 0;
      var half = acfAtFracLag(onset, acfStart, acfLen, period * 0.5, acfCache);
      var coverage = beatGridCoverage(onsetPeaks, acfLen, period);
      return (
        (fineComb + s1 * 0.12) *
        (0.20 + coverage * 0.80) *
        halfBeatPenalty(half, s1) *
        tempoPrior(testBpm) *
        slowTempoGuard(testBpm) *
        fastTempoGuard(testBpm) *
        fallbackBoost(testBpm)
      );
    }

    var candidates = [];
    var tested = Object.create(null);
    for (var tp = 0; tp < topPeaks.length; tp++) {
      var center = topPeaks[tp].bpm;
      for (var d = -4; d <= 4; d++) {
        var testBpm = clamp(Math.round((center + d * 0.25) * 100) / 100, MIN_BPM, MAX_BPM);
        var key = testBpm.toFixed(2);
        if (tested[key]) continue;
        tested[key] = true;
        candidates.push({ bpm: testBpm, score: fineScore(testBpm) });
      }
    }

    candidates.sort(function (a, b) {
      return b.score - a.score;
    });
    if (!candidates.length) {
      return fallback ? Math.round(fallback * 4) / 4 : DEFAULT_BPM;
    }

    var winner = candidates[0].bpm;
    var winnerCoverage = beatGridCoverage(onsetPeaks, acfLen, 60 / winner / hopSec);
    if (winner >= 150 && winner <= 175) {
      var slow = winner * 0.5;
      var slowCoverage = beatGridCoverage(onsetPeaks, acfLen, 60 / slow / hopSec);
      if (slowCoverage > winnerCoverage * 1.10) return Math.round(slow * 4) / 4;
    } else if (winner >= 65 && winner <= 88) {
      var fast = winner * 2;
      var fastCoverage = beatGridCoverage(onsetPeaks, acfLen, 60 / fast / hopSec);
      if (fastCoverage > winnerCoverage * 1.10) return Math.round(fast * 4) / 4;
    }

    return Math.round(winner * 4) / 4;
  }

  /**
   * Step 4: Phase lock beatOffset in [0, beatInterval) at 2ms resolution.
   * Coarse-to-fine refinement avoids the half-beat phase traps that occur when
   * the dominant transient repeats at double tempo.
   */
  function lockBeatPhase(env, bpm) {
    var onset = env.onset;
    var numFrames = env.numFrames;
    var hopSec = env.hopSec;
    var duration = env.duration;
    var beatInterval = 60 / bpm;

    if (numFrames === 0 || env.maxOnset <= 1e-7) {
      return 0;
    }

    var winFrames = Math.ceil(PHASE_WINDOW_SEC / hopSec);
    var numCandidates = Math.max(1, Math.floor(beatInterval / 0.01));
    var bestCoarse = 0;
    var bestScore = -1;

    for (var c = 0; c < numCandidates; c++) {
      var phi = c * 0.01;
      var score = 0;

      for (var t = phi; t < duration; t += beatInterval) {
        var centerIdx = Math.round(t / hopSec);
        var lo = centerIdx - winFrames;
        var hi = centerIdx + winFrames;
        if (lo < 0) lo = 0;
        if (hi >= numFrames) hi = numFrames - 1;

        var localBest = 0;
        for (var j = lo; j <= hi; j++) {
          var dt = Math.abs(j * hopSec - t);
          if (dt <= PHASE_WINDOW_SEC + 1e-6) {
            // Mild triangular proximity weighting prevents flat plateaus and centers on exact transient
            var w = 1 - 0.35 * (dt / PHASE_WINDOW_SEC);
            var v = onset[j] * w;
            if (v > localBest) localBest = v;
          }
        }
        score += localBest;
      }

      if (score > bestScore) {
        bestScore = score;
        bestCoarse = phi;
      }
    }

    var fineLo = Math.max(0, bestCoarse - 0.02);
    var fineHi = Math.min(beatInterval, bestCoarse + 0.02);
    var bestPhi = bestCoarse;
    var bestFine = -1;

    for (var q = 0; q < 40; q++) {
      var fp = fineLo + (q * (fineHi - fineLo)) / 39;
      var fScore = 0;
      for (var ft = fp; ft < duration; ft += beatInterval) {
        var fCenter = Math.round(ft / hopSec);
        var fLo = fCenter - winFrames;
        var fHi = fCenter + winFrames;
        if (fLo < 0) fLo = 0;
        if (fHi >= numFrames) fHi = numFrames - 1;
        var fBest = 0;
        for (var fj = fLo; fj <= fHi; fj++) {
          var fdt = Math.abs(fj * hopSec - ft);
          if (fdt <= PHASE_WINDOW_SEC + 1e-6) {
            var fv = onset[fj] * (1 - 0.5 * fdt / PHASE_WINDOW_SEC);
            if (fv > fBest) fBest = fv;
          }
        }
        fScore += fBest;
      }
      if (fScore > bestFine) {
        bestFine = fScore;
        bestPhi = fp;
      }
    }

    return Math.round(bestPhi * 2000) / 2000;
  }

  /**
   * Step 5: Generate per-beat chart, align downbeat, publish snare energy,
   * section labels from an 8-beat sliding window, and 1-bar pre-drop markers.
   */
  function buildBeatsFromAnalysis(env, bpm, rawOffset) {
    var duration = env.duration;
    var hopSec = env.hopSec;
    var numFrames = env.numFrames;
    var lowEnergy = env.lowEnergy;
    var midEnergy = env.midEnergy;
    var fullEnergy = env.fullEnergy;
    var kickFlux = env.kickFlux;
    var snareFlux = env.snareFlux;
    var beatInterval = 60 / bpm;

    // Normalize low/mid envelopes and positive flux by robust high percentiles.
    var p95Low = percentile(lowEnergy, 0.95);
    var p95Mid = percentile(midEnergy, 0.95);
    var p95KickFlux = percentile(kickFlux, 0.95);
    var p95SnareFlux = percentile(snareFlux, 0.95);
    var invLow = p95Low > 1e-7 ? 1 / p95Low : 0;
    var invMid = p95Mid > 1e-7 ? 1 / p95Mid : 0;
    var invKickFlux = p95KickFlux > 1e-7 ? 1 / p95KickFlux : 0;
    var invSnareFlux = p95SnareFlux > 1e-7 ? 1 / p95SnareFlux : 0;

    var winFrames = Math.max(1, Math.ceil(BEAT_FEATURE_WINDOW_SEC / hopSec));

    function sampleBeatRaw(t) {
      var center = Math.round(t / hopSec);
      if (center >= numFrames) center = numFrames - 1;
      if (center < 0) center = 0;
      var lo = center - winFrames;
      var hi = center + winFrames;
      if (lo < 0) lo = 0;
      if (hi >= numFrames) hi = numFrames - 1;

      var energySum = 0;
      var energyMax = 0;
      var kickMax = 0;
      var snareMax = 0;
      var count = 0;

      for (var j = lo; j <= hi; j++) {
        if (Math.abs(j * hopSec - t) <= BEAT_FEATURE_WINDOW_SEC + hopSec * 0.5) {
          var fe = fullEnergy[j];
          energySum += fe;
          if (fe > energyMax) energyMax = fe;
          var ks = kickFlux[j] * invKickFlux * 0.65 + lowEnergy[j] * invLow * 0.35;
          if (ks > kickMax) kickMax = ks;
          var ss = snareFlux[j] * invSnareFlux * 0.70 + midEnergy[j] * invMid * 0.30;
          if (ss > snareMax) snareMax = ss;
          count++;
        }
      }

      var energyAvg = count > 0 ? energySum / count : 0;
      return {
        energy: energyAvg * 0.65 + energyMax * 0.35,
        kick: kickMax,
        snare: snareMax,
        low: lowEnergy[center] * invLow,
        mid: midEnergy[center] * invMid,
      };
    }

    // Keep the phase selected by lockBeatPhase. Re-deriving a downbeat from a
    // 4-slot mean is fragile when every beat contains a kick; a two-beat move
    // would still look periodic but introduce >12ms timing error.
    var beatOffset = rawOffset;
    if (beatOffset >= duration) beatOffset = 0;

    // Second pass: collect final beat features starting at aligned downbeat beatOffset
    var rawEnergies = [];
    var rawKicks = [];
    var rawSnares = [];
    var rawLows = [];
    var rawMids = [];
    var beatTimes = [];

    for (var t = beatOffset; t < duration; t += beatInterval) {
      var f = sampleBeatRaw(t);
      beatTimes.push(t);
      rawEnergies.push(f.energy);
      rawKicks.push(f.kick);
      rawSnares.push(f.snare);
      rawLows.push(f.low);
      rawMids.push(f.mid);
    }

    var nBeats = beatTimes.length;
    var eNormRef = percentile(rawEnergies, 0.95);
    var kNormRef = percentile(rawKicks, 0.95);
    var sNormRef = percentile(rawSnares, 0.95);
    var invE = eNormRef > 1e-7 ? 1 / eNormRef : 0;
    var invK = kNormRef > 1e-7 ? 1 / kNormRef : 0;
    var invS = sNormRef > 1e-7 ? 1 / sNormRef : 0;

    var beats = new Array(nBeats);
    var normEnergies = new Float64Array(nBeats);

    for (var i = 0; i < nBeats; i++) {
      var energy = clamp(rawEnergies[i] * invE, 0, 1);
      var kick = clamp(rawKicks[i] * invK, 0, 1);
      var snare = clamp(rawSnares[i] * invS, 0, 1);
      var isDownbeat = i % 4 === 0;
      var isStrong = kick >= 0.58 || (isDownbeat && energy >= 0.45);
      normEnergies[i] = energy;

      beats[i] = {
        index: i,
        time: beatTimes[i],
        energy: energy,
        kick: kick,
        snare: snare,
        section: 'verse',
        isPreDrop: false,
        isDownbeat: isDownbeat,
        isStrong: isStrong,
        isFever: false,
      };
    }

    // Centered 8-beat moving average: local loudness plus first-order slope.
    var smooth = new Float64Array(nBeats);
    var slope = new Float64Array(nBeats);
    var smoothLow = new Float64Array(nBeats);
    var smoothMid = new Float64Array(nBeats);

    if (nBeats > 0) {
      var ePrefix = new Float64Array(nBeats + 1);
      var lPrefix = new Float64Array(nBeats + 1);
      var mPrefix = new Float64Array(nBeats + 1);
      for (var ep = 0; ep < nBeats; ep++) {
        ePrefix[ep + 1] = ePrefix[ep] + normEnergies[ep];
        lPrefix[ep + 1] = lPrefix[ep] + rawLows[ep];
        mPrefix[ep + 1] = mPrefix[ep] + rawMids[ep];
      }

      for (var sm = 0; sm < nBeats; sm++) {
        var wLo = Math.max(0, sm - STRUCTURE_WINDOW_BEATS / 2);
        var wHi = Math.min(nBeats, sm + STRUCTURE_WINDOW_BEATS / 2);
        var leftN = Math.max(1, Math.min(4, sm));
        var rightN = Math.max(1, Math.min(4, nBeats - 1 - sm));
        var leftMean = (ePrefix[sm] - ePrefix[Math.max(0, sm - leftN)]) / leftN;
        var rightMean =
          (ePrefix[Math.min(nBeats, sm + 1 + rightN)] - ePrefix[Math.min(nBeats, sm + 1)]) / rightN;
        smooth[sm] = (ePrefix[wHi] - ePrefix[wLo]) / Math.max(1, wHi - wLo);
        slope[sm] = rightMean - leftMean;
        smoothLow[sm] = (lPrefix[wHi] - lPrefix[wLo]) / Math.max(1, wHi - wLo);
        smoothMid[sm] = (mPrefix[wHi] - mPrefix[wLo]) / Math.max(1, wHi - wLo);
      }
    }

    var medianEnergy = medianOf(smooth);
    var medianLow = medianOf(smoothLow);
    var medianMid = medianOf(smoothMid);
    var medianSlope = medianOf(slope);
    var introEnd = Math.min(nBeats, Math.max(8, Math.round(nBeats * 0.10)));
    var outroStart = Math.max(introEnd, Math.round(nBeats * 0.88));

    for (var bi = 0; bi < nBeats; bi++) {
      var dropHot =
        smooth[bi] >= medianEnergy * 1.25 &&
        smooth[bi] >= 0.52 &&
        smoothLow[bi] >= medianLow * 1.20 &&
        smoothMid[bi] >= medianMid * 1.05;
      var early = bi < introEnd;
      var late = bi >= outroStart;
      var rising = slope[bi] >= Math.max(0.035, medianSlope + 0.02);
      var section = 'verse';

      if (early) {
        section = 'intro';
      } else if (late) {
        section = 'outro';
      } else if (dropHot) {
        section = 'drop';
      } else if (rising) {
        section = 'buildup';
      }
      beats[bi].section = section;
    }

    // A drop should be a sustained high-energy run, not a lone transient.
    for (var di = 0; di < nBeats; ) {
      if (beats[di].section !== 'drop') {
        di++;
        continue;
      }
      var dEnd = di + 1;
      while (dEnd < nBeats && beats[dEnd].section === 'drop') dEnd++;
      if (dEnd - di < 4) {
        for (var dFill = di; dFill < dEnd; dFill++) beats[dFill].section = 'verse';
      }
      di = dEnd;
    }

    // Fill short non-drop islands inside a long drop.
    for (var mi = 0; mi < nBeats; mi++) {
      if (beats[mi].section === 'drop') continue;
      var mEnd = mi;
      while (mEnd < nBeats && beats[mEnd].section !== 'drop') mEnd++;
      if (mi > 0 && mEnd < nBeats && mEnd - mi < 3) {
        for (var mFill = mi; mFill < mEnd; mFill++) beats[mFill].section = 'drop';
      }
      mi = mEnd;
    }

    // Pre-drop: exactly the four beats immediately before a drop run.
    for (var pi = 4; pi < nBeats; pi++) {
      if (beats[pi].section === 'drop' && beats[pi - 4].section !== 'drop') {
        for (var pj = pi - 4; pj < pi; pj++) {
          beats[pj].isPreDrop = true;
          if (beats[pj].section === 'verse') beats[pj].section = 'buildup';
        }
      }
    }

    // Fever chorus detection: 8-beat moving average, threshold = max(0.55, 70th percentile),
    // contiguous runs of >= 8 beats above threshold marked isFever = true.
    if (nBeats >= 8) {
      var p70 = percentile(smooth, 0.70);
      var feverThreshold = Math.max(0.55, p70);

      var runStart = -1;
      for (var b = 0; b <= nBeats; b++) {
        var hot = b < nBeats && smooth[b] >= feverThreshold;
        if (hot) {
          if (runStart === -1) runStart = b;
        } else if (runStart !== -1) {
          if (b - runStart >= 8) {
            for (var k = runStart; k < b; k++) {
              beats[k].isFever = true;
            }
          }
          runStart = -1;
        }
      }
    }

    return {
      analyzed: true,
      bpm: bpm,
      beatInterval: beatInterval,
      beatOffset: beatOffset,
      duration: duration,
      beats: beats,
    };
  }

  /**
   * Public API 1: Analyze an audio URL into a beat-locked playable Chart.
   * Never throws unhandled exceptions; degrades cleanly to buildFallbackChart on failure.
   */
  function analyzeAudioUrl(url, options) {
    var opts = options && typeof options === 'object' ? options : {};
    var fallbackBpm = isValidBpm(opts.fallbackBpm, 40, 240) ? opts.fallbackBpm : DEFAULT_BPM;
    var durationHint =
      typeof opts.durationHint === 'number' && Number.isFinite(opts.durationHint) && opts.durationHint > 0
        ? opts.durationHint
        : DEFAULT_DURATION;
    var signal = opts.signal;
    var onProgress = opts.onProgress;

    return Promise.resolve()
      .then(function () {
        if (signal && signal.aborted) {
          return buildFallbackChart(fallbackBpm, durationHint);
        }
        if (!url || typeof global.fetch !== 'function') {
          return buildFallbackChart(fallbackBpm, durationHint);
        }

        safeProgress(onProgress, 0.15, '读取音频流…');
        return global
          .fetch(url, signal ? { signal: signal } : undefined)
          .then(function (resp) {
            if (!resp || !resp.ok) {
              throw new Error('Audio fetch failed: ' + (resp ? resp.status : 'no response'));
            }
            return resp.arrayBuffer();
          })
          .then(function (arrayBuffer) {
            if (signal && signal.aborted) {
              return null;
            }
            if (!arrayBuffer || arrayBuffer.byteLength < 64) {
              throw new Error('Empty audio payload');
            }
            safeProgress(onProgress, 0.45, '解码音频波形…');
            return decodeAudioArrayBuffer(arrayBuffer);
          })
          .then(function (audioBuffer) {
            if (!audioBuffer || (signal && signal.aborted)) {
              return buildFallbackChart(fallbackBpm, durationHint);
            }
            if (!audioBuffer.length || audioBuffer.length < 64) {
              return buildFallbackChart(fallbackBpm, audioBuffer.duration || durationHint);
            }

            safeProgress(onProgress, 0.7, '分析 BPM 与鼓点相位…');
            var env = extractEnvelopes(audioBuffer);
            var bpm = estimateBpm(env, opts.fallbackBpm);
            var rawOffset = lockBeatPhase(env, bpm);

            safeProgress(onProgress, 0.95, '生成节拍舞池谱面…');
            var chart = buildBeatsFromAnalysis(env, bpm, rawOffset);
            safeProgress(onProgress, 1, '谱面就绪');
            return chart;
          });
      })
      .catch(function () {
        safeProgress(onProgress, 1, '已切换基础节拍谱面');
        return buildFallbackChart(fallbackBpm, durationHint);
      });
  }

  /**
   * Public API 2: Rescale an existing Chart (e.g. multiplier = 0.5 | 1 | 2) without re-decoding audio.
   */
  function rescaleChart(chart, multiplier) {
    var mul =
      typeof multiplier === 'number' && Number.isFinite(multiplier) && multiplier > 0
        ? multiplier
        : 1;

    if (!chart || !isValidBpm(chart.bpm, 10, 600)) {
      return buildFallbackChart(DEFAULT_BPM * mul, DEFAULT_DURATION);
    }

    var newBpm = Math.round(chart.bpm * mul * 100) / 100;
    var newInterval = 60 / newBpm;
    var beatOffset =
      typeof chart.beatOffset === 'number' && Number.isFinite(chart.beatOffset) && chart.beatOffset >= 0
        ? chart.beatOffset
        : 0;
    var srcBeats = Array.isArray(chart.beats) ? chart.beats : [];
    var duration =
      typeof chart.duration === 'number' && Number.isFinite(chart.duration) && chart.duration > 0
        ? chart.duration
        : srcBeats.length > 0
          ? srcBeats[srcBeats.length - 1].time + (chart.beatInterval || 60 / chart.bpm)
          : DEFAULT_DURATION;

    // Fast path for multiplier === 1: return an immutable copy
    if (mul === 1 && srcBeats.length > 0) {
      var cloned = new Array(srcBeats.length);
      for (var ci = 0; ci < srcBeats.length; ci++) {
        var sb = srcBeats[ci];
        cloned[ci] = {
          index: ci,
          time: sb.time,
          energy: sb.energy,
          kick: sb.kick,
          snare: snareOf(sb),
          section: isValidSection(sb.section) ? sb.section : 'verse',
          isPreDrop: Boolean(sb.isPreDrop),
          isDownbeat: Boolean(sb.isDownbeat),
          isStrong: Boolean(sb.isStrong),
          isFever: Boolean(sb.isFever),
        };
      }
      return {
        analyzed: Boolean(chart.analyzed),
        bpm: chart.bpm,
        beatInterval: 60 / chart.bpm,
        beatOffset: beatOffset,
        duration: duration,
        beats: cloned,
      };
    }

    var beats = [];
    var srcLen = srcBeats.length;
    var srcInterval = chart.beatInterval || 60 / chart.bpm;
    var alignTol = Math.min(srcInterval, newInterval) * 0.25;
    var cursor = 0;
    var index = 0;

    for (var t = beatOffset; t < duration; t += newInterval) {
      var energy = 0.5;
      var kick = index % 4 === 0 ? 0.8 : 0.45;
      var snare = index % 2 === 1 ? 0.7 : 0.3;
      var section = 'verse';
      var isPreDrop = false;
      var isFever = false;
      var alignedStrong = false;

      if (srcLen > 0) {
        while (cursor < srcLen - 1 && srcBeats[cursor + 1].time <= t) {
          cursor++;
        }
        var prev = srcBeats[cursor];
        var next = cursor + 1 < srcLen ? srcBeats[cursor + 1] : prev;

        var dtPrev = Math.abs(t - prev.time);
        var dtNext = Math.abs(next.time - t);
        var nearest = dtPrev <= dtNext ? prev : next;
        var nearestDist = dtPrev <= dtNext ? dtPrev : dtNext;

        if (prev === next || next.time <= prev.time) {
          energy = prev.energy;
          kick = nearestDist <= alignTol ? prev.kick : prev.kick * 0.6;
          snare = snareOf(nearest);
          section = isValidSection(nearest.section) ? nearest.section : 'verse';
          isPreDrop = Boolean(nearest.isPreDrop);
          isFever = Boolean(prev.isFever);
          alignedStrong = nearestDist <= alignTol && Boolean(prev.isStrong);
        } else {
          var frac = clamp((t - prev.time) / (next.time - prev.time), 0, 1);
          energy = prev.energy + (next.energy - prev.energy) * frac;
          var prevSnare = snareOf(prev);
          var nextSnare = snareOf(next);
          snare = prevSnare + (nextSnare - prevSnare) * frac;
          if (nearestDist <= alignTol) {
            kick = nearest.kick;
            snare = snareOf(nearest);
            section = isValidSection(nearest.section) ? nearest.section : 'verse';
            isPreDrop = Boolean(nearest.isPreDrop);
            alignedStrong = Boolean(nearest.isStrong);
          } else {
            // Interpolated off-beat subdivision (e.g. 2x half-beats)
            kick = (prev.kick + (next.kick - prev.kick) * frac) * 0.58;
          }
          isFever = Boolean(prev.isFever && next.isFever) || Boolean(nearest.isFever);
        }
      }

      var isDownbeat = index % 4 === 0;
      var isStrong = alignedStrong || kick >= 0.58 || (isDownbeat && energy >= 0.45);
      beats.push({
        index: index,
        time: t,
        energy: clamp(energy, 0, 1),
        kick: clamp(kick, 0, 1),
        snare: clamp(snare, 0, 1),
        section: section,
        isPreDrop: isPreDrop,
        isDownbeat: isDownbeat,
        isStrong: isStrong,
        isFever: isFever,
      });
      index++;
    }

    return {
      analyzed: Boolean(chart.analyzed),
      bpm: newBpm,
      beatInterval: newInterval,
      beatOffset: beatOffset,
      duration: duration,
      beats: beats,
    };
  }

  /**
   * Public API 3: Crisp, non-fatiguing WebAudio action SFX synthesizer with soft limiter bus.
   */
  function createSfx(audioCtx) {
    var ctx = audioCtx || null;
    var volume = 0.55;
    var enabled = true;
    var masterGain = null;
    var compressor = null;
    var noiseBuffer = null;

    function ensureGraph() {
      if (!ctx) {
        var LiveCtx = global.AudioContext || global.webkitAudioContext;
        if (typeof LiveCtx !== 'function') return false;
        try {
          ctx = new LiveCtx();
        } catch (_) {
          return false;
        }
      }

      if (!masterGain) {
        try {
          masterGain = ctx.createGain();
          masterGain.gain.value = enabled ? volume : 0;

          if (typeof ctx.createDynamicsCompressor === 'function') {
            compressor = ctx.createDynamicsCompressor();
            compressor.threshold.value = -10;
            compressor.knee.value = 14;
            compressor.ratio.value = 6;
            compressor.attack.value = 0.002;
            compressor.release.value = 0.08;
            masterGain.connect(compressor);
            compressor.connect(ctx.destination);
          } else {
            masterGain.connect(ctx.destination);
          }
        } catch (_) {
          masterGain = null;
          return false;
        }
      }

      if (!noiseBuffer && typeof ctx.createBuffer === 'function') {
        var sr = ctx.sampleRate || 44100;
        var len = Math.max(1, Math.floor(sr * 0.28));
        noiseBuffer = ctx.createBuffer(1, len, sr);
        var data = noiseBuffer.getChannelData(0);
        for (var i = 0; i < len; i++) {
          data[i] = Math.random() * 2 - 1;
        }
      }

      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        try {
          var rp = ctx.resume();
          if (rp && typeof rp.catch === 'function') rp.catch(function () {});
        } catch (_) {
          // Ignore resume errors before user gesture
        }
      }

      return true;
    }

    function syncMasterGain() {
      if (!masterGain || !ctx) return;
      var target = enabled ? volume : 0;
      var now = ctx.currentTime;
      try {
        masterGain.gain.cancelScheduledValues(now);
        masterGain.gain.setTargetAtTime(target, now, 0.008);
      } catch (_) {
        masterGain.gain.value = target;
      }
    }

    function canPlay() {
      return enabled && volume > 0.001 && ensureGraph();
    }

    function playTone(type, fStart, fEnd, startTime, duration, peakGain, attackSec, filterCfg) {
      var osc = ctx.createOscillator();
      var g = ctx.createGain();
      var endTime = startTime + duration;
      var atk = Math.min(attackSec || 0.002, duration * 0.35);

      osc.type = type;
      osc.frequency.setValueAtTime(Math.max(20, fStart), startTime);
      if (fEnd && fEnd !== fStart) {
        osc.frequency.exponentialRampToValueAtTime(Math.max(20, fEnd), endTime);
      }

      g.gain.setValueAtTime(0.0001, startTime);
      g.gain.linearRampToValueAtTime(peakGain, startTime + atk);
      g.gain.exponentialRampToValueAtTime(0.0001, endTime);

      if (filterCfg) {
        var flt = ctx.createBiquadFilter();
        flt.type = filterCfg.type || 'lowpass';
        flt.frequency.setValueAtTime(filterCfg.freq, startTime);
        if (filterCfg.q) flt.Q.value = filterCfg.q;
        osc.connect(flt);
        flt.connect(g);
      } else {
        osc.connect(g);
      }

      g.connect(masterGain);
      osc.start(startTime);
      osc.stop(endTime + 0.008);
    }

    function playNoise(startTime, duration, peakGain, filterType, freqStart, freqEnd, qVal, attackSec) {
      if (!noiseBuffer) return;
      var src = ctx.createBufferSource();
      src.buffer = noiseBuffer;

      var flt = ctx.createBiquadFilter();
      flt.type = filterType || 'bandpass';
      flt.frequency.setValueAtTime(freqStart, startTime);
      if (freqEnd && freqEnd !== freqStart) {
        flt.frequency.exponentialRampToValueAtTime(Math.max(40, freqEnd), startTime + duration);
      }
      if (qVal) flt.Q.value = qVal;

      var g = ctx.createGain();
      var atk = Math.min(attackSec || 0.002, duration * 0.35);
      g.gain.setValueAtTime(0.0001, startTime);
      g.gain.linearRampToValueAtTime(peakGain, startTime + atk);
      g.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

      src.connect(flt);
      flt.connect(g);
      g.connect(masterGain);

      src.start(startTime);
      src.stop(startTime + duration + 0.008);
    }

    // Initialize graph eagerly if a live context was provided
    if (ctx) {
      ensureGraph();
    }

    return {
      setVolume: function (v) {
        if (typeof v === 'number' && Number.isFinite(v)) {
          volume = clamp(v, 0, 1);
          syncMasterGain();
        }
      },

      setEnabled: function (on) {
        enabled = Boolean(on);
        syncMasterGain();
      },

      // Crisp ~35ms wooden/electronic micro-tick; subtle high chime on perfect
      playMove: function (isPerfect) {
        if (!canPlay()) return;
        var now = ctx.currentTime;
        playTone('sine', isPerfect ? 580 : 490, 250, now, 0.030, isPerfect ? 0.25 : 0.20, 0.0015);
        if (isPerfect) {
          playTone('triangle', 1760, 2240, now, 0.034, 0.085, 0.0015);
        }
      },

      // Snappy ~85ms energy blade slash: bandpass noise "cha" + fast dive sine "da" + combo pitch lift
      playSlash: function (isPerfect, combo) {
        if (!canPlay()) return;
        var now = ctx.currentTime;
        var steps = clamp(Number(combo) || 0, 0, 24);
        var pitchMul = Math.pow(2, (steps * 0.26) / 12);

        playNoise(now, 0.052, 0.34, 'bandpass', 4600 * pitchMul, 2300, 1.5, 0.0015);
        playTone('sine', 1180 * pitchMul, 185, now, 0.058, 0.36, 0.0015);

        if (isPerfect) {
          playTone('triangle', 2380 * pitchMul, 2680 * pitchMul, now, 0.082, 0.16, 0.002);
          playTone('sine', 3560 * pitchMul, 3920 * pitchMul, now + 0.006, 0.070, 0.075, 0.002);
        }
      },

      // Crisp ~110ms metallic/crystal shield break
      playArmorBreak: function () {
        if (!canPlay()) return;
        var now = ctx.currentTime;
        playTone('triangle', 1520, 1140, now, 0.098, 0.21, 0.0015);
        playTone('triangle', 2240, 1680, now + 0.004, 0.105, 0.19, 0.0015);
        playTone('sine', 340, 120, now, 0.058, 0.20, 0.002);
        playNoise(now, 0.072, 0.26, 'highpass', 3200, 4800, 0.8, 0.0015);
      },

      // Punchy ~140ms kill shatter: sub-bass 140->45Hz + bright chord sparkle
      playKill: function (isFever) {
        if (!canPlay()) return;
        var now = ctx.currentTime;
        playTone('sine', 140, 45, now, 0.118, 0.48, 0.002);
        playNoise(now, 0.068, 0.22, 'bandpass', isFever ? 4200 : 3400, 1800, 1.2, 0.0015);

        var notes = isFever ? [1174.66, 1479.98, 1760.0, 2349.32] : [1046.5, 1318.51, 1567.98];
        for (var i = 0; i < notes.length; i++) {
          playTone(
            i === notes.length - 1 ? 'sine' : 'triangle',
            notes[i],
            notes[i] * 1.02,
            now + i * 0.011,
            isFever ? 0.128 : 0.115,
            isFever ? 0.13 : 0.11,
            0.002
          );
        }
      },

      // Uplifting ~260ms crystal chord sweep on Fever activation
      playFeverUp: function () {
        if (!canPlay()) return;
        var now = ctx.currentTime;
        var arp = [523.25, 659.25, 783.99, 987.77, 1046.5];
        for (var i = 0; i < arp.length; i++) {
          var t = now + i * 0.030;
          playTone('triangle', arp[i], arp[i] * 1.015, t, 0.135, 0.14, 0.004);
          playTone('sine', arp[i] * 2, arp[i] * 2.02, t, 0.115, 0.065, 0.004);
        }
        playNoise(now, 0.22, 0.12, 'bandpass', 1200, 5200, 1.8, 0.025);
      },

      // Restrained ~90ms muted low thud (non-harsh)
      playMiss: function () {
        if (!canPlay()) return;
        var now = ctx.currentTime;
        playTone('triangle', 155, 68, now, 0.088, 0.30, 0.003, { type: 'lowpass', freq: 340, q: 0.7 });
        playTone('sine', 115, 56, now, 0.085, 0.22, 0.003);
      },

      // Clean 3-2-1-GO beat cue
      playCountdown: function (isGo) {
        if (!canPlay()) return;
        var now = ctx.currentTime;
        if (isGo) {
          playTone('sine', 240, 110, now, 0.065, 0.22, 0.002);
          playTone('triangle', 1318.51, 1318.51, now, 0.145, 0.24, 0.002);
          playTone('sine', 1760.0, 1780.0, now + 0.012, 0.145, 0.22, 0.002);
        } else {
          playTone('sine', 880, 860, now, 0.068, 0.26, 0.0015);
          playTone('triangle', 1760, 1720, now, 0.042, 0.08, 0.0015);
        }
      },

      // Crisp 4-step beat-'em-up combo punch (1-2 jab/cross, 3 spinning kick, 4 heavy finisher)
      playPunch: function (comboStep, isPerfect) {
        if (!canPlay()) return;
        var now = ctx.currentTime;
        var step = clamp(Math.round(Number(comboStep) || 1), 1, 4);

        if (step <= 2) {
          // Steps 1-2: razor-crisp ~65ms leather-snap + tight low-mid chest thump
          var isCross = step === 2;
          playTone('sine', isCross ? 195 : 190, isCross ? 62 : 65, now, isCross ? 0.066 : 0.062, isCross ? 0.46 : 0.42, 0.0015);
          playNoise(now, isCross ? 0.052 : 0.048, isCross ? 0.37 : 0.34, 'bandpass', isCross ? 2750 : 2600, isCross ? 1080 : 1100, 1.35, 0.001);
          playTone('triangle', isCross ? 590 : 520, isCross ? 175 : 160, now, 0.024, isCross ? 0.18 : 0.16, 0.001);
          if (isPerfect) {
            playTone('triangle', isCross ? 2040 : 1860, isCross ? 2360 : 2160, now, 0.062, 0.115, 0.0015);
          }
        } else if (step === 3) {
          // Step 3: spinning kick - snappier higher-energy whip + deeper punch
          playTone('sine', 240, 55, now, 0.092, 0.52, 0.0015);
          playNoise(now, 0.078, 0.40, 'bandpass', 3400, 900, 1.0, 0.0015);
          playTone('triangle', 760, 190, now, 0.036, 0.22, 0.001);
          if (isPerfect) {
            playTone('triangle', 2100, 2400, now, 0.075, 0.13, 0.0015);
            playTone('sine', 2400, 2640, now + 0.005, 0.062, 0.065, 0.0015);
          }
        } else {
          // Step 4: heavy finisher / launcher - big ~145ms impact + comic crack + dramatic chord hit
          playTone('sine', 155, 40, now, 0.145, 0.62, 0.0015);
          playTone('triangle', 310, 72, now, 0.088, 0.32, 0.0015, { type: 'lowpass', freq: 680, q: 0.8 });
          playNoise(now, 0.076, 0.44, 'bandpass', 3800, 1150, 1.15, 0.001);
          playNoise(now, 0.028, 0.28, 'highpass', 3200, 5600, 0.7, 0.001);

          var chord = [440.0, 659.25, 880.0, 1046.5];
          for (var c = 0; c < chord.length; c++) {
            playTone(
              c < 2 ? 'sawtooth' : 'triangle',
              chord[c],
              chord[c] * 1.01,
              now + c * 0.004,
              0.138,
              c < 2 ? 0.11 : 0.13,
              0.0015,
              c < 2 ? { type: 'lowpass', freq: 2400, q: 0.9 } : null
            );
          }
          if (isPerfect) {
            playTone('triangle', 1860, 2140, now, 0.105, 0.11, 0.0015);
            playTone('sine', 2160, 2400, now + 0.004, 0.115, 0.12, 0.0015);
          }
        }
      },

      // Ultra-satisfying ~180ms Persona 5 / Dead as Disco metallic parry deflect
      playParry: function () {
        if (!canPlay()) return;
        var now = ctx.currentTime;
        // Instant razor-sharp metallic ring (dual high triangle/sine harmonics ~1760Hz & 2637Hz)
        playTone('triangle', 1760.0, 1748.0, now, 0.175, 0.28, 0.001);
        playTone('sine', 2637.02, 2624.0, now, 0.180, 0.24, 0.001);
        playTone('sine', 3520.0, 3490.0, now + 0.002, 0.115, 0.11, 0.001);
        playTone('triangle', 4186.0, 2637.02, now, 0.018, 0.16, 0.001);
        // Tight punchy bass thud (160->48Hz)
        playTone('sine', 160, 48, now, 0.095, 0.50, 0.0015);
        // Short bright burst noise
        playNoise(now, 0.046, 0.34, 'highpass', 3600, 6200, 0.9, 0.001);
      },

      // Clean ~95ms stylized slip-dodge whoosh (700->2600->900Hz) + airy high tick (1320Hz)
      playDodge: function () {
        if (!canPlay()) return;
        var now = ctx.currentTime;
        if (noiseBuffer) {
          var src = ctx.createBufferSource();
          src.buffer = noiseBuffer;

          var flt = ctx.createBiquadFilter();
          flt.type = 'bandpass';
          flt.Q.value = 1.6;
          flt.frequency.setValueAtTime(700, now);
          flt.frequency.exponentialRampToValueAtTime(2600, now + 0.036);
          flt.frequency.exponentialRampToValueAtTime(900, now + 0.095);

          var g = ctx.createGain();
          g.gain.setValueAtTime(0.0001, now);
          g.gain.linearRampToValueAtTime(0.30, now + 0.016);
          g.gain.exponentialRampToValueAtTime(0.0001, now + 0.095);

          src.connect(flt);
          flt.connect(g);
          g.connect(masterGain);

          src.start(now);
          src.stop(now + 0.103);
        }
        playTone('sine', 1320, 1560, now + 0.006, 0.044, 0.105, 0.0015);
        playTone('triangle', 2640, 2200, now + 0.008, 0.030, 0.045, 0.0015);
        playTone('sine', 280, 140, now, 0.048, 0.10, 0.004);
      },

      // Dramatic ~280ms P5 Showtime / All-Out Attack trigger
      playFinisher: function () {
        if (!canPlay()) return;
        var now = ctx.currentTime;
        // Rising sharp anime slash sweep
        playNoise(now, 0.115, 0.34, 'bandpass', 950, 6400, 1.8, 0.008);
        playTone('triangle', 420, 2640, now, 0.092, 0.18, 0.004);

        // Deep impact sub + crack transient
        playTone('sine', 145, 36, now + 0.042, 0.235, 0.60, 0.002);
        playNoise(now + 0.044, 0.068, 0.30, 'highpass', 2800, 5200, 0.85, 0.001);

        // Bold triumphant brassy/crystal minor-9th stinger chord (Am9: A, C, E, G, B)
        var brassVoices = [220.0, 440.0, 523.25, 659.25, 783.99, 987.77];
        for (var b = 0; b < brassVoices.length; b++) {
          playTone(
            'sawtooth',
            brassVoices[b],
            brassVoices[b] * 1.008,
            now + 0.046 + b * 0.003,
            0.228 - b * 0.003,
            b === 0 ? 0.12 : 0.085,
            0.004,
            { type: 'lowpass', freq: 2500, q: 1.1 }
          );
        }
        var crystalTop = [987.77, 1318.51, 1975.53];
        for (var k = 0; k < crystalTop.length; k++) {
          playTone(
            k === crystalTop.length - 1 ? 'sine' : 'triangle',
            crystalTop[k],
            crystalTop[k] * 1.015,
            now + 0.052 + k * 0.008,
            0.220 - k * 0.006,
            0.105 - k * 0.015,
            0.002
          );
        }
      },
    };
  }

  var api = {
    analyzeAudioUrl: analyzeAudioUrl,
    rescaleChart: rescaleChart,
    createSfx: createSfx,
  };

  global.LIZI_GAME_AUDIO = api;
})(typeof window !== 'undefined' ? window : globalThis);

// 默认播放页专用。封面只读一次，画面在固定的小缓冲区生成，窗口放大不增加采样量。
const fallback = [100, 108, 125, 74, 82, 100, 56, 60, 72];

function palette(art) {
  if (!art.naturalWidth || !art.complete) return fallback;
  const sample = document.createElement('canvas');
  sample.width = sample.height = 8;
  const ctx = sample.getContext('2d', { willReadFrequently: true });
  let pixels;
  try {
    ctx.drawImage(art, 0, 0, 8, 8);
    pixels = ctx.getImageData(0, 0, 8, 8).data;
  } catch { return fallback; }

  // 同色块合并，优先用面积大的主调，避免单个高饱和像素把整页染偏。
  const bins = new Map();
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] < 128) continue;
    const rgb = Array.from(pixels.slice(i, i + 3));
    const key = rgb.map(c => c >> 6).join('');
    const bin = bins.get(key) || { rgb: [0, 0, 0], count: 0 };
    bin.count++;
    rgb.forEach((c, j) => { bin.rgb[j] += (c - bin.rgb[j]) / bin.count; });
    bins.set(key, bin);
  }
  if (!bins.size) return fallback;
  const colors = Array.from(bins.values());
  for (const bin of colors) {
    const chroma = Math.max(...bin.rgb) - Math.min(...bin.rgb);
    bin.weight = Math.sqrt(bin.count) * (.28 + chroma / 128);
  }
  const chosen = [];
  while (chosen.length < 3) {
    let best = -1, pick;
    for (const { rgb, weight } of colors) {
      let distance = 255;
      for (const c of chosen) {
        distance = Math.min(distance, Math.hypot(rgb[0]-c[0], rgb[1]-c[1], rgb[2]-c[2]));
      }
      const score = distance * weight;
      if (score > best) { best = score; pick = rgb; }
    }
    chosen.push(pick);
  }
  return chosen.flatMap(rgb => {
    const gain = Math.min(1.2, 203 / Math.max(1, ...rgb));
    return rgb.map(c => 10 + c * gain);
  });
}

// 纯色和渐变只在换歌、切换选项时更新。色块以封面主色为底，边界平滑过渡。
function paintStill({ width, height, data }, colors, solid) {
  let i = 0;
  for (let y = 0; y < height; y++) {
    const v = y / height;
    for (let x = 0; x < width; x++) {
      const u = x / width;
      const b = solid ? 0 : .82 * u * u * (1 - v);
      const c = solid ? 0 : .86 * v * v;
      for (let j = 0; j < 3; j++) {
        data[i++] = 6 + .54 * ((1 - b - c) * colors[j] + b * colors[j+3] + c * colors[j+6]);
      }
      data[i++] = 255;
    }
  }
}

// 一圈 4096 个采样点，线性插值避免相位跳动。只在流动背景中使用。
const wave = Float32Array.from({ length: 4097 }, (_, i) => Math.sin(i * Math.PI / 2048));
function sinPhase(angle) {
  const phase = angle * (2048 / Math.PI);
  const index = Math.floor(phase);
  const i = index & 4095;
  return wave[i] + (wave[i + 1] - wave[i]) * (phase - index);
}

function paint(frame, color, t) {
  const { width, height, data } = frame;
  const a = Math.sin(t * .73), b = Math.cos(t * .94);
  const c = Math.sin(t * .57 + 2);
  let i = 0;
  for (let y = 0; y < height; y++) {
    const v = y / height;
    const drift = .18 * Math.sin(4 * v + t) + .1 * b;
    for (let x = 0; x < width; x++) {
      const u = x / width;
      // 两层互相扭曲的等高线。窄一些的光带沿宽色面折返，歌词下方始终留暗。
      const p = u + drift + .12 * sinPhase(5 * u - 3 * v + a * 2);
      const q = v + .32 * sinPhase(p * 4 + b * 1.7) + .16 * sinPhase(Math.PI / 2 + 5 * u + t);
      const f = .5 + .5 * sinPhase(q * 4 + p * 2 + c * 2);
      const g = .5 + .5 * sinPhase(Math.PI / 2 + 4.7 * p - 2.2 * q + a * 2);
      const ridge = q - .52 + .15 * sinPhase(6 * p + t);
      const light = .33 / (1 + ridge * ridge * 72);
      const k1 = .06 + .51 * f * f;
      const k2 = .04 + .49 * g * g * (1 - f);
      const k3 = light + .25 * (1 - g) * (1 - f);
      for (let j = 0; j < 3; j++) {
        data[i++] = 7 + color[j] * k1 + color[j + 3] * k2 + color[j + 6] * k3;
      }
      data[i++] = 255;
    }
  }
}

export { palette, paint, paintStill };

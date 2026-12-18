// Dithering for a 1-bit thermal head, shared by the messenger.
// (The public editor, app.js, still carries its own copy.)
//
// Dither.toBits(gray, w, h, mode, opts) -> Uint8Array of 0/1 (1 = burn).
//   gray: Float32Array of 0..255 luminance (255 = white paper)
//   mode: floyd | atkinson | bayer4 | bayer8 | halftone | crosshatch | threshold
//   opts: { threshold = 128, cell = 6 }
// Dither.gray(imageData, { brightness, contrast, invert }) -> Float32Array

(function () {
  const BAYER4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(v => (v + .5) / 16);
  const BAYER8 = (() => {
    const b2 = [0, 2, 3, 1];
    const out = new Array(64);
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
      let v = 0;
      for (let bit = 0, xs = x, ys = y; bit < 3; bit++, xs >>= 1, ys >>= 1)
        v = v * 4 + b2[((ys & 1) << 1) | (xs & 1)];
      out[y * 8 + x] = (v + .5) / 64;
    }
    return out;
  })();

  function gray(imageData, { brightness = 0, contrast = 0, invert = false } = {}) {
    const d = imageData.data;
    const n = imageData.width * imageData.height;
    const out = new Float32Array(n);
    const cf = (259 * (contrast + 255)) / (255 * (259 - contrast));
    for (let i = 0; i < n; i++) {
      const a = d[i * 4 + 3] / 255; // alpha over white paper
      let g = (0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]) * a + 255 * (1 - a);
      g = cf * (g - 128) + 128 + brightness;
      if (invert) g = 255 - g;
      out[i] = Math.max(0, Math.min(255, g));
    }
    return out;
  }

  function toBits(gray, W, H, mode, { threshold: thr = 128, cell = 6 } = {}) {
    const n = W * H;
    const bits = new Uint8Array(n);

    if (mode === 'threshold') {
      for (let i = 0; i < n; i++) bits[i] = gray[i] < thr ? 1 : 0;

    } else if (mode === 'bayer4' || mode === 'bayer8') {
      const m = mode === 'bayer4' ? BAYER4 : BAYER8;
      const s = mode === 'bayer4' ? 4 : 8;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++)
        bits[y * W + x] = gray[y * W + x] < m[(y % s) * s + (x % s)] * 255 + (thr - 128) ? 1 : 0;

    } else if (mode === 'floyd' || mode === 'atkinson') {
      const g = Float32Array.from(gray);
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const i = y * W + x;
        const black = g[i] < thr;
        bits[i] = black ? 1 : 0;
        const err = g[i] - (black ? 0 : 255);
        if (mode === 'floyd') {
          if (x + 1 < W) g[i + 1] += err * 7 / 16;
          if (y + 1 < H) {
            if (x > 0) g[i + W - 1] += err * 3 / 16;
            g[i + W] += err * 5 / 16;
            if (x + 1 < W) g[i + W + 1] += err / 16;
          }
        } else {
          const e = err / 8;
          if (x + 1 < W) g[i + 1] += e;
          if (x + 2 < W) g[i + 2] += e;
          if (y + 1 < H) {
            if (x > 0) g[i + W - 1] += e;
            g[i + W] += e;
            if (x + 1 < W) g[i + W + 1] += e;
          }
          if (y + 2 < H) g[i + 2 * W] += e;
        }
      }

    } else if (mode === 'halftone') {
      for (let cy = 0; cy < H; cy += cell) for (let cx = 0; cx < W; cx += cell) {
        let sum = 0, cnt = 0;
        for (let y = cy; y < Math.min(cy + cell, H); y++)
          for (let x = cx; x < Math.min(cx + cell, W); x++) { sum += gray[y * W + x]; cnt++; }
        const darkness = 1 - (sum / cnt) / 255;
        let r = Math.sqrt(darkness) * cell * 0.72 * (thr / 128);
        // thermal heads can't burn single-pixel dots consistently
        if (r > 0 && r < 1) r = darkness * (thr / 128) > 0.08 ? 1 : 0;
        const mx = cx + cell / 2, my = cy + cell / 2;
        for (let y = cy; y < Math.min(cy + cell, H); y++)
          for (let x = cx; x < Math.min(cx + cell, W); x++) {
            const dx = x + .5 - mx, dy = y + .5 - my;
            if (dx * dx + dy * dy <= r * r) bits[y * W + x] = 1;
          }
      }

    } else if (mode === 'crosshatch') {
      const p = cell;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const darkness = (255 - gray[y * W + x]) / 255 * (thr / 128);
        let on = false;
        if (darkness > 0.15) on ||= ((x + y) % p) === 0;
        if (darkness > 0.4) on ||= ((x - y) % p + p) % p === 0;
        if (darkness > 0.65) on ||= (x % p) === 0;
        if (darkness > 0.85) on ||= (y % p) === 0;
        if (darkness > 0.97) on = true;
        bits[y * W + x] = on ? 1 : 0;
      }
    }
    return bits;
  }

  // Pack 0/1 pixels MSB-first, 48 bytes per 384-dot row, as base64.
  function pack(bits, W, H) {
    const bytes = new Uint8Array((W / 8) * H);
    for (let i = 0; i < W * H; i++) if (bits[i]) bytes[i >> 3] |= 0x80 >> (i & 7);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000)
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  // base64 packed rows -> ImageData that looks like thermal paper.
  function unpackToImage(ctx, b64, W, H) {
    const bin = atob(b64);
    const img = ctx.createImageData(W, H);
    for (let i = 0; i < W * H; i++) {
      const on = bin.charCodeAt(i >> 3) & (0x80 >> (i & 7));
      img.data[i * 4] = on ? 20 : 252;
      img.data[i * 4 + 1] = on ? 20 : 251;
      img.data[i * 4 + 2] = on ? 30 : 244;
      img.data[i * 4 + 3] = 255;
    }
    return img;
  }

  window.Dither = { gray, toBits, pack, unpackToImage };
})();

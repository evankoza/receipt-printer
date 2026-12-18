// Paper Mail: the receipt editor from meaningwithoutany.ca (print.js, kept as
// close to it as possible), with people to send to and a conversation instead
// of one public printer. The relay serves this page, so the API is same-origin.

const W = 384;
const MAX_H = 1200;  // rows: ~15 cm at 203 dpi, must match the relay's MAX_HEIGHT_MESSAGE
const preview = document.getElementById('preview');
const pctx = preview.getContext('2d');
const overlay = document.getElementById('overlay');
const compose = document.createElement('canvas'); // grayscale source
compose.width = W;
const cctx = compose.getContext('2d', { willReadFrequently: true });

// ---------- state ----------
let elements = [];   // {type:'text'|'image', x, y, ...}
let selected = null;
let paperH = 400;
let elSeq = 1;

const $ = id => document.getElementById(id);

// ---------- element model ----------
// Where a new layer goes: under what's already there, while there's room.
function freeY(need) {
  const b = contentBottom();
  return b && b + 10 + need <= MAX_H ? b + 10 : 12;
}
// The example text vanishes as soon as something real is added.
function dropStarter() { elements = elements.filter(e => !e.starter); }

function addTextEl() {
  dropStarter();
  const el = {
    id: elSeq++, type: 'text', text: 'hello', x: 20, y: elements.length ? freeY(40) : 20,
    size: 24, font: 'monospace', bold: false, align: 'left', starter: true,
  };
  elements.push(el); select(el); growPaper(); render();
}

// `at`: centre it there (a picture dropped on the paper), else below the rest
function addImageEl(img, name, at = null) {
  dropStarter();
  // a copied print is exactly paper width: keep it dot for dot, or it turns to mush
  const scale = Math.min(1, (img.width === W ? W : W - 20) / img.width, (MAX_H - 36) / img.height);
  const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
  const el = {
    id: elSeq++, type: 'image', img, name, w, h,
    x: Math.round(at ? Math.max(0, Math.min(W - w, at.x - w / 2)) : (W - w) / 2),
    y: Math.round(at ? Math.max(0, Math.min(MAX_H - h, at.y - h / 2)) : elements.length ? freeY(h) : 10),
    aspect: img.width / img.height, rot: 0,
    bright: 0, contrast: 0, opacity: 100, invert: false,
  };
  elements.push(el); select(el); growPaper(); render();
}

// A freehand layer: its own full-width transparent canvas the visitor paints
// on with black/white/erase brushes. Composited over the layers beneath it.
function addDrawEl() {
  dropStarter();
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = MAX_H;
  const el = {
    id: elSeq++, type: 'draw', name: 'drawing', canvas,
    dctx: canvas.getContext('2d'),
    brush: 'black', brushSize: 8, tool: 'pen',
    bright: 0, contrast: 0, opacity: 100, invert: false,
  };
  elements.push(el); select(el); render();
}

// A layer's picture with its own brightness/contrast applied. Done on the
// pixels because Safari (every iPhone) ignores canvas filters.
const adjusted = new WeakMap();   // source picture -> { key, cv }: only redone when something changed
function layerImage(el) {
  const src = el.type === 'image' ? el.img : el.canvas;
  const b = 1 + (el.bright || 0) / 100;   // 0..2, 1 = unchanged
  const c = 1 + (el.contrast || 0) / 100;
  if (b === 1 && c === 1 && !el.invert) return src;
  const w = el.type === 'image' ? Math.max(1, Math.round(el.w)) : W;
  const h = el.type === 'image' ? Math.max(1, Math.round(el.h)) : MAX_H;
  const key = [w, h, b, c, el.invert].join();
  const hit = adjusted.get(src);
  if (hit?.key === key && !paintStroke) return hit.cv;
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const x = cv.getContext('2d', { willReadFrequently: true });
  x.drawImage(src, 0, 0, w, h);
  const img = x.getImageData(0, 0, w, h);
  for (let i = 0; i < img.data.length; i++) {
    if (i % 4 === 3) continue;
    const v = el.invert ? 255 - img.data[i] : img.data[i];
    img.data[i] = (Math.min(255, v * b) - 127.5) * c + 127.5;
  }
  x.putImageData(img, 0, 0);
  if (!paintStroke) adjusted.set(src, { key, cv });
  return cv;
}

// Text wraps at the paper's edge: a message that runs off it is lost.
// Expects cctx.font to be set.
function textLines(el) {
  const maxW = Math.max(60, W - Math.max(0, el.x) - 6);
  const fits = s => cctx.measureText(s).width <= maxW;
  const out = [];
  for (const para of el.text.split('\n')) {
    if (fits(para)) { out.push(para); continue; }
    let line = '';
    for (let word of para.split(/(?<=\s)/)) {
      if (line && !fits((line + word).trimEnd())) { out.push(line.trimEnd()); line = ''; }
      while (word.length > 1 && !fits(word.trimEnd())) {   // one word wider than the paper
        let cut = word.length - 1;
        while (cut > 1 && !fits(word.slice(0, cut))) cut--;
        out.push(word.slice(0, cut));
        word = word.slice(cut);
      }
      line += word;
    }
    out.push(line.trimEnd());
  }
  return out;
}

function elBounds(el) {
  if (el.type === 'draw') return { x: 0, y: 0, w: W, h: paperH };
  if (el.type === 'image') {
    if (!el.rot) return { x: el.x, y: el.y, w: el.w, h: el.h };
    const a = el.rot * Math.PI / 180, s = Math.abs(Math.sin(a)), c = Math.abs(Math.cos(a));
    const w = Math.round(el.w * c + el.h * s), h = Math.round(el.w * s + el.h * c);
    return { x: Math.round(el.x + (el.w - w) / 2), y: Math.round(el.y + (el.h - h) / 2), w, h };
  }
  cctx.font = `${el.bold ? 'bold ' : ''}${el.size}px ${el.font}`;
  const lines = textLines(el);
  const lineH = el.size * 1.25;
  let w = 0;
  for (const l of lines) w = Math.max(w, cctx.measureText(l).width);
  return { x: el.x, y: el.y, w: Math.ceil(w), h: Math.ceil(lines.length * lineH) };
}

function select(el) {
  if (crop && crop.el !== el) stopCrop();
  selected = el;
  refreshElementList();
  refreshPropsPanel();
  drawSelection();
}

function deleteSelected() {
  stopCrop();
  if (!selected) return;
  elements = elements.filter(e => e !== selected);
  selected = null;
  refreshElementList(); refreshPropsPanel(); render();
}

// ---------- compositing + dithering ----------
function renderCompose() {
  compose.height = paperH;
  cctx.fillStyle = '#fff';
  cctx.fillRect(0, 0, W, paperH);
  cctx.fillStyle = '#000';
  for (const el of elements) {
    if (el.type === 'image' || el.type === 'draw') {
      cctx.save();
      cctx.globalAlpha = (el.opacity ?? 100) / 100;
      if (el.type === 'image') {
        cctx.imageSmoothingQuality = 'high';
        cctx.translate(el.x + el.w / 2, el.y + el.h / 2);
        cctx.rotate((el.rot || 0) * Math.PI / 180);
        cctx.drawImage(layerImage(el), -el.w / 2, -el.h / 2, el.w, el.h);
      }
      else cctx.drawImage(layerImage(el), 0, 0);       // full-page paint layer
      cctx.restore();
    } else {
      cctx.font = `${el.bold ? 'bold ' : ''}${el.size}px ${el.font}`;
      cctx.textBaseline = 'top';
      cctx.textAlign = el.align;
      const lineH = el.size * 1.25;
      const b = elBounds(el);
      const ax = el.align === 'center' ? el.x + b.w / 2 : el.align === 'right' ? el.x + b.w : el.x;
      textLines(el).forEach((line, i) => cctx.fillText(line, ax, el.y + i * lineH));
    }
  }
}

const BAYER4 = [0,8,2,10, 12,4,14,6, 3,11,1,9, 15,7,13,5].map(v => (v + .5) / 16);
const BAYER8 = (() => {
  const b2 = [0, 2, 3, 1]; // recursive 2x2 base pattern
  const out = new Array(64);
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
    let v = 0;
    for (let bit = 0, xs = x, ys = y; bit < 3; bit++, xs >>= 1, ys >>= 1)
      v = v * 4 + b2[((ys & 1) << 1) | (xs & 1)];
    out[y * 8 + x] = (v + .5) / 64;
  }
  return out;
})();

// Returns Uint8Array of 0/1 (1 = black), length W*paperH.
function ditherToBits() {
  renderCompose();
  const img = cctx.getImageData(0, 0, W, paperH);
  const d = img.data;
  const n = W * paperH;
  const gray = new Float32Array(n);

  const bri = +$('brightness').value;
  const con = +$('contrast').value;
  const cf = (259 * (con + 255)) / (255 * (259 - con));
  const inv = $('invert').checked;

  for (let i = 0; i < n; i++) {
    // luminance, alpha over white
    const a = d[i * 4 + 3] / 255;
    let g = (0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]) * a + 255 * (1 - a);
    g = cf * (g - 128) + 128 + bri;
    if (inv) g = 255 - g;
    gray[i] = Math.max(0, Math.min(255, g));
  }

  const mode = $('dither').value;
  const thr = +$('threshold').value;
  const cell = +$('cellSize').value;
  const bits = new Uint8Array(n);

  if (mode === 'threshold') {
    for (let i = 0; i < n; i++) bits[i] = gray[i] < thr ? 1 : 0;

  } else if (mode === 'bayer4' || mode === 'bayer8') {
    const m = mode === 'bayer4' ? BAYER4 : BAYER8;
    const s = mode === 'bayer4' ? 4 : 8;
    for (let y = 0; y < paperH; y++) for (let x = 0; x < W; x++) {
      const t = m[(y % s) * s + (x % s)] * 255;
      bits[y * W + x] = gray[y * W + x] < t + (thr - 128) ? 1 : 0;
    }

  } else if (mode === 'floyd' || mode === 'atkinson') {
    const g = Float32Array.from(gray);
    for (let y = 0; y < paperH; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const old = g[i];
      const black = old < thr;
      bits[i] = black ? 1 : 0;
      const err = old - (black ? 0 : 255);
      if (mode === 'floyd') {
        if (x + 1 < W) g[i + 1] += err * 7 / 16;
        if (y + 1 < paperH) {
          if (x > 0) g[i + W - 1] += err * 3 / 16;
          g[i + W] += err * 5 / 16;
          if (x + 1 < W) g[i + W + 1] += err * 1 / 16;
        }
      } else {
        const e = err / 8;
        if (x + 1 < W) g[i + 1] += e;
        if (x + 2 < W) g[i + 2] += e;
        if (y + 1 < paperH) {
          if (x > 0) g[i + W - 1] += e;
          g[i + W] += e;
          if (x + 1 < W) g[i + W + 1] += e;
        }
        if (y + 2 < paperH) g[i + 2 * W] += e;
      }
    }

  } else if (mode === 'halftone') {
    // classic dot screen: per cell, average darkness -> dot radius
    for (let cy = 0; cy < paperH; cy += cell) for (let cx = 0; cx < W; cx += cell) {
      let sum = 0, cnt = 0;
      for (let y = cy; y < Math.min(cy + cell, paperH); y++)
        for (let x = cx; x < Math.min(cx + cell, W); x++) { sum += gray[y * W + x]; cnt++; }
      const darkness = 1 - (sum / cnt) / 255;                // 0..1
      let r = Math.sqrt(darkness) * cell * 0.72 * (thr / 128);
      // thermal heads can't burn single-pixel dots consistently: enforce a
      // minimum 2x2 dot, and drop dots too light to earn one
      if (r > 0 && r < 1) r = darkness * (thr / 128) > 0.08 ? 1 : 0;
      const mx = cx + cell / 2, my = cy + cell / 2;
      for (let y = cy; y < Math.min(cy + cell, paperH); y++)
        for (let x = cx; x < Math.min(cx + cell, W); x++) {
          const dx = x + .5 - mx, dy = y + .5 - my;
          if (dx * dx + dy * dy <= r * r) bits[y * W + x] = 1;
        }
    }

  } else if (mode === 'crosshatch') {
    // layered diagonal line screens; more layers where darker
    const p = cell;
    for (let y = 0; y < paperH; y++) for (let x = 0; x < W; x++) {
      const darkness = (255 - gray[y * W + x]) / 255 * (thr / 128);
      let on = false;
      if (darkness > 0.15) on ||= ((x + y) % p) === 0;
      if (darkness > 0.4)  on ||= ((x - y) % p + p) % p === 0;
      if (darkness > 0.65) on ||= (x % p) === 0;
      if (darkness > 0.85) on ||= (y % p) === 0;
      if (darkness > 0.97) on = true;
      bits[y * W + x] = on ? 1 : 0;
    }
  }
  return bits;
}

// ---------- preview ----------
// However something was moved, resized or typed: it stops at the end of the
// longest paper allowed, and a corner of it always stays on the paper.
function keepInside(el) {
  if (el.type === 'draw') return;
  const b = elBounds(el), seen = 16;
  const y = Math.max(seen - b.h, Math.min(b.y, Math.max(0, MAX_H - b.h)));
  const x = Math.max(seen - b.w, Math.min(b.x, W - seen));
  el.x += x - b.x; el.y += y - b.y;
}

let renderQueued = false;
function render() {
  elements.forEach(keepInside);
  rememberSoon();
  if (renderQueued) return;
  renderQueued = true;
  // setTimeout, not requestAnimationFrame: rAF stalls in hidden/background tabs
  setTimeout(() => {
    renderQueued = false;
    preview.height = paperH;
    const bits = ditherToBits();
    const out = pctx.createImageData(W, paperH);
    for (let i = 0; i < bits.length; i++) {
      const v = bits[i] ? 20 : 250; // near-black on paper-white
      out.data[i * 4] = v; out.data[i * 4 + 1] = v; out.data[i * 4 + 2] = bits[i] ? 30 : 244;
      out.data[i * 4 + 3] = 255;
    }
    pctx.putImageData(out, 0, 0);
    drawSelection();
    $('tooLong').hidden = !tooLong();
    $('previewMeta').textContent =
      `384 × ${paperH} px  ·  ~${(paperH / 203 * 2.54).toFixed(1)} cm of paper`;
    latestBits = bits;
    checkChanged(bits);
  }, 0);
}
let latestBits = null;

const pc = (v, total) => (v / total * 100).toFixed(4) + '%';
function drawSelection() {
  overlay.innerHTML = '';
  paper.classList.toggle('painting', !!selected && selected.type === 'draw');
  // Something is selected, so a drag on the paper means "move it" — take the
  // touch gesture. With nothing selected the paper stays scrollable, which
  // matters because it fills most of a phone screen.
  paper.classList.toggle('holding', !!selected);
  paper.classList.toggle('cropping', !!crop);
  const place = (cls, r) => {
    const d = document.createElement('div');
    d.className = cls;
    d.style.cssText = `left:${pc(r.x, W)}; top:${pc(r.y, paperH)}; width:${pc(r.w, W)}; height:${pc(r.h, paperH)};`;
    overlay.appendChild(d);
  };
  for (const g of guides) place('guide', { x: Math.min(g, W - 1), y: 0, w: 0, h: paperH });
  if (crop) { if (crop.a) place('cropbox', cropRect()); else place('selbox', crop.el); return; }
  if (!selected || selected.type === 'draw') return;   // draw layer: paint, no box
  // the outline ends where the paper does, so the corner handle is always in reach
  const b = elBounds(selected);
  const x0 = Math.max(-2, b.x - 2), x1 = Math.min(W + 2, b.x + b.w + 2);
  const y0 = Math.max(-2, b.y - 2), y1 = Math.min(paperH + 2, b.y + b.h + 2);
  const box = document.createElement('div');
  box.className = 'selbox';
  // Percentages, not px: the paper is CSS-downscaled on narrow screens, and a
  // px box laid out in canvas coordinates would drift off the element.
  box.style.cssText =
    `left:${pc(x0, W)}; top:${pc(y0, paperH)}; width:${pc(x1 - x0, W)}; height:${pc(y1 - y0, paperH)};`;
  const h = document.createElement('div');
  h.className = 'handle';
  h.addEventListener('pointerdown', startResize);
  box.appendChild(h);
  overlay.appendChild(box);
}

// ---------- UI wiring ----------
// Layer list: shown top-layer-first (like paint programs). elements[] is
// drawn in order, so index length-1 is the topmost layer = first list item.
function refreshElementList() {
  const list = $('elementList');
  list.innerHTML = '';
  for (let i = elements.length - 1; i >= 0; i--) {
    const el = elements[i];
    const item = document.createElement('div');
    item.className = 'elItem' + (el === selected ? ' selected' : '');
    item.draggable = true;
    item.dataset.index = i;
    const label = el.type === 'text'
      ? `${el.text.split('\n')[0].slice(0, 30) || '(empty)'}`
      : el.type === 'draw'
      ? `${el.name || 'drawing'}`
      : `${el.name || 'image'}`;
    item.innerHTML = `<span class="grip">⠿</span><span class="name"></span>` +
      `<button class="ord up" title="Move up">▲</button>` +
      `<button class="ord down" title="Move down">▼</button>` +
      `<button class="del" title="Delete layer">✕</button>`;
    item.querySelector('.name').textContent = label;
    item.addEventListener('click', () => select(el));
    item.querySelector('.del').addEventListener('click', e => {
      e.stopPropagation();
      stopCrop();
      elements.splice(i, 1);
      if (selected === el) { selected = null; refreshPropsPanel(); }
      refreshElementList(); render();
    });

    // ▲▼ reorder. The list is top-layer-first, so "up" in the list means a
    // *higher* array index. These are the touch path — HTML5 DnD below never
    // fires on a phone.
    const upBtn = item.querySelector('.ord.up');
    const downBtn = item.querySelector('.ord.down');
    upBtn.disabled = (i === elements.length - 1);
    downBtn.disabled = (i === 0);
    const nudge = (from, to) => e => {
      e.stopPropagation();
      elements.splice(to, 0, elements.splice(from, 1)[0]);
      refreshElementList(); render();
    };
    upBtn.addEventListener('click', nudge(i, i + 1));
    downBtn.addEventListener('click', nudge(i, i - 1));

    item.addEventListener('dragstart', e => {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(i));
      item.classList.add('dragging');
    });
    item.addEventListener('dragend', () => item.classList.remove('dragging'));
    const inUpperHalf = e => {
      const r = item.getBoundingClientRect();
      return e.clientY < r.top + r.height / 2;
    };
    item.addEventListener('dragover', e => {
      e.preventDefault();
      const above = inUpperHalf(e);
      item.classList.toggle('dropAbove', above);
      item.classList.toggle('dropBelow', !above);
    });
    item.addEventListener('dragleave', () => item.classList.remove('dropAbove', 'dropBelow'));
    item.addEventListener('drop', e => {
      e.preventDefault();
      item.classList.remove('dropAbove', 'dropBelow');
      const raw = e.dataTransfer.getData('text/plain');
      if (!/^\d+$/.test(raw)) return; // not one of our layer drags
      const from = +raw;
      if (from >= elements.length || from === i) return;
      // dropping above a list item = higher layer = larger array index
      const above = inUpperHalf(e);
      const moved = elements.splice(from, 1)[0];
      let to = i;
      if (from < i) to = above ? i : i - 1;
      else to = above ? i + 1 : i;
      elements.splice(Math.max(0, Math.min(elements.length, to)), 0, moved);
      refreshElementList(); render();
    });

    list.appendChild(item);
  }
}

function setSlider(id, val) {
  $(id).value = val;
  if ($(id).nextElementSibling?.tagName === 'OUTPUT') $(id).nextElementSibling.value = val;
}

function refreshPropsPanel() {
  $('elProps').hidden = !selected;
  if (!selected) return;
  const isText = selected.type === 'text';
  const isImage = selected.type === 'image';
  const isDraw = selected.type === 'draw';
  $('textProps').hidden = !isText;
  $('imageProps').hidden = !isImage;
  $('drawProps').hidden = !isDraw;
  $('layerAdjust').hidden = !(isImage || isDraw);   // per-layer bright/contrast/opacity
  $('centerBtn').hidden = isDraw;
  if (isText) {
    $('textContent').value = selected.text;
    $('textFont').value = selected.font;
    $('textAlign').value = selected.align;
    $('textBold').checked = selected.bold;
    setSlider('textSize', selected.size);
  } else if (isImage) {
    setSlider('imgScale', Math.round(selected.w / selected.img.width * 100));
    setSlider('imgRot', selected.rot || 0);
  } else if (isDraw) {
    setSlider('brushSize', selected.brushSize);
    for (const b of document.querySelectorAll('.brushBtn'))
      b.classList.toggle('active', b.dataset.brush ? b.dataset.brush === selected.brush : b.dataset.tool === selected.tool);
  }
  if (isImage || isDraw) {
    $('layerInvert').checked = !!selected.invert;
    setSlider('layerBright', selected.bright || 0);
    setSlider('layerContrast', selected.contrast || 0);
    setSlider('layerOpacity', selected.opacity ?? 100);
  }
}

$('addText').addEventListener('click', addTextEl);
$('addDraw').addEventListener('click', addDrawEl);
$('addImage').addEventListener('click', () => $('imageFile').click());
$('imageFile').addEventListener('change', e => {
  addPictures([...e.target.files]);
  e.target.value = '';
});
$('deleteEl').addEventListener('click', deleteSelected);

$('textContent').addEventListener('input', e => { if (selected) { selected.text = e.target.value; selected.starter = false; refreshElementList(); growPaper(); render(); } });
$('textFont').addEventListener('change', e => { if (selected) { selected.font = e.target.value; render(); } });
$('textAlign').addEventListener('change', e => { if (selected) { selected.align = e.target.value; render(); } });
$('textBold').addEventListener('change', e => { if (selected) { selected.bold = e.target.checked; render(); } });
$('textSize').addEventListener('input', e => {
  e.target.nextElementSibling.value = e.target.value;
  if (selected) { selected.size = +e.target.value; growPaper(); render(); }
});
$('imgScale').addEventListener('input', e => {
  e.target.nextElementSibling.value = e.target.value;
  if (selected && selected.type === 'image') {
    setImageWidth(selected, selected.img.width * e.target.value / 100);
    growPaper(); render();
  }
});

// ---- draw-layer controls ----
for (const [seg, prop] of [['brushSeg', 'brush'], ['toolSeg', 'tool']])
  $(seg).addEventListener('click', e => {
    const btn = e.target.closest('.brushBtn');
    if (!btn || selected?.type !== 'draw') return;
    selected[prop] = btn.dataset[prop];
    refreshPropsPanel();
  });
$('brushSize').addEventListener('input', e => {
  e.target.nextElementSibling.value = e.target.value;
  if (selected && selected.type === 'draw') selected.brushSize = +e.target.value;
});
$('clearDraw').addEventListener('click', () => {
  if (!selected || selected.type !== 'draw') return;
  selected.canvas = document.createElement('canvas');   // a new one: undo keeps the old
  selected.canvas.width = W; selected.canvas.height = MAX_H;
  selected.dctx = selected.canvas.getContext('2d');
  render();
});

// ---- per-layer brightness / contrast / opacity (image + draw) ----
for (const [id, prop] of [['layerBright', 'bright'], ['layerContrast', 'contrast'], ['layerOpacity', 'opacity']]) {
  $(id).addEventListener('input', e => {
    e.target.nextElementSibling.value = e.target.value;
    if (selected && (selected.type === 'image' || selected.type === 'draw')) {
      selected[prop] = +e.target.value;
      render();
    }
  });
}

for (const id of ['dither', 'brightness', 'contrast', 'threshold', 'cellSize', 'invert']) {
  $(id).addEventListener('input', e => {
    if (e.target.nextElementSibling?.tagName === 'OUTPUT')
      e.target.nextElementSibling.value = e.target.value;
    syncCellRow();
    render();
  });
}
function syncCellRow() {
  $('cellRow').style.display =
    ['halftone', 'crosshatch', 'bayer4', 'bayer8'].includes($('dither').value) ? '' : 'none';
}
syncCellRow();

function setPaperH(h) {
  paperH = Math.max(100, Math.min(MAX_H, Math.round(h / 8) * 8));
  render();
}
// Lowest row any layer reaches (a drawing counts down to its last mark).
function contentBottom() {
  let maxY = 0;
  for (const el of elements) {
    if (el.type === 'draw') {
      const d = el.dctx.getImageData(0, 0, W, MAX_H).data;
      let i = d.length - 1;
      while (i > 0 && !d[i]) i -= 4;
      if (i > 0) maxY = Math.max(maxY, Math.ceil((i + 1) / 4 / W));
    } else { const b = elBounds(el); maxY = Math.max(maxY, b.y + b.h); }
  }
  return maxY;
}
// Something hangs off the end of the longest paper allowed (a drawing can't).
const tooLong = () => elements.some(el => {
  if (el.type === 'draw') return false;
  const b = elBounds(el);
  return b.y + b.h > MAX_H;
});
function fitPaper() { setPaperH(Math.max(100, contentBottom()) + 16); }
// Long messages and tall photos get more paper by themselves.
function growPaper() { const b = contentBottom() + 16; if (b > paperH) setPaperH(b); }
$('fitHeight').addEventListener('click', fitPaper);

// drag the grip below the paper to change its length
$('paperGrip').addEventListener('pointerdown', e => {
  e.preventDefault();
  $('paperGrip').setPointerCapture(e.pointerId);
  const startH = paperH, sy = e.clientY, k = 1 / paperScale();
  const move = ev => setPaperH(startH + (ev.clientY - sy) * k);
  const up = ev => {
    $('paperGrip').releasePointerCapture(e.pointerId);
    $('paperGrip').removeEventListener('pointermove', move);
    $('paperGrip').removeEventListener('pointerup', up);
  };
  $('paperGrip').addEventListener('pointermove', move);
  $('paperGrip').addEventListener('pointerup', up);
});

// ---------- adding pictures: file picker, paste, drag and drop ----------
// A photo is redrawn once at a sensible size: phone pictures are 12+ megapixels
// and the paper is 384 dots wide, so dragging one around would crawl.
function toCanvas(img, maxSide = 1600) {
  const iw = img.naturalWidth || img.width || W, ih = img.naturalHeight || img.height || W;
  const k = Math.min(1, maxSide / Math.max(iw, ih));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(iw * k)); c.height = Math.max(1, Math.round(ih * k));
  const x = c.getContext('2d');
  x.imageSmoothingQuality = 'high';
  x.drawImage(img, 0, 0, c.width, c.height);
  return c;
}

function loadPicture(blob) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(blob);
    img.onload = () => { const c = toCanvas(img); URL.revokeObjectURL(url); resolve(c); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Couldn't open that picture")); };
    img.src = url;
  });
}

async function addPictures(blobs, at = null) {
  for (const blob of blobs) {
    try { addImageEl(await loadPicture(blob), blob.name && blob.name !== 'image.png' ? blob.name : 'picture', at); }
    catch (err) { setBtn('err', err.message); }
    at = null;   // only the first one lands under the pointer
  }
}
const isPicture = f => f.type.startsWith('image/');

function pasteText(text) {
  text = text.replace(/\r/g, '').trim();
  if (!text) return;
  addTextEl();
  selected.text = text.slice(0, 2000);
  selected.starter = false;
  refreshElementList(); refreshPropsPanel(); growPaper(); render();
}

const typing = () => {
  const a = document.activeElement;
  return a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && !['range', 'checkbox', 'file'].includes(a.type));
};

window.addEventListener('paste', e => {
  if ($('app').hidden || $('zoom').open || !e.clipboardData) return;
  const text = e.clipboardData.getData('text/plain');
  const pics = [...e.clipboardData.files].filter(isPicture);
  if (typing() && text) return;             // ordinary text going into the text box
  if (pics.length) { e.preventDefault(); addPictures(pics); }
  else if (text) { e.preventDefault(); pasteText(text); }
});

// Drop anywhere on the page. Dragging a layer in the list carries only
// text/plain, so it never looks like a picture here.
let dropDepth = 0;
const carriesPicture = e => ['Files', 'text/uri-list'].some(t => e.dataTransfer?.types.includes(t));
const showDrop = on => { if (!on) dropDepth = 0; document.body.classList.toggle('dropping', on); };
window.addEventListener('dragenter', e => { if (carriesPicture(e)) { e.preventDefault(); dropDepth++; showDrop(true); } });
window.addEventListener('dragleave', e => { if (carriesPicture(e) && --dropDepth <= 0) showDrop(false); });
window.addEventListener('dragover', e => { if (carriesPicture(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
window.addEventListener('drop', async e => {
  if (!carriesPicture(e)) return;
  e.preventDefault();
  showDrop(false);
  if ($('app').hidden) return;
  const r = paper.getBoundingClientRect();
  const onPaper = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
  const at = onPaper ? paperXY(e) : null;
  const files = [...e.dataTransfer.files];
  const url = e.dataTransfer.getData('text/uri-list').split('\n').find(l => l && !l.startsWith('#'));
  if (files.some(isPicture)) return addPictures(files.filter(isPicture), at);
  if (!url) return setBtn('err', "That isn't a picture");
  try {                                     // a picture dragged out of another web page
    const blob = await (await fetch(url.trim(), { credentials: 'omit' })).blob();
    if (!isPicture(blob)) throw new Error('not a picture');
    addPictures([blob], at);
  } catch { setBtn('err', "Couldn't grab that. Copy the picture and paste it."); }
});

// ---------- picture tools ----------
// Quarter turns, flipping and cropping make a new source picture; the old one
// stays untouched, so undo just points back at it.
function redraw(el, cw, ch, paint) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(cw)); c.height = Math.max(1, Math.round(ch));
  paint(c.getContext('2d'), c);
  el.img = c;
  el.aspect = c.width / c.height;
}
const withImage = fn => () => {
  if (selected?.type !== 'image') return;
  stopCrop(); fn(selected); refreshPropsPanel(); growPaper(); render();
};

$('rotBtn').addEventListener('click', withImage(el => {
  const { img, w, h } = el;
  const cx = el.x + w / 2, cy = el.y + h / 2;
  redraw(el, img.height, img.width, (x, c) => { x.translate(c.width, 0); x.rotate(Math.PI / 2); x.drawImage(img, 0, 0); });
  const k = Math.min(1, W / h, MAX_H / w);  // still fits the paper once turned
  el.w = Math.round(h * k); el.h = Math.round(w * k);
  el.x = Math.round(Math.max(0, Math.min(W - el.w, cx - el.w / 2)));
  el.y = Math.round(Math.max(0, Math.min(MAX_H - el.h, cy - el.h / 2)));
}));
$('flipBtn').addEventListener('click', withImage(el => {
  const { img } = el;
  redraw(el, img.width, img.height, (x, c) => { x.translate(c.width, 0); x.scale(-1, 1); x.drawImage(img, 0, 0); });
  el.rot = -(el.rot || 0);
}));
$('fillBtn').addEventListener('click', withImage(el => {
  el.rot = 0; el.x = 0; el.w = W; el.h = Math.round(W / el.aspect);
  if (el.h > MAX_H) { el.h = MAX_H; el.w = Math.round(MAX_H * el.aspect); el.x = Math.round((W - el.w) / 2); }
  if (el.y + el.h > MAX_H) el.y = Math.max(0, MAX_H - el.h);
}));
$('imgRot').addEventListener('input', e => {
  e.target.nextElementSibling.value = e.target.value;
  if (selected?.type === 'image') { stopCrop(); selected.rot = +e.target.value; growPaper(); render(); }
});
$('layerInvert').addEventListener('input', e => {
  if (selected && selected.type !== 'text') { selected.invert = e.target.checked; render(); }
});

$('centerBtn').addEventListener('click', () => {
  if (!selected || selected.type === 'draw') return;
  if (selected.type === 'text') selected.x = 0;      // measure at full width first, so a wrapped text can use it
  const b = elBounds(selected);
  selected.x = Math.round(selected.x + (W - b.w) / 2 - b.x);
  render();
});
function duplicate() {
  if (!selected) return;
  const el = { ...selected, id: elSeq++, starter: false };
  if (el.type === 'draw') { el.canvas = copyCanvas(el.canvas); el.dctx = el.canvas.getContext('2d'); }
  else { el.x += 14; el.y += 14; }
  elements.splice(elements.indexOf(selected) + 1, 0, el);
  select(el); growPaper(); render();
}
$('dupBtn').addEventListener('click', duplicate);

// ---- crop: press the button, then drag over the part to keep ----
let crop = null;   // { el, a:{x,y}|null, b }
function stopCrop() {
  if (!crop) return;
  crop = null;
  $('cropBtn').classList.remove('active');
  drawSelection();
}
$('cropBtn').addEventListener('click', () => {
  if (crop) return stopCrop();
  if (selected?.type !== 'image') return;
  const el = selected;
  if (el.rot) {                             // straighten the box: keep what's seen, forget the angle
    const b = elBounds(el), k = el.img.width / el.w, { img, rot, w, h } = el;
    redraw(el, b.w * k, b.h * k, (x, c) => {
      x.translate(c.width / 2, c.height / 2); x.rotate(rot * Math.PI / 180);
      x.drawImage(img, -w * k / 2, -h * k / 2, w * k, h * k);
    });
    Object.assign(el, { x: b.x, y: b.y, w: b.w, h: b.h, rot: 0 });
    refreshPropsPanel();
  }
  crop = { el, a: null, b: null };
  $('cropBtn').classList.add('active');
  render();
});
function cropRect() {
  const { el, a, b } = crop;
  const cl = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const x0 = cl(Math.min(a.x, b.x), el.x, el.x + el.w), x1 = cl(Math.max(a.x, b.x), el.x, el.x + el.w);
  const y0 = cl(Math.min(a.y, b.y), el.y, el.y + el.h), y1 = cl(Math.max(a.y, b.y), el.y, el.y + el.h);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
function applyCrop() {
  const { el } = crop, r = cropRect();
  if (r.w < 6 || r.h < 6) { crop.a = crop.b = null; drawSelection(); return; }   // a stray tap: keep waiting
  const { img } = el, kx = img.width / el.w, ky = img.height / el.h, ox = el.x, oy = el.y;
  redraw(el, r.w * kx, r.h * ky, x => x.drawImage(img, -(r.x - ox) * kx, -(r.y - oy) * ky));
  Object.assign(el, { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) });
  stopCrop(); refreshPropsPanel(); render();
}

// ---------- undo / redo ----------
// Every change ends in render(), so history hangs off that: once things have
// been still for a moment, remember the state if it differs. Pictures and
// drawings are never changed in place (a stroke starts on a copy), so a
// remembered state only needs references to them.
const STYLE_IDS = ['dither', 'brightness', 'contrast', 'threshold', 'cellSize', 'invert'];
const past = [];
let pastAt = -1, pastTimer = 0;
const refIds = new WeakMap();
let refSeq = 0;
const refId = o => { if (!refIds.has(o)) refIds.set(o, ++refSeq); return refIds.get(o); };
const midGesture = () => drag || paintStroke || pinch || resizing;

function snapshot() {
  const style = STYLE_IDS.map(id => id === 'invert' ? $(id).checked : $(id).value);
  const els = elements.map(e => ({ ...e }));
  const key = JSON.stringify([style, els.map(e => ({ ...e, dctx: 0, brush: 0, brushSize: 0, tool: 0,
    img: e.img && refId(e.img), canvas: e.canvas && refId(e.canvas) }))]);
  return { els, style, key, paperH, sel: selected?.id };
}
function remember() {
  clearTimeout(pastTimer);
  if (midGesture()) { pastTimer = setTimeout(remember, 300); return; }
  const s = snapshot();
  if (pastAt >= 0 && past[pastAt].key === s.key) return;
  past.splice(pastAt + 1);
  past.push(s);
  if (past.length > 40) past.shift();
  pastAt = past.length - 1;
  undoButtons();
}
function rememberSoon() { clearTimeout(pastTimer); pastTimer = setTimeout(remember, 350); }
function undoButtons() {
  $('undoBtn').disabled = pastAt <= 0;
  $('redoBtn').disabled = pastAt >= past.length - 1;
}
function travel(step) {
  if (midGesture()) return;
  remember();                               // catch a change made a split second ago
  const s = past[pastAt + step];
  if (!s) return;
  pastAt += step;
  stopCrop();
  elements = s.els.map(e => ({ ...e }));
  STYLE_IDS.forEach((id, i) => { if (id === 'invert') $(id).checked = s.style[i]; else setSlider(id, s.style[i]); });
  syncCellRow();
  paperH = s.paperH;
  select(elements.find(e => e.id === s.sel) || null);
  undoButtons();
  render();
}
$('undoBtn').addEventListener('click', () => travel(-1));
$('redoBtn').addEventListener('click', () => travel(1));
$('startOver').addEventListener('click', () => {    // no "are you sure": undo brings it back
  remember();
  stopCrop();
  elements = [];
  paperH = 400;
  const fresh = { dither: 'floyd', threshold: 128, cellSize: 6 };
  STYLE_IDS.forEach(id => { if (id === 'invert') $(id).checked = false; else setSlider(id, fresh[id] ?? 0); });
  syncCellRow();
  addTextEl();
});

// ---------- drag / resize / paint on the paper ----------
const paper = document.getElementById('paper');
let drag = null;
let paintStroke = null;
let pinch = null;
let resizing = false;
let guides = [];                  // centre / edge lines shown while something snaps to them
const fingers = new Map();        // pointerId -> canvas position, for pinching

// pointer position in canvas pixels (handles any CSS scaling of the paper)
function paperXY(e) {
  const r = paper.getBoundingClientRect();
  return { x: (e.clientX - r.left) * (W / r.width), y: (e.clientY - r.top) * (paperH / r.height) };
}
// CSS px per canvas px — 1 on desktop, <1 once a phone shrinks the paper
function paperScale() {
  const w = paper.getBoundingClientRect().width;
  return w > 0 ? w / W : 1;
}

function copyCanvas(src) {
  const c = document.createElement('canvas');
  c.width = src.width; c.height = src.height;
  c.getContext('2d').drawImage(src, 0, 0);
  return c;
}
function applyBrush(el) {
  const c = el.dctx;
  c.lineCap = 'round'; c.lineJoin = 'round';
  c.lineWidth = el.brushSize;
  if (el.brush === 'erase') {
    c.globalCompositeOperation = 'destination-out';
    c.strokeStyle = c.fillStyle = '#000';
  } else {
    c.globalCompositeOperation = 'source-over';
    c.strokeStyle = c.fillStyle = el.brush === 'white' ? '#fff' : '#000';
  }
}
function paintDot(el, x, y) {
  applyBrush(el);
  el.dctx.beginPath();
  el.dctx.arc(x, y, el.brushSize / 2, 0, Math.PI * 2);
  el.dctx.fill();
}
function paintLine(el, a, b) {
  applyBrush(el);
  el.dctx.beginPath();
  el.dctx.moveTo(a.x, a.y); el.dctx.lineTo(b.x, b.y);
  el.dctx.stroke();
}
// line / box / oval: redrawn from the picture before the stroke on every move
function paintShape({ el, base, start }, p, even) {
  const c = el.dctx;
  let dx = p.x - start.x, dy = p.y - start.y;
  if (even) {                               // Shift: straight line, square, circle
    if (el.tool === 'line') {
      const a = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * Math.PI / 4, len = Math.hypot(dx, dy);
      dx = Math.cos(a) * len; dy = Math.sin(a) * len;
    } else {
      const m = Math.max(Math.abs(dx), Math.abs(dy));
      dx = (dx < 0 ? -m : m); dy = (dy < 0 ? -m : m);
    }
  }
  c.globalCompositeOperation = 'source-over';
  c.clearRect(0, 0, W, MAX_H);
  c.drawImage(base, 0, 0);
  applyBrush(el);
  c.beginPath();
  if (el.tool === 'line') { c.moveTo(start.x, start.y); c.lineTo(start.x + dx, start.y + dy); }
  else if (el.tool === 'box') c.rect(Math.min(start.x, start.x + dx), Math.min(start.y, start.y + dy), Math.abs(dx), Math.abs(dy));
  else c.ellipse(start.x + dx / 2, start.y + dy / 2, Math.abs(dx / 2), Math.abs(dy / 2), 0, 0, Math.PI * 2);
  c.stroke();
}

// Resize a picture, keeping its top-left corner where it is.
function setImageWidth(el, w) {
  const before = elBounds(el);
  el.w = Math.max(8, Math.round(Math.min(w, MAX_H * el.aspect)));
  el.h = Math.max(4, Math.round(el.w / el.aspect));
  const after = elBounds(el);
  el.x += before.x - after.x; el.y += before.y - after.y;
}
const clampSize = s => Math.round(Math.max(10, Math.min(96, s)));

function snap(el, free) {
  guides = [];
  if (free) return;
  const b = elBounds(el), near = 6;
  for (const [pos, line] of [[b.x + b.w / 2, W / 2], [b.x, 0], [b.x + b.w, W]])
    if (Math.abs(pos - line) <= near) { el.x = Math.round(el.x + line - pos); guides.push(line); break; }
}

paper.addEventListener('pointerdown', e => {
  if (e.target.classList.contains('handle') || e.target.id === 'paperGrip') return;
  const p = paperXY(e);

  // Two fingers on a selected layer pinch it bigger or smaller. While drawing,
  // a resting palm must not do that.
  fingers.set(e.pointerId, p);
  if (fingers.size === 2 && selected && selected.type !== 'draw' && !crop) {
    const [a, b] = [...fingers.values()];
    drag = null;
    pinch = { el: selected, dist: Math.max(10, Math.hypot(a.x - b.x, a.y - b.y)), w: selected.w, size: selected.size };
    paper.setPointerCapture(e.pointerId);
    return;
  }
  if (fingers.size > 1) return;

  if (crop) {
    e.preventDefault();
    paper.setPointerCapture(e.pointerId);
    crop.a = crop.b = p;
    drawSelection();
    return;
  }

  // a selected draw layer turns the paper into a canvas: paint, don't select
  if (selected && selected.type === 'draw') {
    e.preventDefault();
    paper.setPointerCapture(e.pointerId);
    const el = selected, base = el.canvas;
    el.canvas = copyCanvas(base);           // the old one belongs to the undo history
    el.dctx = el.canvas.getContext('2d');
    paintStroke = { el, base, start: p, last: p };
    if (el.tool === 'pen') paintDot(el, p.x, p.y);
    render();
    return;
  }

  // topmost non-draw element under cursor (draw layers are full-page: skip them)
  let hit = null;
  for (let i = elements.length - 1; i >= 0; i--) {
    if (elements[i].type === 'draw') continue;
    const b = elBounds(elements[i]);
    if (p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h) { hit = elements[i]; break; }
  }
  if (hit !== selected) select(hit);
  // the keys (arrows, Delete) now mean this layer, not the box typed in before
  if (document.activeElement !== document.body) document.activeElement.blur();
  if (hit) {
    drag = { el: hit, dx: p.x - hit.x, dy: p.y - hit.y, from: p, moved: false };
    paper.setPointerCapture(e.pointerId);
  }
});
paper.addEventListener('pointermove', e => {
  const p = paperXY(e);
  if (fingers.has(e.pointerId)) fingers.set(e.pointerId, p);
  if (pinch) {
    if (fingers.size < 2) return;
    const [a, b] = [...fingers.values()];
    const k = Math.hypot(a.x - b.x, a.y - b.y) / pinch.dist;
    if (pinch.el.type === 'image') setImageWidth(pinch.el, pinch.w * k);
    else pinch.el.size = clampSize(pinch.size * k);
    render();
    return;
  }
  if (crop) { if (crop.a) { crop.b = p; drawSelection(); } return; }
  if (paintStroke) {
    const s = paintStroke;
    if (s.el.tool === 'pen') paintLine(s.el, s.last, p); else paintShape(s, p, e.shiftKey);
    s.last = p;
    render();
    return;
  }
  if (!drag) return;
  if (!drag.moved && Math.hypot(p.x - drag.from.x, p.y - drag.from.y) < 3) return;   // a click, not a drag
  drag.moved = true;
  drag.el.x = Math.round(p.x - drag.dx);
  drag.el.y = Math.round(p.y - drag.dy);
  snap(drag.el, e.altKey);
  keepInside(drag.el);
  const b = elBounds(drag.el);
  if (b.y + b.h > paperH) setPaperH(b.y + b.h + 16);   // the paper follows it down, up to the limit
  render();
});
function pointerDone(e) {
  fingers.delete(e.pointerId);
  if (crop) {
    if (!crop.a) return;
    if (e.type === 'pointerup') applyCrop(); else { crop.a = crop.b = null; drawSelection(); }
    return;
  }
  const changed = drag?.moved || pinch || paintStroke;
  if (pinch) refreshPropsPanel();
  pinch = null; drag = null; paintStroke = null;
  guides = [];
  if (changed) { growPaper(); render(); }
}
paper.addEventListener('pointerup', pointerDone);
paper.addEventListener('pointercancel', pointerDone);
window.addEventListener('pointerup', e => fingers.delete(e.pointerId));     // lifted somewhere else
window.addEventListener('pointercancel', e => fingers.delete(e.pointerId));
paper.addEventListener('dblclick', () => {
  if (selected?.type === 'text') { $('textContent').focus(); $('textContent').select(); }
});

function startResize(e) {
  e.stopPropagation(); e.preventDefault();
  const el = selected;
  if (!el || el.type === 'draw') return;
  const b = elBounds(el), startW = el.w, startSize = el.size, sx = e.clientX, sy = e.clientY, k = 1 / paperScale();
  resizing = true;
  const move = ev => {
    if (ev.pointerId !== e.pointerId) return;
    // whichever way the corner was pulled further decides
    const kx = (ev.clientX - sx) * k / b.w, ky = (ev.clientY - sy) * k / b.h;
    const by = Math.max(0.02, 1 + (Math.abs(kx) > Math.abs(ky) ? kx : ky));
    if (el.type === 'image') setImageWidth(el, startW * by);
    else el.size = clampSize(startSize * by);
    refreshPropsPanel(); growPaper(); render();
  };
  const up = ev => {
    if (ev.pointerId !== e.pointerId) return;
    resizing = false;
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', up);
    growPaper(); render();
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', up);
}

window.addEventListener('keydown', e => {
  if ($('app').hidden || $('zoom').open) return;
  const mod = e.ctrlKey || e.metaKey, key = e.key.toLowerCase();
  if (mod && key === 'enter') { e.preventDefault(); if (!printBtn.disabled) printBtn.click(); return; }
  if (typing()) return;                     // the text box keeps its own undo, arrows and Delete
  if (mod && key === 'z') { e.preventDefault(); travel(e.shiftKey ? 1 : -1); return; }
  if (mod && key === 'y') { e.preventDefault(); travel(1); return; }
  if (e.key === 'Escape') { if (crop) stopCrop(); else select(null); return; }
  if (!selected) return;
  if (mod && key === 'd') { e.preventDefault(); duplicate(); return; }
  if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteSelected(); return; }
  const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
  const onControl = ['INPUT', 'SELECT'].includes(document.activeElement.tagName);
  if (step && !mod && !onControl && selected.type !== 'draw') {
    e.preventDefault();
    selected.x += step[0] * (e.shiftKey ? 10 : 1);
    selected.y += step[1] * (e.shiftKey ? 10 : 1);
    growPaper(); render();
  }
});

// ---------- printing ----------
function packBits(bits, h) {
  const bytes = new Uint8Array((W / 8) * h);
  for (let i = 0; i < bits.length; i++)
    if (bits[i]) bytes[i >> 3] |= 0x80 >> (i & 7);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// ---------- print button status ----------
// The button is the only status line. After a send it reads "Sent." and stays
// greyed out until the design changes (checked on every render), since an
// identical receipt would just waste paper.
const printBtn = $('printBtn');
let sentData = null;     // packed bitmap of the last accepted job
let btnTimer = 0;
function setBtn(state, text) {
  clearTimeout(btnTimer);
  printBtn.className = 'primary' + (state === 'idle' ? '' : ' ' + state);
  printBtn.disabled = state === 'sending' || state === 'sent';
  printBtn.textContent = text || { idle: idleLabel(), sending: 'Sending…', sent: 'Sent.' }[state];
  // errors show on the button for a moment, then it's a print button again
  if (state === 'err') btnTimer = setTimeout(() => setBtn('idle'), 4000);
}
function checkChanged(bits) {
  if (sentData === null) return;
  const t = trimRows(bits, paperH);
  if (packBits(t.bits, t.h) !== sentData) { sentData = null; setBtn('idle'); }
}

// Cut blank rows off both ends (keeping a sliver of margin): a one-line
// receipt shouldn't drag a block of empty paper along with it.
function trimRows(bits, h, margin = 6) {
  const blank = y => !bits.subarray(y * W, (y + 1) * W).some(Boolean);
  let top = 0, bottom = h;
  while (top < h && blank(top)) top++;
  if (top === h) return { bits: bits.subarray(0, W * 8), h: 8 };   // nothing drawn
  while (bottom > top && blank(bottom - 1)) bottom--;
  top = Math.max(0, top - margin);
  bottom = Math.min(h, bottom + margin);
  return { bits: bits.subarray(W * top, W * bottom), h: bottom - top };
}

// ======================= Paper Mail: people, sending, conversation =======

// ---------- login ----------
// The personal link is <this page>#key=...; the fragment never reaches the
// server's logs. It is remembered, so the bare page works afterwards. It stays
// in the address bar on purpose: "Add to Home Screen" on iOS keeps its own
// storage and only carries over what is in the URL.
const hashKey = new URLSearchParams(location.hash.slice(1)).get('key');
if (hashKey) localStorage.setItem('pm_key', hashKey);
const KEY = localStorage.getItem('pm_key') || '';

const RELAY = document.querySelector('meta[name=relay]').content;
async function api(path, opts = {}) {
  const res = await fetch(RELAY + path, {
    ...opts,
    headers: { Authorization: `Bearer ${KEY}`, ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(body.error || `HTTP ${res.status}`);
    e.status = res.status;
    if (e.status === 401) showGate(body.error);
    throw e;
  }
  return body;
}

function showGate(err) {
  $('app').hidden = true;
  $('gate').hidden = false;
  $('gateErr').textContent = KEY ? (err || 'That link no longer works. Ask for a new one.') : '';
}

// ---------- people ----------
let me = null;
let contacts = [];
let to = localStorage.getItem('pm_to') || '';
const contact = id => contacts.find(c => c.id === id);
const seenKey = id => `pm_seen_${id}`;

function idleLabel() {
  const c = contact(to);
  return !c || c.self ? 'Print it' : `Send to ${c.name}`;
}

const historyOpen = () => !$('thread').hidden;
const hasNew = c => !(c.id === to && historyOpen()) && c.lastIncoming > (+localStorage.getItem(seenKey(c.id)) || 0);

function renderContacts() {
  const box = $('people');
  box.innerHTML = '';
  let unreadTotal = 0;
  for (const c of contacts) {
    const b = document.createElement('button');
    b.className = 'person' + (c.id === to ? ' active' : '');
    const unread = hasNew(c);
    if (unread) unreadTotal++;
    b.innerHTML = '<span class="dot"></span><span class="n"></span>' + (unread ? '<span class="new">new</span>' : '');
    b.querySelector('.dot').classList.add(c.printerOnline ? 'on' : c.bridgeOnline ? 'half' : 'off');
    b.querySelector('.n').textContent = (c.id === to ? 'To ' : '') + c.name;
    b.title = c.printerOnline ? 'Printer on' : c.bridgeOnline ? 'Printer switched off' : 'Printer offline';
    b.addEventListener('click', () => selectContact(c.id));
    box.appendChild(b);
  }
  document.title = unreadTotal ? `(${unreadTotal}) Paper Mail` : 'Paper Mail';
  const c = contact(to);
  if (c) {
    $('historyNew').hidden = !hasNew(c);
  }
  if (!printBtn.className.includes('sen') && !printBtn.className.includes('err')) setBtn('idle');
}

function selectContact(id) {
  if (id !== to) {
    to = id;
    localStorage.setItem('pm_to', id);
    threadItems.clear();
    $('thread').innerHTML = '';
    showLast();
    if (printBtn.className.includes('sent')) { sentData = null; setBtn('idle'); }  // same design, new person: fine
  }
  renderContacts();
  loadThread();
}

async function loadMe() {
  try {
    const r = await api('/api/me');
    me = r.me;
    contacts = r.contacts;
    if (!contact(to)) to = (contacts.find(c => !c.self) || contacts[0] || {}).id || '';
    renderContacts();
  } catch (err) {
    // Never reached the relay at all: on a device inside the relay's own
    // Tailscale network, browsers count it as a local address and can refuse
    // it to a public site. The relay's own page works there.
    if (RELAY && !me && !err.status && navigator.onLine) location.replace(`${RELAY}/messages#key=${KEY}`);
    // otherwise offline for a moment: the next poll catches up
  }
}

// ---------- sending ----------
printBtn.addEventListener('click', async () => {
  const c = contact(to);
  if (!c) return;
  if (tooLong()) { setBtn('err', 'Too long: 15 cm at most'); return; }
  setBtn('sending');
  try {
    // snap the paper to the content so we never print trailing blank roll
    fitPaper();
    const bits = ditherToBits();   // synchronous, uses the fitted paperH
    latestBits = bits;
    if (!bits.some(Boolean)) throw new Error('Nothing to print yet');
    const out = trimRows(bits, paperH);
    const data = packBits(out.bits, out.h);
    const { message } = await api('/api/send', {
      method: 'POST', body: JSON.stringify({ to: c.id, width: W, height: out.h, data }),
    });
    sentData = data;
    setBtn('sent');
    if (to === c.id) { upsertMessage(message); showLast(); $('thread').scrollTop = 0; }
  } catch (err) {
    setBtn('err', err.message);
  }
});

// ---------- conversation ----------
const threadItems = new Map(); // message id -> { el, msg }
const bitsCache = new Map();   // message id -> Promise<{height,data}>

// ?cors: browsers may hold a copy saved before the page moved to its own site,
// which they would refuse to use there.
function getBits(id) {
  if (!bitsCache.has(id)) {
    const p = api(`/api/messages/${id}/bits?cors`);
    p.catch(() => bitsCache.delete(id));
    bitsCache.set(id, p);
  }
  return bitsCache.get(id);
}

function stateText(m) {
  if (m.state === 'done') return ['Printed ✓', 'ok'];
  if (m.state === 'printing') return ['Printing…', 'wait'];
  if (m.state === 'queued') return [contact(m.to)?.printerOnline ? 'Next in line' : 'Waiting for the printer', 'wait'];
  if (m.state === 'cancelled') return ['Cancelled', 'bad'];
  return [`Didn't print: ${String(m.state).replace(/^error:\s*/, '')}`, 'bad'];
}

function when(t) {
  const d = new Date(t);
  const time = { hour: 'numeric', minute: '2-digit' };
  return d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString([], time)
    : d.toLocaleString([], { month: 'short', day: 'numeric', ...time });
}

function drawPacked(cv, b64, h, ink = [20, 20, 30], bare = [250, 250, 244]) {
  const bin = atob(b64);
  const x = cv.getContext('2d');
  const img = x.createImageData(W, h);
  for (let i = 0; i < W * h; i++) {
    const on = bin.charCodeAt(i >> 3) & (0x80 >> (i & 7));
    img.data.set(on ? ink : bare, i * 4);
    img.data[i * 4 + 3] = 255;
  }
  x.putImageData(img, 0, 0);
}

// Run a small button's action and say on the button how it went.
async function during(btn, done, action) {
  const label = btn.textContent;
  btn.disabled = true;
  try { await action(); btn.textContent = done; }
  catch (err) { btn.textContent = err.name === 'NotAllowedError' ? "Browser didn't allow it" : err.message; }
  setTimeout(() => { btn.textContent = label; btn.disabled = false; }, 1600);
}

// The relay frames every message: 10 blank rows on top, 63 rows of dashes and
// sender at the bottom, a 4-dot bar down the left. A copy is just the picture.
const FRAME = { top: 10, bottom: 63, left: 4 };
async function printPng(m) {
  const b = await getBits(m.id);
  const full = document.createElement('canvas');
  full.width = W; full.height = b.height;
  drawPacked(full, b.data, b.height, [0, 0, 0], [255, 255, 255]);
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = Math.max(1, b.height - FRAME.top - FRAME.bottom);
  const x = cv.getContext('2d');
  x.drawImage(full, 0, -FRAME.top);
  x.fillStyle = '#fff';
  x.fillRect(0, 0, FRAME.left, cv.height);
  return new Promise(r => cv.toBlob(r, 'image/png'));
}
// Safari only allows this if the clipboard is asked right on the click, so it
// gets a promise for the picture rather than the picture.
const copyPrint = m => navigator.clipboard.write([new ClipboardItem({ 'image/png': printPng(m) })]);

function upsertMessage(m) {
  let item = threadItems.get(m.id);
  if (!item) {
    const el = document.createElement('div');
    el.className = 'note ' + (m.from === me.id ? 'out' : 'in');
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = m.height;
    cv.title = 'Click to enlarge';
    cv.addEventListener('click', () => zoom(cv));
    const meta = document.createElement('div');
    const acts = document.createElement('div');
    acts.className = 'acts';
    const copy = document.createElement('button');
    copy.textContent = 'Copy';
    copy.title = 'Copy the picture, to paste here or anywhere else';
    copy.addEventListener('click', () => during(copy, 'Copied ✓', () => copyPrint(m)));
    const again = document.createElement('button');
    again.textContent = m.to === me.id ? 'Reprint' : 'Send again';
    again.title = m.to === me.id ? 'Print it again on my printer' : `Print it again on ${contact(m.to)?.name || m.to}'s printer`;
    again.addEventListener('click', () => during(again, 'Sent ✓', async () => {
      const { message } = await api(`/api/messages/${m.id}/reprint`, { method: 'POST' });
      if (to === message.to || to === message.from) { upsertMessage(message); showLast(); }
    }));
    acts.append(copy, again);
    el.append(cv, meta, acts);
    // newest on top
    const older = [...threadItems.values()].filter(i => i.msg.id < m.id).sort((a, b) => b.msg.id - a.msg.id)[0];
    if (older) older.el.before(el); else $('thread').append(el);
    item = { el, cv, meta, again, msg: m };
    threadItems.set(m.id, item);
  }
  item.msg = m;
  if (!item.drawn) {          // a picture that failed to load is tried again on the next poll
    item.drawn = true;
    getBits(m.id).then(b => drawPacked(item.cv, b.data, b.height)).catch(() => { item.drawn = false; });
  }
  const [text, cls] = stateText(m);
  const { meta } = item;
  item.again.hidden = m.state === 'queued' || m.state === 'printing';   // it's already on its way
  const who = m.from === m.to ? '' : m.from === me.id ? 'You · ' : `${contact(m.from)?.name || m.from} · `;
  meta.textContent = `${who}${when(m.at)} · ${text}`;
  meta.className = 'meta ' + cls;
}

// The closed drawer still says how the latest one is doing.
function showLast() {
  const last = [...threadItems.values()].sort((a, b) => b.msg.id - a.msg.id)[0];
  $('lastState').textContent = last ? last.meta.textContent : '';
  $('lastState').className = last ? last.meta.className.replace('meta', '').trim() : '';
}
function markSeen() {
  const inc = [...threadItems.values()].filter(i => i.msg.from === to).map(i => i.msg.id);
  if (historyOpen() && inc.length) localStorage.setItem(seenKey(to), String(Math.max(...inc)));
}
$('historyBtn').addEventListener('click', () => {
  $('thread').hidden = historyOpen();
  $('historyBtn').setAttribute('aria-expanded', String(historyOpen()));
  markSeen();
  renderContacts();
});

let loadingThread = false;
async function loadThread() {
  if (!to || !me || loadingThread) return;
  loadingThread = true;
  const who = to;
  try {
    const { messages } = await api(`/api/messages?with=${encodeURIComponent(who)}`);
    if (who !== to) return;
    for (const m of messages) upsertMessage(m);
    showLast();
    markSeen();
  } catch { /* next poll */ } finally {
    loadingThread = false;
    if (who !== to) loadThread();   // switched person while this was loading
  }
}

function zoom(src) {
  const cv = $('zoom').querySelector('canvas');
  cv.width = src.width; cv.height = src.height;
  cv.getContext('2d').drawImage(src, 0, 0);
  $('zoom').showModal();
}
$('zoom').addEventListener('click', () => $('zoom').close());

// ---------- init ----------
addTextEl();
// the starter text is only an example: clicking into the box selects it
$('textContent').addEventListener('focus', e => { if (selected?.starter) e.target.select(); });

async function poll() { await loadMe(); await loadThread(); }
if (!KEY) showGate();
else {
  $('app').hidden = false;
  poll();
  setInterval(() => { if (!document.hidden) loadThread(); }, 4000);
  setInterval(() => { if (!document.hidden) loadMe(); }, 10000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
}
// opening another personal link in the same tab only changes the #fragment
window.addEventListener('hashchange', () => {
  const k = new URLSearchParams(location.hash.slice(1)).get('key');
  if (k && k !== KEY) location.reload();
});

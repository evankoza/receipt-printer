// Paper Mail: write a message (text, a photo, a doodle), see exactly how it
// will come out of a 384-dot thermal head, and send it to a friend's printer
// through the relay. The relay serves this page, so every API call is
// same-origin.

const W = 384;
const MAX_H = 1200;        // rows — must match the relay's MAX_HEIGHT_MESSAGE
const PAD = 12;
const $ = id => document.getElementById(id);

// ---------- login ----------
// The personal link is /messages#key=...; the fragment never reaches the
// server's logs. It is remembered, so the bare page works afterwards. The
// link is left in the address bar on purpose: "Add to Home Screen" on iOS
// keeps its own storage and only carries over what is in the URL.
const hashKey = new URLSearchParams(location.hash.slice(1)).get('key');
if (hashKey) localStorage.setItem('pm_key', hashKey);
const KEY = localStorage.getItem('pm_key') || '';

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { Authorization: `Bearer ${KEY}`, ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(body.error || `Server said ${res.status}`);
    e.status = res.status;
    throw e;
  }
  return body;
}

// ---------- state ----------
let me = null;
let contacts = [];
let to = localStorage.getItem('pm_to') || '';
let photo = null;                 // HTMLImageElement
let drawMode = false;
let erasing = false;
const strokes = [];               // [{erase, size, pts:[[x,y],…]}] — redrawn for undo
const doodle = document.createElement('canvas');
doodle.width = W; doodle.height = MAX_H;
const dctx = doodle.getContext('2d', { willReadFrequently: true });
let doodleBottom = 0;             // lowest row the doodle reaches
let latest = null;                // { bits, height } of the current preview

const preview = $('preview');
const pctx = preview.getContext('2d');

// ---------- layout ----------
function textFont() {
  return `${$('bold').checked ? 'bold ' : ''}${$('size').value}px ${$('font').value}`;
}

function wrap(ctx, text, maxW) {
  const out = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (let word of para.split(/(\s+)/)) {
      if (!word) continue;
      // a word wider than the paper is broken mid-word
      while (ctx.measureText(line + word).width > maxW && !line.trim() && word.length > 1) {
        let cut = word.length;
        while (cut > 1 && ctx.measureText(word.slice(0, cut)).width > maxW) cut--;
        out.push(word.slice(0, cut));
        word = word.slice(cut);
      }
      if (line && ctx.measureText(line + word).width > maxW) {
        out.push(line.trimEnd());
        line = word.trimStart();
      } else line += word;
    }
    out.push(line.trimEnd());
  }
  while (out.length && !out[out.length - 1]) out.pop();
  return out;
}

function layout() {
  const m = document.createElement('canvas').getContext('2d');
  m.font = textFont();
  const size = +$('size').value;
  const lineH = Math.round(size * 1.25);
  const lines = $('text').value.trim() ? wrap(m, $('text').value, W - PAD * 2) : [];
  const textH = lines.length * lineH;

  let ph = 0, pw = 0;
  if (photo) {
    pw = Math.round(W * $('photoW').value / 100);
    ph = Math.round(pw * photo.naturalHeight / photo.naturalWidth);
    const room = MAX_H - PAD * 3 - textH;        // a tall photo shrinks to fit the roll limit
    if (ph > room) { pw = Math.max(20, Math.round(pw * room / ph)); ph = room; }
  }
  const gap = textH && ph ? PAD : 0;
  const above = $('textPos').value === 'above';
  const textY = PAD + (above ? 0 : ph + gap);
  const photoY = PAD + (above ? textH + gap : 0);
  const contentH = textH || ph ? PAD * 2 + textH + gap + ph : 0;

  let h = Math.max(contentH, doodleBottom + PAD, 96);
  if (drawMode) h = Math.max(h, contentH + 240);   // room below to keep drawing
  h = Math.min(MAX_H, Math.ceil(h / 8) * 8);
  return { h, lines, lineH, textY, photo: photo && { x: Math.round((W - pw) / 2), y: photoY, w: pw, h: ph } };
}

// ---------- rendering ----------
function render() {
  const L = layout();
  const H = L.h;
  const bits = new Uint8Array(W * H);

  // text: plain threshold, so letters stay crisp whatever the photo style
  if (L.lines.length) {
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const x = c.getContext('2d', { willReadFrequently: true });
    x.fillStyle = '#000';
    x.font = textFont();
    x.textBaseline = 'top';
    const align = $('align').value;
    x.textAlign = align;
    const ax = align === 'center' ? W / 2 : align === 'right' ? W - PAD : PAD;
    L.lines.forEach((line, i) => x.fillText(line, ax, L.textY + i * L.lineH));
    const d = x.getImageData(0, 0, W, H).data;
    for (let i = 0; i < W * H; i++) if (d[i * 4 + 3] > 110) bits[i] = 1;
  }

  // photo: dithered on its own, inside its own box
  if (L.photo && L.photo.w > 0 && L.photo.h > 0) {
    const p = L.photo;
    const c = document.createElement('canvas');
    c.width = p.w; c.height = p.h;
    const x = c.getContext('2d', { willReadFrequently: true });
    x.fillStyle = '#fff'; x.fillRect(0, 0, p.w, p.h);
    x.imageSmoothingQuality = 'high';
    x.drawImage(photo, 0, 0, p.w, p.h);
    const g = Dither.gray(x.getImageData(0, 0, p.w, p.h),
      { brightness: +$('bright').value, contrast: +$('contrast').value });
    const pb = Dither.toBits(g, p.w, p.h, $('dither').value, { threshold: 128, cell: 6 });
    for (let y = 0; y < p.h && p.y + y < H; y++)
      for (let xx = 0; xx < p.w; xx++)
        if (pb[y * p.w + xx]) bits[(p.y + y) * W + p.x + xx] = 1;
  }

  // doodle: drawn on top
  if (doodleBottom > 0) {
    const d = dctx.getImageData(0, 0, W, H).data;
    for (let i = 0; i < W * H; i++) if (d[i * 4 + 3] > 100) bits[i] = 1;
  }

  preview.height = H;
  const img = pctx.createImageData(W, H);
  for (let i = 0; i < W * H; i++) {
    const on = bits[i];
    img.data[i * 4] = on ? 20 : 252; img.data[i * 4 + 1] = on ? 20 : 251;
    img.data[i * 4 + 2] = on ? 30 : 244; img.data[i * 4 + 3] = 255;
  }
  pctx.putImageData(img, 0, 0);
  latest = { bits, height: H };
  updateSendBtn();
}

let renderTimer = null;
function scheduleRender() {
  if (renderTimer) return;
  renderTimer = setTimeout(() => { renderTimer = null; render(); }, 16);
}

// Last row with any ink — the paper is cut there (plus a margin).
function inkedHeight(bits, H) {
  for (let y = H - 1; y >= 0; y--) {
    for (let x = 0; x < W; x++) if (bits[y * W + x]) return Math.min(H, y + 1 + PAD);
  }
  return 0;
}

// ---------- composer controls ----------
$('text').addEventListener('input', scheduleRender);
for (const id of ['size', 'font', 'align', 'bold', 'textPos', 'dither', 'photoW', 'bright', 'contrast'])
  $(id).addEventListener('input', scheduleRender);

$('photoBtn').addEventListener('click', () => $('photoFile').click());
$('photoFile').addEventListener('change', e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  const img = new Image();
  img.onload = () => { photo = img; $('photoBtn').textContent = '📷 Change photo'; render(); };
  img.onerror = () => setSendMsg("Couldn't open that picture — try a JPEG or PNG.", 'err');
  img.src = URL.createObjectURL(f);
});

$('clearBtn').addEventListener('click', () => {
  if (($('text').value || photo || strokes.length) && !confirm('Clear this message and start over?')) return;
  resetComposer();
});

function resetComposer() {
  $('text').value = '';
  photo = null;
  $('photoBtn').textContent = '📷 Photo';
  strokes.length = 0;
  redrawDoodle();
  setDrawMode(false);
  render();
}

// ---------- drawing ----------
function setDrawMode(on) {
  drawMode = on;
  $('drawBtn').classList.toggle('on', on);
  $('drawBtn').textContent = on ? '✏️ Done drawing' : '✏️ Draw';
  $('drawTools').classList.toggle('show', on);
  preview.classList.toggle('drawing', on);
  scheduleRender();
}
$('drawBtn').addEventListener('click', () => setDrawMode(!drawMode));
$('penBtn').addEventListener('click', () => { erasing = false; $('penBtn').classList.add('on'); $('eraseBtn').classList.remove('on'); });
$('eraseBtn').addEventListener('click', () => { erasing = true; $('eraseBtn').classList.add('on'); $('penBtn').classList.remove('on'); });
$('undoBtn').addEventListener('click', () => { strokes.pop(); redrawDoodle(); render(); });

function strokeSeg(s, from, to) {
  dctx.save();
  dctx.globalCompositeOperation = s.erase ? 'destination-out' : 'source-over';
  dctx.strokeStyle = '#000';
  dctx.lineWidth = s.erase ? s.size * 3 : s.size;
  dctx.lineCap = dctx.lineJoin = 'round';
  dctx.beginPath();
  dctx.moveTo(from[0], from[1]);
  dctx.lineTo(to[0], to[1]);
  dctx.stroke();
  dctx.restore();
}
function redrawDoodle() {
  dctx.clearRect(0, 0, W, MAX_H);
  doodleBottom = 0;
  for (const s of strokes) {
    for (let i = 0; i < s.pts.length; i++) strokeSeg(s, s.pts[Math.max(0, i - 1)], s.pts[i]);
    if (!s.erase) for (const p of s.pts) doodleBottom = Math.max(doodleBottom, p[1] + s.size);
  }
  doodleBottom = Math.min(MAX_H, Math.ceil(doodleBottom));
}

let cur = null;
function canvasPoint(e) {
  const r = preview.getBoundingClientRect();
  return [(e.clientX - r.left) * W / r.width, (e.clientY - r.top) * preview.height / r.height];
}
preview.addEventListener('pointerdown', e => {
  if (!drawMode) return;
  e.preventDefault();
  preview.setPointerCapture(e.pointerId);
  cur = { erase: erasing, size: +$('penSize').value, pts: [canvasPoint(e)] };
  strokes.push(cur);
  strokeSeg(cur, cur.pts[0], cur.pts[0]);
  if (!cur.erase) doodleBottom = Math.max(doodleBottom, cur.pts[0][1] + cur.size);
  scheduleRender();
});
preview.addEventListener('pointermove', e => {
  if (!cur) return;
  const p = canvasPoint(e);
  strokeSeg(cur, cur.pts[cur.pts.length - 1], p);
  cur.pts.push(p);
  if (!cur.erase) doodleBottom = Math.min(MAX_H, Math.max(doodleBottom, Math.ceil(p[1] + cur.size)));
  scheduleRender();
});
const endStroke = () => { cur = null; };
preview.addEventListener('pointerup', endStroke);
preview.addEventListener('pointercancel', endStroke);

// ---------- sending ----------
function setSendMsg(text, cls = '') { $('sendMsg').textContent = text; $('sendMsg').className = cls; }

function updateSendBtn() {
  const c = contacts.find(c => c.id === to);
  const btn = $('sendBtn');
  if (sending) return;
  btn.disabled = !c || !latest || !inkedHeight(latest.bits, latest.height);
  btn.textContent = !c ? 'Send' : c.self ? 'Print on my printer' : `Send to ${c.name}`;
}

let sending = false;
$('sendBtn').addEventListener('click', async () => {
  render();                                   // never send a stale preview
  const h = inkedHeight(latest.bits, latest.height);
  if (!h) return;
  const c = contacts.find(c => c.id === to);
  sending = true;
  $('sendBtn').disabled = true;
  $('sendBtn').textContent = 'Sending…';
  setSendMsg('');
  try {
    const data = Dither.pack(latest.bits.subarray(0, W * h), W, h);
    const { message } = await api('/api/send', { method: 'POST', body: JSON.stringify({ to, width: W, height: h, data }) });
    sending = false;
    resetComposer();
    setSendMsg(c.printerOnline ? `Sent — printing on ${c.self ? 'your' : c.name + "'s"} printer now.`
      : `Sent. ${c.self ? 'Your' : c.name + "'s"} printer is offline, so it will print as soon as it's back.`, 'ok');
    upsertMessage(message);
    loadThread();
  } catch (e) {
    sending = false;
    setSendMsg(`Not sent: ${e.message}`, 'err');
    if (e.status === 401) showGate(e.message);
  } finally {
    updateSendBtn();
  }
});

// ---------- contacts ----------
function seenKey(id) { return `pm_seen_${id}`; }

function renderContacts() {
  const nav = $('contacts');
  nav.innerHTML = '';
  let unreadTotal = 0;
  for (const c of contacts) {
    const b = document.createElement('button');
    b.className = 'chip' + (c.id === to ? ' sel' : '');
    const state = c.printerOnline ? 'on' : c.bridgeOnline ? 'half' : 'off';
    const unread = c.id !== to && c.lastIncoming > (+localStorage.getItem(seenKey(c.id)) || 0);
    if (unread) unreadTotal++;
    b.innerHTML = `<span class="dot ${state}"></span><span class="n"></span>${unread ? '<span class="badge">new</span>' : ''}`;
    b.querySelector('.n').textContent = c.self ? `${c.name} (me)` : c.name;
    b.title = c.printerOnline ? 'Printer online' : c.bridgeOnline ? 'Bridge running, printer off' : 'Printer offline — messages wait for it';
    b.addEventListener('click', () => selectContact(c.id));
    nav.appendChild(b);
  }
  document.title = unreadTotal ? `(${unreadTotal}) Paper Mail` : 'Paper Mail';

  const c = contacts.find(c => c.id === to);
  if (c) {
    $('toDot').className = 'dot ' + (c.printerOnline ? 'on' : c.bridgeOnline ? 'half' : 'off');
    $('toLabel').textContent = (c.self ? 'To my own printer' : `To ${c.name}`) +
      (c.printerOnline ? ' · printer online' : c.bridgeOnline ? ' · printer switched off' : ' · offline, will print later');
    $('threadTitle').textContent = c.self ? 'Printed on my printer' : `You & ${c.name}`;
  }
  updateSendBtn();
}

function selectContact(id) {
  if (id !== to) {
    to = id;
    localStorage.setItem('pm_to', id);
    threadItems.clear();
    $('thread').innerHTML = '';
  }
  renderContacts();
  loadThread();
}

async function loadMe() {
  try {
    const r = await api('/api/me');
    me = r.me;
    contacts = r.contacts;
    $('meName').textContent = me.name;
    if (!contacts.some(c => c.id === to))
      to = (contacts.find(c => !c.self) || contacts[0] || {}).id || '';
    renderContacts();
  } catch (e) {
    if (e.status === 401) showGate(e.message);
  }
}

// ---------- conversation ----------
const threadItems = new Map(); // message id -> { el, msg }
const bitsCache = new Map();   // message id -> Promise<{height,data}>

function stateText(m) {
  const outgoing = m.from === me.id;
  const c = contacts.find(c => c.id === m.to);
  if (m.state === 'done') return [outgoing && m.to !== me.id ? 'Printed ✓' : 'Printed on your printer ✓', 'ok'];
  if (m.state === 'printing') return ['Printing…', 'wait'];
  if (m.state === 'queued') return [c && c.printerOnline ? 'Queued' : 'Waiting for the printer to come online', 'wait'];
  if (m.state === 'cancelled') return ['Cancelled', 'err'];
  return [`Didn't print: ${String(m.state).replace(/^error:\s*/, '')}`, 'err'];
}

function when(t) {
  const d = new Date(t);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function upsertMessage(m) {
  let item = threadItems.get(m.id);
  const thread = $('thread');
  if (!item) {
    const el = document.createElement('div');
    el.className = 'msg ' + (m.from === me.id ? 'out' : 'in');
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = m.height;
    el.appendChild(cv);
    const meta = document.createElement('div');
    meta.className = 'meta';
    el.appendChild(meta);
    cv.addEventListener('click', () => zoom(cv));
    // keep order by id
    const after = [...threadItems.values()].filter(i => i.msg.id < m.id).pop();
    if (after) after.el.after(el); else thread.prepend(el);
    item = { el, msg: m };
    threadItems.set(m.id, item);
    if (!bitsCache.has(m.id)) bitsCache.set(m.id, api(`/api/messages/${m.id}/bits`));
    bitsCache.get(m.id).then(b => {
      cv.getContext('2d').putImageData(Dither.unpackToImage(cv.getContext('2d'), b.data, W, b.height), 0, 0);
    }).catch(() => bitsCache.delete(m.id));
  }
  item.msg = m;
  const [text, cls] = stateText(m);
  const meta = item.el.querySelector('.meta');
  const who = m.from === me.id ? '' : `${(contacts.find(c => c.id === m.from) || {}).name || m.from} · `;
  meta.textContent = `${who}${when(m.at)} · ${text}`;
  meta.className = 'meta ' + cls;
}

let loadingThread = false;
async function loadThread() {
  if (!to || !me || loadingThread) return;
  loadingThread = true;
  const forWho = to;
  try {
    const { messages } = await api(`/api/messages?with=${encodeURIComponent(forWho)}`);
    if (forWho !== to) return;
    const thread = $('thread');
    const nearBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80;
    const before = threadItems.size;
    for (const m of messages) upsertMessage(m);
    if (threadItems.size !== before && (nearBottom || before === 0)) thread.scrollTop = thread.scrollHeight;
    const lastIn = messages.filter(m => m.from === forWho).pop();
    if (lastIn) localStorage.setItem(seenKey(forWho), String(lastIn.id));
  } catch (e) {
    if (e.status === 401) showGate(e.message);
  } finally {
    loadingThread = false;
  }
}

function zoom(src) {
  const dlg = $('zoom');
  const cv = dlg.querySelector('canvas');
  cv.width = src.width; cv.height = src.height;
  cv.getContext('2d').drawImage(src, 0, 0);
  dlg.showModal();
}
$('zoom').addEventListener('click', () => $('zoom').close());

// ---------- start ----------
function showGate(err) {
  $('app').hidden = true;
  $('gate').hidden = false;
  $('gateErr').textContent = KEY ? (err || 'That link is no longer valid — ask for a new one.') : '';
}

async function poll() {
  if (document.hidden) return;
  await loadMe();
  await loadThread();
}

if (!KEY) {
  showGate();
} else {
  $('app').hidden = false;
  render();
  poll();
  setInterval(() => { if (!document.hidden) loadThread(); }, 4000);
  setInterval(() => { if (!document.hidden) loadMe(); }, 10000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
}

// ---------- theme ----------
// Follows the device until the button is used; then the choice sticks.
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name=theme-color]').content = t === 'light' ? '#ECEAE3' : '#16181d';
  $('themeBtn').textContent = t === 'light' ? '☾' : '☀';
  $('themeBtn').title = t === 'light' ? 'Switch to dark' : 'Switch to light';
}
applyTheme(document.documentElement.dataset.theme || 'dark');
$('themeBtn').addEventListener('click', () => {
  const t = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  localStorage.setItem('pm_theme', t);
  applyTheme(t);
});
matchMedia('(prefers-color-scheme: light)').addEventListener('change', e => {
  if (!localStorage.getItem('pm_theme')) applyTheme(e.matches ? 'light' : 'dark');
});

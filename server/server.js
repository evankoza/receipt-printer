// Thermal print relay.
//
//  Browser --HTTPS POST--> [this server] --WebSocket--> bridge --BT--> printer
//
// Every printer has a bridge (the Python bridge on a PC or server, or the old
// ESP32) that connects OUT to ws(s)://host/device?token=..., so no bridge ever
// needs a port open. The token says which printer it is. Jobs are queued per
// printer and sent one at a time; the bridge replies
// {"type":"done"|"error"|"requeue","id":N} per job.
//
// Two ways in:
//  - /api/print: the public editor on evankoza.com. Anyone, rate limited,
//    always prints on the "public" printer with a nickname footer.
//  - /api/send:  the private messenger (web/messages.html). People listed in
//    the people file log in with a personal link and print on each other's
//    printers. Manage people with `node people.js`.

import express from 'express';
import http from 'http';
import { WebSocketServer } from 'ws';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 8377;
// Single-printer setups (the original one) need nothing but DEVICE_TOKEN.
const DEVICE_TOKEN = process.env.DEVICE_TOKEN || '';
const PEOPLE_FILE = process.env.PEOPLE_FILE || path.join(HERE, 'people.json');
// Services on this box (class-printer) send `Authorization: Bearer <token>` to
// skip the public rate limit and to cancel their own still-queued jobs.
const INTERNAL_TOKEN = process.env.INTERNAL_TOKEN || '';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ||
  'https://evankoza.com,https://www.evankoza.com,https://meaningwithoutany.ca,https://www.meaningwithoutany.ca,http://localhost:8000,http://127.0.0.1:8000'
).split(',').map(s => s.trim());
// Hostnames whose "/" is the messenger instead of the public editor, e.g. a
// spare domain pointed at this relay: MESSENGER_HOSTS=msg.example.com
// The messenger is hosted on another site (MESSENGER_URL=https://example.com/):
// send /messages there. Browsers carry a personal link's #key=... along.
const MESSENGER_URL = process.env.MESSENGER_URL || '';
const MESSENGER_HOSTS = (process.env.MESSENGER_HOSTS || '').split(',').map(s => s.trim()).filter(Boolean);

const WIDTH_DOTS = 384;
const WIDTH_BYTES = WIDTH_DOTS / 8;
const MAX_HEIGHT = 400;           // rows (~5 cm of paper — public page, save the roll)
// internal jobs (class-printer digest) go as one job instead of 400-row slices
// with a pause + paper feed between each; ~30 s at the head, inside the
// bridge's 45 s post-job probe window
const MAX_HEIGHT_INTERNAL = 1200;
const MAX_HEIGHT_MESSAGE = 1200;  // friends' messages: a full photo, ~15 cm
const MAX_NOTE_HEIGHT = 120;      // the visitor's contact line, printed under their nickname
const MAX_QUEUE = 50;               // the printer PC can be off for hours — hold a real backlog
const QUEUE_FILE = process.env.QUEUE_FILE || ''; // set to persist the queue across restarts
const MESSAGES_FILE = process.env.MESSAGES_FILE || path.join(path.dirname(PEOPLE_FILE), 'messages.json');
const MAX_HISTORY = 300;          // messages kept (with their bitmaps) for the history view
const JOB_TIMEOUT_MS = 180_000; // max-length job + slow-burn pauses can near 2 min
const RATE_LIMIT = { windowMs: 60_000, max: 3 };    // per IP: 3 prints/minute
const MSG_RATE_LIMIT = { windowMs: 60_000, max: 10 }; // per person

const app = express();
app.set('trust proxy', true); // behind nginx/caddy
app.use(express.json({ limit: '2mb' }));

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Max-Age', '7200'); // don't re-ask before every poll
    res.vary('Origin');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Serve the editor and the messenger if web/ is present next to server/ —
// handy for tunnels and for running everything off one process. Same-origin,
// so the browser needs no CORS for this case.
const webDir = path.join(HERE, '..', 'web');
if (fs.existsSync(webDir)) {
  app.get('/', (req, res, next) =>
    MESSENGER_HOSTS.includes(req.hostname) ? res.sendFile(path.join(webDir, 'messages.html')) : next());
  app.get(['/messages', '/messages.html'], (req, res) =>
    MESSENGER_URL ? res.redirect(302, MESSENGER_URL) : res.sendFile(path.join(webDir, 'messages.html')));
  app.use(express.static(webDir));
}

// Compare secrets in constant time, whatever their lengths.
const digest = s => crypto.createHash('sha256').update(String(s)).digest();
const secretEq = (a, b) => !!a && !!b && crypto.timingSafeEqual(digest(a), digest(b));

// ---- people & printers ----
// people.json: { "publicPrinter": "evan", "people": [
//   { "id": "evan", "name": "Evan", "loginKey": "...", "deviceToken": "...", "tz": "America/Toronto" } ] }
// loginKey logs a person into the messenger; deviceToken is their printer's
// bridge token (leave it out for someone without a printer). Edited by
// people.js and picked up here without a restart.
let people = [];
let publicPrinterId = null;
const printers = new Map(); // id -> { id, name, device, status, queue, active }

function newPrinter(id, name) {
  return { id, name, device: null, status: { printer: false }, queue: [], active: null };
}

function loadPeople() {
  let cfg = { people: [] };
  if (fs.existsSync(PEOPLE_FILE)) {
    try { cfg = JSON.parse(fs.readFileSync(PEOPLE_FILE, 'utf8')); }
    catch (e) { console.error(`people file unreadable, keeping the old one: ${e.message}`); return; }
  }
  const list = (cfg.people || []).filter(p => p && /^[a-z0-9_-]{1,32}$/.test(p.id));
  // the original single-printer setup: DEVICE_TOKEN alone is the public printer
  if (DEVICE_TOKEN && !list.some(p => p.deviceToken === DEVICE_TOKEN))
    list.unshift({ id: 'default', name: 'Printer', deviceToken: DEVICE_TOKEN });
  people = list;
  publicPrinterId = process.env.PUBLIC_PRINTER || cfg.publicPrinter ||
    (list.find(p => p.deviceToken) || {}).id || null;
  for (const p of list) {
    if (!p.deviceToken) continue;
    if (!printers.has(p.id)) {
      // Same token under a new name — e.g. the single-printer "default" when
      // its owner is added with --token: hand over the live printer, its
      // connected bridge and its queue, instead of starting an empty one that
      // jobs would sit in until the bridge happened to reconnect.
      const prev = [...printers.values()].find(pr => pr.token && secretEq(pr.token, p.deviceToken) &&
        !list.some(q => q.id === pr.id));
      if (prev) {
        printers.delete(prev.id);
        console.log(`printer "${prev.id}" is now "${p.id}"`);
        prev.id = p.id;
        printers.set(p.id, prev);
      } else printers.set(p.id, newPrinter(p.id, p.name));
    }
    const pr = printers.get(p.id);
    pr.name = p.name;
    pr.token = p.deviceToken;
  }
  // A printer whose person was removed keeps its queue but loses its bridge.
  for (const [id, pr] of printers) {
    if (!list.some(p => p.id === id && p.deviceToken) && pr.device) pr.device.close(4001, 'removed');
  }
  console.log(`people: ${list.map(p => p.id + (p.deviceToken ? '*' : '')).join(', ') || '(none)'}` +
    `; public printer: ${publicPrinterId || '(none)'}`);
}
loadPeople();
fs.watchFile(PEOPLE_FILE, { interval: 2000 }, () => loadPeople());

function bearer(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  return m ? m[1].trim() : '';
}
function isInternal(req) {
  return !!INTERNAL_TOKEN && secretEq(bearer(req), INTERNAL_TOKEN);
}
function personFor(req) {
  const key = bearer(req);
  return key ? people.find(p => p.loginKey && secretEq(key, p.loginKey)) || null : null;
}
const personById = id => people.find(p => p.id === id) || null;

// ---- rate limiting (in-memory, fine for a hobby relay) ----
const hits = new Map(); // key -> [timestamps]
function rateLimited(key, limit = RATE_LIMIT) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter(t => now - t < limit.windowMs);
  if (arr.length >= limit.max) { hits.set(key, arr); return true; }
  arr.push(now);
  hits.set(key, arr);
  return false;
}
setInterval(() => { // prune
  const now = Date.now();
  for (const [k, arr] of hits) {
    const keep = arr.filter(t => now - t < 60_000);
    if (keep.length) hits.set(k, keep); else hits.delete(k);
  }
}, 60_000).unref();

// ---- visitor tag: who sent this print ----
// Every public print gets a header naming its sender with a stable nickname
// (BRAVE-OTTER), so repeat printers are recognisable without putting an IP
// on paper. The nickname is a keyed hash of the address — the same visitor
// always gets the same name, and a name can't be turned back into an IP.
// IPv6 is keyed on its /64, which stays put while the rest rotates.
const NICK_KEY = process.env.NICK_KEY || DEVICE_TOKEN || 'nick';
const ADJ = ['AMBER', 'BRAVE', 'CALM', 'DAPPER', 'EAGER', 'FUZZY', 'GENTLE', 'HAPPY', 'ICY',
  'JOLLY', 'KEEN', 'LUCKY', 'MELLOW', 'NIMBLE', 'ODD', 'PLUCKY', 'QUIET', 'RUSTY', 'SLY',
  'TIDY', 'UPBEAT', 'VIVID', 'WITTY', 'ZESTY', 'BOLD', 'COSY', 'DIZZY', 'FANCY', 'GRUMPY',
  'HUMBLE', 'JUMPY', 'LOFTY', 'MIGHTY', 'NOBLE', 'PERKY', 'ROWDY', 'SUNNY', 'TINY', 'WILD', 'SPICY'];
const ANIMAL = ['OTTER', 'BADGER', 'FALCON', 'GECKO', 'HERON', 'IBIS', 'JACKAL', 'KOALA', 'LEMUR',
  'MOOSE', 'NEWT', 'OWL', 'PANDA', 'QUAIL', 'RAVEN', 'SLOTH', 'TAPIR', 'VOLE', 'WALRUS', 'YAK',
  'BEAVER', 'CRANE', 'DINGO', 'EGRET', 'FERRET', 'GOOSE', 'HYENA', 'IGUANA', 'LYNX', 'MOLE',
  'NARWHAL', 'OCELOT', 'PUFFIN', 'RACCOON', 'SQUID', 'TOUCAN', 'WOMBAT', 'BISON', 'COYOTE', 'MINK'];

function visitorKey(ip) {
  const a = String(ip || '').replace(/^::ffff:/, '');
  return a.includes(':') ? a.split(':').slice(0, 4).join(':') + '::/64' : a;
}
function nickname(ip) {
  const h = crypto.createHmac('sha256', NICK_KEY).update(visitorKey(ip)).digest();
  return `${ADJ[h.readUInt16BE(0) % ADJ.length]}-${ANIMAL[h.readUInt16BE(2) % ANIMAL.length]}`;
}

// 5x7 bitmap font, drawn at 2x. Only what nicknames, names and dates need.
const FONT = {
  A: '01110100011000111111100011000110001', B: '11110100011000111110100011000111110',
  C: '01110100011000010000100001000101110', D: '11110100011000110001100011000111110',
  E: '11111100001000011110100001000011111', F: '11111100001000011110100001000010000',
  G: '01110100011000010111100011000101111', H: '10001100011000111111100011000110001',
  I: '01110001000010000100001000010001110', J: '00111000100001000010000101001001100',
  K: '10001100101010011000101001001010001', L: '10000100001000010000100001000011111',
  M: '10001110111010110101100011000110001', N: '10001100011100110101100111000110001',
  O: '01110100011000110001100011000101110', P: '11110100011000111110100001000010000',
  Q: '01110100011000110001101011001001101', R: '11110100011000111110101001001010001',
  S: '01111100001000001110000010000111110', T: '11111001000010000100001000010000100',
  U: '10001100011000110001100011000101110', V: '10001100011000110001100010101000100',
  W: '10001100011000110101101011010101010', X: '10001100010101000100010101000110001',
  Y: '10001100010101000100001000010000100', Z: '11111000010001000100010001000011111',
  0: '01110100011001110101110011000101110', 1: '00100011000010000100001000010001110',
  2: '01110100010000100010001000100011111', 3: '11111000100010000010000011000101110',
  4: '00010001100101010010111110001000010', 5: '11111100001111000001000011000101110',
  6: '00110010001000011110100011000101110', 7: '11111000010001000100010000100001000',
  8: '01110100011000101110100011000101110', 9: '01110100011000101111000010001001100',
  '-': '00000000000000011111000000000000000', ' ': '00000000000000000000000000000000000',
  ':': '00000011000110000000011000110000000', '.': '00000000000000000000000000110001100',
  "'": '00100001000100000000000000000000000', '!': '00100001000010000100001000000000100',
};
const SCALE = 2, CHAR_W = 5 * SCALE + SCALE, LINE_H = 7 * SCALE;
// What fits on one line: (384 + 2) / 12 = 32 characters.
const fontSafe = s => [...String(s).toUpperCase()].filter(c => FONT[c]).join('').slice(0, 32);

// One centred line of text as 1-bit rows (1 = burn), `pad` blank rows above and below.
function textRows(text, pad = 4) {
  const rows = LINE_H + pad * 2;
  const buf = Buffer.alloc(WIDTH_BYTES * rows);
  const chars = [...text.toUpperCase()].filter(c => FONT[c]);
  let x = Math.max(0, Math.floor((WIDTH_DOTS - chars.length * CHAR_W + SCALE) / 2));
  for (const c of chars) {
    const g = FONT[c];
    for (let gy = 0; gy < 7; gy++) for (let gx = 0; gx < 5; gx++) {
      if (g[gy * 5 + gx] !== '1') continue;
      for (let sy = 0; sy < SCALE; sy++) for (let sx = 0; sx < SCALE; sx++) {
        const px = x + gx * SCALE + sx, py = pad + gy * SCALE + sy;
        if (px < WIDTH_DOTS) buf[py * WIDTH_BYTES + (px >> 3)] |= 0x80 >> (px & 7);
      }
    }
    x += CHAR_W;
  }
  return buf;
}
const setDot = (buf, x, y) => { buf[y * WIDTH_BYTES + (x >> 3)] |= 0x80 >> (x & 7); };

// A "[" down the far left of the whole receipt: the sender's message sits
// inside it, the dashed line and the sender's name close it off at the bottom.
const BRACKET = { stroke: 4, tick: 26 };
const BRACKET_INSET = BRACKET.stroke + 6; // keep the dashes off the bracket
// Dashed line separating the message from its sender; the shaded sender
// block starts right under it.
const DASH = { on: 10, off: 6, thick: 3, start: BRACKET_INSET + 6 };
function dashRows(padTop = 8, padBottom = padTop) {
  const rows = padTop + DASH.thick + padBottom;
  const buf = Buffer.alloc(WIDTH_BYTES * rows);
  for (let y = padTop; y < padTop + DASH.thick; y++)
    for (let x = DASH.start; x < WIDTH_DOTS - 4; x++)
      if ((x - DASH.start) % (DASH.on + DASH.off) < DASH.on) setDot(buf, x, y);
  return buf;
}

function bracket(bits) {
  const rows = bits.length / WIDTH_BYTES;
  for (let y = 0; y < rows; y++)
    for (let x = 0; x < BRACKET.stroke; x++) setDot(bits, x, y);
  for (const y0 of [0, rows - BRACKET.stroke])
    for (let y = y0; y < y0 + BRACKET.stroke; y++)
      for (let x = 0; x < BRACKET.tick; x++) setDot(bits, x, y);
  return bits;
}
const blankRows = n => Buffer.alloc(WIDTH_BYTES * n);
const getDot = (buf, x, y) => buf[y * WIDTH_BYTES + (x >> 3)] & (0x80 >> (x & 7));

// An even dot grid behind the sender block (1 dot in 4) so it reads as its
// own grey band — sparser than this washes out on thermal paper. Dots stay 1px clear of any text, so the name
// and contact line keep a thin white outline and print as sharp as before.
function shade(buf, fromX = BRACKET.stroke + 2) {
  const rows = buf.length / WIDTH_BYTES;
  const ink = Buffer.from(buf);
  const nearInk = (x, y) => {
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx >= 0 && xx < WIDTH_DOTS && yy >= 0 && yy < rows && getDot(ink, xx, yy)) return true;
    }
    return false;
  };
  for (let y = 0; y < rows; y += 2)
    for (let x = fromX; x < WIDTH_DOTS; x += 2)
      if (!nearInk(x, y)) setDot(buf, x, y);
  return buf;
}

// "DEC 18  3:41 PM" in the recipient's time zone (person.tz), else the server's.
function stamp(tz) {
  const opts = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true };
  let s;
  try { s = new Date().toLocaleString('en-US', { ...opts, timeZone: tz || undefined }); }
  catch { s = new Date().toLocaleString('en-US', opts); }
  return s.replace(',', ' ').replace(/\s+/g, ' ').toUpperCase();
}

// ---- job bookkeeping ----
let nextId = 1;
const jobStates = new Map();  // id -> 'queued'|'printing'|'done'|'cancelled'|'error: msg'
let messages = [];            // history: {id, from, to, at, height, bits(base64), state}
const messageById = new Map();

function setState(id, state) {
  jobStates.set(id, state);
  const m = messageById.get(id);
  if (m && m.state !== state) { m.state = state; saveMessagesSoon(); }
  if (jobStates.size > 400) { // prune old job records (messages keep their own state)
    for (const k of jobStates.keys()) { if (jobStates.size <= 200) break; jobStates.delete(k); }
  }
}

// ---- persistence ----
// The PCs that own the printers sleep for hours at a time; jobs wait here
// meanwhile, so they must also survive relay restarts. The active job is
// snapshotted too — after a crash mid-print a duplicate beats a lost print.
function saveQueue() {
  if (!QUEUE_FILE) return;
  const out = {};
  for (const [id, p] of printers) {
    const jobs = p.active ? [p.active, ...p.queue] : p.queue;
    if (jobs.length) out[id] = jobs.map(j => ({ id: j.id, height: j.height, bits: j.bits.toString('base64') }));
  }
  try {
    fs.writeFileSync(QUEUE_FILE + '.tmp', JSON.stringify({ nextId, printers: out }));
    fs.renameSync(QUEUE_FILE + '.tmp', QUEUE_FILE);
  } catch (e) { console.error('queue save failed:', e.message); }
}
function loadQueue() {
  if (!QUEUE_FILE || !fs.existsSync(QUEUE_FILE)) return;
  try {
    const saved = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'));
    nextId = Math.max(nextId, saved.nextId || 1);
    // the single-printer format was {nextId, jobs}: those belong to the public printer
    const byPrinter = saved.printers || (saved.jobs ? { [publicPrinterId]: saved.jobs } : {});
    for (const [pid, jobs] of Object.entries(byPrinter)) {
      if (!printers.has(pid)) printers.set(pid, newPrinter(pid, pid)); // held until its person returns
      const p = printers.get(pid);
      p.queue = jobs.map(j => ({ id: j.id, height: j.height, bits: Buffer.from(j.bits, 'base64') }));
      for (const j of p.queue) jobStates.set(j.id, 'queued');
      if (p.queue.length) console.log(`restored ${p.queue.length} queued job(s) for ${pid}`);
    }
  } catch (e) { console.error('queue load failed:', e.message); }
}

let saveTimer = null;
function saveMessagesSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.writeFileSync(MESSAGES_FILE + '.tmp', JSON.stringify({ messages }));
      fs.renameSync(MESSAGES_FILE + '.tmp', MESSAGES_FILE);
    } catch (e) { console.error('messages save failed:', e.message); }
  }, 500);
}
function loadMessages() {
  if (!fs.existsSync(MESSAGES_FILE)) return;
  try {
    messages = JSON.parse(fs.readFileSync(MESSAGES_FILE, 'utf8')).messages || [];
    for (const m of messages) {
      messageById.set(m.id, m);
      nextId = Math.max(nextId, m.id + 1);
      // a message that was mid-flight when we stopped is either back in the
      // queue file (and reset to queued there) or lost with the old process
      if (m.state === 'queued' || m.state === 'printing') m.state = 'error: relay restarted';
    }
  } catch (e) { console.error('messages load failed:', e.message); }
}
loadMessages();
loadQueue(); // after messages: requeued jobs flip their message back to 'queued'
for (const p of printers.values()) for (const j of p.queue) setState(j.id, 'queued');

// ---- dispatch ----
// Jobs are streamed as stripe-sized binary chunks (the ESP32's websocket
// library chokes on large single frames). Each chunk reuses the same header
// (widthBytes, rows-in-chunk, jobId); a {"type":"jobEnd"} text frame follows,
// which the bridge acks with done/error/requeue after feeding the paper.
const CHUNK_ROWS = 64;

function pump(p) {
  // hold jobs until the printer is actually reachable — dispatching while the
  // BT link is down just makes the bridge fail the job ("printer offline")
  if (p.active || !p.device || p.device.readyState !== 1 || !p.status.printer ||
      p.queue.length === 0) return;
  const job = p.active = p.queue.shift();
  setState(job.id, 'printing');
  for (let y = 0; y < job.height; y += CHUNK_ROWS) {
    const rows = Math.min(CHUNK_ROWS, job.height - y);
    const chunk = Buffer.alloc(8 + rows * WIDTH_BYTES);
    chunk.writeUInt16LE(WIDTH_BYTES, 0);
    chunk.writeUInt16LE(rows, 2);
    chunk.writeUInt32LE(job.id, 4);
    job.bits.copy(chunk, 8, y * WIDTH_BYTES, (y + rows) * WIDTH_BYTES);
    p.device.send(chunk, { binary: true });
  }
  p.device.send(JSON.stringify({ type: 'jobEnd', id: job.id }));
  job.timer = setTimeout(() => {
    if (p.active !== job) return;
    setState(job.id, 'error: timeout');
    p.active = null;
    saveQueue();
    pump(p);
  }, JOB_TIMEOUT_MS);
}

function finishActive(p, ok, message) {
  if (!p.active) return;
  clearTimeout(p.active.timer);
  setState(p.active.id, ok ? 'done' : `error: ${message || 'print failed'}`);
  p.active = null;
  saveQueue();
  pump(p);
}

function enqueue(p, bits, height) {
  if (p.queue.length >= MAX_QUEUE) return null;
  const id = nextId++;
  p.queue.push({ id, bits, height });
  setState(id, 'queued');
  saveQueue();
  return id;
}

function printerInfo(p) {
  if (!p) return { bridgeOnline: false, printerOnline: false, queueLength: 0 };
  return {
    bridgeOnline: !!p.device && p.device.readyState === 1,
    printerOnline: !!p.device && !!p.status.printer,
    queueLength: p.queue.length + (p.active ? 1 : 0),
  };
}

function validBits(width, height, data, maxHeight) {
  if (width !== WIDTH_DOTS) return { error: `width must be ${WIDTH_DOTS}` };
  if (!Number.isInteger(height) || height < 1 || height > maxHeight)
    return { error: `height must be 1..${maxHeight}` };
  let bits;
  try { bits = Buffer.from(String(data), 'base64'); } catch { bits = null; }
  if (!bits || bits.length !== WIDTH_BYTES * height) return { error: 'data length mismatch' };
  return { bits };
}

// ---- public HTTP API (the evankoza.com editor) ----
app.get('/api/status', (req, res) => {
  res.json(printerInfo(printers.get(publicPrinterId)));
});

app.get('/api/job/:id', (req, res) => {
  const state = jobStates.get(Number(req.params.id));
  if (!state) return res.status(404).json({ error: 'unknown job' });
  res.json({ state });
});

// internal only: drop a job that hasn't reached the printer yet
app.delete('/api/job/:id', (req, res) => {
  if (!isInternal(req)) return res.status(403).json({ error: 'forbidden' });
  const id = Number(req.params.id);
  for (const p of printers.values()) {
    const i = p.queue.findIndex(j => j.id === id);
    if (i < 0) continue;
    p.queue.splice(i, 1);
    setState(id, 'cancelled');
    console.log(`[job ${id}] cancelled`);
    saveQueue();
    return res.json({ id, cancelled: true });
  }
  res.status(409).json({ error: 'not queued', state: jobStates.get(id) || null });
});

app.post('/api/print', (req, res) => {
  const ip = req.ip;
  const internal = isInternal(req);
  const nick = internal ? null : nickname(ip);
  const reject = (code, error) => {
    console.log(`[rejected] ${nick || 'internal'} (${ip}): ${error}`);
    return res.status(code).json({ error });
  };
  const p = printers.get(publicPrinterId);
  if (!p) return reject(503, 'No printer is set up on this relay');
  if (!internal && rateLimited(ip)) return reject(429, 'Rate limit: 3 prints per minute. Chill :)');

  const { width, height, data, note } = req.body || {};
  const v = validBits(width, height, data, internal ? MAX_HEIGHT_INTERNAL : MAX_HEIGHT);
  if (v.error) return reject(400, v.error);
  let bits = v.bits;

  // optional contact line from the page, already rendered: {height, data}
  let noteBits = null;
  if (note) {
    const n = validBits(WIDTH_DOTS, note.height, note.data, MAX_NOTE_HEIGHT);
    if (n.error) return reject(400, `note: ${n.error}`);
    noteBits = n.bits;
  }

  // public prints: the design, a dashed line, then who sent it (nickname and
  // their contact line), all wrapped in a "[" down the left edge — one job,
  // so it tears off as one receipt
  if (nick) {
    const sender = shade(Buffer.concat([
      textRows(`FROM ${nick}`, 8), ...(noteBits ? [noteBits] : []), blankRows(8),
    ]));
    bits = bracket(Buffer.concat([blankRows(10), bits, dashRows(8, 0), sender]));
  }
  const rows = bits.length / WIDTH_BYTES;

  // bridge/printer offline is fine — jobs wait in the queue and print on return
  const id = enqueue(p, bits, rows);
  if (!id) return res.status(503).json({ error: 'Queue full, try again shortly' });
  console.log(`[job ${id}] queued from ${nick || 'internal'} (${ip}), ${rows} rows${noteBits ? ', with contact line' : ''}`);
  pump(p);
  res.json({ id, queued: true });
});

// ---- messenger API (web/messages.html) ----
// Every call carries `Authorization: Bearer <loginKey>`.
function requirePerson(req, res, next) {
  const me = personFor(req);
  if (!me) return res.status(401).json({ error: 'Not logged in — open your personal link again' });
  req.me = me;
  next();
}

const publicMsg = m => ({ id: m.id, from: m.from, to: m.to, at: m.at, height: m.height, state: m.state });

app.get('/api/me', requirePerson, (req, res) => {
  // newest message each person sent me, so the page can badge unread ones
  const lastIncoming = {};
  for (const m of messages) if (m.to === req.me.id && m.from !== req.me.id && m.by !== req.me.id) lastIncoming[m.from] = m.id;
  res.json({
    me: { id: req.me.id, name: req.me.name, hasPrinter: !!req.me.deviceToken },
    contacts: people.filter(p => p.deviceToken).map(p => ({
      id: p.id, name: p.name, self: p.id === req.me.id, lastIncoming: lastIncoming[p.id] || 0,
      ...printerInfo(printers.get(p.id)),
    })),
  });
});

// The conversation with one person (both directions), oldest first, no bitmaps.
app.get('/api/messages', requirePerson, (req, res) => {
  const other = String(req.query.with || '');
  const me = req.me.id;
  const list = messages.filter(m => other === me
    ? m.from === me && m.to === me
    : (m.from === me && m.to === other) || (m.from === other && m.to === me));
  res.json({ messages: list.slice(-60).map(publicMsg) });
});

// One message's printed bitmap — only for the two people it is between.
app.get('/api/messages/:id/bits', requirePerson, (req, res) => {
  const m = messageById.get(Number(req.params.id));
  if (!m || (m.from !== req.me.id && m.to !== req.me.id)) return res.status(404).json({ error: 'not found' });
  res.setHeader('Cache-Control', 'private, max-age=86400'); // a message's bitmap never changes
  res.json({ width: WIDTH_DOTS, height: m.height, data: m.bits });
});

// Queue a finished receipt and keep it in the history.
function queueMessage(p, who, bits) {
  const height = bits.length / WIDTH_BYTES;
  const id = enqueue(p, bits, height);
  if (!id) return null;
  const m = { id, ...who, at: Date.now(), height, bits: bits.toString('base64'), state: 'queued' };
  messages.push(m);
  messageById.set(id, m);
  while (messages.length > MAX_HISTORY) messageById.delete(messages.shift().id);
  saveMessagesSoon();
  pump(p);
  return m;
}

app.post('/api/send', requirePerson, (req, res) => {
  const me = req.me;
  const reject = (code, error) => {
    console.log(`[rejected] message from ${me.id}: ${error}`);
    return res.status(code).json({ error });
  };
  if (rateLimited(`person:${me.id}`, MSG_RATE_LIMIT))
    return reject(429, `Slow down: ${MSG_RATE_LIMIT.max} messages a minute`);
  const to = personById(String((req.body || {}).to || ''));
  const p = to && to.deviceToken ? printers.get(to.id) : null;
  if (!p) return reject(404, 'No such printer');

  const { width, height, data } = req.body;
  const v = validBits(width, height, data, MAX_HEIGHT_MESSAGE);
  if (v.error) return reject(400, v.error);

  // The sender block is drawn here, not by the page, so a receipt always
  // says truthfully who sent it.
  const sender = shade(Buffer.concat([
    textRows(`FROM ${fontSafe(me.name) || fontSafe(me.id)}`, 8),
    textRows(stamp(to.tz), 0), blankRows(8),
  ]));
  const bits = bracket(Buffer.concat([blankRows(10), v.bits, dashRows(8, 0), sender]));
  const rows = bits.length / WIDTH_BYTES;

  const m = queueMessage(p, { from: me.id, to: to.id }, bits);
  if (!m) return reject(503, `${to.name}'s printer has a full queue — try again later`);
  console.log(`[job ${m.id}] message ${me.id} -> ${to.id}, ${rows} rows`);
  res.json({ message: publicMsg(m) });
});

// Print a past message again, exactly as it was (same sender, same date), on
// the printer it went to. `by` is who asked: your own reprint isn't new mail.
app.post('/api/messages/:id/reprint', requirePerson, (req, res) => {
  const old = messageById.get(Number(req.params.id));
  if (!old || (old.from !== req.me.id && old.to !== req.me.id)) return res.status(404).json({ error: 'not found' });
  if (rateLimited(`person:${req.me.id}`, MSG_RATE_LIMIT))
    return res.status(429).json({ error: `Slow down: ${MSG_RATE_LIMIT.max} messages a minute` });
  const p = personById(old.to)?.deviceToken ? printers.get(old.to) : null;
  if (!p) return res.status(404).json({ error: 'No such printer' });
  const m = queueMessage(p, { from: old.from, to: old.to, by: req.me.id }, Buffer.from(old.bits, 'base64'));
  if (!m) return res.status(503).json({ error: 'That printer has a full queue — try again later' });
  console.log(`[job ${m.id}] reprint of ${old.id} by ${req.me.id}, ${m.height} rows`);
  res.json({ message: publicMsg(m) });
});

// The in-flight job's ack is lost with its socket: retry it once, then fail.
function dropActive(p, why) {
  if (!p.active) return;
  clearTimeout(p.active.timer);
  const job = p.active;
  p.active = null;
  if ((job.attempts || 0) < 1) {
    job.attempts = (job.attempts || 0) + 1;
    setState(job.id, 'queued');
    p.queue.unshift(job);
    console.log(`[job ${job.id}] ${why} mid-job, requeued`);
  } else {
    setState(job.id, 'error: bridge disconnected');
  }
  saveQueue();
}

// ---- WebSocket endpoint for the bridges ----
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/device' });

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://x');
  const token = url.searchParams.get('token') || '';
  const owner = people.find(p => p.deviceToken && secretEq(token, p.deviceToken));
  if (!owner) { ws.close(4001, 'bad token'); return; }
  const p = printers.get(owner.id);

  console.log(`[${p.id}] bridge connected`);
  if (p.device) {
    // the old link's in-flight job will never be acked now
    const old = p.device;
    p.device = null;
    dropActive(p, 'bridge reconnected');
    old.close(4000, 'replaced by a newer connection');
  }
  p.device = ws;
  p.status = { printer: false };

  ws.on('message', (msg, isBinary) => {
    if (isBinary || p.device !== ws) return;
    let m;
    try { m = JSON.parse(msg.toString()); } catch { return; }
    if (m.type === 'status') { p.status = { printer: !!m.printer }; pump(p); } // printer may have just come back
    else if (m.type === 'done' && p.active && m.id === p.active.id) finishActive(p, true);
    else if (m.type === 'error' && p.active && m.id === p.active.id) finishActive(p, false, m.message);
    else if (m.type === 'requeue' && p.active && m.id === p.active.id) {
      // the printer vanished under the bridge mid-job: hold the job for its
      // return instead of guessing it printed. Cap reprints in case a dying
      // battery makes it flap mid-job forever.
      clearTimeout(p.active.timer);
      const job = p.active;
      p.active = null;
      p.status.printer = false; // don't redispatch until a status says otherwise
      job.requeues = (job.requeues || 0) + 1;
      if (job.requeues > 5) {
        setState(job.id, 'error: printer kept dropping mid-print');
      } else {
        setState(job.id, 'queued');
        p.queue.unshift(job);
        console.log(`[job ${job.id}] printer offline at the bridge, requeued`);
      }
      saveQueue();
    }
  });

  ws.on('close', () => {
    if (p.device !== ws) return; // an older connection that was replaced
    p.device = null;
    p.status = { printer: false };
    dropActive(p, 'bridge dropped');
    console.log(`[${p.id}] bridge disconnected`);
  });

  pump(p);
});

server.listen(PORT, () => console.log(`Print relay listening on :${PORT}`));

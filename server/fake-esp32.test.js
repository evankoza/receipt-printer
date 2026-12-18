// Simulates a print bridge: connects to the relay, reports the printer online,
// consumes chunked jobs and acks on jobEnd. Each job it "prints" is saved as
// job-<id>.pbm in the current folder, so you can look at exactly what would
// have come out of the printer.
//
//   node fake-esp32.test.js [bridge code]
//   (default: ws://localhost:8377/device?token=test, for DEVICE_TOKEN=test node server.js)
import WebSocket from 'ws';
import fs from 'fs';

const url = process.argv[2] || 'ws://localhost:8377/device?token=test';
const ws = new WebSocket(url);
const jobs = new Map(); // jobId -> [chunk bitmaps]
ws.on('open', () => {
  console.log('fake-bridge: connected');
  ws.send(JSON.stringify({ type: 'status', printer: true }));
});
ws.on('message', (msg, isBinary) => {
  if (isBinary) {
    const widthBytes = msg.readUInt16LE(0);
    const r = msg.readUInt16LE(2);
    const id = msg.readUInt32LE(4);
    const ok = widthBytes === 48 && msg.length - 8 === widthBytes * r;
    if (!ok) console.log(`fake-bridge: job ${id} BAD chunk (${widthBytes}x${r}, ${msg.length}b)`);
    if (!jobs.has(id)) jobs.set(id, []);
    jobs.get(id).push(msg.subarray(8));
    return;
  }
  const m = JSON.parse(msg.toString());
  if (m.type === 'jobEnd') {
    const bits = Buffer.concat(jobs.get(m.id) || []);
    const rows = bits.length / 48;
    fs.writeFileSync(`job-${m.id}.pbm`, Buffer.concat([Buffer.from(`P4\n384 ${rows}\n`), bits]));
    jobs.delete(m.id);
    console.log(`fake-bridge: job ${m.id} complete, ${rows} rows -> job-${m.id}.pbm`);
    setTimeout(() => ws.send(JSON.stringify({ type: 'done', id: m.id })), 300);
  }
});
ws.on('close', (c, r) => console.log('fake-bridge: closed', c, r.toString()));

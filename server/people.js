#!/usr/bin/env node
// Manage who can use the messenger and whose printers the relay serves.
//
//   node people.js add <id> "<Name>" [--no-printer] [--tz America/Toronto] [--token <existing>]
//   node people.js list
//   node people.js link <id>          # print their messenger login link again
//   node people.js bridge <id>        # print their bridge setup code again
//   node people.js new-key <id>       # replace their login key (old link stops working)
//   node people.js new-token <id>     # replace their bridge token (old bridge is cut off)
//   node people.js public <id>        # whose printer the public evankoza.com page prints on
//   node people.js remove <id>
//
// Writes people.json next to this file (or $PEOPLE_FILE). A running relay
// picks changes up within a couple of seconds — no restart needed.
//
// Links and codes are built from $PUBLIC_URL (e.g. https://msg.example.com),
// the address the relay is reachable at from the internet.

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FILE = process.env.PEOPLE_FILE || path.join(HERE, 'people.json');
const PUBLIC_URL = (process.env.PUBLIC_URL || 'https://YOUR-RELAY-DOMAIN').replace(/\/+$/, '');

const secret = () => crypto.randomBytes(24).toString('hex');
const load = () => fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : { people: [] };
function save(cfg) {
  fs.writeFileSync(FILE + '.tmp', JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(FILE + '.tmp', FILE);
}
function die(msg) { console.error(msg); process.exit(1); }
function find(cfg, id) { return cfg.people.find(p => p.id === id) || die(`no person "${id}" (try: node people.js list)`); }

// The bridge's setup code is simply its full WebSocket address, token included.
const bridgeCode = p => `${PUBLIC_URL.replace(/^http/, 'ws')}/device?token=${p.deviceToken}`;
// The key rides in the #fragment, so it never reaches server or proxy logs.
const loginLink = p => `${PUBLIC_URL}/messages#key=${p.loginKey}`;

function show(p) {
  console.log(`\n${p.name} (${p.id})`);
  console.log(`  messenger link (open it once on each phone/computer; it logs them in):`);
  console.log(`    ${loginLink(p)}`);
  if (p.deviceToken) {
    console.log(`  bridge setup code (paste into the bridge's setup when it asks):`);
    console.log(`    ${bridgeCode(p)}`);
  }
  console.log('');
}

const [cmd, id, ...rest] = process.argv.slice(2);
const flag = name => { const i = rest.indexOf(name); return i < 0 ? null : (rest[i + 1] ?? true); };
const cfg = load();

switch (cmd) {
  case 'add': {
    const name = rest.find((a, i) => !a.startsWith('--') && !(i > 0 && ['--tz', '--token'].includes(rest[i - 1])));
    if (!id || !/^[a-z0-9_-]{1,32}$/.test(id)) die('usage: node people.js add <id: lowercase letters/digits> "<Name>"');
    if (cfg.people.some(p => p.id === id)) die(`"${id}" already exists`);
    const p = { id, name: name || id, loginKey: secret() };
    // --token keeps a bridge that's already running on its current token
    if (!flag('--no-printer')) p.deviceToken = typeof flag('--token') === 'string' ? flag('--token') : secret();
    if (flag('--tz')) p.tz = flag('--tz');
    cfg.people.push(p);
    if (!cfg.publicPrinter && p.deviceToken) cfg.publicPrinter = id;
    save(cfg);
    console.log(`added ${p.name}.`);
    show(p);
    break;
  }
  case 'list':
    if (!cfg.people.length) console.log('nobody yet — node people.js add <id> "<Name>"');
    for (const p of cfg.people)
      console.log(`${p.id.padEnd(12)} ${p.name.padEnd(16)} ${p.deviceToken ? 'printer' : 'no printer'}` +
        `${cfg.publicPrinter === p.id ? '  (public page prints here)' : ''}${p.tz ? '  ' + p.tz : ''}`);
    break;
  case 'link': case 'bridge': show(find(cfg, id)); break;
  case 'new-key': find(cfg, id).loginKey = secret(); save(cfg); show(find(cfg, id)); break;
  case 'new-token': find(cfg, id).deviceToken = secret(); save(cfg); show(find(cfg, id)); break;
  case 'public':
    if (!find(cfg, id).deviceToken) die(`${id} has no printer`);
    cfg.publicPrinter = id; save(cfg); console.log(`public page now prints on ${id}'s printer`);
    break;
  case 'remove':
    find(cfg, id);
    cfg.people = cfg.people.filter(p => p.id !== id);
    if (cfg.publicPrinter === id) delete cfg.publicPrinter;
    save(cfg); console.log(`removed ${id}`);
    break;
  default:
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 18)
      .map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
}

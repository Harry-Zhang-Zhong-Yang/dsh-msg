#!/usr/bin/env node
// monitor.cjs — live monitor for ALL DSH desktop sessions via the device event stream
// GET /api/mobile/v1/events/stream (the short path /events/stream returns 404).
// Standalone: protocol v2 helpers are inlined, no dependency on dsh-msg.cjs.
// Prints a line whenever any session has activity. --interval <sec> refreshes the session list (default 60).
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('node:http');
const crypto = require('node:crypto');

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const RELAY = path.join(DSH_HOME, 'relay.json');
const DEV_FILE = path.join(DSH_HOME, 'dsh-msg-device.json');
const CRED_DB = path.join(DSH_HOME, 'relay-device-credentials.json');
const relay = JSON.parse(fs.readFileSync(RELAY, 'utf8'));
const PORT = relay.lanPort || 18787;
const BASE = `http://[::1]:${PORT}`;

// ---- protocol v2 helpers (inlined from dsh-msg.cjs so this file runs standalone) ----
const hkdf32 = (ikm, salt, info) =>
  Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from(info, 'utf8'), 32));
const sessionKeys = (deviceKeyB64) => {
  const k = Buffer.from(deviceKeyB64, 'base64url');
  return {
    up: hkdf32(k, Buffer.alloc(0), 'dsh-v2|up'),
    down: hkdf32(k, Buffer.alloc(0), 'dsh-v2|down'),
    sig: hkdf32(k, Buffer.alloc(0), 'dsh-v2|sig'),
  };
};
const seal = (key, plain, aad) => {
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  c.setAAD(Buffer.from(aad));
  return Buffer.concat([nonce, c.update(plain), c.final(), c.getAuthTag()]);
};
const open = (key, buf, aad) => {
  const nonce = buf.subarray(0, 12), body = buf.subarray(12, buf.length - 16), tag = buf.subarray(buf.length - 16);
  const d = crypto.createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  d.setAAD(Buffer.from(aad)); d.setAuthTag(tag);
  return Buffer.concat([d.update(body), d.final()]);
};
function ensureDevice() {
  let dev = null;
  try { dev = JSON.parse(fs.readFileSync(DEV_FILE, 'utf8')); } catch { /* first run */ }
  const ok = dev && dev.instanceId === relay.instanceId && dev.credential && dev.deviceKey && dev.keyId;
  if (ok) return dev;
  const now = Date.now();
  const expiresAt = now + 365 * 86400000;
  const credential = `${relay.instanceId}.${Math.floor(expiresAt / 1000)}.${crypto.randomBytes(32).toString('base64url')}`;
  dev = {
    instanceId: relay.instanceId,
    credential,
    deviceKey: crypto.randomBytes(32).toString('base64url'),
    keyId: crypto.randomBytes(8).toString('hex'),
  };
  let db = [];
  try { db = JSON.parse(fs.readFileSync(CRED_DB, 'utf8')); if (!Array.isArray(db)) db = []; } catch { db = []; }
  db = db.filter(r => !(r && r.deviceId === 'dsh-msg-cli'));
  db.push({
    instanceId: relay.instanceId,
    deviceId: 'dsh-msg-cli',
    hash: crypto.createHash('sha256').update(credential).digest('hex'),
    createdAt: now, lastInteractionAt: 0, expiresAt,
    format: 't1', name: 'dsh-msg CLI',
    deviceKey: dev.deviceKey, keyId: dev.keyId,
  });
  const tmp = CRED_DB + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, CRED_DB);
  fs.writeFileSync(DEV_FILE, JSON.stringify(dev, null, 2));
  return dev;
}
async function call(pathWithQuery, bodyObj) {
  const dev = ensureDevice();
  const keys = sessionKeys(dev.deviceKey);
  const at = pathWithQuery.indexOf('?');
  const p = at >= 0 ? pathWithQuery.slice(0, at) : pathWithQuery, query = at >= 0 ? pathWithQuery.slice(at) : '';
  const method = bodyObj ? 'POST' : 'GET';
  const ts = Date.now();
  const nonce = crypto.randomBytes(16).toString('hex');
  let bodyBytes = Buffer.alloc(0);
  if (bodyObj) {
    const c = seal(keys.up, Buffer.from(JSON.stringify(bodyObj), 'utf8'), `v2|up|${method}|${p}`);
    bodyBytes = Buffer.from(JSON.stringify({ v: 2, c: c.toString('base64') }), 'utf8');
  }
  const canonical = ['v2', method, p, query, String(ts), nonce,
    crypto.createHash('sha256').update(bodyBytes).digest('hex')].join('\n');
  const sig = crypto.createHmac('sha256', keys.sig).update(Buffer.from(canonical, 'utf8')).digest('base64url');
  const res = await fetch(`${BASE}${pathWithQuery}`, {
    method,
    headers: {
      ...(bodyBytes.length ? { 'Content-Type': 'application/json' } : {}),
      'X-Dsh-Device-Credential': dev.credential,
      'X-Dsh-Proto': '2', 'X-Dsh-Key-Id': dev.keyId,
      'X-Dsh-Ts': String(ts), 'X-Dsh-Nonce': nonce, 'X-Dsh-Sig': sig,
    },
    body: bodyBytes.length ? bodyBytes : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 300)}`);
  let wire;
  try { wire = JSON.parse(text); } catch { throw new Error(`响应不是 JSON: ${text.slice(0, 120)}`); }
  const env = wire.env || wire;
  if (Number(env.v) !== 2 || typeof env.c !== 'string') return wire;
  const plain = open(keys.down, Buffer.concat([Buffer.from(env.n, 'base64url'), Buffer.from(env.c, 'base64')]),
    `v2|down|${method}|${p}|${ts}|${nonce}`);
  return JSON.parse(plain.toString('utf8'));
}

// session-activity frames carry only sessionId + seq; titles come from a periodic session-list poll.
const titles = new Map();
const args = process.argv.slice(2);
const opt = f => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const listSec = Number(opt('--interval')) || 60;
async function refreshList() {
  try {
    const r = await call('/api/mobile/v1/sessions');
    for (const s of r.sessions || r.items || []) {
      const id = s.sessionId || s.id;
      if (id) titles.set(id, (s.title || s.displayName || '(untitled)').slice(0, 40));
    }
    console.log(`[list] ${new Date().toLocaleTimeString('zh-CN')} tracking ${titles.size} sessions`);
  } catch (e) { console.error('[list] refresh fail:', e.message); }
}

(async () => {
  const dev = ensureDevice();
  const keys = sessionKeys(dev.deviceKey);
  const p = '/api/mobile/v1/events/stream';
  const query = '';
  const ts = Date.now(), nonce = crypto.randomBytes(16).toString('hex');
  const canonical = ['v2', 'GET', p, query, String(ts), nonce,
    crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex')].join('\n');
  const sig = crypto.createHmac('sha256', keys.sig).update(Buffer.from(canonical, 'utf8')).digest('base64url');
  const aadOf = seq => `v2|down|sse|${p}|${ts}|${nonce}|${seq}`;
  let sseSeq = 0;
  const openFrame = wire => {
    sseSeq += 1;
    try {
      const raw = Buffer.concat([Buffer.from(wire.n, 'base64url'), Buffer.from(wire.c, 'base64')]);
      return JSON.parse(open(keys.down, raw, aadOf(sseSeq)).toString('utf8'));
    } catch { return null; }
  };
  await refreshList();
  setInterval(refreshList, listSec * 1000);
  const url = new URL(`${BASE}${p}`);
  await new Promise((resolve, reject) => {
    const rq = http.request({
      hostname: url.hostname.replace(/^\[|\]$/g, ''), port: url.port, path: url.pathname, method: 'GET',
      headers: {
        'X-Dsh-Device-Credential': dev.credential, 'X-Dsh-Proto': '2', 'X-Dsh-Key-Id': dev.keyId,
        'X-Dsh-Ts': String(ts), 'X-Dsh-Nonce': nonce, 'X-Dsh-Sig': sig, Accept: 'text/event-stream',
      },
    }, rs => {
      if (rs.statusCode !== 200) { reject(new Error(`/api/mobile/v1/events/stream ${rs.statusCode}`)); rs.resume(); return; }
      let buf = '';
      rs.on('data', d => {
        buf += d.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx); buf = buf.slice(idx + 2);
          for (const line of block.split('\n')) {
            if (!line.startsWith('data: ')) continue;
            let wire; try { wire = JSON.parse(line.slice(6)); } catch { continue; }
            const payload = Number(wire.v) === 2 ? openFrame(wire) : wire;
            if (!payload) continue;
            const ev = payload.payload || payload;
            const sid = ev.sessionId || ev.id || '?';
            const what = ev.event || ev.type || JSON.stringify(ev).slice(0, 80);
            console.log(`[activity] ${new Date().toLocaleTimeString('zh-CN')} ${sid} ${(titles.get(sid) || '')} ${what} seq=${ev.seq}`);
          }
        }
      });
      rs.on('end', () => { console.log('[stream] closed'); resolve(); });
      rs.on('error', () => resolve());
    });
    rq.on('error', reject);
    rq.end();
  });
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });

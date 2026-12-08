#!/usr/bin/env node
// probe-stream-routes.cjs — version-compatibility tool: probe candidate device-stream paths
// against the LAN relay and print each route's HTTP status. After a DSH upgrade changes a route,
// run this to find the valid one. Control: /api/mobile/v1/session/stream without sessionId → 400
// proves the v2 signature logic is working. Standalone: no dependency on dsh-msg.cjs.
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

// ---- protocol v2 helpers (inlined so this tool runs standalone) ----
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

const CANDIDATES = [
  '/events/stream',
  '/api/events/stream',
  '/api/mobile/v1/events/stream',
  '/api/mobile/v1/events',
  '/api/mobile/v1/sessions/stream',
  '/api/mobile/v1/sessions/events',
  '/api/mobile/v1/device/stream',
  '/api/mobile/v1/device/events',
  '/api/mobile/v1/stream',
  '/api/mobile/v1/activity/stream',
  '/api/mobile/v1/session/stream', // known-good single-session stream (control): no sessionId → 400
];

(async () => {
  const dev = ensureDevice();
  const keys = sessionKeys(dev.deviceKey);
  for (const pathWithQuery of CANDIDATES) {
    const at = pathWithQuery.indexOf('?');
    const p = at >= 0 ? pathWithQuery.slice(0, at) : pathWithQuery;
    const q = at >= 0 ? pathWithQuery.slice(at) : '';
    const ts = Date.now(), nonce = crypto.randomBytes(16).toString('hex');
    const canonical = ['v2', 'GET', p, q, String(ts), nonce,
      crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex')].join('\n');
    const sig = crypto.createHmac('sha256', keys.sig).update(Buffer.from(canonical, 'utf8')).digest('base64url');
    const status = await new Promise(resolve => {
      const rq = http.request({
        hostname: '::1', port: PORT, path: pathWithQuery, method: 'GET',
        headers: {
          'X-Dsh-Device-Credential': dev.credential, 'X-Dsh-Proto': '2', 'X-Dsh-Key-Id': dev.keyId,
          'X-Dsh-Ts': String(ts), 'X-Dsh-Nonce': nonce, 'X-Dsh-Sig': sig, Accept: 'text/event-stream',
        },
        timeout: 4000,
      }, rs => { resolve(rs.statusCode); rs.destroy(); });
      rq.on('timeout', () => { rq.destroy(); resolve('timeout'); });
      rq.on('error', e => resolve('err:' + e.code));
      rq.end();
    });
    console.log(`${status}\t${pathWithQuery}`);
  }
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });

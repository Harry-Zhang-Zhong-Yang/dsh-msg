'use strict';
// Shared protocol-v2 helpers for the dsh-msg bridge (dsh-msg.cjs, monitor.cjs, watcher.cjs).
// Single source of truth for key derivation, AES-256-GCM envelopes, self-issued device
// credentials and signed LAN requests. All paths are resolved at runtime from DSH_HOME;
// no credential, token or personal path is embedded. Node >= 18, zero dependencies.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('node:crypto');
const net = require('node:net');

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const RELAY = path.join(DSH_HOME, 'relay.json');
const DEV_FILE = path.join(DSH_HOME, 'dsh-msg-device.json');
const CRED_DB = path.join(DSH_HOME, 'relay-device-credentials.json');
let relay = {};
try { relay = JSON.parse(fs.readFileSync(RELAY, 'utf8')); } catch { /* tests may inject relay.json */ }
const PORT = Number(process.env.DSH_LAN_PORT) || relay.lanPort || 18787;
const LAN_HOST = process.env.DSH_LAN_HOST || '::1';
const BASE = LAN_HOST.includes(':') ? `http://[${LAN_HOST}]:${PORT}` : `http://${LAN_HOST}:${PORT}`;

// ---- endpoint auto-detection ----
// DSH has moved its LAN listener between `::1` and `127.0.0.1` across desktop releases
// (0.5.x bound ::1; later builds bound 127.0.0.1). Probe the candidates over TCP once and
// cache the winner, so the CLI keeps working across upgrades without manual flags.
const baseFor = h => (h.includes(':') ? `http://[${h}]:${PORT}` : `http://${h}:${PORT}`);
const probeHost = (host, ms = 400) => new Promise(resolve => {
  const s = net.connect({ host, port: PORT });
  const done = ok => { s.destroy(); resolve(ok); };
  s.setTimeout(ms);
  s.once('connect', () => done(true));
  s.once('timeout', () => done(false));
  s.once('error', () => done(false));
});
let baseCache = null;
const badBases = new Set();
// A TCP-accepting port is not proof it is DSH: another local service can squat the same port
// and answer 403 "Request not allowed". call() marks such a base bad and re-resolves.
function markBaseBad(base) { badBases.add(base); baseCache = null; }
// DSH_LAN_HOST always wins (tests and unusual bindings); otherwise first reachable candidate.
async function resolveBase() {
  if (baseCache && !badBases.has(baseCache)) return baseCache;
  baseCache = null;
  if (process.env.DSH_LAN_HOST) { baseCache = BASE; return baseCache; }
  const candidates = ['::1', '127.0.0.1', 'localhost'];
  for (const h of candidates) {
    const b = baseFor(h);
    if (badBases.has(b)) continue;
    if (await probeHost(h)) { baseCache = b; return baseCache; }
  }
  baseCache = BASE; // nothing listening: keep the default so errors name the expected endpoint
  return baseCache;
}

// ---- key derivation / envelope codec (byte-identical to the DSH plugin e2ee.js) ----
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
// SSE frame AAD uses the bare path (no query string) — incl. '?' in the AAD breaks decryption.
const sseAad = (p, ts, nonce, seq) => `v2|down|sse|${p}|${ts}|${nonce}|${seq}`;

// ---- credential file permissions: best-effort, never block the CLI ----
function restrictFile(file) {
  try {
    if (process.platform === 'win32') {
      const { execFileSync } = require('node:child_process');
      const user = process.env.USERDOMAIN && process.env.USERNAME
        ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : process.env.USERNAME;
      if (user) execFileSync('icacls', [file, '/inheritance:r', '/grant:r', `${user}:F`], { stdio: 'ignore' });
    } else {
      fs.chmodSync(file, 0o600);
    }
  } catch { /* best-effort hardening: ACL tools may be unavailable */ }
}

// ---- device credentials: self-issue / reuse ----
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
  restrictFile(CRED_DB);
  fs.writeFileSync(DEV_FILE, JSON.stringify(dev, null, 2));
  restrictFile(DEV_FILE);
  return dev;
}

// ---- signed v2 LAN request, with one automatic retry on e2ee-bad-signature ----
// The host refreshes its credential cache shortly after first registration; a first-run
// e2ee-bad-signature is transient. Re-sign with a fresh ts/nonce after a short delay.
async function call(pathWithQuery, bodyObj, opts = {}) {
  const attempts = opts.retryBadSig === false ? 1 : 2;
  let base = await resolveBase();
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const dev = ensureDevice();
    const keys = sessionKeys(dev.deviceKey);
    const at = pathWithQuery.indexOf('?');
    const p = at >= 0 ? pathWithQuery.slice(0, at) : pathWithQuery;
    const query = at >= 0 ? pathWithQuery.slice(at) : '';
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
    const res = await fetch(`${base}${pathWithQuery}`, {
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
    if (!res.ok) {
      // Another local service squatting the port answers 403 "Request not allowed".
      const foreign = /Request not allowed/i.test(text);
      if (foreign && !process.env.DSH_LAN_HOST) {
        markBaseBad(base);
        const nextBase = await resolveBase();
        if (nextBase !== base && !badBases.has(nextBase)) { base = nextBase; attempt -= 1; continue; }
      }
      const badSig = /e2ee[-\s]?bad[-\s]?signature/i.test(text);
      if (badSig && attempt + 1 < attempts) {
        await new Promise(r => setTimeout(r, 300));
        continue;
      }
      throw new Error(`${res.status} ${text.slice(0, 300)}`);
    }
    let wire;
    try { wire = JSON.parse(text); } catch { throw new Error(`响应不是 JSON: ${text.slice(0, 120)}`); }
    const env = wire.env || wire;
    let body;
    if (Number(env.v) !== 2 || typeof env.c !== 'string') {
      body = wire; // 明文兜底
    } else {
      const plain = open(keys.down, Buffer.concat([
        Buffer.from(env.n, 'base64url'), Buffer.from(env.c, 'base64')]),
        `v2|down|${method}|${p}|${ts}|${nonce}`);
      body = JSON.parse(plain.toString('utf8'));
    }
    return opts.withMeta ? { body, meta: wire } : body;
  }
  throw new Error('call: unreachable');
}

module.exports = {
  DSH_HOME, RELAY, DEV_FILE, CRED_DB, relay, PORT, LAN_HOST, BASE, resolveBase,
  hkdf32, sessionKeys, seal, open, sseAad, restrictFile, ensureDevice, call,
};

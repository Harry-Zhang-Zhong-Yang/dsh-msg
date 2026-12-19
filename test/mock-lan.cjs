'use strict';
// Local mock of the DSH LAN mobile API v2 for the node:test suite.
// Speaks the exact protocol the CLI uses: HMAC signature + AES-256-GCM envelope + SSE frames.
// Test fixture only — no real DSH instance or real credentials involved.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const HOME = process.env.DSH_HOME;
const hkdf32 = (ikm, salt, info) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from(info, 'utf8'), 32));
let keys = null;
let dev = null;
function getDevice() {
  if (!dev) dev = JSON.parse(fs.readFileSync(path.join(HOME, 'dsh-msg-device.json'), 'utf8'));
  return dev;
}
function getKeys() {
  if (keys) return keys;
  const k = Buffer.from(getDevice().deviceKey, 'base64url');
  keys = {
    up: hkdf32(k, Buffer.alloc(0), 'dsh-v2|up'),
    down: hkdf32(k, Buffer.alloc(0), 'dsh-v2|down'),
    sig: hkdf32(k, Buffer.alloc(0), 'dsh-v2|sig'),
  };
  return keys;
}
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
function sendEnvelope(res, ts, nonce, obj, p, method) {
  const c = seal(getKeys().down, Buffer.from(JSON.stringify(obj), 'utf8'), `v2|down|${method}|${p}|${ts}|${nonce}`);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, env: { v: 2, c: c.toString('base64'), n: '' } }));
}

const sessions = [
  { sessionId: 'sess-alpha-mock', title: 'Alpha 风控专家', status: 'idle', seq: 1, lastMessage: { role: 'user', at: 100, text: 'previous user message' } },
  { sessionId: 'sess-beta-mock', title: 'Beta 审查员', status: 'idle', seq: 1, lastMessage: { role: 'user', at: 100, text: 'previous user message' } },
  { sessionId: 'sess-alert-mock', title: 'Gamma 告警组', status: 'idle', seq: 1, lastMessage: { role: 'assistant', at: 1000, text: 'ALERT: disk space low, please handle' } },
];
const pendingReply = new Map();
let sessionsPoll = 0;
const sentLog = [];

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname, query = u.search;
  const ts = req.headers['x-dsh-ts'] || '', nonce = req.headers['x-dsh-nonce'] || '';
  const sig = req.headers['x-dsh-sig'] || '';
  const chunks = [];
  req.on('data', d => chunks.push(d));
  req.on('end', () => {
    const bodyBuf = Buffer.concat(chunks);
    const k = getKeys();
    const canonical = ['v2', req.method, p, query, ts, nonce,
      crypto.createHash('sha256').update(bodyBuf).digest('hex')].join('\n');
    const expect = crypto.createHmac('sha256', k.sig).update(Buffer.from(canonical, 'utf8')).digest('base64url');
    if (expect !== sig) { res.writeHead(403); res.end('bad signature'); return; }

    if (p === '/api/mobile/v1/sessions' && req.method === 'GET') {
      sessionsPoll += 1;
      // watch fixture: alert session's reply becomes "new" on each poll (seq + at increase).
      const alert = sessions.find(s => s.sessionId === 'sess-alert-mock');
      alert.seq = 1 + sessionsPoll;
      alert.lastMessage.at = 1000 + sessionsPoll * 1000;
      return sendEnvelope(res, ts, nonce, { sessions }, p, 'GET');
    }

    if (p === '/api/mobile/v1/session/send' && req.method === 'POST') {
      let body;
      try {
        const wire = JSON.parse(bodyBuf.toString('utf8'));
        body = JSON.parse(open(k.up, Buffer.concat([
          Buffer.from(wire.n || '', 'base64url'), Buffer.from(wire.c, 'base64')]),
          `v2|up|POST|${p}`).toString('utf8'));
      } catch (e) { res.writeHead(400); res.end('bad envelope: ' + e.message); return; }
      const sid = body.sessionId;
      const text = (body.content || []).map(c => c.text || '').join('');
      sentLog.push({ sid, text, mode: body.mode });
      const prefix = sid.includes('alpha') ? 'Alpha' : sid.includes('beta') ? 'Beta' : 'Mock';
      pendingReply.set(sid, `${prefix} 收到：${text}`);
      const s = sessions.find(x => x.sessionId === sid);
      if (s) {
        s.seq += 1;
        s.lastMessage = { role: 'assistant', at: Date.now(), text: pendingReply.get(sid) };
      }
      return sendEnvelope(res, ts, nonce, { ok: true }, p, 'POST');
    }

    if (p === '/api/mobile/v1/session/messages' && req.method === 'GET') {
      const sid = u.searchParams.get('sessionId') || '';
      const text = pendingReply.get(sid) || `（mock auto-reply for ${sid}）`;
      return sendEnvelope(res, ts, nonce, { messages: [{ role: 'assistant', text }] }, p, 'GET');
    }

    if (p === '/api/mobile/v1/session/stream' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const sid = u.searchParams.get('sessionId') || '';
      const payload = { event: 'turn/end', sessionId: sid, seq: 1 };
      const c = seal(k.down, Buffer.from(JSON.stringify(payload), 'utf8'),
        `v2|down|sse|${p}|${ts}|${nonce}|1`);
      res.write(`data: ${JSON.stringify({ v: 2, c: c.toString('base64'), n: '' })}\n\n`);
      setTimeout(() => res.end(), 30000);
      return;
    }

    res.writeHead(404); res.end('not found');
  });
});

const PORT = Number(process.env.MOCK_PORT) || 19787;
server.listen(PORT, '127.0.0.1', () => {
  console.log(JSON.stringify({ event: 'mock-lan-ready', port: PORT,
    device: getDevice().instanceId, sessions: sessions.map(s => s.sessionId) }));
});

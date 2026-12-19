#!/usr/bin/env node
// monitor.cjs — live monitor for ALL DSH desktop sessions via the device event stream
// GET /api/mobile/v1/events/stream (the short path /events/stream returns 404).
// Protocol v2 helpers live in lib/protocol.cjs — shared with dsh-msg.cjs and watcher.cjs.
// Prints a line whenever any session has activity. --interval <sec> refreshes the session list (default 60).
'use strict';
const http = require('node:http');
const { BASE, sessionKeys, open, sseAad, ensureDevice, call } = require('./lib/protocol.cjs');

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
  const aadOf = seq => sseAad(p, ts, nonce, seq);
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

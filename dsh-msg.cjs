#!/usr/bin/env node
// dsh-msg — bridge CLI to send, read and delete messages on a local DeepSeek Harness (DSH)
// desktop session as the signed-in user, plus wait for a session's reply over SSE.
// Tested on DSH desktop 0.5.172+ (protocol v2): self-issued device credential + E2EE envelope
// (X-Dsh-Proto: 2, HMAC signature + AES-256-GCM). All paths are resolved at runtime from DSH_HOME
// (default ~/.dsh); no credential, token or personal path is embedded in this file.
// Usage:
//   node dsh-msg.cjs list
//   node dsh-msg.cjs send --session <sessionId> --text "..." [--mode queue|steer]
//   node dsh-msg.cjs read --session <sessionId>
//   node dsh-msg.cjs wait --session <sessionId> [--timeout <ms>]
//   node dsh-msg.cjs delete --session <sessionId> [--web-port 50797]
//   node dsh-msg.cjs find --title <substring>
//   node dsh-msg.cjs ask --title <substring> --text "..." [--mode queue|steer] [--timeout <ms>]
//   node dsh-msg.cjs relay --from <id|title> --to <id|title> [--prompt "..."] [--timeout <ms>]
//   node dsh-msg.cjs watch --keyword <kw> [--target <id|title>] [--text "..."] [--once] [--interval <sec>] [--duration <ms>]
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('node:crypto');

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const RELAY = path.join(DSH_HOME, 'relay.json');
const DEV_FILE = path.join(DSH_HOME, 'dsh-msg-device.json');
const CRED_DB = path.join(DSH_HOME, 'relay-device-credentials.json');
const relay = JSON.parse(fs.readFileSync(RELAY, 'utf8'));
const PORT = Number(process.env.DSH_LAN_PORT) || relay.lanPort || 18787;
// Defaults match the DSH desktop LAN API (::1, relay.lanPort). If your host binds on IPv4 or a
// different port, set DSH_LAN_HOST / DSH_LAN_PORT to override — no credential or path is affected.
const LAN_HOST = process.env.DSH_LAN_HOST || '::1';
const BASE = LAN_HOST.includes(':') ? `http://[${LAN_HOST}]:${PORT}` : `http://${LAN_HOST}:${PORT}`;

// ---- 协议 v2 密钥与信封（与插件 lib/shared/e2ee.js 字节口径一致）----
const hkdf32 = (ikm, salt, info) =>
  Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from(info, 'utf8'), 32));
const sessionKeys = (deviceKeyB64) => {
  const k = Buffer.from(deviceKeyB64, 'base64url');
  return { up: hkdf32(k, Buffer.alloc(0), 'dsh-v2|up'), down: hkdf32(k, Buffer.alloc(0), 'dsh-v2|down'), sig: hkdf32(k, Buffer.alloc(0), 'dsh-v2|sig') };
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

// ---- 设备凭据：自签发 / 复用 ----
function ensureDevice() {
  let dev = null;
  try { dev = JSON.parse(fs.readFileSync(DEV_FILE, 'utf8')); } catch { /* 首次 */ }
  const ok = dev && dev.instanceId === relay.instanceId && dev.credential && dev.deviceKey && dev.keyId;
  if (ok) return dev;
  const now = Date.now();
  const expiresAt = now + 365 * 86400000;
  const credential = `${relay.instanceId}.${Math.floor(expiresAt / 1000)}.${crypto.randomBytes(32).toString('base64url')}`;
  dev = {
    instanceId: relay.instanceId,
    credential,
    deviceKey: crypto.randomBytes(32).toString('base64url'), // 43 字符
    keyId: crypto.randomBytes(8).toString('hex'),            // 16 hex
  };
  // 追加进凭据库（permissions 不写 = 全权；主进程 lookup 前会按文件指纹 refresh）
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

// ---- v2 请求 ----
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
  const env = wire.env || wire; // 列表响应外层留 ok/revision，正文在 env
  if (Number(env.v) !== 2 || typeof env.c !== 'string') return wire; // 明文兜底
  const plain = open(keys.down, Buffer.concat([Buffer.from(env.n, 'base64url'), Buffer.from(env.c, 'base64')]),
    `v2|down|${method}|${p}|${ts}|${nonce}`);
  return JSON.parse(plain.toString('utf8'));
}

// ---- 自签 browser-session cookie → 宿主 web API（删除会话用）----
function secretBytes() {
  const yaml = fs.readFileSync(path.join(DSH_HOME, '.credentials.yaml'), 'utf8');
  const m = yaml.match(/client-connection\/browser-session:[\s\S]*?secret:\s*(\S+)/);
  return Buffer.from(m[1].replace(/\r/g, ''), 'base64url');
}
async function webDelete(sessionId, webPort) {
  const authority = `127.0.0.1:${webPort}`;
  const name = 'dsh-auth-' + crypto.createHash('sha256').update(authority).digest('base64url');
  const issuedAt = Date.now();
  const payload = { version: 1, authority, issuedAt, expiresAt: issuedAt + 30 * 86400000 };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secretBytes()).update(body).digest('base64url');
  const res = await fetch(`http://127.0.0.1:${webPort}/session-manager/api/delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: `${name}=v1.${body}.${sig}` },
    body: JSON.stringify({ sessionId }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

// ---- wait：订阅 SSE 设备事件流，等目标会话回复完成（turn/end）并拉回正文 ----
async function waitTurnEnd(target, timeoutMs, opts = {}) {
  const silent = !!opts.silent;
  const emit = res => { if (!silent) console.log(JSON.stringify(res, null, 2)); return res; };
  // turn/end 事件只在**单会话流** /session/stream 上（device 流只有 session-activity 水位帧）。
  const p = '/api/mobile/v1/session/stream';
  const query = `?sessionId=${encodeURIComponent(target)}`;
  const dev = ensureDevice();
  const keys = sessionKeys(dev.deviceKey);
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
  const grab = async () => {
    const r = await call(`/api/mobile/v1/session/messages?sessionId=${encodeURIComponent(target)}&limit=20`);
    const msgs = r.messages || r.items || r.value?.messages || [];
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const m = msgs[i];
      const role = String(m.role || m.sender || '').toLowerCase();
      if (role !== 'assistant' && role !== 'agent') continue;
      const t = typeof m.text === 'string' ? m.text
        : typeof m.content === 'string' ? m.content
        : Array.isArray(m.content) ? m.content.map(c => c.text || '').join('')
        : m.content?.text || '';
      if (t.trim()) return t;
    }
    return '';
  };
  // 注意：SSE 流必须用原生 http.request——undici fetch 会缓冲 event-stream 不逐块交付。
  const http = require('node:http');
  const url = new URL(`${BASE}${p}${query}`);
  // 必须 return 该 Promise 的 resolve 值：ask/relay 依赖 waitTurnEnd 的结构化返回值，
  // 单纯 await 会把值吞掉导致调用方拿到 undefined。
  return await new Promise((resolve, reject) => {
    let settled = false;
    const settle = val => { if (settled) return; settled = true; resolve(val); }; // rs.destroy() 会触发 error/end，必须只 resolve 一次
    const rq = http.request({ hostname: url.hostname.replace(/^\[|\]$/g, ''), port: url.port, path: url.pathname + url.search, method: 'GET', headers: {
      'X-Dsh-Device-Credential': dev.credential, 'X-Dsh-Proto': '2', 'X-Dsh-Key-Id': dev.keyId,
      'X-Dsh-Ts': String(ts), 'X-Dsh-Nonce': nonce, 'X-Dsh-Sig': sig, Accept: 'text/event-stream' } }, rs => {
      if (rs.statusCode !== 200) { reject(new Error(`events/stream ${rs.statusCode}`)); rs.resume(); return; }
      let buf = '', hit = false;
      const done = () => { if (!hit) { emit({ ok: false, event: 'stream-closed', sessionId: target }); settle({ ok: false, event: 'stream-closed', sessionId: target }); } rs.destroy(); };
      const timer = setTimeout(done, timeoutMs || 300000);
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
            // 解封结果 = SSE wrapper；session 流帧里找 turn/end（防御性深挖）
            const ev = payload.payload || payload;
            const flat = JSON.stringify(ev);
            if (flat.includes('"turn/end"')) {
              hit = true; clearTimeout(timer);
              grab().then(text => {
                const res = { ok: true, event: 'turn/end', sessionId: ev.sessionId || target, seq: ev.seq, reply: text };
                emit(res); settle(res); rs.destroy();
              }).catch(e => { if (!silent) console.error('grab fail:', e.message); settle({ ok: false, error: e.message, sessionId: target }); rs.destroy(); });
              return;
            }
          }
        }
      });
      rs.on('end', done); rs.on('error', () => settle({ ok: false, event: 'stream-error', sessionId: target }));
    });
    rq.on('error', reject);
    rq.end();
  });
}

// ---- 会话寻址与组合动作（find / ask / relay / watch）----
async function listSessions() {
  const r = await call('/api/mobile/v1/sessions');
  return (r.sessions || r.items || []).map(s => ({
    id: s.sessionId || s.id,
    title: s.title || s.displayName || '(untitled)',
    status: s.status || s.kind || '',
    lastMessage: s.lastMessage || {},
    raw: s,
  })).filter(x => x.id);
}
function matchByTitle(items, q) {
  const needle = String(q || '').toLowerCase();
  return items.filter(x => String(x.title).toLowerCase().includes(needle));
}
async function resolveSession(ref) {
  if (!ref) throw new Error('session reference is empty');
  const items = await listSessions();
  const byId = items.find(x => x.id === ref);
  if (byId) return byId;
  const matches = matchByTitle(items, ref);
  const exact = matches.find(x => String(x.title).toLowerCase() === String(ref).toLowerCase());
  if (exact) return exact;
  if (matches.length === 1) return matches[0];
  if (!matches.length) throw new Error(`no session matches "${ref}"`);
  throw new Error(`ambiguous session reference "${ref}": ` + matches.map(x => `${x.id} [${x.title}]`).join(' | '));
}
async function sendText(sessionId, text, mode = 'steer') {
  return call('/api/mobile/v1/session/send', {
    sessionId, mode, content: [{ type: 'text', text }], clientMessageId: crypto.randomUUID(),
  });
}
async function gracefulExit(code) {
  try {
    for (const k of ['undici.globalDispatcher.2', 'undici.globalDispatcher.1']) {
      try { await globalThis[Symbol.for(k)]?.close?.(); } catch { /* already destroyed */ }
    }
  } catch { /* ignore */ }
  await new Promise(r => setTimeout(r, 100)); // drain libuv close callbacks on Windows
  process.exit(code);
}

// watch: poll sessions once per interval; on a new assistant reply containing keyword,
// optionally forward it to a target session, then print a JSON hit record.
async function watchKeyword(keyword, o) {
  if (!keyword) throw new Error('watch: --keyword is required');
  const kw = String(keyword).toLowerCase();
  const seen = new Map();
  const deadline = o.durationMs ? Date.now() + o.durationMs : 0;
  console.log(JSON.stringify({ event: 'watch-start', keyword, intervalSec: o.interval, once: o.once, target: o.target || null }));
  for (;;) {
    if (deadline && Date.now() > deadline) { console.log(JSON.stringify({ event: 'watch-duration-reached' })); await gracefulExit(0); return; }
    let items = [];
    try { items = await listSessions(); }
    catch (e) { console.error('[watch] poll fail:', e.message); await new Promise(r => setTimeout(r, o.interval * 1000)); continue; }
    for (const s of items) {
      if (o.exclude.has(s.id)) continue;
      const role = String(s.lastMessage.role || '').toLowerCase();
      const at = Number(s.lastMessage.at || 0);
      const text = typeof s.lastMessage.text === 'string' ? s.lastMessage.text : '';
      const prev = seen.get(s.id);
      seen.set(s.id, { at, role });
      if (!prev || role !== 'assistant' || at <= prev.at || !text) continue;
      if (!text.toLowerCase().includes(kw)) continue;
      console.log(JSON.stringify({ event: 'keyword-hit', sessionId: s.id, title: s.title, keyword, text: text.slice(0, 800) }, null, 2));
      if (o.target) {
        const t = await resolveSession(o.target);
        const payload = o.text || text;
        await sendText(t.id, payload, 'steer');
        console.log(JSON.stringify({ event: 'forwarded', to: t.id, toTitle: t.title, chars: payload.length }, null, 2));
      }
      if (o.once) { await gracefulExit(0); return; }
    }
    await new Promise(r => setTimeout(r, o.interval * 1000));
  }
}

// ---- CLI ----
const args = process.argv.slice(2);
const cmd = args[0];
function opt(flag) { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; }

if (require.main === module) { (async () => {
  if (cmd === 'list') {
    const r = await call('/api/mobile/v1/sessions');
    for (const s of r.sessions || r.items || []) {
      console.log(`${s.sessionId || s.id}\t[${s.status || s.kind || ''}]\t${(s.title || s.displayName || '').slice(0, 60)}`);
    }
  } else if (cmd === 'send') {
    const r = await call('/api/mobile/v1/session/send', {
      sessionId: opt('--session'), mode: opt('--mode') || 'steer',
      content: [{ type: 'text', text: opt('--text') }],
      clientMessageId: crypto.randomUUID(),
    });
    console.log(JSON.stringify(r));
  } else if (cmd === 'read') {
    const r = await call('/api/mobile/v1/session/read', { sessionId: opt('--session') });
    console.log(JSON.stringify(r).slice(0, 3000));
  } else if (cmd === 'wait') {
    await waitTurnEnd(opt('--session') || '', Number(opt('--timeout')) || 300000);
  } else if (cmd === 'delete') {
    const r = await webDelete(opt('--session'), Number(opt('--web-port')) || 50797);
    console.log(JSON.stringify(r));
  } else if (cmd === 'find') {
    const items = await listSessions();
    const q = opt('--title');
    const rows = q ? matchByTitle(items, q) : items;
    for (const s of rows) console.log(`${s.id}\t[${s.status}]\t${s.title.slice(0, 60)}`);
    if (q && !rows.length) { console.error(`no session matches "${q}"`); process.exitCode = 1; }
  } else if (cmd === 'ask') {
    const target = await resolveSession(opt('--title') || opt('--session'));
    if (!opt('--text')) throw new Error('ask: --text is required');
    await sendText(target.id, opt('--text'), opt('--mode') || 'steer');
    const res = await waitTurnEnd(target.id, Number(opt('--timeout')) || 300000, { silent: true });
    console.log(JSON.stringify({ ok: !!res && !!res.ok, sessionId: target.id, title: target.title, reply: (res && res.reply) || '' }, null, 2));
  } else if (cmd === 'relay') {
    const from = await resolveSession(opt('--from'));
    const to = await resolveSession(opt('--to'));
    if (from.id === to.id) throw new Error('relay: --from and --to must differ');
    const timeout = Number(opt('--timeout')) || 300000;
    if (opt('--prompt')) await sendText(from.id, opt('--prompt'), 'steer');
    const a = await waitTurnEnd(from.id, timeout, { silent: true });
    if (!a || !a.ok || !a.reply) throw new Error(`relay: no reply from ${from.id} (${from.title})`);
    await sendText(to.id, a.reply, 'steer');
    const b = await waitTurnEnd(to.id, timeout, { silent: true });
    console.log(JSON.stringify({
      ok: true,
      from: { sessionId: from.id, title: from.title, reply: a.reply },
      to: { sessionId: to.id, title: to.title, reply: (b && b.reply) || '' },
    }, null, 2));
  } else if (cmd === 'watch') {
    await watchKeyword(opt('--keyword'), {
      target: opt('--target'), text: opt('--text'),
      interval: Math.max(2, Number(opt('--interval')) || 5),
      durationMs: Number(opt('--duration')) || 0,
      once: args.includes('--once'),
      exclude: new Set((opt('--exclude') || '').split(',').map(s => s.trim()).filter(Boolean)),
    });
  } else {
    console.log('Usage: node dsh-msg.cjs list | find --title <substr> | ask --title <substr> --text "..." [--timeout <ms>] | relay --from <id|title> --to <id|title> [--prompt "..."] | watch --keyword <kw> [--target <id|title>] [--once] | send --session <id> --text "..." [--mode queue|steer] | read --session <id> | wait --session <id> [--timeout <ms>] | delete --session <id> [--web-port 50797]');
    process.exit(cmd ? 1 : 0);
  }
})().catch(e => { console.error('ERROR:', e.message); gracefulExit(1); }); }

module.exports = { call, ensureDevice, sessionKeys, seal, open, webDelete, waitTurnEnd, listSessions, resolveSession, sendText };

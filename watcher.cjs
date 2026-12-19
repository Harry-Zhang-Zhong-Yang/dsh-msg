#!/usr/bin/env node
// watcher.cjs — reply-triggered supervisor for ALL DSH desktop sessions (plus a stall sentinel).
// Polls GET /api/mobile/v1/sessions (one request covers every session) and detects when any
// session produces a new assistant reply (lastMessage.at advances with role=assistant, or
// lastTurn.status=completed) — then prints the title and reply text and exits(0).
// A background job exiting is the wake-up signal for the lead session (a wake-up channel):
// second-level notification without polling the caller.
// Stall detection: if any session stays running for more than --stall minutes (default 40),
// prints stall details and exits to wake the caller.
// Protocol v2 helpers live in lib/protocol.cjs — shared with dsh-msg.cjs and monitor.cjs.
// Usage: node watcher.cjs [--interval 5] [--stall 40] [--exclude id1,id2] [--quiet]
'use strict';
const { call } = require('./lib/protocol.cjs');

const args = process.argv.slice(2);
const opt = f => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const INTERVAL = Math.max(2, Number(opt('--interval')) || 5);
const STALL_MIN = Number(opt('--stall')) || 40;
const EXCLUDE = new Set((opt('--exclude') || '').split(',').map(s => s.trim()).filter(Boolean));
const QUIET = args.includes('--quiet');

const seen = new Map(); // sessionId -> {at, role, runningSince}
let DONE = false; // set once a reply/stall is reported so the poll loop stops scheduling work

// Close undici's global keep-alive dispatcher before exiting: on Windows, process.exit()
// with a socket still closing trips a libuv assertion in src\win\async.c.
async function gracefulExit(code) {
  DONE = true;
  try {
    for (const s of ['undici.globalDispatcher.2', 'undici.globalDispatcher.1']) {
      try { await globalThis[Symbol.for(s)]?.close?.(); } catch { /* this dispatcher may already be destroyed */ }
    }
  } catch { /* ignore dispatcher close errors */ }
  // Give libuv an event-loop turn to finish closing the sockets: an immediate
  // process.exit() on Windows trips uv_async_send on a UV_HANDLE_CLOSING handle
  // (src\win\async.c:94). A short timer drains the pending close callbacks.
  await new Promise(r => setTimeout(r, 100));
  process.exit(code);
}

function snapshotOf(s) {
  const lm = s.lastMessage || {};
  const lt = s.lastTurn || {};
  return {
    at: Number(lm.at || 0),
    role: String(lm.role || ''),
    endedAt: Number(lt.endedAt || 0),
    status: String(lt.status || ''),
    running: !!s.running,
    title: s.title || s.displayName || '(untitled)',
    text: typeof lm.text === 'string' ? lm.text : '',
  };
}

async function fetchAll() {
  const r = await call('/api/mobile/v1/sessions');
  const items = r.items || r.sessions || [];
  if (r.hasMore) console.log('[warn] hasMore=true，可能存在未拉取的分页');
  return items;
}

async function main() {
  console.log(`[watcher] 启动，间隔 ${INTERVAL}s，排除 ${EXCLUDE.size} 个会话`);
  let first = true;
  for (;;) {
    if (DONE) break;
    let items = [];
    try {
      items = await fetchAll();
    } catch (e) {
      console.error('[watcher] 拉取失败:', e.message);
      if (DONE) break;
      await new Promise(r => setTimeout(r, INTERVAL * 1000));
      continue;
    }
    for (const s of items) {
      const id = s.sessionId || s.id;
      if (!id || EXCLUDE.has(id)) continue;
      const snap = snapshotOf(s);
      const prev = seen.get(id);
      if (!prev) { seen.set(id, { ...snap, runningSince: snap.running ? Date.now() : 0 }); continue; }
      // 判定：新出现 assistant 回复（内容时间戳推进）
      const isNewReply = snap.role === 'assistant' && snap.at > prev.at && snap.text;
      const turnEnded = snap.endedAt > prev.endedAt && snap.status === 'completed';
      if (isNewReply || turnEnded) {
        console.log(`\n===== NEW REPLY ${new Date().toLocaleTimeString('zh-CN')} =====`);
        console.log(`session: ${id}`);
        console.log(`title:   ${snap.title}`);
        console.log(`turn:    endedAt=${snap.endedAt} status=${snap.status}`);
        const text = snap.text || (await (async () => {
          try {
            const m = await call(`/api/mobile/v1/session/messages?sessionId=${encodeURIComponent(id)}&limit=20`);
            const arr = m.messages || m.items || [];
            for (let i = arr.length - 1; i >= 0; i -= 1) {
              const x = arr[i];
              const role = String(x.role || '').toLowerCase();
              if (role !== 'assistant' && role !== 'agent') continue;
              const t = typeof x.text === 'string' ? x.text
                : Array.isArray(x.content) ? x.content.map(c => c.text || '').join('')
                : (typeof x.content === 'string' ? x.content : '');
              if (t && t.trim()) return t;
            }
          } catch (e) { return '(拉取正文失败: ' + e.message + ')'; }
          return '(无正文)';
        })());
        console.log('-----');
        console.log(text);
        console.log('===== END =====');
        await gracefulExit(0);
        return;
      }
      // 停滞检测：running 持续超过阈值 → 唤醒 lead 处理
      if (snap.running) {
        const since = prev.running ? (prev.runningSince || Date.now()) : Date.now();
        const mins = (Date.now() - since) / 60000;
        if (mins >= STALL_MIN) {
          console.log(`\n===== STALLED ${new Date().toLocaleTimeString('zh-CN')} =====`);
          console.log(`session: ${id}`);
          console.log(`title:   ${snap.title}`);
          console.log(`running for ${mins.toFixed(1)} min (阈值 ${STALL_MIN} min)`);
          console.log(`lastMessage: ${String(snap.text || '(none)').slice(0, 500)}`);
          console.log('===== END =====');
          await gracefulExit(0);
          return;
        }
        seen.set(id, { ...snap, runningSince: since });
        continue;
      }
      seen.set(id, { ...snap, runningSince: 0 });
    }
    if (first) { first = false; console.log(`[watcher] 基线已建立，${seen.size} 个会话`); }
    if (!QUIET) {
      const running = items.filter(s => s.running).map(s => (s.title || s.sessionId || '').slice(0, 30));
      if (running.length) console.log(`[watcher] 进行中: ${running.join(' | ')}`);
    }
    if (DONE) break;
    await new Promise(r => setTimeout(r, INTERVAL * 1000));
  }
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(1); });

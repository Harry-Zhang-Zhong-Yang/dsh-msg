'use strict';
// Real-machine smoke check against a live DSH desktop LAN mobile API.
// Read-only by design: it calls doctor (self-check) and list, touching no session.
// Usage: node test/real-smoke.cjs [--port 18787] [--host ::1]
// Exit 0 = live endpoint answered; exit 1 = no live endpoint (not a code failure).

const path = require('node:path');

const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};

process.env.DSH_LAN_PORT = opt('port', process.env.DSH_LAN_PORT || '18787');
process.env.DSH_LAN_HOST = opt('host', process.env.DSH_LAN_HOST || '::1');

const cli = path.join(__dirname, '..', 'dsh-msg.cjs');
const { spawn } = require('node:child_process');

function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
  });
}

(async () => {
  console.log(`[real-smoke] probing ${process.env.DSH_LAN_HOST}:${process.env.DSH_LAN_PORT}`);
  const doc = await run(['doctor']);
  let report = null;
  try { report = JSON.parse(doc.out); } catch { /* non-JSON output means no live endpoint */ }
  if (!report || report.ok !== true) {
    console.log('[real-smoke] NO live DSH LAN endpoint answered.');
    if (doc.out.trim()) console.log('[real-smoke] output:\n' + doc.out.trim());
    console.log('[real-smoke] This is expected when the DSH desktop LAN API is off.');
    process.exit(1);
  }
  console.log('[real-smoke] doctor OK:', JSON.stringify({
    endpoint: report.endpoint, sessions: report.sessions, relay: report.relay,
  }));
  const lst = await run(['list']);
  const ok = lst.code === 0;
  console.log(`[real-smoke] list exit=${lst.code} lines=${lst.out.trim().split('\n').length}`);
  console.log(ok ? '[real-smoke] PASS' : '[real-smoke] FAIL');
  process.exit(ok ? 0 : 1);
})();

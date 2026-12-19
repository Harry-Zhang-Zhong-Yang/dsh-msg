'use strict';
// End-to-end tests for the dsh-msg CLI bridge against test/mock-lan.cjs.
// No real DSH desktop instance is required: the mock speaks protocol v2
// (HMAC canonical signature + AES-256-GCM envelopes + SSE turn/end frames)
// on 127.0.0.1 with a throwaway DSH_HOME, so real credentials are never touched.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const PORT = 19887;
for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy']) delete process.env[k];
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-msg-test-'));
process.env.DSH_HOME = tmpHome;
process.env.DSH_LAN_HOST = '127.0.0.1';
process.env.DSH_LAN_PORT = String(PORT);
process.env.MOCK_PORT = String(PORT);
fs.writeFileSync(path.join(tmpHome, 'relay.json'), JSON.stringify({ instanceId: 'mock-instance', lanPort: PORT }));

const proto = require('../lib/protocol.cjs');
proto.ensureDevice();                  // self-issue device credentials for the mock
const cli = require('../dsh-msg.cjs'); // helper exports; CLI dispatch is require.main-guarded

const mock = spawn(process.execPath, [path.join(__dirname, 'mock-lan.cjs')], { stdio: ['ignore', 'pipe', 'pipe'] });
before(async () => {
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('mock-lan did not become ready')), 10000);
    mock.stdout.on('data', d => { if (String(d).includes('mock-lan-ready')) { clearTimeout(t); resolve(); } });
    mock.stderr.on('data', d => process.stderr.write('[mock] ' + d));
    mock.on('exit', c => reject(new Error('mock exited early: ' + c)));
  });
});
after(() => { try { mock.kill(); } catch { /* ignore */ } });

const ALPHA = 'sess-alpha-mock';
const BETA = 'sess-beta-mock';

test('sseAad uses the bare path without query string', () => {
  assert.equal(proto.sseAad('/api/mobile/v1/session/stream', 1, 'n', 7),
    'v2|down|sse|/api/mobile/v1/session/stream|1|n|7');
});

test('listSessions maps session ids and titles', async () => {
  const items = await cli.listSessions();
  assert.equal(items.length, 3);
  assert.ok(items.some(s => s.id === ALPHA && s.title.includes('Alpha')));
});

test('resolveSession prefers exact id, then exact title, then unique substring', async () => {
  assert.equal((await cli.resolveSession(ALPHA)).id, ALPHA);
  assert.equal((await cli.resolveSession('Beta 审查员')).id, BETA);
  assert.equal((await cli.resolveSession('Beta')).id, BETA);
  await assert.rejects(() => cli.resolveSession('no-such-session-xyz'), /no session matches/);
});

test('sendText + waitTurnEnd round-trip returns the assistant reply', async () => {
  await cli.sendText(ALPHA, 'ping-test', 'steer');
  const res = await cli.waitTurnEnd(ALPHA, 20000, { silent: true });
  assert.equal(res.ok, true);
  assert.equal(res.event, 'turn/end');
  assert.ok(res.reply.includes('ping-test'));
});

function runCli(args) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(__dirname, '..', 'dsh-msg.cjs'), ...args], {
      env: { ...process.env, DSH_HOME: tmpHome, DSH_LAN_HOST: '127.0.0.1', DSH_LAN_PORT: String(PORT) },
    });
    let out = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { out += d; });
    p.on('exit', code => resolve({ code, out }));
    p.on('error', reject);
  });
}

test('relay CLI: A replies, message is forwarded to B, B replies', async () => {
  const { code, out } = await runCli(['relay', '--from', 'Alpha', '--to', 'Beta', '--prompt', 'hello-relay']);
  assert.equal(code, 0, out);
  assert.ok(out.includes('"ok": true'), out);
  assert.ok(out.includes('hello-relay'), out);
});

test('watch CLI: seq watermark triggers one hit and forwards to --target', async () => {
  const { code, out } = await runCli(['watch', '--keyword', 'ALERT', '--target', 'Beta', '--once', '--interval', '2', '--duration', '20000']);
  assert.equal(code, 0, out);
  assert.ok(out.includes('keyword-hit'), out);
  assert.ok(out.includes('"to": "' + BETA + '"'), out);
});

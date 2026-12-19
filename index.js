// DSH host plugin: expose the zero-dependency dsh-msg CLI to the agent as a tool.
// All protocol work stays in dsh-msg.cjs; this file only spawns it and returns text.
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defineTool } from '@deepseek-ai/dsh-tools';

export const inject = ['tools'];

const CLI = fileURLToPath(new URL('./dsh-msg.cjs', import.meta.url));

function run(args) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI, ...args],
      { timeout: 330000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const text = `${stdout || ''}${stderr || ''}`.trim();
        resolve(error ? { ok: false, output: `ERROR: ${error.message}${text ? `\n${text}` : ''}` } : { ok: true, output: text });
      },
    );
  });
}

function buildArgs(args) {
  switch (args.action) {
    case 'list':
      return ['list'];
    case 'find':
      return ['find', '--title', args.title || args.session || ''];
    case 'ask':
      return ['ask', '--title', args.title || args.session, '--text', args.text,
        ...(args.mode ? ['--mode', args.mode] : []),
        ...(args.timeout === undefined ? [] : ['--timeout', String(args.timeout)])];
    case 'relay':
      return ['relay', '--from', args.from || '', '--to', args.to || '',
        ...(args.prompt ? ['--prompt', args.prompt] : []),
        ...(args.timeout === undefined ? [] : ['--timeout', String(args.timeout)])];
    case 'watch':
      return ['watch', '--keyword', args.keyword || '',
        ...(args.target ? ['--target', args.target] : []),
        ...(args.text ? ['--text', args.text] : []),
        ...(args.once ? ['--once'] : []),
        ...(args.interval === undefined ? [] : ['--interval', String(args.interval)]),
        ...(args.duration === undefined ? [] : ['--duration', String(args.duration)])];
    case 'send':
      return ['send', '--session', args.session, '--text', args.text, ...(args.mode ? ['--mode', args.mode] : [])];
    case 'read':
      return ['read', '--session', args.session];
    case 'wait':
      return ['wait', '--session', args.session, ...(args.timeout === undefined ? [] : ['--timeout', String(args.timeout)])];
    case 'delete':
      return ['delete', '--session', args.session, ...(args.webPort === undefined ? [] : ['--web-port', String(args.webPort)])];
    default:
      return [];
  }
}

const TOOL = defineTool({
  name: 'dsh_msg',
  description:
    'Bridge to a local DeepSeek Harness desktop session as the signed-in user. ' +
    'Actions: list sessions; find a session by title substring; ask (find by title, send, wait for reply in one step); ' +
    'relay (wait for session A reply then forward it to session B, optionally to the other side); ' +
    'watch (poll sessions; on a new assistant reply containing a keyword forward it to a target session); ' +
    'send a message into a session (queue or steer); read/ack a session; ' +
    'wait for a session reply and return its text; delete a session. ' +
    'Note: read only acknowledges and returns no body — use wait or ask to collect the reply text.',
  parameters: {
    action: {
      type: 'string',
      required: true,
      enum: ['list', 'find', 'ask', 'relay', 'watch', 'send', 'read', 'wait', 'delete'],
      description: 'Operation to perform. find needs title; ask needs title+text; relay needs from+to; watch needs keyword; send/read/wait/delete need session.',
    },
    session: { type: 'string', description: 'Target session id. Required for send, read, wait and delete; also accepted by find/ask.' },
    title: { type: 'string', description: 'Title substring for find/ask. ask also accepts a session id here.' },
    from: { type: 'string', description: 'relay: source session id or title substring.' },
    to: { type: 'string', description: 'relay: destination session id or title substring.' },
    prompt: { type: 'string', description: 'relay: optional message to send into the source session first.' },
    keyword: { type: 'string', description: 'watch: substring that a new assistant reply must contain.' },
    target: { type: 'string', description: 'watch: session id or title substring to forward matched replies to.' },
    once: { type: 'boolean', description: 'watch: exit after the first keyword hit (default false, keeps watching).' },
    interval: { type: 'number', description: 'watch: poll interval in seconds (default 5, minimum 2).' },
    duration: { type: 'number', description: 'watch: stop after this many milliseconds (default 0 = forever).' },
    text: { type: 'string', description: 'Message text to deliver. Required for send/ask; optional for watch (override forwarded body).' },
    mode: { type: 'string', enum: ['queue', 'steer'], description: 'Send mode: steer interrupts a running turn (default), queue waits for it.' },
    timeout: { type: 'number', description: 'wait/ask/relay timeout in milliseconds (default 300000).' },
    webPort: { type: 'number', description: 'delete: host web API port (default 50797).' },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', required: true, description: 'Whether the CLI exited successfully.' },
        output: { type: 'string', required: true, description: 'Combined stdout/stderr from the CLI.' },
      },
    },
    render: (_args, value) => [{ type: 'text', text: value.output }],
  },
  async execute(args) {
    const needSession = ['send', 'read', 'wait', 'delete'].includes(args.action);
    if (needSession && !args.session) throw new Error(`dsh_msg: session is required for ${args.action}`);
    if (args.action === 'find' && !args.title && !args.session) throw new Error('dsh_msg: title is required for find');
    if (args.action === 'ask' && !(args.title || args.session)) throw new Error('dsh_msg: title is required for ask');
    if (args.action === 'send' && !args.text) throw new Error('dsh_msg: text is required for send');
    if (args.action === 'ask' && !args.text) throw new Error('dsh_msg: text is required for ask');
    if (args.action === 'relay' && (!args.from || !args.to)) throw new Error('dsh_msg: from and to are required for relay');
    if (args.action === 'watch' && !args.keyword) throw new Error('dsh_msg: keyword is required for watch');
    return run(buildArgs(args));
  },
});

export function apply(ctx) {
  return ctx.tools.register(TOOL);
}

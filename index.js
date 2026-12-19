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
    'Actions: list sessions; send a message into a session (queue or steer); read/ack a session; ' +
    'wait for a session reply and return its text; delete a session. ' +
    'Note: read only acknowledges and returns no body — use wait to collect the reply text.',
  parameters: {
    action: {
      type: 'string',
      required: true,
      enum: ['list', 'send', 'read', 'wait', 'delete'],
      description: 'Operation to perform. send/read/wait/delete need session; send also needs text.',
    },
    session: { type: 'string', description: 'Target session id. Required for send, read, wait and delete.' },
    text: { type: 'string', description: 'Message text to deliver. Required for send.' },
    mode: { type: 'string', enum: ['queue', 'steer'], description: 'Send mode: steer interrupts a running turn (default), queue waits for it.' },
    timeout: { type: 'number', description: 'wait timeout in milliseconds (default 300000).' },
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
    if (args.action !== 'list' && !args.session) throw new Error(`dsh_msg: session is required for ${args.action}`);
    if (args.action === 'send' && !args.text) throw new Error('dsh_msg: text is required for send');
    return run(buildArgs(args));
  },
});

export function apply(ctx) {
  return ctx.tools.register(TOOL);
}

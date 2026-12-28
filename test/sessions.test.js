import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ADAPTERS } from '../src/adapters.js';
import { inlinePaths, parseAttachments } from '../src/attachments.js';
import { Hub } from '../src/hub.js';
import { createMcpServer } from '../src/mcp.js';
import { loadConfig, Runner } from '../src/runner.js';
import { billing, summarize } from '../src/usage.js';
import { bind } from '../src/server.js';
import { Store } from '../src/store.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const dir = mkdtempSync(join(tmpdir(), 'muse-runner-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64').toString('base64');
const client = (name, ...roles) => ({ name, roles });
const config = {
  url: 'http://unused', tokenFile: 'unused', workdirs: { demo: dir },
  agents: { claude: { type: 'claude', command: fileURLToPath(new URL('fake-agent.js', import.meta.url)), models: ['small'] } },
};

function setup() {
  const store = new Store();
  const hub = new Hub(store);
  const nori = bind(hub, client('nori', 'receive', 'control'));
  const runner = new Runner(config, bind(hub, client('box', 'runner')), { stateDir: mkdtempSync(join(dir, 's-')), log: () => {} });
  const poll = async () => {
    for (const command of await hub.call(client('box', 'runner'), 'runner_poll', { capabilities: runner.capabilities() })) await runner.handle(command);
  };
  return { hub, nori, runner, poll };
}
const start = { host: 'box', agent: 'claude', workdir: 'demo', task: '--dangerously-skip-permissions; rm -rf /' };

test('start, result back to the inbox, follow-up resumes', async () => {
  const { nori, poll } = setup();
  await assert.rejects(nori('start_session', start), /offline/);
  await poll();
  const session = await nori('start_session', { ...start, name: 'Demo run', attachments: [{ name: 'shot.png', data: PNG }] });
  assert.equal(session.status, 'queued');
  await poll();
  let state = await nori('session_status', { id: session.id, wait_seconds: 5 });
  assert.equal(state.status, 'idle');
  assert.match(state.result, /^started: --dangerously-skip-permissions; rm -rf \/\n\nAttached files:\n- .*shot\.png$/);
  const [message] = await nori('next', {});
  assert.equal(message.title, 'Demo run: success');
  assert.equal(message.session_id, session.id);

  await nori('send_message', { id: session.id, text: 'and now?' });
  await poll();
  state = await nori('session_status', { id: session.id, wait_seconds: 5 });
  assert.equal(state.result, 'resumed: and now?');
});

test('hub and runner both enforce the allowlist', async () => {
  const { nori, runner, poll } = setup();
  await poll();
  for (const bad of [{ agent: 'bash' }, { agent: 'constructor' }, { workdir: '/etc' }, { model: 'other' }, { mode: 'remote' }, { name: '-x' }, { host: 'nowhere' }]) {
    await assert.rejects(nori('start_session', { ...start, ...bad }), JSON.stringify(bad));
  }
  // A compromised hub: commands sent straight to the runner.
  const base = { type: 'start', session_id: '00000000-0000-0000-0000-000000000000', agent: 'claude', workdir: 'demo', mode: 'headless', name: 'x', task: 't' };
  for (const bad of [{ agent: 'constructor' }, { workdir: '__proto__' }, { model: '--settings' }]) {
    await runner.handle({ ...base, ...bad });
    assert.equal(Object.keys(runner.sessions).length, 0, JSON.stringify(bad));
  }
  assert.throws(() => loadConfig({ ...config, agents: { c: { type: 'claude', permissionMode: 'bypassPermissions' } } }), /not allowed/);
  assert.throws(() => loadConfig({ ...config, agents: { c: { type: 'codex', sandbox: 'danger-full-access' } } }), /not allowed/);
  assert.throws(() => loadConfig({ ...config, agents: { c: { type: 'shell' } } }), /type must be/);
});

test('a sender token cannot control sessions; a stopped queued session never starts', async () => {
  const { hub, nori, runner, poll } = setup();
  await poll();
  await assert.rejects(hub.call(client('coder', 'send'), 'start_session', start), /may not/);
  const session = await nori('start_session', start);
  await nori('stop_session', { id: session.id });
  await poll();
  assert.equal(Object.keys(runner.sessions).length, 0);
});

test('images come back as MCP image content; fake images and foreign paths are refused', async () => {
  const { hub } = setup();
  await hub.call(client('coder', 'send'), 'send', { kind: 'notify', title: 'screenshot', attachments: [{ name: 'a.png', data: PNG }] });
  const server = createMcpServer(['receive'], bind(hub, client('nori', 'receive')));
  const mcp = new Client({ name: 't', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), mcp.connect(b)]);
  const { content } = await mcp.callTool({ name: 'next_messages', arguments: {} });
  assert.deepEqual(content.map((c) => c.type), ['text', 'image']);
  assert.equal(content[1].mimeType, 'image/png');

  assert.equal(parseAttachments([{ name: 'x.png', data: Buffer.from('nope').toString('base64') }])[0].mime_type, 'application/octet-stream');
  assert.throws(() => parseAttachments([{ path: '/etc/passwd' }]), /does not read paths/);
  assert.throws(() => parseAttachments([{ url: 'file:///etc/passwd' }]), /http/);
  writeFileSync(join(dir, 'ok.txt'), 'ok');
  writeFileSync(join(dir, '.env'), 'A=1');
  symlinkSync('/etc/hostname', join(dir, 'escape'));
  assert.equal(Buffer.from(inlinePaths([{ path: join(dir, 'ok.txt') }], [dir])[0].data, 'base64').toString(), 'ok');
  assert.throws(() => inlinePaths([{ path: join(dir, 'escape') }], [dir]), /outside/);
  assert.throws(() => inlinePaths([{ path: join(dir, '.env') }], [dir]), /credential/);
});

test('agent command lines and output parsing', () => {
  const base = { config: {}, model: 'm', name: 'n', nativeId: 'id-1', prompt: 'p', extraDirs: [] };
  assert.deepEqual(ADAPTERS.codex.turn({ ...base, resume: true }).args.slice(-3), ['m', 'id-1', '-']);
  assert.deepEqual(ADAPTERS.opencode.turn({ ...base, resume: false }).args.slice(-2), ['--', 'p']);
  assert.deepEqual(ADAPTERS.claude.remote(base).slice(-2), ['--', 'p']);
  const codex = ADAPTERS.codex.parse('{"type":"thread.started","thread_id":"t1"}\n{"type":"item.completed","item":{"type":"agent_message","text":"done"}}\n');
  assert.deepEqual(codex, { result: 'done', nativeId: 't1' });
});

test('opencode JSON events', () => {
  const out = '{"type":"step_start","sessionID":"ses_1","part":{}}\n{"type":"text","sessionID":"ses_1","part":{"type":"text","text":"PONG"}}\n';
  assert.deepEqual(ADAPTERS.opencode.parse(out), { result: 'PONG', nativeId: 'ses_1' });
});

test('open sessions are listed and writable only where the host allows it; usage rides along', async () => {
  const { hub, nori } = setup();
  const box = client('box', 'runner');
  const usage = summarize({ subscriptions: [{ subscription: 'claude-max', available: 5, realUsage: { windows: [{ minutes: 300, usedPercent: 24 }] } }] }, { extra_cost_cents: 0 });
  assert.equal(usage.line, 'Claude 5h 24% 7d ?%, quest 5 | extra cost 0 ct');
  const open = [{ id: 'aaa', name: 'work', status: 'idle', pane: '%1', last_reply: 'hello' }, { id: 'bbb', name: 'plain', status: 'idle' }];
  await hub.call(box, 'runner_poll', { capabilities: { open_sessions: 'control', open, usage } });
  const list = await nori('list_sessions');
  assert.deepEqual(list.open.map((s) => [s.id, s.writable, s.pane]), [['aaa', true, undefined], ['bbb', false, undefined]]);
  assert.equal((await nori('session_status', { id: 'aaa' })).last_reply, 'hello');
  await assert.rejects(nori('send_message', { id: 'bbb', text: 'x' }), /read only/);
  await nori('send_message', { id: 'aaa', text: 'status?' });
  const [command] = await hub.call(box, 'runner_poll', { capabilities: { open_sessions: 'control', open, usage } });
  assert.equal(command.type, 'send_open');
  await hub.call(box, 'runner_report', { open_id: 'aaa', status: 'idle', result: 'all good' });
  const [message] = await nori('next', {});
  assert.equal(message.title, 'work: reply');
  assert.equal(message.usage.claude['5h'], 24);
  assert.equal(billing({ env: { ANTHROPIC_API_KEY: 'x' }, home: dir }).extra_cost_cents, null);
});

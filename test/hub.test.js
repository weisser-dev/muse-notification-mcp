import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { addToken, networkFilter, removeToken } from '../src/auth.js';
import { Hub } from '../src/hub.js';
import { redact } from '../src/redact.js';
import { createHubServer } from '../src/server.js';
import { Store } from '../src/store.js';

const bin = fileURLToPath(new URL('../bin/muse-notify.js', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'muse-notify-'));
const file = (name) => join(dir, `${name}.token`);
const token = (name) => readFileSync(file(name), 'utf8').trim();
const logs = [];
let server, url, store;

before(async () => {
  addToken(dir, 'coder', 'send', file('coder'));
  addToken(dir, 'nori', 'receive,control', file('nori'));
  store = new Store(join(dir, 'queue.db'));
  server = createHubServer({ hub: new Hub(store), dataDir: dir, log: (line) => logs.push(line) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function mcp(name) {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token(name)}` } },
  }));
  return client;
}
const call = async (client, name, args = {}) => {
  const result = await client.callTool({ name, arguments: args });
  assert.ok(!result.isError, result.content[0].text);
  return JSON.parse(result.content[0].text);
};
const post = (path, body, headers = {}) => fetch(`${url}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
const as = (name) => ({ authorization: `Bearer ${token(name)}` });
const run = (args, input, env = {}) => new Promise((resolve, reject) => {
  const child = execFile(process.execPath, [bin, ...args, '--url', url], { env: { PATH: process.env.PATH, ...env } },
    (error, stdout) => (error ? reject(error) : resolve(JSON.parse(stdout))));
  child.stdin.end(input ?? '');
});

test('a coding agent only gets ping', async () => {
  const names = async (who) => (await (await mcp(who)).listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(await names('coder'), ['ping']);
  assert.deepEqual(await names('nori'), ['ack', 'list_hosts', 'list_sessions', 'pings', 'send_message', 'session_status', 'start_session', 'stop_session', 'usage']);
});

test('a waiting receiver gets a ping at once and it holds nothing but the state', async () => {
  const nori = await mcp('nori');
  const waiting = call(nori, 'pings', { wait_seconds: 10 });
  const started = Date.now();
  await call(await mcp('coder'), 'ping', { session_id: 'abc-123', status: 'done' });
  const [ping] = await waiting;
  assert.ok(Date.now() - started < 2000);
  assert.deepEqual(Object.keys(ping).sort(), ['at', 'from', 'id', 'session_id', 'status']);
  await call(nori, 'ack', { id: ping.id });
  assert.deepEqual(await call(nori, 'pings'), []);
});

test('the latest state replaces an unconfirmed one; unconfirmed pings come back', () => {
  let now = 1000;
  const local = new Store(':memory:', { now: () => now, leaseMs: 100 });
  local.ping({ session_id: 's-1', status: 'blocked', sender: 'a' });
  local.ping({ session_id: 's-1', status: 'done', sender: 'a' });
  assert.deepEqual(local.take().map((p) => p.status), ['done']);
  assert.equal(local.take().length, 0);
  now += 101;
  assert.equal(local.take().length, 1);
  assert.throws(() => local.ping({ session_id: 'x y; rm', status: 'done', sender: 'a' }), /session_id/);
  assert.throws(() => local.ping({ session_id: 's-1', status: 'a long report', sender: 'a' }), /status/);
});

test('rejects missing tokens, wrong roles and browsers', async () => {
  assert.equal((await post('/v1/pings', {})).status, 401);
  assert.equal((await post('/v1/pings', {}, as('coder'))).status, 403);
  assert.equal((await post('/v1/ping', { session_id: 'abc', status: 'done' }, as('nori'))).status, 403);
  assert.equal((await post('/v1/pings', {}, { ...as('nori'), origin: 'https://evil.example' })).status, 403);
  addToken(dir, 'gone', 'send', file('gone'));
  removeToken(dir, 'gone');
  assert.equal((await post('/v1/ping', {}, as('gone'))).status, 401);
});

test('token files are private, only hashes are stored, logs stay clean', async () => {
  assert.equal(statSync(file('coder')).mode & 0o777, 0o600);
  assert.ok(!readFileSync(join(dir, 'tokens.json'), 'utf8').includes(token('coder')));
  await post('/v1/ping?q=query-marker', { session_id: 'session-marker', status: 'done' }, as('coder'));
  await new Promise((r) => setTimeout(r, 50));
  const all = logs.join('\n');
  assert.ok(all.includes('POST /v1/ping client=coder status=200'));
  for (const secret of ['session-marker', 'query-marker', token('coder')]) assert.ok(!all.includes(secret));
});

test('credentials in session replies are masked', () => {
  const masked = redact(`password=hunter2secret ghp_${'a'.repeat(30)} https://u:pw123456@host/x`);
  for (const secret of ['hunter2secret', 'ghp_aaa', 'pw123456']) assert.ok(!masked.includes(secret), masked);
});

test('only private networks pass the filter', () => {
  const allowed = networkFilter();
  for (const ip of ['127.0.0.1', '::1', '192.168.1.5', '::ffff:10.0.0.1', '100.100.1.1', 'fd7a:115c:a1e0::1']) assert.ok(allowed(ip), ip);
  for (const ip of ['8.8.8.8', '::ffff:1.2.3.4', '100.200.0.1', '2001:db8::1']) assert.ok(!allowed(ip), ip);
});

test('ping from the CLI: environment, hook stdin and stdio MCP', async () => {
  const coder = ['--token-file', file('coder')];
  assert.equal((await run(['ping', ...coder], '', { CLAUDE_CODE_SESSION_ID: 'from-env' })).session_id, 'from-env');
  assert.equal((await run(['ping', ...coder], '{"session_id":"from-hook"}')).session_id, 'from-hook');
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [bin, 'mcp'],
    env: { MUSE_NOTIFY_URL: url, MUSE_NOTIFY_TOKEN_FILE: file('coder'), CLAUDE_CODE_SESSION_ID: 'from-stdio' },
  }));
  assert.equal((await call(client, 'ping', { status: 'question' })).session_id, 'from-stdio');
  await client.close();
  const list = await run(['pings', '--token-file', file('nori')]);
  assert.ok(['from-env', 'from-hook', 'from-stdio'].every((id) => list.some((p) => p.session_id === id)));
});

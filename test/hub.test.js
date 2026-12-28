import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { addToken, networkFilter, removeToken } from '../src/auth.js';
import { Hub } from '../src/hub.js';
import { redact } from '../src/redact.js';
import { createHubServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { createWebhook, sign } from '../src/webhook.js';

const bin = fileURLToPath(new URL('../bin/muse-notify.js', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'muse-notify-'));
const file = (name) => join(dir, `${name}.token`);
const token = (name) => readFileSync(file(name), 'utf8').trim();
const logs = [];
let server, url, store;

before(async () => {
  addToken(dir, 'coder', 'send', file('coder'));
  addToken(dir, 'other', 'send', file('other'));
  addToken(dir, 'nori', 'receive,control', file('nori'));
  addToken(dir, 'box', 'runner', file('box'));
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

test('tools follow the role of the token', async () => {
  const names = async (who) => (await (await mcp(who)).listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(await names('coder'), ['ask', 'check_answer', 'notify', 'report_result']);
  assert.deepEqual(await names('nori'), ['ack', 'answer', 'get_attachment', 'list_hosts', 'list_sessions', 'next_messages', 'send_message', 'session_status', 'start_session', 'stop_session', 'usage']);
});

test('a waiting receiver gets a result at once and a question is answered', async () => {
  const coder = await mcp('coder');
  const nori = await mcp('nori');
  const waiting = call(nori, 'next_messages', { wait_seconds: 10 });
  const started = Date.now();
  await call(coder, 'report_result', { title: 'Build finished', status: 'success', project: 'demo' });
  const [result] = await waiting;
  assert.ok(Date.now() - started < 2000);
  assert.equal(result.sender, 'coder');
  assert.equal(result.status, 'success');
  await call(nori, 'ack', { id: result.id });

  const asked = call(coder, 'ask', { question: 'Merge it?', options: ['yes', 'no'], wait_seconds: 10 });
  const [question] = await call(nori, 'next_messages', { wait_seconds: 10 });
  assert.deepEqual(question.options, ['yes', 'no']);
  await call(nori, 'answer', { id: question.id, text: 'yes', from_owner: true });
  const answered = await asked;
  assert.equal(answered.answer, 'yes');
  assert.equal(answered.answered_by, 'owner');
});

test('an abandoned wait does not swallow the next message', async () => {
  const abort = new AbortController();
  const gone = fetch(`${url}/v1/next`, { method: 'POST', headers: as('nori'), body: '{"wait_seconds":30}', signal: abort.signal });
  await new Promise((r) => setTimeout(r, 100));
  abort.abort();
  await assert.rejects(gone);
  await new Promise((r) => setTimeout(r, 100));
  await post('/v1/send', { kind: 'notify', title: 'after abort' }, as('coder'));
  const list = await (await post('/v1/next', {}, as('nori'))).json();
  assert.equal(list[0]?.title, 'after abort');
  await post('/v1/ack', { id: list[0].id }, as('nori'));
});

test('unacknowledged messages come back after the lease', () => {
  let now = 1000;
  const local = new Store(':memory:', { now: () => now, leaseMs: 100 });
  local.add({ kind: 'notify', sender: 's', title: 'low', priority: 'low' });
  local.add({ kind: 'notify', sender: 's', title: 'high', priority: 'high' });
  assert.deepEqual(local.take().map((m) => m.title), ['high', 'low']);
  assert.equal(local.take().length, 0);
  now += 101;
  assert.equal(local.take().length, 2);
});

test('rejects missing tokens, wrong roles, browsers and foreign messages', async () => {
  assert.equal((await post('/v1/next', {})).status, 401);
  assert.equal((await post('/v1/next', {}, { authorization: 'Bearer nope' })).status, 401);
  assert.equal((await post('/v1/next', {}, as('coder'))).status, 403);
  assert.equal((await post('/v1/send', { kind: 'notify', title: 'x' }, as('nori'))).status, 403);
  assert.equal((await post('/v1/next', {}, { ...as('nori'), origin: 'https://evil.example' })).status, 403);
  const own = await (await post('/v1/send', { kind: 'notify', title: 'mine' }, as('coder'))).json();
  assert.equal((await post('/v1/status', { id: own.id }, as('other'))).status, 404);
  removeToken(dir, 'other');
  assert.equal((await post('/v1/status', { id: own.id }, as('other'))).status, 401);
});

test('token files are private and only hashes are stored', () => {
  assert.equal(statSync(file('coder')).mode & 0o777, 0o600);
  assert.ok(!readFileSync(join(dir, 'tokens.json'), 'utf8').includes(token('coder')));
});

test('logs contain neither message text nor tokens', async () => {
  await post('/v1/send?q=query-marker', { kind: 'notify', title: 'title-marker', body: 'body-marker' }, as('coder'));
  await new Promise((r) => setTimeout(r, 50));
  const all = logs.join('\n');
  assert.ok(all.includes('POST /v1/send client=coder status=200'));
  for (const secret of ['title-marker', 'body-marker', 'query-marker', token('coder'), token('nori')]) {
    assert.ok(!all.includes(secret));
  }
});

test('credentials in messages are masked', () => {
  const masked = redact(`password=hunter2secret ghp_${'a'.repeat(30)} Authorization: Bearer ${'b'.repeat(30)} https://u:pw123456@host/x`);
  for (const secret of ['hunter2secret', 'ghp_aaa', 'bbbbbbbb', 'pw123456']) assert.ok(!masked.includes(secret), masked);
  assert.equal(redact('Tests pass, 12 of 12.'), 'Tests pass, 12 of 12.');
});

test('only private networks pass the filter', () => {
  const allowed = networkFilter();
  for (const ip of ['127.0.0.1', '::1', '192.168.1.5', '::ffff:10.0.0.1', '100.100.1.1', 'fd7a:115c:a1e0::1']) assert.ok(allowed(ip), ip);
  for (const ip of ['8.8.8.8', '::ffff:1.2.3.4', '100.200.0.1', '2001:db8::1']) assert.ok(!allowed(ip), ip);
});

test('webhook is signed, retried and carries no body', async () => {
  const calls = [];
  const send = createWebhook({
    url: 'https://receiver.example/hook', secret: 's3', delays: [0, 0],
    fetchImpl: async (_url, init) => (calls.push(init), { ok: calls.length > 1, status: 500 }),
  });
  assert.equal(await send({ id: '1', kind: 'ask', title: 't', body: 'private' }), true);
  assert.equal(calls.length, 2);
  const { headers, body } = calls[1];
  assert.equal(headers['x-muse-signature'], `sha256=${sign('s3', headers['x-muse-timestamp'], body)}`);
  assert.ok(!body.includes('private'));
});

test('stdio MCP and CLI reach the same queue', async () => {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [bin, 'mcp'],
    env: { MUSE_NOTIFY_URL: url, MUSE_NOTIFY_TOKEN_FILE: file('coder') },
  }));
  const sent = await call(client, 'notify', { title: 'via stdio' });
  await client.close();
  const { stdout } = await promisify(execFile)(process.execPath, [bin, 'inbox', '--url', url, '--token-file', file('nori')]);
  assert.ok(JSON.parse(stdout).some((m) => m.id === sent.id));
});

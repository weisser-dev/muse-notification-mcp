#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const USAGE = `muse-notify <command>

Hub (on the server):
  serve [--host 127.0.0.1] [--port 4665]
  token add <name> <send|receive|control|receive,control|runner> --out <file>
  token list | token remove <name>

Clients (MUSE_NOTIFY_URL, MUSE_NOTIFY_TOKEN_FILE or --url, --token-file):
  mcp [--role send]                     MCP over stdio; --role send | receive | control | receive,control
  notify <title> [--body t] [--priority low|normal|high]
  ask <question> [--wait 600]           send a question and wait for the answer
  status <id> [--wait 0]
  inbox [--wait 600]                    receiver: print new messages, waiting for one
  ack <id>...                           receiver: confirm delivery
  answer <id> <text> [--from-owner]     receiver
  attachment <id> --out <file>          receiver: save an attachment
  call <operation> [json]               any API operation, e.g. call start_session '{"host":...}'
  notify/ask also take --file <path> (repeatable)

Runner (on every host that may start sessions):
  runner --config <file>

Data directory of the hub: MUSE_NOTIFY_DATA (default ./data)`;

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    host: { type: 'string' }, port: { type: 'string' }, out: { type: 'string' }, url: { type: 'string' },
    'token-file': { type: 'string' }, role: { type: 'string' }, body: { type: 'string' }, priority: { type: 'string' },
    config: { type: 'string' }, file: { type: 'string', multiple: true }, wait: { type: 'string' }, 'from-owner': { type: 'boolean' }, help: { type: 'boolean' },
  },
});
const [command, ...args] = positionals;
const env = process.env;
const dataDir = env.MUSE_NOTIFY_DATA ?? './data';
const print = (value) => console.log(JSON.stringify(value, null, 2));
const need = (value, what) => {
  if (!value) throw new Error(`missing ${what}`);
  return value;
};

async function client() {
  const { createClient } = await import('../src/client.js');
  return createClient({
    url: opt.url ?? env.MUSE_NOTIFY_URL ?? 'http://127.0.0.1:4665',
    tokenFile: need(opt['token-file'] ?? env.MUSE_NOTIFY_TOKEN_FILE, '--token-file or MUSE_NOTIFY_TOKEN_FILE'),
  });
}

// Waits longer than one HTTP request should stay open, in slices.
async function waiting(total, request, done) {
  const end = Date.now() + total * 1000;
  for (;;) {
    const result = await request(Math.max(0, Math.min(50, Math.ceil((end - Date.now()) / 1000))));
    if (done(result) || Date.now() >= end) return result;
  }
}

async function main() {
  if (opt.help || !command) return console.log(USAGE);

  if (command === 'serve') {
    const { Store } = await import('../src/store.js');
    const { Hub } = await import('../src/hub.js');
    const { createHubServer } = await import('../src/server.js');
    const { createWebhook } = await import('../src/webhook.js');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    process.umask(0o077);
    const secretFile = env.MUSE_NOTIFY_WEBHOOK_SECRET_FILE;
    const webhook = env.MUSE_NOTIFY_WEBHOOK_URL
      ? createWebhook({
          url: env.MUSE_NOTIFY_WEBHOOK_URL,
          secret: secretFile ? readFileSync(secretFile, 'utf8').trim() : undefined,
          log: console.log,
        })
      : undefined;
    const store = new Store(join(dataDir, 'queue.db'));
    const hub = new Hub(store, { onMessage: (message) => webhook?.(message) });
    const server = createHubServer({ hub, dataDir, allowCidrs: env.MUSE_NOTIFY_ALLOW_CIDRS });
    const host = opt.host ?? '127.0.0.1';
    const port = Number(opt.port ?? 4665);
    server.listen(port, host, () => console.log(`muse-notify listening on ${host}:${port}`));
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));
    return;
  }

  if (command === 'token') {
    const auth = await import('../src/auth.js');
    const [action, name, role] = args;
    if (action === 'add') {
      auth.addToken(dataDir, need(name, 'name'), need(role, 'role'), need(opt.out, '--out'));
      return console.log(`token for ${name} (${role}) written to ${opt.out}`);
    }
    if (action === 'remove') return auth.removeToken(dataDir, need(name, 'name'));
    return print(auth.readTokens(dataDir).map(({ name, roles }) => ({ name, roles })));
  }

  if (command === 'runner') {
    const { createClient } = await import('../src/client.js');
    const { Runner } = await import('../src/runner.js');
    const config = JSON.parse(readFileSync(need(opt.config, '--config'), 'utf8'));
    const call = createClient({ url: config.url, tokenFile: config.tokenFile });
    const runner = new Runner(config, call, { stateDir: env.MUSE_NOTIFY_STATE ?? config.stateDir ?? join(dataDir, 'runner') });
    console.log(`muse-notify runner for ${Object.keys(runner.config.agents).join(', ')} in ${Object.keys(runner.config.workdirs).join(', ')}`);
    return runner.loop();
  }

  const call = await client();
  const { inlinePaths } = await import('../src/attachments.js');
  const attachDirs = env.MUSE_NOTIFY_ATTACH_DIRS?.split(':').filter(Boolean);
  const attached = opt.file && inlinePaths(opt.file.map((path) => ({ path })), attachDirs);
  if (command === 'mcp') {
    const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
    const { createMcpServer } = await import('../src/mcp.js');
    return createMcpServer((opt.role ?? 'send').split(','), call, { local: true, attachDirs }).connect(new StdioServerTransport());
  }
  if (command === 'notify') {
    return print(await call('send', { kind: 'notify', title: need(args[0], 'title'), body: opt.body, priority: opt.priority, attachments: attached }));
  }
  if (command === 'ask') {
    const { id } = await call('send', { kind: 'ask', title: need(args[0], 'question'), body: opt.body, priority: opt.priority ?? 'high', attachments: attached });
    return print(await waiting(Number(opt.wait ?? 600), (s) => call('status', { id, wait_seconds: s }), (m) => m.answered_at));
  }
  if (command === 'status') {
    const id = need(args[0], 'id');
    return print(await waiting(Number(opt.wait ?? 0), (s) => call('status', { id, wait_seconds: s }), (m) => m.kind !== 'ask' || m.answered_at));
  }
  if (command === 'inbox') {
    return print(await waiting(Number(opt.wait ?? 0), (s) => call('next', { wait_seconds: s }), (list) => list.length));
  }
  if (command === 'ack') {
    need(args[0], 'id');
    for (const id of args) print(await call('ack', { id }));
    return;
  }
  if (command === 'answer') {
    return print(await call('answer', { id: need(args[0], 'id'), text: need(args[1], 'text'), from_owner: opt['from-owner'] }));
  }
  if (command === 'attachment') {
    const file = await call('get_attachment', { id: need(args[0], 'id') });
    if (!file.data) return print(file);
    writeFileSync(need(opt.out, '--out'), Buffer.from(file.data, 'base64'), { mode: 0o600, flag: 'wx' });
    return console.log(`saved ${file.name} to ${opt.out}`);
  }
  if (command === 'call') return print(await call(need(args[0], 'operation'), args[1] ? JSON.parse(args[1]) : {}));
  throw new Error(`unknown command: ${command}`);
}

main().catch((error) => {
  console.error(`muse-notify: ${error.message}`);
  process.exit(1);
});

#!/usr/bin/env node
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const USAGE = `muse-notify <command>

Hub:
  serve [--host 127.0.0.1] [--port 4665]
  token add <name> <send|receive|control|receive,control|runner> --out <file>
  token list | token remove <name>

Clients (MUSE_NOTIFY_URL, MUSE_NOTIFY_TOKEN_FILE or --url, --token-file):
  mcp [--role send]                     MCP over stdio; --role send | receive,control
  ping [session_id] [status]            status: done (default), failed, blocked, question.
                                        The id defaults to $CLAUDE_CODE_SESSION_ID or a hook's JSON on stdin.
  pings [--wait 0] [--every <s>]        receiver: new pings; --every keeps checking and prints each
  ack <id>...                           receiver
  call <operation> [json]               e.g. call session_status '{"id":"..."}'

Runner (on every host that may start or show sessions):
  runner --config <file>

Data directory of the hub: MUSE_NOTIFY_DATA (default ./data)`;

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    host: { type: 'string' }, port: { type: 'string' }, out: { type: 'string' }, url: { type: 'string' },
    'token-file': { type: 'string' }, role: { type: 'string' }, config: { type: 'string' },
    wait: { type: 'string' }, every: { type: 'string' }, help: { type: 'boolean' },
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

// The session id a Claude Code hook passes as JSON on stdin.
async function hookSessionId() {
  if (process.stdin.isTTY) return undefined;
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  try {
    return JSON.parse(input).session_id;
  } catch {
    return undefined;
  }
}

async function main() {
  if (opt.help || !command) return console.log(USAGE);

  if (command === 'serve') {
    const { Store } = await import('../src/store.js');
    const { Hub } = await import('../src/hub.js');
    const { createHubServer } = await import('../src/server.js');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    process.umask(0o077);
    const hub = new Hub(new Store(join(dataDir, 'queue.db')));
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
  if (command === 'mcp') {
    const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
    const { createMcpServer } = await import('../src/mcp.js');
    const server = createMcpServer((opt.role ?? 'send').split(','), call, { sessionId: env.CLAUDE_CODE_SESSION_ID });
    return server.connect(new StdioServerTransport());
  }
  if (command === 'ping') {
    const session_id = args[0] ?? env.CLAUDE_CODE_SESSION_ID ?? (await hookSessionId());
    return print(await call('ping', { session_id: need(session_id, 'session_id'), status: args[1] ?? 'done' }));
  }
  if (command === 'pings') {
    if (!opt.every) {
      const end = Date.now() + Number(opt.wait ?? 0) * 1000;
      let list;
      do list = await call('pings', { wait_seconds: Math.max(0, Math.min(50, Math.ceil((end - Date.now()) / 1000))) });
      while (!list.length && Date.now() < end);
      return print(list);
    }
    const pause = Math.max(1, Number(opt.every)) * 1000;
    for (;;) {
      try {
        for (const ping of await call('pings')) console.log(JSON.stringify(ping));
      } catch (error) {
        console.error(`muse-notify: ${error.message}`);
      }
      await new Promise((r) => setTimeout(r, pause));
    }
  }
  if (command === 'ack') {
    need(args[0], 'id');
    for (const id of args) print(await call('ack', { id: Number(id) }));
    return;
  }
  if (command === 'call') return print(await call(need(args[0], 'operation'), args[1] ? JSON.parse(args[1]) : {}));
  throw new Error(`unknown command: ${command}`);
}

main().catch((error) => {
  console.error(`muse-notify: ${error.message}`);
  process.exit(1);
});

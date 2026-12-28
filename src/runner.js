// Runs on a host that may start sessions. It connects out to the hub and only executes what its own config allows:
// the hub cannot name a binary, a path, a flag or a permission mode.
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ADAPTERS } from './adapters.js';
import { parseAttachments } from './attachments.js';
import { listOpen, typeInto } from './open-sessions.js';
import { fetchUsage } from './usage.js';
import { NAME_PATTERN } from './sessions.js';

const run = promisify(execFile);
const UNSAFE_PERMISSIONS = ['bypassPermissions', 'danger-full-access'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function loadConfig(config) {
  if (!config.url || !config.tokenFile) throw new Error('runner config needs url and tokenFile');
  if (!Object.keys(config.workdirs ?? {}).length) throw new Error('runner config needs at least one entry in workdirs');
  const agents = Object.entries(config.agents ?? {}).map(([key, agent]) => {
    const adapter = ADAPTERS[agent.type];
    if (!adapter) throw new Error(`agent ${key}: type must be one of ${Object.keys(ADAPTERS).join(', ')}`);
    for (const value of [agent.permissionMode, agent.sandbox]) {
      if (UNSAFE_PERMISSIONS.includes(value)) throw new Error(`agent ${key}: ${value} is not allowed for remotely started sessions`);
    }
    const modes = agent.modes ?? ['headless'];
    if (!modes.every((m) => adapter.modes.includes(m))) throw new Error(`agent ${key}: ${agent.type} supports only ${adapter.modes}`);
    return [key, { ...agent, modes, models: agent.models ?? [], command: agent.command ?? agent.type }];
  });
  if (!agents.length) throw new Error('runner config needs at least one agent');
  if (!['off', 'read', 'control'].includes(config.openSessions ?? 'off')) throw new Error('openSessions must be off, read or control');
  return { maxSessions: 3, timeoutMinutes: 120, openSessions: 'off', ...config, agents: Object.fromEntries(agents) };
}

export class Runner {
  constructor(config, call, { stateDir, log = console.log, tmux = 'tmux' } = {}) {
    this.config = loadConfig(config);
    this.call = call;
    this.log = log;
    this.tmux = tmux;
    this.stateDir = stateDir;
    this.children = new Map();
    this.awaiting = {};
    this.open = [];
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.stateFile = join(stateDir, 'sessions.json');
    this.sessions = existsSync(this.stateFile) ? JSON.parse(readFileSync(this.stateFile, 'utf8')) : {};
  }

  save() {
    writeFileSync(`${this.stateFile}.tmp`, JSON.stringify(this.sessions, null, 2), { mode: 0o600 });
    renameSync(`${this.stateFile}.tmp`, this.stateFile);
  }

  capabilities() {
    const agents = Object.fromEntries(Object.entries(this.config.agents).map(([k, a]) => [k, { type: a.type, models: a.models, modes: a.modes }]));
    return { agents, workdirs: Object.keys(this.config.workdirs), open_sessions: this.config.openSessions, open: this.open ?? [], usage: this.usage ?? undefined };
  }

  /** Open sessions and plan usage, refreshed before every poll. */
  async refresh() {
    if (this.config.usageRemote) this.usage = await fetchUsage(this.config.usageRemote).catch(() => this.usage);
    if (this.config.openSessions === 'off') return;
    const command = Object.values(this.config.agents).find((a) => a.type === 'claude')?.command ?? 'claude';
    const list = await listOpen({ command, tmux: this.tmux, transcript: (id) => this.transcriptText(id) });
    const own = new Set(Object.values(this.sessions).map((s) => s.nativeId));
    this.open = list.filter((s) => !own.has(s.id));
    for (const [id, sentAt] of Object.entries(this.awaiting)) {
      const session = this.open.find((s) => s.id === id);
      if (session && (session.status === 'busy' || Date.now() - sentAt < 10_000)) continue;
      delete this.awaiting[id];
      await this.reportOpen(id, session ? { status: session.status, result: this.transcriptText(id) } : { status: 'gone' });
    }
  }

  async reportOpen(openId, extra) {
    await this.call('runner_report', { open_id: openId, ...extra }).catch((e) => this.log(`report open=${openId} failed: ${e.message}`));
  }

  async sendOpen(id, { text, attachments }) {
    try {
      if (this.config.openSessions !== 'control') throw new Error('this host does not allow writing into open sessions');
      await this.refresh();
      const session = this.open.find((s) => s.id === id);
      if (!session) throw new Error('no such open session');
      if (!session.pane) throw new Error('session does not run in tmux');
      if (!['idle', 'busy'].includes(session.status)) throw new Error(`session needs a human first (status ${session.status})`);
      const { note } = this.saveAttachments(id, attachments);
      await typeInto(session.pane, `muse-${id.slice(0, 8)}`, `[via muse-notify] ${text}${note}`, this.tmux);
      this.awaiting[id] = Date.now();
      this.log(`message typed into open session=${id}`);
    } catch (error) {
      this.log(`send open=${id} refused: ${error.message}`);
      await this.reportOpen(id, { status: 'failed', error: `message not delivered: ${error.message}` });
    }
  }

  async report(id, status, extra = {}) {
    const session = this.sessions[id];
    if (session) {
      session.status = status;
      this.save();
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this.call('runner_report', { session_id: id, status, ...extra });
      } catch (error) {
        this.log(`report session=${id} failed: ${error.message}`);
        if (error.status >= 400 && error.status < 500) return; // the hub will not change its mind
        await sleep(2000 * (attempt + 1));
      }
    }
  }

  saveAttachments(id, list) {
    const files = parseAttachments(list);
    if (!files.length) return { note: '', extraDirs: [] };
    const dir = join(this.stateDir, 'files', id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const lines = files.map((f) => {
      if (f.url) return `- ${f.name}: ${f.url}`;
      const path = join(dir, `${randomUUID().slice(0, 8)}-${f.name}`);
      writeFileSync(path, f.data, { mode: 0o600 });
      return `- ${path}`;
    });
    return { note: `\n\nAttached files:\n${lines.join('\n')}`, extraDirs: [dir] };
  }

  async handle(command) {
    const id = command.session_id;
    try {
      if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('bad session id');
      if (command.type === 'send_open') await this.sendOpen(id, command);
      else if (command.type === 'start') await this.start(id, command);
      else if (command.type === 'send') await this.send(id, command);
      else if (command.type === 'stop') await this.stop(id);
    } catch (error) {
      this.log(`${command.type} session=${id} refused or failed: ${error.message}`);
      // A follow-up that could not be delivered leaves the session as it was.
      const session = command.type === 'send' ? this.sessions[id] : undefined;
      if (session) await this.report(id, session.status, { error: `message not delivered: ${error.message}` });
      else await this.report(id, 'failed', { error: error.message });
    }
  }

  async start(id, { agent, model, name, workdir, mode, task, attachments }) {
    const config = this.config.agents[agent];
    if (!config || !Object.hasOwn(this.config.agents, agent)) throw new Error('agent not allowed on this host');
    if (!Object.hasOwn(this.config.workdirs, workdir)) throw new Error('workdir not allowed on this host');
    if (!config.modes.includes(mode)) throw new Error('mode not allowed');
    if (model && !config.models.includes(model)) throw new Error('model not allowed');
    if (!NAME_PATTERN.test(name)) throw new Error('bad session name');
    if (this.sessions[id]) throw new Error('session already exists');
    const active = Object.values(this.sessions).filter((s) => ['running', 'waiting'].includes(s.status) || (s.mode === 'remote' && s.status === 'idle'));
    if (active.length >= this.config.maxSessions) throw new Error(`this host already runs ${active.length} sessions`);
    const session = { agent, model, name, workdir, mode, status: 'running', nativeId: config.type === 'claude' ? randomUUID() : null };
    this.sessions[id] = session;
    this.save();
    const { note, extraDirs } = this.saveAttachments(id, attachments);
    this.log(`start session=${id} agent=${agent} mode=${mode} workdir=${workdir}`);
    if (mode === 'remote') {
      const argv = ADAPTERS[config.type].remote({ config, model, name, nativeId: session.nativeId, prompt: task + note, extraDirs });
      // tmux runs a multi-argument command directly, without a shell.
      session.sentAt = Date.now();
      await run(this.tmux, ['new-session', '-d', '-s', `muse-${id.slice(0, 8)}`, '-c', this.config.workdirs[workdir], '-x', '200', '-y', '50', config.command, ...argv]);
      return this.report(id, 'running');
    }
    this.turn(id, task + note, extraDirs, false);
  }

  /** One headless turn in the background; follow-ups resume the same conversation. */
  turn(id, prompt, extraDirs, resume) {
    const session = this.sessions[id];
    const config = this.config.agents[session.agent];
    const adapter = ADAPTERS[config.type];
    const { args, stdin } = adapter.turn({ config, model: session.model, name: session.name, nativeId: session.nativeId, resume, prompt, extraDirs });
    // Without these variables the CLIs use the subscription login and cannot run up an API bill.
    const env = { ...process.env };
    if (!config.allowApiKeys) for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY']) delete env[key];
    const child = spawn(config.command, args, { env, cwd: this.config.workdirs[session.workdir], detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.children.set(id, child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout = (stdout + d).slice(-5_000_000)));
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-2000)));
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
    const timer = setTimeout(() => this.kill(child), this.config.timeoutMinutes * 60_000);
    const done = (code, spawnError) => {
      clearTimeout(timer);
      if (this.children.get(id) !== child) return;
      this.children.delete(id);
      if (session.status === 'stopped') return;
      const out = spawnError ? { error: spawnError } : adapter.parse(stdout);
      if (out.nativeId) session.nativeId = out.nativeId;
      const failed = out.error !== undefined || code !== 0;
      this.log(`turn ended session=${id} code=${code} failed=${failed}`);
      this.report(id, failed ? 'failed' : 'idle', { result: out.result, error: failed ? (out.error ?? stderr.trim()) || `exit ${code}` : undefined });
    };
    child.on('error', (error) => done(1, `cannot run ${config.command}: ${error.code}`));
    child.on('close', (code) => done(code));
  }

  kill(child) {
    try {
      process.kill(-child.pid, 'SIGTERM'); // the whole process group of this session
    } catch {}
  }

  async claudeAgents(command) {
    const { stdout } = await run(command, ['agents', '--json'], { maxBuffer: 4 * 1024 * 1024 });
    return JSON.parse(stdout);
  }

  async send(id, { text, attachments }) {
    const session = this.sessions[id];
    if (!session) throw new Error('unknown session on this host');
    const { note, extraDirs } = this.saveAttachments(id, attachments);
    if (session.mode === 'headless') {
      if (this.children.has(id)) throw new Error('session is still working');
      if (!session.nativeId) throw new Error('session cannot be resumed');
      session.status = 'running';
      this.save();
      return this.turn(id, text + note, extraDirs, true);
    }
    const state = (await this.claudeAgents(this.config.agents[session.agent].command)).find((a) => a.sessionId === session.nativeId);
    if (!state) throw new Error('remote session has ended');
    // Typing into a permission dialog would answer it. Only type when the session is at its prompt or working.
    if (!['idle', 'busy'].includes(state.status)) throw new Error(`session needs a human first (status ${state.status})`);
    const target = `muse-${id.slice(0, 8)}`;
    const clean = (text + note).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
    await run(this.tmux, ['set-buffer', '-b', target, '--', clean]);
    await run(this.tmux, ['paste-buffer', '-p', '-d', '-b', target, '-t', target]);
    await sleep(500);
    await run(this.tmux, ['send-keys', '-t', target, 'Enter']);
    session.sentAt = Date.now();
    await this.report(id, 'running');
  }

  async stop(id) {
    const session = this.sessions[id];
    if (!session) return;
    session.status = 'stopped';
    this.save();
    const child = this.children.get(id);
    if (child) this.kill(child);
    if (session.mode === 'remote') await run(this.tmux, ['kill-session', '-t', `=muse-${id.slice(0, 8)}`]).catch(() => {});
    this.log(`stopped session=${id}`);
  }

  /** The last assistant text in Claude Code's transcript of a remote session. */
  transcriptText(nativeId) {
    const root = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects');
    if (!existsSync(root)) return undefined;
    const file = readdirSync(root).map((d) => join(root, d, `${nativeId}.jsonl`)).find((f) => existsSync(f));
    if (!file) return undefined;
    for (const line of readFileSync(file, 'utf8').trimEnd().split('\n').reverse()) {
      try {
        const entry = JSON.parse(line);
        const text = entry.type === 'assistant' && entry.message?.content?.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
        if (text) return text;
      } catch {}
    }
  }

  async watchRemote() {
    for (const [id, session] of Object.entries(this.sessions)) {
      if (session.mode !== 'remote' || ['stopped', 'failed'].includes(session.status)) continue;
      const alive = await run(this.tmux, ['has-session', '-t', `=muse-${id.slice(0, 8)}`]).then(() => true, () => false);
      if (!alive) {
        await this.report(id, 'failed', { error: 'the session ended', result: this.transcriptText(session.nativeId) });
        continue;
      }
      const state = (await this.claudeAgents(this.config.agents[session.agent]?.command ?? 'claude').catch(() => []))
        .find((a) => a.sessionId === session.nativeId);
      const quiet = Date.now() - (session.sentAt ?? 0);
      if (quiet < 10_000) continue;
      if (!state) {
        // Alive in tmux but not yet a Claude session: usually a start-up dialog such as "Trust this folder?".
        if (quiet > 30_000 && session.status !== 'waiting') {
          await this.report(id, 'waiting', { error: `needs a human: run "tmux attach -t muse-${id.slice(0, 8)}" on the host` });
        }
        continue;
      }
      const status = state.status === 'busy' ? 'running' : state.status === 'idle' ? 'idle' : 'waiting';
      if (status !== session.status) await this.report(id, status, { result: status === 'idle' ? this.transcriptText(session.nativeId) : undefined });
    }
  }

  async recover() {
    for (const [id, session] of Object.entries(this.sessions)) {
      if (session.mode === 'headless' && session.status === 'running') {
        await this.report(id, 'failed', { error: 'the runner was restarted during this turn' });
      }
    }
  }

  async loop(signal) {
    await this.recover();
    const watcher = setInterval(() => this.watchRemote().catch((e) => this.log(`watch failed: ${e.message}`)), 10_000);
    while (!signal?.aborted) {
      try {
        await this.refresh().catch((e) => this.log(`refresh failed: ${e.message}`));
        const commands = await this.call('runner_poll', { capabilities: this.capabilities(), wait_seconds: 15 }, signal);
        for (const command of commands) await this.handle(command);
      } catch (error) {
        if (signal?.aborted) break;
        this.log(`hub unreachable: ${error.message}`);
        await sleep(10_000);
      }
    }
    clearInterval(watcher);
  }
}

// Sessions the assistant starts on allowlisted hosts. The hub only keeps state and hands commands to runners; the
// runner on each host decides what may actually be executed.
import { randomUUID } from 'node:crypto';
import { parseAttachments } from './attachments.js';
import { HubError } from './errors.js';
import { redact } from './redact.js';

export const STATUSES = ['queued', 'running', 'idle', 'waiting', 'failed', 'stopped'];
export const NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,59}$/u;
const ONLINE_MS = 2 * 60_000;
const START_EXPIRY_MS = 10 * 60_000;
const RESULT_LIMIT = 100_000;
const iso = (ms) => new Date(ms).toISOString();

function text(value, name, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new HubError(400, `${name}: 1-${max} characters`);
  return value;
}

export class Sessions {
  constructor(store) {
    this.store = store;
    this.db = store.db;
    this.events = store.events;
    this.now = store.now;
    this.hosts = new Map();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, host TEXT NOT NULL, agent TEXT NOT NULL, model TEXT, name TEXT NOT NULL,
        workdir TEXT NOT NULL, mode TEXT NOT NULL, status TEXT NOT NULL, task TEXT NOT NULL,
        result TEXT, error TEXT, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS commands (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, host TEXT NOT NULL, session_id TEXT NOT NULL,
        type TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL
      );`);
  }

  listHosts() {
    return [...this.hosts].map(([host, { seen, capabilities }]) => ({ host, online: this.now() - seen < ONLINE_MS, ...capabilities }));
  }

  /** Sessions people have open on the hosts, as their runners last saw them. */
  openSessions() {
    return this.listHosts().filter((h) => h.online).flatMap((h) =>
      (h.open ?? []).map(({ pane, ...s }) => ({ ...s, host: h.host, writable: h.open_sessions === 'control' && Boolean(pane) })));
  }

  findOpen(id) {
    return this.openSessions().find((s) => s.id === id);
  }

  usage() {
    return [...this.hosts.values()].sort((a, b) => b.seen - a.seen).find((h) => h.capabilities.usage)?.capabilities.usage;
  }

  start({ host, agent, model, name, workdir, mode = 'headless', task, attachments }, createdBy) {
    const known = this.hosts.get(host);
    if (!known || this.now() - known.seen >= ONLINE_MS) throw new HubError(409, 'host unknown or offline (see list_hosts)');
    const agents = known.capabilities.agents ?? {};
    const allowed = Object.hasOwn(agents, agent) ? agents[agent] : null;
    if (!allowed) throw new HubError(400, `agent not allowed on ${host}`);
    if (!known.capabilities.workdirs?.includes(workdir)) throw new HubError(400, `workdir not allowed on ${host}`);
    if (!allowed.modes.includes(mode)) throw new HubError(400, `mode not allowed for ${agent}`);
    const chosen = model ?? allowed.models[0] ?? null;
    if (chosen && !allowed.models.includes(chosen)) throw new HubError(400, `model not allowed for ${agent}`);
    text(task, 'task', 16_000);
    const id = randomUUID();
    const label = name ?? `${agent}-${id.slice(0, 8)}`;
    if (!NAME_PATTERN.test(label)) throw new HubError(400, 'name: letters, digits, spaces . _ - (max 60)');
    parseAttachments(attachments);
    const now = this.now();
    this.db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)')
      .run(id, host, agent, chosen, label, workdir, mode, 'queued', redact(task), createdBy, now, now);
    this.queue(host, id, 'start', { agent, model: chosen, name: label, workdir, mode, task, attachments });
    return this.get(id);
  }

  queue(host, sessionId, type, payload) {
    this.db.prepare('INSERT INTO commands (host, session_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(host, sessionId, type, JSON.stringify(payload), this.now());
    this.events.emit('command');
  }

  row(id) {
    this.expire();
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(String(id));
    if (!row) throw new HubError(404, 'no such session');
    return row;
  }

  get(id) {
    const { created_at, updated_at, ...row } = this.row(id);
    const pending = this.db.prepare("SELECT COUNT(*) AS n FROM commands WHERE session_id = ? AND type = 'send'").get(row.id).n;
    return { ...row, pending_messages: pending, created_at: iso(created_at), updated_at: iso(updated_at) };
  }

  list() {
    this.expire();
    return this.db.prepare('SELECT id, host, agent, model, name, workdir, mode, status, updated_at FROM sessions ORDER BY updated_at DESC LIMIT 50')
      .all().map((row) => ({ ...row, updated_at: iso(row.updated_at) }));
  }

  send({ id, text: message, attachments }) {
    const open = this.findOpen(String(id));
    if (open) {
      if (!open.writable) throw new HubError(409, 'this session is read only (not in tmux, or the host allows reading only)');
      text(message, 'text', 8000);
      parseAttachments(attachments);
      this.queue(open.host, open.id, 'send_open', { text: message, attachments });
      return { ...open, message: 'queued' };
    }
    const session = this.row(id);
    if (session.status === 'stopped') throw new HubError(409, 'session is stopped');
    text(message, 'text', 16_000);
    parseAttachments(attachments);
    this.queue(session.host, session.id, 'send', { text: message, attachments });
    return this.get(id);
  }

  stop({ id }) {
    const session = this.row(id);
    const unstarted = this.db.prepare("SELECT 1 FROM commands WHERE session_id = ? AND type = 'start'").get(session.id);
    this.db.prepare('DELETE FROM commands WHERE session_id = ?').run(session.id);
    if (!unstarted) this.queue(session.host, session.id, 'stop', {});
    this.update(session.id, { status: 'stopped' });
    return this.get(id);
  }

  update(id, { status, result, error }) {
    this.db.prepare('UPDATE sessions SET status = ?, result = COALESCE(?, result), error = ?, updated_at = ? WHERE id = ?')
      .run(status, result ?? null, error ?? null, this.now(), id);
    this.events.emit(`session:${id}`);
    this.events.emit('command');
  }

  expire() {
    const stale = this.db.prepare("SELECT session_id FROM commands WHERE type = 'start' AND created_at < ?").all(this.now() - START_EXPIRY_MS);
    for (const { session_id } of stale) {
      this.db.prepare('DELETE FROM commands WHERE session_id = ?').run(session_id);
      this.update(session_id, { status: 'failed', error: 'the host did not pick up the start within 10 minutes' });
    }
  }

  seen(host, capabilities) {
    this.hosts.set(host, { seen: this.now(), capabilities });
  }

  /** Commands this host may run now. Headless follow-ups wait for the current turn; nothing is typed into a dialog. */
  take(host) {
    this.expire();
    const rows = this.db.prepare('SELECT c.*, s.mode, s.status FROM commands c LEFT JOIN sessions s ON s.id = c.session_id WHERE c.host = ? ORDER BY c.seq').all(host);
    const busy = new Set();
    const out = [];
    for (const row of rows) {
      if (row.type === 'send') {
        const ready = row.mode === 'remote' ? ['idle', 'running'] : ['idle', 'failed'];
        if (busy.has(row.session_id) || !ready.includes(row.status)) continue;
      }
      busy.add(row.session_id);
      this.db.prepare('DELETE FROM commands WHERE seq = ?').run(row.seq); // at most once: never run a command twice
      if (!['stop', 'send_open'].includes(row.type)) this.update(row.session_id, { status: 'running' });
      out.push({ type: row.type, session_id: row.session_id, ...JSON.parse(row.payload) });
    }
    return out;
  }

  reportOpen(host, { open_id, status, result, error }) {
    const known = this.openSessions().find((s) => s.id === open_id && s.host === host);
    const name = known?.name ?? String(open_id).slice(0, 8);
    this.store.add({
      kind: 'result', sender: host, priority: error ? 'high' : 'normal',
      title: `${name}: ${error ? 'message not delivered' : 'reply'}`.slice(0, 200),
      body: String(error ?? result ?? '').slice(-8000),
      meta: { session_id: open_id, status: String(status).slice(0, 20) },
    });
    return { ok: true };
  }

  /** A runner reports on its own sessions. Finished turns land in the assistant's inbox. */
  report(host, { session_id, open_id, status, result, error }) {
    if (open_id) return this.reportOpen(host, { open_id, status, result, error });
    const session = this.row(session_id);
    if (session.host !== host) throw new HubError(404, 'no such session');
    if (!STATUSES.includes(status)) throw new HubError(400, 'unknown status');
    if (session.status === 'stopped') return this.get(session_id);
    const clip = (value) => (typeof value === 'string' ? redact(value).slice(0, RESULT_LIMIT) : undefined);
    const next = { status, result: clip(result), error: clip(error)?.slice(0, 2000) };
    const changed = status !== session.status || (next.result && next.result !== session.result);
    this.update(session_id, next);
    if (changed && ['idle', 'failed', 'waiting'].includes(status)) {
      const outcome = { idle: 'success', failed: 'failed', waiting: 'needs_input' }[status];
      this.store.add({
        kind: 'result', sender: host, priority: status === 'idle' ? 'normal' : 'high',
        title: `${session.name}: ${outcome.replace('_', ' ')}`.slice(0, 200),
        body: (next.result ?? next.error ?? '').slice(0, 8000),
        meta: { session_id, agent: session.agent, status: outcome },
      });
    }
    return this.get(session_id);
  }
}

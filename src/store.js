import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { parseAttachments } from './attachments.js';
import { HubError } from './errors.js';
import { redact } from './redact.js';

export const KINDS = ['notify', 'ask', 'result'];
export const PRIORITIES = ['low', 'normal', 'high'];

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

function publicMessage(row) {
  return {
    id: row.id,
    kind: row.kind,
    priority: row.priority,
    sender: row.sender,
    title: row.title,
    body: row.body,
    ...(row.meta ? JSON.parse(row.meta) : {}),
    created_at: iso(row.created_at),
    delivered_at: iso(row.delivered_at),
    acked_at: iso(row.acked_at),
    answer: row.answer,
    answered_by: row.answered_by,
    answered_at: iso(row.answered_at),
  };
}

export class Store {
  constructor(path = ':memory:', { now = Date.now, leaseMs = 5 * 60_000, retentionMs = 30 * 86_400_000 } = {}) {
    this.now = now;
    this.leaseMs = leaseMs;
    this.retentionMs = retentionMs;
    this.events = new EventEmitter().setMaxListeners(0);
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL, kind TEXT NOT NULL, priority TEXT NOT NULL, sender TEXT NOT NULL,
        title TEXT NOT NULL, body TEXT NOT NULL, meta TEXT,
        created_at INTEGER NOT NULL, delivered_at INTEGER, leased_until INTEGER NOT NULL DEFAULT 0,
        acked_at INTEGER, answer TEXT, answered_by TEXT, answered_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY, message_id TEXT NOT NULL, name TEXT NOT NULL, mime_type TEXT, url TEXT, size INTEGER, data BLOB
      );`);
  }

  add({ kind, sender, title, body = '', priority = 'normal', meta, attachments }) {
    if (!KINDS.includes(kind)) throw new HubError(400, 'unknown kind');
    if (!PRIORITIES.includes(priority)) throw new HubError(400, 'unknown priority');
    if (typeof title !== 'string' || !title.trim() || title.length > 200) throw new HubError(400, 'title: 1-200 characters');
    if (typeof body !== 'string' || body.length > 8000) throw new HubError(400, 'body: at most 8000 characters');
    const metaJson = meta ? redact(JSON.stringify(meta)) : null;
    if (metaJson && metaJson.length > 4000) throw new HubError(400, 'details too large');
    const files = parseAttachments(attachments);
    this.prune();
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO messages (id, kind, priority, sender, title, body, meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, kind, priority, sender, redact(title), redact(body), metaJson, this.now());
    const insert = this.db.prepare('INSERT INTO attachments VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (const f of files) insert.run(randomUUID(), id, redact(f.name), f.mime_type, f.url, f.size, f.data);
    this.events.emit('message');
    return this.get(id);
  }

  get(id) {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(String(id));
    if (!row) throw new HubError(404, 'no such message');
    return this.present(row);
  }

  present(row) {
    const files = this.db.prepare('SELECT id, name, mime_type, url, size FROM attachments WHERE message_id = ? ORDER BY rowid').all(row.id);
    return { ...publicMessage(row), ...(files.length ? { attachments: files.map((f) => ({ ...f })) } : {}) };
  }

  attachment(id) {
    const row = this.db.prepare('SELECT * FROM attachments WHERE id = ?').get(String(id));
    if (!row) throw new HubError(404, 'no such attachment');
    return { id: row.id, name: row.name, mime_type: row.mime_type, url: row.url, size: row.size,
      data: row.data ? Buffer.from(row.data).toString('base64') : null };
  }

  /** Hands out unacknowledged messages and leases them, so two receivers do not report the same one. */
  take(limit = 20) {
    const now = this.now();
    const rows = this.db
      .prepare(`SELECT * FROM messages WHERE acked_at IS NULL AND leased_until <= ?
                ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, seq LIMIT ?`)
      .all(now, limit);
    const lease = this.db.prepare('UPDATE messages SET leased_until = ?, delivered_at = COALESCE(delivered_at, ?) WHERE id = ?');
    return rows.map((row) => {
      lease.run(now + this.leaseMs, now, row.id);
      return this.present({ ...row, delivered_at: row.delivered_at ?? now });
    });
  }

  ack(id) {
    this.get(id);
    this.db.prepare('UPDATE messages SET acked_at = COALESCE(acked_at, ?) WHERE id = ?').run(this.now(), id);
    return this.get(id);
  }

  answer(id, text, answeredBy) {
    const message = this.get(id);
    if (message.kind !== 'ask') throw new HubError(400, 'only questions can be answered');
    if (message.answered_at) throw new HubError(409, 'already answered');
    if (typeof text !== 'string' || !text.trim() || text.length > 4000) throw new HubError(400, 'answer: 1-4000 characters');
    const now = this.now();
    this.db
      .prepare('UPDATE messages SET answer = ?, answered_by = ?, answered_at = ?, acked_at = COALESCE(acked_at, ?) WHERE id = ?')
      .run(redact(text), answeredBy, now, now, id);
    this.events.emit(`answer:${id}`);
    return this.get(id);
  }

  /** Resolves with produce() as soon as it yields something, or with its last value after `ms`. */
  async waitFor(event, produce, ms, signal) {
    const first = produce();
    if (first.done || ms <= 0 || signal?.aborted) return first.value;
    return new Promise((resolve, reject) => {
      const finish = (settle, value) => {
        clearTimeout(timer);
        clearInterval(recheck);
        this.events.off(event, check);
        signal?.removeEventListener('abort', abort);
        settle(value);
      };
      const check = () => {
        try {
          const next = produce();
          if (next.done) finish(resolve, next.value);
        } catch (error) {
          finish(reject, error);
        }
      };
      // An aborted waiter must not lease messages nobody will read.
      const abort = () => finish(resolve, first.value);
      const timer = setTimeout(() => finish(resolve, first.value), ms);
      const recheck = setInterval(check, 15_000); // picks up expired leases
      this.events.on(event, check);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  prune() {
    this.db.prepare('DELETE FROM messages WHERE acked_at IS NOT NULL AND acked_at < ?').run(this.now() - this.retentionMs);
    this.db.exec('DELETE FROM attachments WHERE message_id NOT IN (SELECT id FROM messages)');
  }

  close() {
    this.db.close();
  }
}

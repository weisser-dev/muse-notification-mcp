// The queue holds pings only: which session, which state. Details stay in the session.
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { HubError } from './errors.js';

export const PING_STATUSES = ['done', 'failed', 'blocked', 'question'];
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{2,79}$/;
const iso = (ms) => new Date(ms).toISOString();
const present = ({ id, session_id, status, sender, created_at }) => ({ id, session_id, status, from: sender, at: iso(created_at) });

export class Store {
  constructor(path = ':memory:', { now = Date.now, leaseMs = 5 * 60_000, retentionMs = 7 * 86_400_000 } = {}) {
    this.now = now;
    this.leaseMs = leaseMs;
    this.retentionMs = retentionMs;
    this.events = new EventEmitter().setMaxListeners(0);
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS pings (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, status TEXT NOT NULL, sender TEXT NOT NULL,
        created_at INTEGER NOT NULL, leased_until INTEGER NOT NULL DEFAULT 0, acked_at INTEGER
      );`);
  }

  /** A newer ping for a session replaces its unconfirmed one: only the latest state matters. */
  ping({ session_id, status, sender }) {
    if (typeof session_id !== 'string' || !SESSION_ID.test(session_id)) throw new HubError(400, 'session_id: 3-80 letters, digits, _ -');
    if (!PING_STATUSES.includes(status)) throw new HubError(400, `status: ${PING_STATUSES.join(', ')}`);
    this.db.prepare('DELETE FROM pings WHERE (session_id = ? AND sender = ? AND acked_at IS NULL) OR acked_at < ?')
      .run(session_id, sender, this.now() - this.retentionMs);
    const { lastInsertRowid } = this.db.prepare('INSERT INTO pings (session_id, status, sender, created_at) VALUES (?, ?, ?, ?)')
      .run(session_id, status, sender, this.now());
    this.events.emit('ping');
    return present(this.db.prepare('SELECT * FROM pings WHERE id = ?').get(lastInsertRowid));
  }

  /** Hands out unconfirmed pings and leases them, so two receivers do not report the same one. */
  take(limit = 50) {
    const now = this.now();
    const rows = this.db.prepare('SELECT * FROM pings WHERE acked_at IS NULL AND leased_until <= ? ORDER BY id LIMIT ?').all(now, limit);
    const lease = this.db.prepare('UPDATE pings SET leased_until = ? WHERE id = ?');
    for (const row of rows) lease.run(now + this.leaseMs, row.id);
    return rows.map(present);
  }

  ack(id) {
    const { changes } = this.db.prepare('UPDATE pings SET acked_at = COALESCE(acked_at, ?) WHERE id = ?').run(this.now(), Number(id));
    if (!changes) throw new HubError(404, 'no such ping');
    return { id: Number(id), acked: true };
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
      // An aborted waiter must not lease pings nobody will read.
      const abort = () => finish(resolve, first.value);
      const timer = setTimeout(() => finish(resolve, first.value), ms);
      const recheck = setInterval(check, 10_000); // picks up expired leases
      this.events.on(event, check);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  close() {
    this.db.close();
  }
}

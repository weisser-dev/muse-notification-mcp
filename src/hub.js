// The operations of the hub, checked against the caller's roles. HTTP, MCP and CLI all go through here.
import { HubError } from './errors.js';
import { Sessions } from './sessions.js';

export const MAX_WAIT_SECONDS = 600;
export const OPERATIONS = {
  send: ['ping'],
  receive: ['pings', 'ack'],
  control: ['usage', 'list_hosts', 'start_session', 'list_sessions', 'session_status', 'send_message', 'stop_session'],
  runner: ['runner_poll', 'runner_report'],
};
const roleOf = Object.fromEntries(Object.entries(OPERATIONS).flatMap(([role, ops]) => ops.map((op) => [op, role])));
const millis = (value) => Math.min(Math.max(Number(value) || 0, 0), MAX_WAIT_SECONDS) * 1000;

export class Hub {
  constructor(store, { perMinute = 60 } = {}) {
    this.store = store;
    this.sessions = new Sessions(store);
    this.perMinute = perMinute;
    this.recent = new Map();
  }

  limit(client) {
    const now = this.store.now();
    const stamps = (this.recent.get(client.name) ?? []).filter((t) => t > now - 60_000);
    if (stamps.length >= this.perMinute) throw new HubError(429, 'too many requests, wait a minute');
    this.recent.set(client.name, [...stamps, now]);
  }

  async call(client, operation, args = {}, signal) {
    if (!Object.hasOwn(roleOf, operation)) throw new HubError(404, 'not found');
    if (!client.roles.includes(roleOf[operation])) throw new HubError(403, `this token may not ${operation}`);
    const { store, sessions } = this;
    switch (operation) {
      case 'ping':
        this.limit(client);
        return store.ping({ session_id: args.session_id, status: args.status, sender: client.name });
      case 'pings':
        return store.waitFor('ping', () => {
          const pings = signal?.aborted ? [] : store.take();
          const line = pings.length ? sessions.usage()?.line : undefined;
          return { done: pings.length > 0, value: line ? pings.map((p) => ({ ...p, usage: line })) : pings };
        }, millis(args.wait_seconds), signal);
      case 'ack': return store.ack(args.id);
      case 'usage': return sessions.usage() ?? { line: 'no usage reported' };
      case 'list_hosts': return sessions.listHosts().map(({ open, ...host }) => host);
      case 'start_session':
        this.limit(client);
        return sessions.start(args, client.name);
      case 'list_sessions': return { started: sessions.list(), open: sessions.openSessions().map(({ last_reply, ...s }) => s) };
      case 'session_status': {
        const open = sessions.findOpen(String(args.id));
        if (open) return open;
        // Waits while a turn is queued or running.
        return store.waitFor(`session:${args.id}`, () => {
          const session = sessions.get(args.id);
          return { done: !['queued', 'running'].includes(session.status), value: session };
        }, millis(args.wait_seconds), signal);
      }
      case 'send_message':
        this.limit(client);
        return sessions.send(args);
      case 'stop_session': return sessions.stop(args);
      case 'runner_poll': {
        sessions.seen(client.name, args.capabilities ?? {});
        return store.waitFor('command', () => {
          const commands = signal?.aborted ? [] : sessions.take(client.name);
          return { done: commands.length > 0, value: commands };
        }, millis(args.wait_seconds), signal);
      }
      case 'runner_report': return sessions.report(client.name, args);
    }
  }
}

// The operations of the hub, checked against the caller's roles. HTTP, MCP and CLI all go through here.
import { HubError } from './errors.js';
import { Sessions } from './sessions.js';

export const MAX_WAIT_SECONDS = 600;
export const OPERATIONS = {
  send: ['send', 'status'],
  receive: ['next', 'ack', 'answer', 'get_attachment'],
  control: ['usage', 'list_hosts', 'start_session', 'list_sessions', 'session_status', 'send_message', 'stop_session'],
  runner: ['runner_poll', 'runner_report'],
};
const roleOf = Object.fromEntries(Object.entries(OPERATIONS).flatMap(([role, ops]) => ops.map((op) => [op, role])));
const millis = (value) => Math.min(Math.max(Number(value) || 0, 0), MAX_WAIT_SECONDS) * 1000;

export class Hub {
  constructor(store, { onMessage = () => {}, perMinute = 60 } = {}) {
    this.store = store;
    this.sessions = new Sessions(store);
    this.perMinute = perMinute;
    this.recent = new Map();
    const add = store.add.bind(store);
    store.add = (message) => {
      const usage = this.sessions?.usage();
      const stored = add(usage ? { ...message, meta: { ...message.meta, usage } } : message);
      onMessage(stored);
      return stored;
    };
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
      case 'send': {
        this.limit(client);
        const { kind, title, body, priority, meta, attachments } = args;
        return store.add({ kind, title, body, priority, meta, attachments, sender: client.name });
      }
      case 'status': {
        if (store.get(args.id).sender !== client.name) throw new HubError(404, 'no such message');
        return store.waitFor(`answer:${args.id}`, () => {
          const message = store.get(args.id);
          return { done: message.kind !== 'ask' || Boolean(message.answered_at), value: message };
        }, millis(args.wait_seconds), signal);
      }
      case 'next': {
        const count = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
        return store.waitFor('message', () => {
          const messages = signal?.aborted ? [] : store.take(count);
          return { done: messages.length > 0, value: messages };
        }, millis(args.wait_seconds), signal);
      }
      case 'ack': return store.ack(args.id);
      case 'answer': return store.answer(args.id, args.text, args.from_owner === true ? 'owner' : client.name);
      case 'get_attachment': return store.attachment(args.id);
      case 'list_hosts': return sessions.listHosts();
      case 'start_session':
        this.limit(client);
        return sessions.start(args, client.name);
      case 'list_sessions': return { started: sessions.list(), open: sessions.openSessions().map(({ last_reply, ...s }) => s) };
      case 'usage': return sessions.usage() ?? { line: 'no usage reported' };
      case 'session_status': {
        const open = sessions.findOpen(String(args.id));
        if (open) return { ...open, usage: sessions.usage() };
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

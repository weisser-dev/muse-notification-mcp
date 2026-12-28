// Sessions a human already has open on the host (Claude Code, as listed by `claude agents --json`). Follow-ups are
// pasted into their tmux pane, and only while the session is at its prompt or working: never into a dialog.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';

const run = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const parentOf = (pid) => {
  try {
    return Number(/^PPid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))[1]);
  } catch {
    return 0;
  }
};

export async function listOpen({ command = 'claude', tmux = 'tmux', transcript = () => undefined } = {}) {
  const { stdout } = await run(command, ['agents', '--json'], { maxBuffer: 4 * 1024 * 1024 });
  const panes = await run(tmux, ['list-panes', '-a', '-F', '#{pane_pid} #{pane_id}'])
    .then((r) => new Map(r.stdout.trim().split('\n').map((l) => [Number(l.split(' ')[0]), l.split(' ')[1]])), () => new Map());
  return JSON.parse(stdout).map((a) => {
    let pane;
    for (let pid = a.pid, depth = 0; pid > 1 && depth < 6 && !pane; pid = parentOf(pid), depth++) pane = panes.get(pid);
    return {
      id: a.sessionId, name: a.name ?? a.sessionId.slice(0, 8), status: a.status ?? 'unknown', cwd: a.cwd,
      pane, last_reply: transcript(a.sessionId)?.slice(-600),
    };
  });
}

export async function typeInto(pane, target, text, tmux = 'tmux') {
  const clean = text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  await run(tmux, ['set-buffer', '-b', target, '--', clean]);
  await run(tmux, ['paste-buffer', '-p', '-d', '-b', target, '-t', pane]);
  await sleep(500);
  await run(tmux, ['send-keys', '-t', pane, 'Enter']);
}

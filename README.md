# muse-notification-mcp

A coding agent on your own server is finished, or stuck. Your personal assistant (Meta's Muse, "Nori", or anything that
can run a command) should notice and tell you. This is the smallest thing that does that:

```
agent ── ping(session_id, status) ──▶ hub ◀── pings (long poll, or every 10 s) ── assistant ──▶ you
                                       ▲                                              │
                    runner on the host ┘◀── session_status(session_id) ───────────────┘  reads the details itself
```

A ping is a session id and one of `done`, `failed`, `blocked`, `question`. No report, no attachments, no content: the
details are already in the session, and the assistant reads them there.

## Tools

| Tool             | Role    | Purpose                                                          |
| ---------------- | ------- | ---------------------------------------------------------------- |
| `ping`           | send    | `ping(session_id, status)`, the only tool a coding agent gets    |
| `pings`, `ack`   | receive | New pings, waiting for one; confirm the user was told            |
| `session_status` | control | State and last reply of the session behind a ping                |
| `send_message`   | control | Follow-up or answer to a session                                 |
| `list_sessions`  | control | Sessions started here and sessions you have open                 |
| `list_hosts`, `start_session`, `stop_session` | control | Start Claude Code, Codex or OpenCode on a host |
| `usage`          | control | Claude and Codex 5 h / 7 d utilisation, quest tokens, extra cost |

Unconfirmed pings come back after five minutes. A newer ping for the same session replaces the older one.

## How fast is it?

The hub cannot wake an assistant, so the assistant has to look:

```bash
muse-notify pings --wait 600    # returns the moment a ping arrives; call it again afterwards
muse-notify pings --every 10    # or: keep running, check every 10 seconds, one JSON line per ping
```

If your assistant can only run scheduled tasks, delivery is as fast as its scheduler allows.

## Skill blueprints

The hub only moves pings. These two skills tell each side what to do with them; copy and adapt them.

| Blueprint | For | Install |
| --------- | --- | ------- |
| A: [`skills/claude-codex/SKILL.md`](skills/claude-codex/SKILL.md) | Claude Code, Codex: when and how to ping | `~/.claude/skills/muse-notification/`, Codex `~/.agents/skills/muse-notification/` |
| B: [`skills/muse/SKILL.md`](skills/muse/SKILL.md) | Muse or another assistant: watch, read, tell the user, confirm | wherever your assistant loads skills; replace `MN` with your command |

Blueprint B needs a standing task on the assistant's side. An assistant that only looks once gets only what was
already waiting.

## Run the hub

Node 24+:

```bash
npm ci
export MUSE_NOTIFY_DATA=/var/lib/muse-notify
node bin/muse-notify.js serve                                   # 127.0.0.1:4665
node bin/muse-notify.js token add assistant receive,control --out assistant.token
node bin/muse-notify.js token add claude send --out claude.token
```

Or with the `Dockerfile` (keep `/data` in a volume). Each token is written once to a 0600 file and never printed; the
hub stores its hash. Keep the hub on localhost, or behind TLS on your LAN or tailnet, never on the internet.

## Connect a coding agent

```bash
claude mcp add --scope user muse -e MUSE_NOTIFY_TOKEN_FILE=$HOME/.config/muse-notify/token -- muse-notify mcp
codex mcp add muse --env MUSE_NOTIFY_TOKEN_FILE=$HOME/.config/muse-notify/token -- muse-notify mcp
```

Then install skill blueprint A (below).

A Claude Code hook can ping without the model's help (the session id comes from the hook's stdin). `Stop` fires after
**every** turn, so add it only where that is what you want:

```json
{ "hooks": { "Stop": [{ "hooks": [{ "type": "command",
  "command": "MUSE_NOTIFY_TOKEN_FILE=$HOME/.config/muse-notify/token muse-notify ping >/dev/null" }] }] } }
```

## Connect the assistant

If it can SSH into the server, nothing else has to be exposed. With `MUSE_NOTIFY_TOKEN_FILE` set to its token:

```bash
muse-notify pings --wait 600
muse-notify call session_status '{"id":"<session_id>"}'
muse-notify ack <id>
```

Or as MCP over stdio: `muse-notify mcp --role receive,control`.

## Runner: session details and control

`session_status` and session control need the runner on each host that runs agents. It only makes outgoing requests.

```bash
muse-notify token add buildbox runner --out /etc/muse-notify/runner.token      # token name = host name
cp deploy/runner.example.json /etc/muse-notify/runner.json                     # then edit it
cp deploy/muse-notify-runner.service /etc/systemd/system/ && systemctl enable --now muse-notify-runner
```

- **Open sessions:** `"openSessions": "read"` shows the Claude Code sessions you have open (`claude agents`) with their
  last reply. `"control"` also lets `send_message` type into those running in tmux, marked `[via muse-notify]` and never
  while a dialog is open. Default `off`. Codex and OpenCode offer no such list.
- **Started sessions:** only agents, models and directories from the runner config. `headless` runs one turn and
  resumes the conversation for follow-ups; `remote` (Claude Code, tmux) starts an interactive session with Remote
  Control. When a turn ends, fails or needs a human, the runner pings by itself.
- **Plan usage:** `"usageRemote"` points to the file `good-habits connect --url` writes
  ([good-habits-mcp](https://github.com/weisser-dev/good-habits-mcp)). Pings then carry one usage line.
  `extra cost 0 ct` is stated only when both CLIs use a subscription login, no API key is set and Claude extra usage is
  off; the runner removes API key variables from sessions it starts.

OpenCode is the least exercised: its output parsing was checked against a real run, a whole session was not.

## Security

- One random token per client with fixed roles. A coding agent can only ping.
- Private networks only (`MUSE_NOTIFY_ALLOW_CIDRS`), browser requests refused, logs without bodies or tokens.
- No shell tool. The runner builds argument vectors from its own allowlist and refuses `bypassPermissions` and
  `danger-full-access`.
- **Whoever holds the control token can give orders to your sessions**, with the permissions those sessions have. Use
  `openSessions: "read"` if the assistant should only look.
- Common credential formats are masked in session replies. That is a safety net, not a guarantee.

## What already exists

Looked at in December 2026 from project pages, not installed or audited. If a push to your phone is all you need, use
[NFTY-MCP](https://github.com/harshwasan/NFTY-MCP), [ntfy-mcp](https://glama.ai/mcp/servers/MahdiHedhli/ntfy-mcp) or
[human-mcp](https://github.com/alexfayers/human-mcp). For orchestration alone:
[maniple](https://github.com/Martian-Engineering/maniple), [throng-mcp](https://github.com/Nodge/throng-mcp).

MCP can return images, files and structured results. Versions up to `v0.2.0` carried them through this hub; that was
dropped on purpose, because an assistant that can read the session does not need a second copy.

MIT License

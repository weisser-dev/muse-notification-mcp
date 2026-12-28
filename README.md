# muse-notification-mcp

Two-way MCP bridge between your personal assistant and the coding agents on your own servers: agents report, ask and
return results; the assistant starts sessions, follows them up and collects the outcome.

## The use case

You run Claude Code or Codex sessions on a home server or VPS, often several at once, often for an hour or more. You
also have a personal assistant agent (Meta's Muse, "Nori", or anything else that can run a command or speak MCP) that
can reach you on your phone. Without a connection between the two you either keep checking terminals, or the assistant
keeps polling the server and still tells you late.

This MCP server is that connection, in both directions:

- a task finishes → `report_result` → the assistant tells you
- a session is blocked → `notify`
- a session needs a decision → `ask` → you answer through the assistant → the session continues
- you tell your assistant "have Claude fix the failing test on the build box" → `start_session` → the result comes back

```
 coding agents ── notify / ask / report_result ──▶ ┌───────────┐ ──▶ next_messages / answer ──▶ assistant ──▶ you
                                                   │ hub+queue │ ◀── start_session / send_message
 runner (per host, outbound only) ◀── commands ─── └───────────┘
   └─ claude / codex / opencode sessions ── status and result ──▶
```

## How fast is it, really?

It depends on your assistant, so be clear about this before you rely on it:

| Receiver can…                                   | Delivery                                                  |
| ----------------------------------------------- | --------------------------------------------------------- |
| keep a command or tool call open                | at once: the waiting call returns as the message arrives |
| accept an incoming webhook                      | at once: the hub calls it, then it fetches the message    |
| only run on a schedule                          | at its next run; messages wait in the queue               |

The hub cannot wake an assistant that offers no way in. A held wait (long poll) costs nothing while idle.

## Tools

| Tool             | Role    | Purpose                                                            |
| ---------------- | ------- | ------------------------------------------------------------------ |
| `notify`         | send    | Blocker, error, warning, milestone; links and files                |
| `report_result`  | send    | Task ended: status, summary, links, structured `data`, `error`     |
| `ask`            | send    | Question with optional choices; waits up to 55 s for an answer     |
| `check_answer`   | send    | Delivery state and answer of your own message                      |
| `next_messages`  | receive | Fetch new messages (images inline), waiting for one                |
| `get_attachment` | receive | One attachment as MCP image or resource content                    |
| `ack`, `answer`  | receive | Confirm delivery, answer a question                                |
| `list_hosts`     | control | Which hosts are online and what they allow                         |
| `start_session`  | control | Start Claude Code, Codex or OpenCode with model, name and task     |
| `list_sessions`, `session_status` | control | State and latest result; can wait while working   |
| `send_message`, `stop_session`    | control | Follow up, end                                    |

The token decides the roles. A coding agent (`send`) cannot read the inbox, answer its own question or start sessions.

## What can travel

| Content               | Agent → assistant                                  | How it arrives                                   |
| --------------------- | -------------------------------------------------- | ------------------------------------------------ |
| Text                  | `title`, `body` / `summary` (8,000 characters)     | JSON in a text block                             |
| Links                 | `links`                                            | strings, never opened by the hub                 |
| Structured results    | `data` (JSON object, about 4,000 characters)       | field `data`                                     |
| Status, errors        | `status`: success / partial / failed; `error`      | fields; `failed` raises the priority             |
| Questions             | `ask` with `options` (up to 8)                     | `options`; reply with `answer`                   |
| Images                | attachment                                         | MCP `image` content (up to 1 MB inline)          |
| Files                 | attachment                                         | MCP embedded `resource` via `get_attachment`     |

### Passing images and files

MCP defines image and file content for tool *results*; a tool *call* only takes JSON. So attachments go in as one of:

| Input      | Example                                        | Notes                                                             |
| ---------- | ---------------------------------------------- | ----------------------------------------------------------------- |
| Base64     | `{"name": "shot.png", "data": "iVBOR..."}`     | Works everywhere. Costs the model output tokens: avoid if possible |
| Local path | `{"path": "out/shot.png"}`                     | stdio MCP and CLI only: read on the sender's machine              |
| LAN path   | `{"path": "/mnt/nas/reports/run.pdf"}`         | Same, if the share is mounted there and the directory is allowed  |
| URL        | `{"url": "https://ci.lan.example/shot.png"}`   | Passed on as a reference; the hub never downloads it              |

Paths must resolve (after symlinks) below `MUSE_NOTIFY_ATTACH_DIRS` (colon separated, default: the working directory),
and names that look like credential files are refused. Limits: 10 files, 5 MB each, 10 MB per message. Images are
recognised by their content, not by their name. In the other direction, attachments of `start_session` and
`send_message` are saved on the host and their paths added to the prompt.

## What already exists

Looked at in December 2026, from project pages and search summaries (none of these was installed or audited):

- **Notify or ask a human:** [NFTY-MCP](https://github.com/harshwasan/NFTY-MCP) and
  [ntfy-mcp](https://glama.ai/mcp/servers/MahdiHedhli/ntfy-mcp) (push via ntfy),
  [human-mcp](https://github.com/alexfayers/human-mcp) (a task inbox for the human),
  [omni-notify-mcp](https://npm.io/package/omni-notify-mcp) (many channels). If a push to your phone is all you need,
  use one of these: they are simpler.
- **Orchestrate agents:** [maniple](https://github.com/Martian-Engineering/maniple) (Claude Code and Codex over tmux),
  [claude-opencode-mcp](https://github.com/putuandy/claude-opencode-mcp) (OpenCode sessions with follow-ups),
  [throng-mcp](https://github.com/Nodge/throng-mcp) (one-shot delegation over ACP).
- **Assistant side:** [Agent Relay's Muse guide](https://agentrelay.com/blog/connect-muse-to-agent-relay) connects Muse
  through a hosted relay and a scheduled inbox check, and states that Muse has no incoming webhook.
- **Protocol:** the [MCP tool specification](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)
  defines text, image, audio, resource links, embedded resources and `structuredContent` as result content.

What this project adds: self-hosted and LAN only, an assistant agent (not the phone) as the receiver, one queue for both
directions, and session control with a per-host allowlist. Audio and MCP's own elicitation and task features are not
used; long polling works with every client.

## Run the hub

Docker:

```bash
docker build -t muse-notification-mcp .
docker run -d --name muse-notify --restart unless-stopped \
  -p 127.0.0.1:4665:4665 -v muse-notify-data:/data muse-notification-mcp

docker exec muse-notify muse-notify token add claude send --out /data/claude.token      # one per coding agent
docker exec muse-notify muse-notify token add assistant receive,control --out /data/receiver.token
```

Or with Node 24+: `npm ci && node bin/muse-notify.js serve` (same `token` commands, data in `MUSE_NOTIFY_DATA`).

Each token is written once to a file with mode 0600 and never printed. The hub keeps only its hash.

To reach the hub from other machines, put it behind a TLS reverse proxy on your LAN, or use Tailscale
(`tailscale serve`). Do not publish it on the internet.

## Connect the coding agents

Over HTTP (the token is read from a variable, so it stays out of your shell history):

```bash
TOKEN=$(cat ~/.config/muse-notify/token)
claude mcp add --scope user --transport http muse https://notify.lan.example/mcp --header "Authorization: Bearer $TOKEN"
```

```toml
# ~/.codex/config.toml, with MUSE_NOTIFY_TOKEN exported in the environment
[mcp_servers.muse]
url = "https://notify.lan.example/mcp"
bearer_token_env_var = "MUSE_NOTIFY_TOKEN"
```

Or over stdio, which keeps the token only in its file (`npm install -g github:weisser-dev/muse-notification-mcp`):

```bash
claude mcp add --scope user muse \
  -e MUSE_NOTIFY_URL=https://notify.lan.example -e MUSE_NOTIFY_TOKEN_FILE=$HOME/.config/muse-notify/token \
  -- muse-notify mcp
```

Then copy [`skill/SKILL.md`](skill/SKILL.md) to `~/.claude/skills/muse-notification/` (and `~/.agents/skills/` for
Codex) so the agents know when to speak up.

## Connect the assistant

**It can SSH into the server** (nothing else to expose):

```bash
ssh server docker exec muse-notify muse-notify inbox --wait 600 --token-file /data/receiver.token
ssh server docker exec muse-notify muse-notify ack <id> --token-file /data/receiver.token
ssh server docker exec muse-notify muse-notify answer <id> "yes, merge it" --from-owner --token-file /data/receiver.token
```

**It speaks MCP over stdio:**

```bash
ssh server docker exec -i muse-notify muse-notify mcp --role receive --token-file /data/receiver.token
```

**It accepts webhooks:** set `MUSE_NOTIFY_WEBHOOK_URL` and `MUSE_NOTIFY_WEBHOOK_SECRET_FILE`. The hub POSTs
`{event, id, kind, priority, sender, title, created_at}` with
`X-Muse-Signature: sha256=HMAC(secret, "<X-Muse-Timestamp>.<body>")`. The message body is never sent along. Three
attempts; the message stays in the queue either way.

## Let the assistant start sessions

On every host that may run sessions, install the runner. It only makes outgoing requests to the hub.

```bash
git clone https://github.com/weisser-dev/muse-notification-mcp /opt/muse-notification-mcp
cd /opt/muse-notification-mcp && npm ci --omit=dev
docker exec muse-notify muse-notify token add buildbox runner --out /data/buildbox.token   # on the hub
install -D -m 600 buildbox.token /etc/muse-notify/runner.token                             # on the host
cp deploy/runner.example.json /etc/muse-notify/runner.json                                 # then edit it
cp deploy/muse-notify-runner.service /etc/systemd/system/ && systemctl enable --now muse-notify-runner
```

The token name is the host name shown by `list_hosts`. Give the assistant the control role:
`token add assistant receive,control --out /data/receiver.token`.

- `headless` runs one turn (`claude -p`, `codex exec`, `opencode run`); follow-ups resume the same conversation and
  wait until the current turn has ended.
- `remote` (Claude Code only, needs tmux) opens an interactive session with `--remote-control <name>`, so you can also
  take over in the Claude app. Follow-ups are typed into it, but never while it shows a dialog. A directory that was
  never trusted stops at "Trust this folder?": the session is reported as `waiting` and a human has to confirm.
- When a turn ends, fails or needs a human, a message lands in the assistant's inbox.

OpenCode support is the least exercised: its output parsing was checked against a real run, a complete session through
the runner was not.

## Open sessions and plan usage

Set `"openSessions": "read"` or `"control"` in the runner config (default `off`) to make the Claude Code sessions you
already have open visible: `list_sessions` lists them, `session_status` adds their last reply, and with `control`,
`send_message` types into those running in tmux (marked `[via muse-notify]`, never while a dialog is open). The reply
lands in the inbox. **`control` lets the holder of the control token give orders to sessions with whatever permissions
they already have.** Codex and OpenCode offer no comparable list, so only hub-started sessions of those appear.

With `"usageRemote": "/path/to/remote.json"` (the file `good-habits connect --url` writes) every message carries the
Claude and Codex 5 h / 7 d utilisation, the quest tokens and whether extra cost is possible (`extra_cost_cents: 0` only
when both CLIs use a subscription login, no API key is set and Claude extra usage is off). The runner removes API key
variables from the sessions it starts.

## Security

- One random 256-bit token per client, stored as SHA-256 hash, revocable with `token remove <name>`.
- Requests from outside loopback, private LAN, IPv6 ULA and Tailscale ranges are refused (`MUSE_NOTIFY_ALLOW_CIDRS`).
  Behind a reverse proxy the hub sees the proxy's address, so restrict the client networks in the proxy as well.
- Requests with an `Origin` header are refused: browsers are not clients of this API.
- Logs contain method, path, client name, status. No message text, headers, query strings or tokens.
- Common credential formats are masked before a message is stored. This is a safety net, not a guarantee: agents must
  not send secrets.
- Message text comes from agents that may have read untrusted content. The assistant must treat it as data.
- `answered_by: "owner"` is the assistant's claim, not a proof. Do not use answers to authorise destructive actions.
- The queue is plain SQLite on disk. Confirmed messages are deleted after 30 days.
- 60 messages per minute per client.

Session control:

- There is no command tool. The runner starts only the agents in its config, in directories named there, with listed
  models. The hub cannot supply a binary, path, flag or permission mode; the runner checks every command again.
- Everything runs as argument vectors without a shell; the task goes in over stdin or after `--`.
- `bypassPermissions` and `danger-full-access` are refused. **An agent session can still run commands within its
  permission mode**, so whoever holds the control token can make your host do things. Run the runner as an unprivileged
  user, allow few directories, and pick the mode deliberately.
- Commands are handed out once. A start that a host does not pick up within 10 minutes is dropped.

## Development

```bash
npm ci
npm test
```

MIT License

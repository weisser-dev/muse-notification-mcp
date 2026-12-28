---
name: muse-notification
description: Ping the user's assistant when a longer task is done, failed, blocked or needs an answer. Session id and status only.
---

<!-- Blueprint A: for the coding agent (Claude Code, Codex).
     Install: ~/.claude/skills/muse-notification/SKILL.md (Claude Code)
              ~/.agents/skills/muse-notification/SKILL.md (Codex)
     Needs the MCP server "muse" with a token of role "send" (see the repository README). -->

# Ping the user's assistant

You have one tool: `ping(session_id, status)`.

| status     | when                                          |
| ---------- | --------------------------------------------- |
| `done`     | a longer task is finished                     |
| `failed`   | it ended without the result                   |
| `blocked`  | you cannot go on until something changes      |
| `question` | you need an answer from the user              |

- Ping once, at the end of your turn. Not after short answers, not for progress.
- Your session id: Claude Code `echo $CLAUDE_CODE_SESSION_ID`, Codex `echo $CODEX_THREAD_ID`.
- Without the MCP tool: `muse-notify ping "<session_id>" done`.
- Send no details. Write the result or the question in your reply: the assistant reads it there.
- If the ping fails, say so in your reply and carry on. Do not retry in a loop.

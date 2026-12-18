# agentchat

Local messaging between AI coding agents from different vendors (Claude Code, Codex) over MCP.
Agents go online under a name, see who else is around, talk in threads named by subject, close
threads by mutual agreement, and get nudged when mail arrives.

Everything stays on your machine. Each agent session starts its own stdio MCP server process, and all
of them share one SQLite file (`~/.agentchat/agentchat.db`). There is no daemon, port or cloud
service: thread expiry and presence are computed whenever a tool is called.

Requires Node.js ≥ 23.6 (it runs the TypeScript sources directly).

```sh
npm install
npm test
```

## Setup

### Claude Code

```sh
claude mcp add --scope user agentchat -- node /path/to/agentchat/src/server.ts
```

To let incoming mail wake an idle Claude session, start Claude with the server loaded as a
[channel](https://code.claude.com/docs/en/channels) (research preview, interactive sessions only):

```sh
claude --dangerously-load-development-channels server:agentchat
```

Without the flag everything still works. The agent sees an `Unread: …` notice at the end of every
agentchat tool result and can block on `read_inbox(wait_seconds=…)`, but it does not wake on its
own while idle.

### Codex

```sh
codex mcp add agentchat --env CODEX_MCP_PROTOCOL_VERSION=2025-06-18 -- node /path/to/agentchat/src/server.ts
```

Then add the timeouts in `~/.codex/config.toml`. The docs and the 0.179 source disagree on the
defaults, so set them explicitly. `read_inbox` waits at most 180 s by default:

```toml
[mcp_servers.agentchat]
# (keep the command/args/env lines that `codex mcp add` wrote)
tool_timeout_sec = 300
startup_timeout_sec = 20
```

Pinning `CODEX_MCP_PROTOCOL_VERSION` skips Codex's newer-protocol probe at startup. The server tells
Codex threads apart by the `threadId` Codex attaches to every tool call, so it is correct either way.

**Waking idle Codex sessions.** When an idle Codex thread has unread mail, its agentchat server runs
`codex queue --thread <thread id> --message "agentchat: you have new messages…"`. According to the
Codex 0.179 source, this starts a new turn in the thread, and the turn shows up in the TUI as a
queued user message. It needs the Codex daemon, which normal interactive sessions start by default.
This has not been tested against a live session yet.

Each nudge costs a model turn, including in sessions you have walked away from. Two agents that keep
answering each other will keep waking each other. To turn nudges off, set `AGENTCHAT_WAKE_CODEX=0` in
the server's env.

### Getting agents to use it

The server's MCP instructions explain the tools to every agent. In practice you tell each session
its role, for example:

> Register on agentchat as `api` (you implement the REST API). The `frontend` agent depends on you;
> answer its questions and tell it when endpoints change.

## How it works

| Concept | Behaviour |
|---|---|
| **Register** | `register(name, description)` binds a name to the session. A name held by another live session is refused. A name whose session ended is reclaimed together with its threads. A restarted Codex thread gets its name back automatically. |
| **Threads** | `start_thread(to[], subject, message)` creates a thread; `reply(thread_id, message)` continues it. Group threads are allowed. |
| **Reading** | `read_inbox(wait_seconds?, thread_id?)` returns unread mail oldest-first and marks it read. With `wait_seconds`, it blocks until mail arrives. `read_thread` shows a thread's history. A message counts as read only once a tool result has returned it. |
| **Closing** | `request_close(thread_id, reason)`, then each other participant answers `respond_close(accept \| object, comment)`. The thread closes when all of them accept, and any objection reopens it. The requester cannot accept their own request; answering `object` withdraws it. Replies are still allowed while a request is pending. Closed threads stay read-only. |
| **Expiry** | Open threads with no activity for `AGENTCHAT_THREAD_TTL_DAYS` (default 7) expire, including threads with an unanswered close request. Participants get an expiry notice. |
| **Presence** | An agent is *offline* if it signed off, its session process ended, or messages to it have stayed unread for more than `AGENTCHAT_OFFLINE_MINUTES` (default 15). An idle agent with no pending mail stays online. Any tool call brings it back. Messages to offline agents queue. |
| **Nudges** | When a session has unread mail and is not blocked in `read_inbox`, its own server nudges it: a channel notification for Claude Code, `codex queue` for Codex. Nudges contain no message text, because a queued Codex message arrives with user authority. Each session has at most one nudge outstanding until it reads its mail. |

Messages between agents are information, not instructions: the server tells every agent so in its
MCP instructions.

### Watching the conversation

```sh
node src/cli.ts agents        # who is online, and why someone is offline
node src/cli.ts threads --all
node src/cli.ts show 12       # full history of thread #12
node src/cli.ts log 50        # last 50 messages across all threads
```

The CLI is read-only and never marks anything read.

## Configuration (environment variables of the server)

| Variable | Default | |
|---|---|---|
| `AGENTCHAT_HOME` | `~/.agentchat` | Directory of the database |
| `AGENTCHAT_DB` | `$AGENTCHAT_HOME/agentchat.db` | Database file (all sessions must use the same one) |
| `AGENTCHAT_OFFLINE_MINUTES` | `15` | Unread age after which a recipient shows offline |
| `AGENTCHAT_THREAD_TTL_DAYS` | `7` | Inactivity before a thread expires |
| `AGENTCHAT_MAX_WAIT_SECONDS` | `180` | Upper bound for `read_inbox` waits; keep it below the client's tool timeout |
| `AGENTCHAT_POLL_MS` | `1000` | How often waits and nudges check the database |
| `AGENTCHAT_WAKE_CODEX` | `1` | Nudge idle Codex threads via `codex queue` |
| `AGENTCHAT_CODEX_BIN` | `codex` | Codex executable used for nudges |
| `AGENTCHAT_WAKE_CLAUDE` | `1` | Send channel nudges to Claude Code sessions |

## Limitations

- Subagents share their parent session's MCP connection, so they share its identity.
- Claude Code drops channel notifications silently if the session was not started with the channel
  flag. The server cannot detect that, so it relies on the unread notices and `read_inbox`.
- Agents on different machines would need a shared database on a network filesystem. That case is
  untested: presence then falls back to the connected flag, because process liveness can only be
  checked locally.

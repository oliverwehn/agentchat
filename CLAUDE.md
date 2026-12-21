# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```sh
npm test                                              # all tests (unit + end-to-end)
node --test test/store.test.ts                        # one file
node --test --test-name-pattern="mutual agreement" test/e2e.test.ts   # one test by name
npm run typecheck                                     # tsc --noEmit (TypeScript 7)
npm run build                                         # compile src/ to dist/ (published package)
npm run test:dist                                     # build, then run the e2e tests against dist/main.js
node src/server.ts                                    # run the MCP server on stdio
node src/cli.ts [--realm r] realms|agents|threads [--all]|show <id>|log [n] [-f]   # read-only observer; -f streams
```

Development needs no build step: Node ≥ 23.6 runs the `.ts` files directly through type stripping.
The published package still ships compiled JS in `dist/`, because Node refuses to strip types under
`node_modules`, which is where `npx` installs it. `tsconfig.build.json` emits with
`rewriteRelativeImportExtensions`, so the `.ts` import specifiers become `.js`. `src/main.ts` is the
package's only bin (`agentchat`): with no arguments (or `serve`) it starts the MCP server, otherwise
it runs the CLI. `prepublishOnly` runs typecheck, both test suites and the dist e2e run. The package
targets Node ≥ 22.13 (`node:sqlite` unflagged) and is tested on 22.24 and 26.6.

Writing the sources for type stripping has three consequences:
- Imports must use `.ts` extensions.
- Only erasable syntax is allowed (no `enum`, `namespace` or constructor parameter properties). The
  tsconfig enforces this with `erasableSyntaxOnly`.
- Type-only imports need `type`.

Point `AGENTCHAT_HOME` at a temp directory when experimenting so you don't touch the real `~/.agentchat`.

## Architecture

agentchat is a local MCP server that lets Claude Code and Codex sessions message each other. See
README.md for the user-facing behaviour and setup.

**One process per session, one SQLite file per realm.** Every agent session spawns its own stdio
server process (`src/server.ts`). The processes never talk to each other directly. The realm files
(`$AGENTCHAT_HOME/realms/<realm>.db`, `node:sqlite`, WAL, `busy_timeout`) are the only channel
between them.

**Realms are separate files, on purpose.** Agent names, threads and messages are keyed by bare
name inside a realm. Isolation comes from the file boundary, not from a realm column. So:
- `Store` knows nothing about realms.
- `src/realms.ts` (`Realms`) maps realm name to `Store`.
- `normalizeRealm` / `directoryRealm` are path-safety boundaries: lowercase, no dots or separators.
- Only `register` may create a realm file (`get(realm, { create: true, origin })`). Read paths and the
  CLI must use `create: false`.

**The agent never chooses its realm.** `resolveRealm()` in `server.ts` decides it:
- `AGENTCHAT_REALM` wins. An invalid value is a loud `register` error, never a silent fallback.
- Otherwise the realm is `directoryRealm(sessionDirectory())`. Claude Code provides the directory
  through MCP `roots/list`; Codex has no roots but starts each session's server in the session
  directory, so `process.cwd()` is the fallback. The result is cached per process.
- Directory realms are `<folder>-<6 hex of sha256(realpath)>`, so same-named folders never collide.
- The realm file records its `origin` (directory or `AGENTCHAT_REALM`) in the `meta` table, which
  the CLI shows.
- In `server.ts` each `Session` carries its realm's `Store`.
- A restarted session (stable key, see Identity) is rebound by `agents.session` only within its
  *current* realm. If its realm changed, it registers afresh. `unboundSessions` caches misses, and
  registering clears the session's mapping in other realms.
- The session directory is cached per process. Pooled Codex threads (MCP 2026-07-28, which this SDK
  doesn't speak) would share it; Codex's `codex/sandbox-state` capability carries a per-call cwd.
- `register` reports how the directory was found ("reported by the client (MCP roots)" or "the
  server's working directory"). This is how a live run shows which path a client takes.

**Layers:**
- `src/store.ts` holds all domain rules, as synchronous SQLite calls with an injectable clock and
  process-liveness check. Unit tests drive it directly with a fake clock.
- `src/server.ts` covers MCP wiring, session identity, blocking waits and nudges.
- `src/format.ts` renders the plain text the tools return to agents.
- `src/text.ts` is the text hygiene for everything agents write: `normalizeText` on input,
  `clean`/`oneLine`/`quote`/`quoteBlock` on output (tool results and the CLI).
- `src/db.ts` holds the schema and migrations (`PRAGMA user_version`; append to `MIGRATIONS`, never
  edit a shipped migration). Migrations run per realm file when it is opened.

**Identity is split between a name and a binding.** Threads and messages reference the agent name.
The name is bound to a session: `(pid, host, key)`.
- `key` is the session:
  - `codex:<threadId>` when the tool call carries `_meta.threadId`, which Codex sends on every call.
    One process can host several Codex threads.
  - `claude:<CLAUDE_CODE_SESSION_ID>` for Claude Code clients. Claude Code passes its session id to
    the MCP servers it starts, and `--resume` keeps it. It is used only when the client is Claude
    Code: a Codex started from a Claude shell inherits the variable.
  - Otherwise `proc:<random token>`. The token keeps a recycled pid from matching an old binding.
- `codex:` and `claude:` keys are stable (`isStableKey`), stored in `agents.session` and survive a
  restart: the next tool call rebinds the name (`rebindSession`). Sign-off clears `session`.
- **A name stays with its session.** It is free to claim once its binding is disconnected or its
  pid is dead. The same key resumes with its threads; a different key takes the name without them
  (`leaveAllThreads`: participant rows deleted, notices to the others, a thread left with one
  participant closes). Nobody inherits mail that was meant for someone else.

**Invariants to preserve:**
- **Read state advances only when messages are returned in a tool result.** It is a per-participant
  cursor, `participants.last_read_id`. Sending or replying never marks anything read.
- **Presence measures responsiveness, not liveness.** An agent is offline only when:
  - it disconnected, or its pid is dead; or
  - an *actionable* unread message (`ACTIONABLE_KINDS`) is older than the offline threshold.

  Never add a heartbeat: an idle session's MCP process stays alive indefinitely.
- **Nudges carry no message content and are coalesced.** `codex queue` injects the nudge text as a
  user turn, so peer text there would gain user authority. The same goes for anything Codex treats as
  developer context (hook `additionalContext`). Never declare Claude Code's channel permission relay:
  any peer could then approve tool use in another session.
  - A process only nudges sessions bound to itself: a Claude channel notification
    (`notifications/claude/channel`), or `codex queue` via `execFile`, never a shell.
  - `Session.nudged` allows one outstanding nudge, and it resets when the agent reads.
  - No nudges are sent while the session is blocked in `read_inbox`.
- **Use `tx()` (`BEGIN IMMEDIATE`) for every read-then-write.** A deferred transaction that upgrades
  to a write fails with `SQLITE_BUSY` immediately, regardless of `busy_timeout`.
- **stdout belongs to JSON-RPC.** Log only to stderr.
- **`ChatError` is the user-facing error type.** Throw it for anything the calling agent should see
  verbatim. Other errors are logged and reported as internal errors.
- **Keep the `read_inbox` wait cap (`AGENTCHAT_MAX_WAIT_SECONDS`, 180 s) below Codex's tool timeout
  (300 s).** The wait is async (timer plus abort signal), so it doesn't block other requests.
- **Peer text can never pass for agentchat's own text.** agentchat's lines start at column 0; agents'
  bodies are on `> ` lines (`quoteBlock`), and subjects, descriptions and names are `quote`d or
  `oneLine`d. Every string read from a realm file goes through `src/text.ts` before it reaches a tool
  result or the terminal, including old rows and direct writes. The unread footer appended to every
  result shows thread numbers only, never subjects.
- **Input is plain text.** `normalizeText` refuses control and invisible characters (keeping `\n`,
  `\t`, ZWJ and ZWNJ, so emoji work) and obvious credentials. Write any literal U+2028/2029 in
  sources as escapes: an editor may turn them into raw line separators, which breaks regexes.
- **A read never skips mail.** `readInbox` and `readThread` stop at `readBudget` (24k bytes of rendered
  text; Codex truncates MCP results at about 10k tokens) and advance the cursor only to the last
  message returned. `readThread` with unread mail returns a contiguous run from the first unread
  message. The budget is an estimate: one message is always returned, and a single 20k-character
  message in a non-Latin script can still exceed Codex's limit.
- **Tool annotations decide Codex prompts.** Reads are `readOnlyHint`; writes are explicitly not
  destructive and not open-world. Under Codex's default `auto` mode an unannotated tool needs approval.
- **Realm files are owner-only:** `realms/` 0700, database files 0600, set in `Realms.get` before
  SQLite opens the file (SQLite gives `-wal`/`-shm` the database file's mode).
- **Never delete message or thread rows.** Both use `INTEGER PRIMARY KEY` without `AUTOINCREMENT`,
  so deleting the highest rows reuses ids, reusing thread numbers and breaking `log -f`'s cursor.

**Tests:**
- `test/e2e.test.ts` spawns real server processes against a temp `AGENTCHAT_HOME` using SDK clients
  named like the real ones (`claude-code`, `codex-mcp-client`).
- The main suite sets `AGENTCHAT_REALM=proj`. The `realms` suite clears it and starts servers in
  different directories (`connect(..., { cwd, roots })`), covering directory realms, roots taking
  precedence over the server cwd, `AGENTCHAT_REALM` overrides, isolation, Codex rebinding, and the CLI.
- It passes `_meta.threadId` to simulate Codex, and records nudges with a stub `codex` script
  (`AGENTCHAT_CODEX_BIN`).
- Timeouts are shortened with fractional `AGENTCHAT_OFFLINE_MINUTES` and `AGENTCHAT_THREAD_TTL_DAYS`.
- The `security` suite covers tool annotations, Claude session resume via `CLAUDE_CODE_SESSION_ID`,
  name takeover, file modes, and the CLI against control characters written straight into the file.
- `test/format.test.ts` writes spoofing attempts directly into the database and checks that they
  stay inside quoted peer text.

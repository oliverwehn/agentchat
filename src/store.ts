import { hostname } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import { tx } from './db.ts';
import { ChatError } from './errors.ts';
import { normalizeText } from './text.ts';

export { ChatError };

export type AgentKind = 'claude' | 'codex' | 'other';
export type ThreadStatus = 'open' | 'closing' | 'closed' | 'expired';
export type MessageKind =
  | 'message'
  | 'close_request'
  | 'close_accept'
  | 'close_object'
  | 'close_withdraw'
  | 'closed'
  | 'expired'
  | 'notice';

/** Kinds that expect a reaction. Only these count for presence and trigger nudges. */
export const ACTIONABLE_KINDS: readonly MessageKind[] = ['message', 'close_request', 'close_object'];
const ACTIONABLE_SQL = ACTIONABLE_KINDS.map((k) => `'${k}'`).join(',');

/** Sender name used for messages the system writes itself (closing, expiry, notices). */
export const SYSTEM_SENDER = 'agentchat';
const RESERVED_NAMES = new Set([SYSTEM_SENDER, 'system', 'all', 'everyone']);
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/;
const MAX_BODY = 20_000;
const MAX_SUBJECT = 200;
const MAX_DESCRIPTION = 500;
/** Close reasons and comments. */
const MAX_NOTE = 2_000;
const MAX_RECIPIENTS = 10;

/** Where a name is currently bound: one MCP server process, optionally one Codex thread inside it. */
export interface Binding {
  pid: number;
  host: string;
  /**
   * The session: "codex:<threadId>" when the call carried a Codex thread id, "claude:<sessionId>" for
   * Claude Code (CLAUDE_CODE_SESSION_ID, kept across --resume), else "proc:<token>" for this process.
   * codex: and claude: keys survive restarts; a name stays with its session (see register).
   */
  key: string;
  kind: AgentKind;
  client: string | null;
  codexThread: string | null;
}

export interface Agent {
  name: string;
  description: string;
  kind: AgentKind;
  client: string | null;
  host: string | null;
  pid: number | null;
  binding: string | null;
  codex_thread: string | null;
  /** The binding key if it survives restarts (codex:/claude:), for rebinding; cleared on sign-off. */
  session: string | null;
  connected: number;
  registered_at: number;
  last_seen_at: number;
}

export interface Presence {
  online: boolean;
  /** Why the agent is offline, or empty when online. */
  reason: string;
}

export interface Thread {
  id: number;
  subject: string;
  created_by: string;
  created_at: number;
  last_activity_at: number;
  status: ThreadStatus;
  close_requested_by: string | null;
  closed_at: number | null;
}

export interface Message {
  id: number;
  thread_id: number;
  subject: string;
  sender: string;
  kind: MessageKind;
  body: string;
  created_at: number;
}

export interface Participant {
  agent: string;
  last_read_id: number;
  close_vote: string | null;
}

export interface ThreadSummary extends Thread {
  participants: string[];
  unread: number;
}

export interface StoreOptions {
  offlineAfterMs: number;
  threadTtlMs: number;
  now?: () => number;
  isAlive?: (pid: number, host: string) => boolean;
  /**
   * Upper bound, in rendered UTF-8 bytes, for the messages one read returns (at least one message is
   * always returned). Codex truncates MCP results at about 10k tokens; truncated mail would be marked
   * read unseen.
   */
  readBudget?: number;
  /** Messages (of any kind) one agent may send per hour, and threads it may start per hour: stops runaway loops. */
  maxMessagesPerHour?: number;
  maxThreadsPerHour?: number;
}

const HOUR = 3_600_000;

/** Stable binding keys survive a restart of the session's server process. */
export function isStableKey(key: string): boolean {
  return key.startsWith('codex:') || key.startsWith('claude:');
}

export function processIsAlive(pid: number, host: string): boolean {
  if (host !== hostname()) return true; // cannot check another machine; trust the connected flag
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export class Store {
  readonly db: DatabaseSync;
  readonly offlineAfterMs: number;
  readonly threadTtlMs: number;
  readonly now: () => number;
  readonly isAlive: (pid: number, host: string) => boolean;
  readonly readBudget: number;
  readonly maxMessagesPerHour: number;
  readonly maxThreadsPerHour: number;

  constructor(db: DatabaseSync, opts: StoreOptions) {
    this.db = db;
    this.offlineAfterMs = opts.offlineAfterMs;
    this.threadTtlMs = opts.threadTtlMs;
    this.now = opts.now ?? Date.now;
    this.isAlive = opts.isAlive ?? processIsAlive;
    this.readBudget = opts.readBudget ?? 24_000;
    this.maxMessagesPerHour = opts.maxMessagesPerHour ?? 120;
    this.maxThreadsPerHour = opts.maxThreadsPerHour ?? 20;
  }

  // ---------------------------------------------------------------- agents

  /**
   * Claim a name for a session. A name held by another live, connected session is refused. A name
   * whose session ended can be claimed again: by the same session (same stable key: a resumed Claude
   * Code session or Codex thread) together with its threads; by a different session only without
   * them. The earlier session's threads stay with it: the newcomer is removed from them and the
   * other participants get a notice. So nobody inherits mail that was meant for someone else.
   */
  register(
    rawName: string,
    rawDescription: string,
    b: Binding,
  ): { agent: Agent; resumed: boolean; tookOver: boolean; leftThreads: number } {
    const { name, description } = validateRegistration(rawName, rawDescription);
    return tx(this.db, () => {
      const now = this.now();
      const existing = this.getAgent(name);
      if (existing && existing.connected && !this.sameBinding(existing, b) && this.bindingAlive(existing)) {
        throw new ChatError(`The name "${existing.name}" is in use by another live session. Pick a different name.`);
      }
      const current = this.db
        .prepare('SELECT name FROM agents WHERE pid = ? AND host = ? AND binding = ? AND connected = 1 AND name <> ?')
        .get(b.pid, b.host, b.key, existing?.name ?? name) as { name: string } | undefined;
      if (current) {
        throw new ChatError(
          `This session is already registered as "${current.name}". Sessions sharing one connection (e.g. subagents) ` +
            'share one identity. Call sign_off first if you really want to switch names.',
        );
      }
      const session = isStableKey(b.key) ? b.key : null;
      if (session) {
        // A session maps to at most one name; forget older names it used.
        this.db.prepare('UPDATE agents SET session = NULL WHERE session = ? AND name <> ?').run(session, name);
      }
      const tookOver = existing !== undefined && existing.binding !== b.key;
      const leftThreads = tookOver ? this.leaveAllThreads(existing.name, b) : 0;
      this.db
        .prepare(
          `INSERT INTO agents (name, description, kind, client, host, pid, binding, codex_thread, session, connected, registered_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
           ON CONFLICT(name) DO UPDATE SET
             description = excluded.description, kind = excluded.kind, client = excluded.client,
             host = excluded.host, pid = excluded.pid, binding = excluded.binding, codex_thread = excluded.codex_thread,
             session = excluded.session, connected = 1, registered_at = CASE WHEN binding = excluded.binding
               THEN registered_at ELSE excluded.registered_at END, last_seen_at = excluded.last_seen_at`,
        )
        .run(name, description, b.kind, b.client, b.host, b.pid, b.key, b.codexThread, session, now, now);
      return { agent: this.getAgent(name)!, resumed: existing !== undefined && !tookOver, tookOver, leftThreads };
    });
  }

  /**
   * Remove a name from all its threads because a different session took it over. Active threads get
   * a notice; a thread left with a single participant closes; a pending close request starts over.
   * Returns the number of active threads left.
   */
  private leaveAllThreads(name: string, by: Binding): number {
    const threads = this.db
      .prepare('SELECT t.id, t.status FROM participants p JOIN threads t ON t.id = p.thread_id WHERE p.agent = ?')
      .all(name) as Array<{ id: number; status: ThreadStatus }>;
    const now = this.now();
    let active = 0;
    for (const t of threads) {
      this.db.prepare('DELETE FROM participants WHERE thread_id = ? AND agent = ?').run(t.id, name);
      if (t.status !== 'open' && t.status !== 'closing') continue;
      active++;
      const left = (this.db.prepare('SELECT COUNT(*) AS c FROM participants WHERE thread_id = ?').get(t.id) as { c: number }).c;
      const notice =
        `The name "${name}" was taken over by a different session (${by.client ?? by.kind}), which is not part of this thread. ` +
        `Earlier messages from "${name}" came from the previous session.`;
      if (left < 2) {
        this.db.prepare("UPDATE threads SET status = 'closed', closed_at = ? WHERE id = ?").run(now, t.id);
        this.insertMessage(t.id, SYSTEM_SENDER, 'notice', `${notice} No other participant is left, so the thread is closed.`, now, false);
      } else {
        if (t.status === 'closing') {
          this.db.prepare("UPDATE threads SET status = 'open', close_requested_by = NULL WHERE id = ?").run(t.id);
          this.db.prepare('UPDATE participants SET close_vote = NULL WHERE thread_id = ?').run(t.id);
        }
        this.insertMessage(
          t.id,
          SYSTEM_SENDER,
          'notice',
          notice + (t.status === 'closing' ? ' The pending close request was cancelled; request it again if the thread is done.' : ''),
          now,
          false,
        );
      }
    }
    return active;
  }

  /**
   * Restore the identity of a session whose server process restarted (Codex thread resumed or
   * reconnected, Claude Code session resumed). Returns the agent name, or null if this session never
   * registered here (or signed off).
   */
  rebindSession(key: string, b: Binding): string | null {
    return tx(this.db, () => {
      const agent = this.db
        .prepare('SELECT * FROM agents WHERE session = ? ORDER BY last_seen_at DESC LIMIT 1')
        .get(key) as Agent | undefined;
      if (!agent) return null;
      if (agent.connected && !this.sameBinding(agent, b) && this.bindingAlive(agent)) return null;
      this.db
        .prepare('UPDATE agents SET host = ?, pid = ?, binding = ?, client = ?, connected = 1, last_seen_at = ? WHERE name = ?')
        .run(b.host, b.pid, b.key, b.client, this.now(), agent.name);
      return agent.name;
    });
  }

  /** Mark the agent disconnected, but only if the name is still bound to this session. */
  release(name: string, b: Pick<Binding, 'pid' | 'host' | 'key'>): void {
    this.db
      .prepare('UPDATE agents SET connected = 0 WHERE name = ? AND pid = ? AND host = ? AND binding = ?')
      .run(name, b.pid, b.host, b.key);
  }

  /**
   * Explicit sign-off. Unlike release() on process exit, this also forgets the session mapping so the
   * next call from that session does not silently rebind the name.
   */
  signOff(name: string, b: Pick<Binding, 'pid' | 'host' | 'key'>): void {
    this.db
      .prepare('UPDATE agents SET connected = 0, session = NULL WHERE name = ? AND pid = ? AND host = ? AND binding = ?')
      .run(name, b.pid, b.host, b.key);
  }

  hasSession(key: string): boolean {
    return this.db.prepare('SELECT 1 FROM agents WHERE session = ? LIMIT 1').get(key) !== undefined;
  }

  /** Drop the session mapping (the session registered in another realm). */
  forgetSession(key: string): void {
    this.db.prepare('UPDATE agents SET session = NULL WHERE session = ?').run(key);
  }

  /** Is `name` still bound to this session? (False if another session reclaimed it.) */
  isBound(name: string, b: Pick<Binding, 'pid' | 'host' | 'key'>): boolean {
    const a = this.getAgent(name);
    return !!a && a.connected === 1 && this.sameBinding(a, b);
  }

  touch(name: string): void {
    this.db.prepare('UPDATE agents SET last_seen_at = ? WHERE name = ?').run(this.now(), name);
  }

  getAgent(name: string): Agent | undefined {
    return this.db.prepare('SELECT * FROM agents WHERE name = ?').get(name.trim()) as Agent | undefined;
  }

  /**
   * Presence measures responsiveness, not process liveness: an idle session whose MCP server is
   * still running stays online until someone messages it and gets no reaction.
   */
  presence(agent: Agent): Presence {
    if (!agent.connected) return { online: false, reason: 'signed off or session ended' };
    if (!this.bindingAlive(agent)) return { online: false, reason: 'session ended' };
    const oldest = this.oldestActionableUnread(agent.name);
    if (oldest !== null && this.now() - oldest > this.offlineAfterMs) {
      return { online: false, reason: `not responding: unread messages since ${Math.round((this.now() - oldest) / 60_000)}m` };
    }
    return { online: true, reason: '' };
  }

  listAgents(): Array<Agent & { presence: Presence }> {
    const rows = this.db.prepare('SELECT * FROM agents ORDER BY last_seen_at DESC').all() as unknown as Agent[];
    return rows
      .map((a) => ({ ...a, presence: this.presence(a) }))
      .sort((x, y) => Number(y.presence.online) - Number(x.presence.online));
  }

  private oldestActionableUnread(name: string): number | null {
    const row = this.db
      .prepare(
        `SELECT MIN(m.created_at) AS oldest
           FROM participants p
           JOIN messages m ON m.thread_id = p.thread_id AND m.id > p.last_read_id AND m.sender <> p.agent
          WHERE p.agent = ? AND m.kind IN (${ACTIONABLE_SQL})`,
      )
      .get(name) as { oldest: number | null };
    return row.oldest;
  }

  private sameBinding(a: Agent, b: Pick<Binding, 'pid' | 'host' | 'key'>): boolean {
    return a.pid === b.pid && a.host === b.host && a.binding === b.key;
  }

  private bindingAlive(a: Agent): boolean {
    return a.pid !== null && a.host !== null && this.isAlive(a.pid, a.host);
  }

  // ---------------------------------------------------------------- threads

  startThread(from: string, to: string[], rawSubject: string, rawBody: string): { thread: Thread; recipients: Agent[] } {
    const subject = normalizeText('subject', rawSubject, { max: MAX_SUBJECT, singleLine: true, required: 'A thread needs a subject.' });
    const body = checkBody(rawBody);

    const recipients: Agent[] = [];
    const unknown: string[] = [];
    for (const raw of to) {
      const agent = this.getAgent(raw);
      if (!agent) unknown.push(raw);
      else if (agent.name.toLowerCase() !== from.toLowerCase() && !recipients.some((r) => r.name === agent.name)) {
        recipients.push(agent);
      }
    }
    if (unknown.length) {
      const known = this.listAgents().map((a) => a.name);
      throw new ChatError(
        `Unknown agent(s): ${unknown.join(', ')}. Known agents: ${known.length ? known.join(', ') : '(none)'}. Use list_agents.`,
      );
    }
    if (!recipients.length) throw new ChatError('Name at least one other agent in "to".');
    if (recipients.length > MAX_RECIPIENTS) throw new ChatError(`A thread can have at most ${MAX_RECIPIENTS} recipients.`);

    return tx(this.db, () => {
      const now = this.now();
      this.checkRate(from, true);
      const { lastInsertRowid } = this.db
        .prepare(
          "INSERT INTO threads (subject, created_by, created_at, last_activity_at, status) VALUES (?, ?, ?, ?, 'open')",
        )
        .run(subject, from, now, now);
      const threadId = Number(lastInsertRowid);
      const addParticipant = this.db.prepare('INSERT INTO participants (thread_id, agent) VALUES (?, ?)');
      addParticipant.run(threadId, from);
      for (const r of recipients) addParticipant.run(threadId, r.name);
      this.insertMessage(threadId, from, 'message', body, now);
      return { thread: this.getThread(threadId)!, recipients };
    });
  }

  reply(from: string, threadId: number, rawBody: string): { thread: Thread; others: Agent[] } {
    const body = checkBody(rawBody);
    return tx(this.db, () => {
      const thread = this.requireParticipant(from, threadId);
      requireActive(thread);
      this.checkRate(from, false);
      this.insertMessage(threadId, from, 'message', body, this.now());
      return { thread, others: this.otherParticipants(threadId, from) };
    });
  }

  /** Ask the other participants to agree to close the thread. */
  requestClose(from: string, threadId: number, rawReason: string): Thread {
    const reason = normalizeText('reason', rawReason, { max: MAX_NOTE });
    return tx(this.db, () => {
      const thread = this.requireParticipant(from, threadId);
      requireActive(thread);
      if (thread.status === 'closing') {
        throw new ChatError(
          thread.close_requested_by === from
            ? `You already requested to close #${threadId}; waiting for the others to respond.`
            : `${thread.close_requested_by} already requested to close #${threadId}. Answer with respond_close.`,
        );
      }
      this.checkRate(from, false);
      this.db.prepare('UPDATE participants SET close_vote = NULL WHERE thread_id = ?').run(threadId);
      this.db.prepare("UPDATE threads SET status = 'closing', close_requested_by = ? WHERE id = ?").run(from, threadId);
      this.insertMessage(threadId, from, 'close_request', reason || '(no reason given)', this.now());
      return this.getThread(threadId)!;
    });
  }

  /**
   * Answer a pending close request. The thread closes once every participant other than the requester
   * accepted; any objection reopens it. The requester can only withdraw (decision "object").
   */
  respondClose(
    from: string,
    threadId: number,
    decision: 'accept' | 'object',
    comment: string,
  ): { outcome: 'closed' | 'accepted' | 'objected' | 'withdrawn'; waitingFor: string[] } {
    const text = normalizeText('comment', comment, { max: MAX_NOTE });
    return tx(this.db, () => {
      const thread = this.requireParticipant(from, threadId);
      if (thread.status !== 'closing') {
        throw new ChatError(`Thread #${threadId} has no pending close request (status: ${thread.status}).`);
      }
      this.checkRate(from, false);
      const now = this.now();
      const reopen = () => {
        this.db.prepare("UPDATE threads SET status = 'open', close_requested_by = NULL WHERE id = ?").run(threadId);
        this.db.prepare('UPDATE participants SET close_vote = NULL WHERE thread_id = ?').run(threadId);
      };

      if (thread.close_requested_by === from) {
        if (decision === 'accept') {
          throw new ChatError('You requested this closure yourself; the other participants must accept it. To withdraw, use decision "object".');
        }
        reopen();
        this.insertMessage(threadId, from, 'close_withdraw', text || 'Close request withdrawn.', now);
        return { outcome: 'withdrawn', waitingFor: [] };
      }
      if (decision === 'object') {
        reopen();
        this.insertMessage(threadId, from, 'close_object', text || '(no reason given)', now);
        return { outcome: 'objected', waitingFor: [] };
      }

      this.db.prepare("UPDATE participants SET close_vote = 'accept' WHERE thread_id = ? AND agent = ?").run(threadId, from);
      this.insertMessage(threadId, from, 'close_accept', text || 'Agreed to close.', now);
      const waitingFor = (
        this.db
          .prepare(
            "SELECT agent FROM participants WHERE thread_id = ? AND agent <> ? AND (close_vote IS NULL OR close_vote <> 'accept')",
          )
          .all(threadId, thread.close_requested_by!) as Array<{ agent: string }>
      ).map((r) => r.agent);
      if (waitingFor.length) return { outcome: 'accepted', waitingFor };

      this.db.prepare("UPDATE threads SET status = 'closed', closed_at = ? WHERE id = ?").run(now, threadId);
      this.insertMessage(threadId, SYSTEM_SENDER, 'closed', 'Thread closed by mutual agreement.', now);
      return { outcome: 'closed', waitingFor: [] };
    });
  }

  /** Expire threads without activity for threadTtlMs. Cheap read first so idle calls take no write lock. */
  sweep(): number {
    const cutoff = this.now() - this.threadTtlMs;
    const due = this.db
      .prepare("SELECT 1 FROM threads WHERE status IN ('open','closing') AND last_activity_at < ? LIMIT 1")
      .get(cutoff);
    if (!due) return 0;
    return tx(this.db, () => {
      const stale = this.db
        .prepare("SELECT id FROM threads WHERE status IN ('open','closing') AND last_activity_at < ?")
        .all(cutoff) as Array<{ id: number }>;
      const days = Math.round(this.threadTtlMs / 86_400_000);
      const now = this.now();
      for (const { id } of stale) {
        this.db.prepare("UPDATE threads SET status = 'expired', closed_at = ? WHERE id = ?").run(now, id);
        this.insertMessage(id, SYSTEM_SENDER, 'expired', `Thread expired after ${days} day(s) without activity.`, now, false);
      }
      return stale.length;
    });
  }

  // ---------------------------------------------------------------- reading

  /**
   * Unread messages addressed to `agent` (oldest first), at most `limit` and about readBudget
   * characters. Returning them marks them read; the rest stays unread for the next call.
   */
  readInbox(agent: string, opts: { threadId?: number; limit?: number } = {}): { messages: Message[]; remaining: number } {
    const limit = opts.limit ?? 50;
    if (opts.threadId !== undefined) this.requireParticipant(agent, opts.threadId);
    const where = opts.threadId !== undefined ? 'AND p.thread_id = ?' : '';
    const params: Array<string | number> = opts.threadId !== undefined ? [agent, opts.threadId, limit] : [agent, limit];
    const messages = this.withinBudget(
      this.db
        .prepare(
          `SELECT m.id, m.thread_id, t.subject, m.sender, m.kind, m.body, m.created_at
             FROM participants p
             JOIN messages m ON m.thread_id = p.thread_id AND m.id > p.last_read_id AND m.sender <> p.agent
             JOIN threads t ON t.id = p.thread_id
            WHERE p.agent = ? ${where}
            ORDER BY m.id
            LIMIT ?`,
        )
        .all(...params) as unknown as Message[],
    );
    if (messages.length) {
      tx(this.db, () => {
        const latest = new Map<number, number>();
        for (const m of messages) latest.set(m.thread_id, m.id);
        const mark = this.db.prepare(
          'UPDATE participants SET last_read_id = MAX(last_read_id, ?) WHERE thread_id = ? AND agent = ?',
        );
        for (const [threadId, id] of latest) mark.run(id, threadId, agent);
      });
    }
    return { messages, remaining: this.unreadCount(agent, opts.threadId) };
  }

  /**
   * History of one thread, marked read up to the last message shown. With unread messages it shows a
   * contiguous run starting at the first unread one (plus earlier context up to `limit`, if the budget
   * allows), so nothing unread is ever skipped: what does not fit stays unread and `newer` says so.
   */
  readThread(
    agent: string,
    threadId: number,
    limit = 30,
  ): { thread: Thread; participants: Participant[]; messages: Message[]; older: number; newer: number } {
    const thread = this.requireParticipant(agent, threadId);
    const select = `SELECT m.id, m.thread_id, t.subject, m.sender, m.kind, m.body, m.created_at
                      FROM messages m JOIN threads t ON t.id = m.thread_id WHERE m.thread_id = ?`;
    const { first } = this.db
      .prepare(
        `SELECT MIN(m.id) AS first FROM messages m JOIN participants p ON p.thread_id = m.thread_id AND p.agent = ?
          WHERE m.thread_id = ? AND m.id > p.last_read_id AND m.sender <> p.agent`,
      )
      .get(agent, threadId) as { first: number | null };

    let messages: Message[];
    if (first !== null) {
      const unread = this.db.prepare(`${select} AND m.id >= ? ORDER BY m.id`).all(threadId, first) as unknown as Message[];
      messages = this.withinBudget(unread);
      if (messages.length === unread.length && messages.length < limit) {
        const context = this.db
          .prepare(`${select} AND m.id < ? ORDER BY m.id DESC LIMIT ?`)
          .all(threadId, first, limit - messages.length) as unknown as Message[];
        messages = [...this.withinBudget(context, this.readBudget - this.size(messages), true).reverse(), ...messages];
      }
    } else {
      const recent = this.db.prepare(`${select} ORDER BY m.id DESC LIMIT ?`).all(threadId, limit) as unknown as Message[];
      messages = this.withinBudget(recent).reverse();
    }

    const count = (cmp: string, id: number) =>
      (this.db.prepare(`SELECT COUNT(*) AS c FROM messages WHERE thread_id = ? AND id ${cmp} ?`).get(threadId, id) as { c: number }).c;
    const firstShown = messages[0];
    const last = messages.at(-1);
    if (last) {
      tx(this.db, () =>
        this.db
          .prepare('UPDATE participants SET last_read_id = MAX(last_read_id, ?) WHERE thread_id = ? AND agent = ?')
          .run(last.id, threadId, agent),
      );
    }
    const participants = this.db
      .prepare('SELECT agent, last_read_id, close_vote FROM participants WHERE thread_id = ? ORDER BY rowid')
      .all(threadId) as unknown as Participant[];
    return {
      thread,
      participants,
      messages,
      older: firstShown ? count('<', firstShown.id) : 0,
      newer: last ? count('>', last.id) : 0,
    };
  }

  /**
   * Approximate size of messages as rendered into a tool result, in UTF-8 bytes (closer to tokens than
   * characters for non-Latin text): body, the "> " prefix on every line, subject and header line.
   */
  private size(messages: Message[]): number {
    return messages.reduce(
      (n, m) => n + Buffer.byteLength(m.body) + 2 * (m.body.split('\n').length) + Buffer.byteLength(m.subject) + 80,
      0,
    );
  }

  /**
   * The leading messages that fit into `budget` characters. At least one, unless `optional` (then
   * nothing may fit): a single message is at most MAX_BODY, which is below the budget.
   */
  private withinBudget(messages: Message[], budget = this.readBudget, optional = false): Message[] {
    const out: Message[] = [];
    let used = 0;
    for (const m of messages) {
      const n = this.size([m]);
      if ((out.length || optional) && used + n > budget) break;
      used += n;
      out.push(m);
    }
    return out;
  }

  listThreads(agent: string, includeFinished: boolean): ThreadSummary[] {
    const filter = includeFinished ? '' : "AND t.status IN ('open','closing')";
    const rows = this.db
      .prepare(
        `SELECT t.*,
                (SELECT group_concat(agent, ',') FROM participants WHERE thread_id = t.id) AS participant_list,
                (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.id AND m.id > p.last_read_id AND m.sender <> p.agent) AS unread
           FROM participants p JOIN threads t ON t.id = p.thread_id
          WHERE p.agent = ? ${filter}
          ORDER BY t.last_activity_at DESC
          LIMIT 100`,
      )
      .all(agent) as unknown as Array<Thread & { participant_list: string; unread: number }>;
    return rows.map(({ participant_list, ...t }) => ({ ...t, participants: participant_list.split(',') }));
  }

  /** Unread counts per thread, for the notice appended to every tool result. */
  unreadByThread(agent: string): Array<{ thread_id: number; subject: string; unread: number }> {
    return this.db
      .prepare(
        `SELECT t.id AS thread_id, t.subject, COUNT(*) AS unread
           FROM participants p
           JOIN messages m ON m.thread_id = p.thread_id AND m.id > p.last_read_id AND m.sender <> p.agent
           JOIN threads t ON t.id = p.thread_id
          WHERE p.agent = ?
          GROUP BY t.id ORDER BY MIN(m.id)`,
      )
      .all(agent) as unknown as Array<{ thread_id: number; subject: string; unread: number }>;
  }

  /** Unread messages that expect a reaction (used to decide whether to nudge). */
  actionableUnreadCount(agent: string): number {
    return (
      this.db
        .prepare(
          `SELECT COUNT(*) AS c
             FROM participants p
             JOIN messages m ON m.thread_id = p.thread_id AND m.id > p.last_read_id AND m.sender <> p.agent
            WHERE p.agent = ? AND m.kind IN (${ACTIONABLE_SQL})`,
        )
        .get(agent) as { c: number }
    ).c;
  }

  unreadCount(agent: string, threadId?: number): number {
    const where = threadId !== undefined ? 'AND p.thread_id = ?' : '';
    const params: Array<string | number> = threadId !== undefined ? [agent, threadId] : [agent];
    return (
      this.db
        .prepare(
          `SELECT COUNT(*) AS c
             FROM participants p
             JOIN messages m ON m.thread_id = p.thread_id AND m.id > p.last_read_id AND m.sender <> p.agent
            WHERE p.agent = ? ${where}`,
        )
        .get(...params) as { c: number }
    ).c;
  }

  getThread(id: number): Thread | undefined {
    return this.db.prepare('SELECT * FROM threads WHERE id = ?').get(id) as Thread | undefined;
  }

  otherParticipants(threadId: number, self: string): Agent[] {
    return this.db
      .prepare('SELECT a.* FROM participants p JOIN agents a ON a.name = p.agent WHERE p.thread_id = ? AND p.agent <> ?')
      .all(threadId, self) as unknown as Agent[];
  }

  // ---------------------------------------------------------------- helpers

  /** Refuse to send when the agent is sending far more than a working agent would: a runaway loop. */
  private checkRate(agent: string, newThread: boolean): void {
    const since = this.now() - HOUR;
    if (newThread) {
      const { c } = this.db
        .prepare('SELECT COUNT(*) AS c FROM threads WHERE created_by = ? AND created_at > ?')
        .get(agent, since) as { c: number };
      if (c >= this.maxThreadsPerHour) {
        throw new ChatError(
          `You started ${c} threads in the last hour, the limit. Continue existing threads with reply, or wait. ` +
            'The limit stops agents from looping on each other.',
        );
      }
    }
    const { c } = this.db
      .prepare('SELECT COUNT(*) AS c FROM messages WHERE sender = ? AND created_at > ?')
      .get(agent, since) as { c: number };
    if (c >= this.maxMessagesPerHour) {
      throw new ChatError(
        `You sent ${c} messages in the last hour, the limit. Wait before sending more. ` +
          'The limit stops agents from looping on each other; if you are in such a loop, stop replying.',
      );
    }
  }

  private requireParticipant(agent: string, threadId: number): Thread {
    const thread = this.getThread(threadId);
    const member = thread && this.db.prepare('SELECT 1 FROM participants WHERE thread_id = ? AND agent = ?').get(threadId, agent);
    if (!thread || !member) throw new ChatError(`No thread #${threadId} that you participate in. Use list_threads.`);
    return thread;
  }

  private insertMessage(threadId: number, sender: string, kind: MessageKind, body: string, at: number, bump = true): number {
    const { lastInsertRowid } = this.db
      .prepare('INSERT INTO messages (thread_id, sender, kind, body, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(threadId, sender, kind, body, at);
    if (bump) this.db.prepare('UPDATE threads SET last_activity_at = ? WHERE id = ?').run(at, threadId);
    return Number(lastInsertRowid);
  }
}

/** Validate and trim register() input. Throws ChatError. */
export function validateRegistration(rawName: string, rawDescription: string): { name: string; description: string } {
  const name = rawName.trim();
  if (!NAME_RE.test(name)) {
    throw new ChatError('Invalid name: use 1-40 characters from letters, digits, "-", "_" and ".", starting with a letter or digit.');
  }
  if (RESERVED_NAMES.has(name.toLowerCase())) throw new ChatError(`"${name}" is reserved. Pick another name.`);
  const description = normalizeText('description', rawDescription, {
    max: MAX_DESCRIPTION,
    singleLine: true,
    required: 'Describe your purpose in one or two sentences.',
  });
  return { name, description };
}

function checkBody(body: string): string {
  if (body.length > MAX_BODY) throw new ChatError(`Message is limited to ${MAX_BODY} characters; split it or point to a file.`);
  return normalizeText('message', body, { max: MAX_BODY, required: 'Message is empty.' });
}

function requireActive(thread: Thread): void {
  if (thread.status === 'closed' || thread.status === 'expired') {
    throw new ChatError(`Thread #${thread.id} is ${thread.status}. Start a new thread if there is more to discuss.`);
  }
}

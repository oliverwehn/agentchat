#!/usr/bin/env node
// Read-only observer for humans: see who is online and what the agents are saying.
// Never marks anything read and never creates a realm (it only expires stale threads).
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs, styleText } from 'node:util';
import { loadConfig } from './config.ts';
import { ago, renderAgents, statusLabel } from './format.ts';
import { directoryRealm, normalizeRealm, Realms } from './realms.ts';
import { type Message, type Store, SYSTEM_SENDER, type Thread } from './store.ts';
import { clean, oneLine, quote } from './text.ts';

const USAGE = `usage: agentchat                      run the MCP server on stdio (what MCP clients launch)
       agentchat [--realm <realm>|<dir>] <command>
  realms               realms and who is in them
  agents               agents per realm, presence and purpose
  threads [--all]      active threads (--all: include closed/expired)
  show <id>            full history of thread #id (needs --realm if there are several realms)
  log [n] [-f]         last n messages (default 30); -f keeps streaming new messages and
                       agents joining, going offline or coming back (Ctrl-C to stop)
Without --realm, agents/threads/log cover every realm. --realm . (or any path) means the realm of that directory.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    realm: { type: 'string', short: 'r' },
    all: { type: 'boolean', default: false },
    follow: { type: 'boolean', short: 'f', default: false },
    help: { type: 'boolean', short: 'h' },
  },
});
const [cmd, arg] = positionals;
if (!cmd || values.help || !['realms', 'agents', 'threads', 'show', 'log'].includes(cmd)) {
  console.log(USAGE);
  process.exit(cmd && !values.help ? 1 : 0);
}

const cfg = loadConfig();
const realms = new Realms(cfg.home, { offlineAfterMs: cfg.offlineAfterMs, threadTtlMs: cfg.threadTtlMs });
const now = Date.now();

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

// ------------------------------------------------------------------ output helpers

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
type Style = Parameters<typeof styleText>[0];
function paint(style: Style, text: string): string {
  return useColor ? styleText(style, text, { validateStream: false }) : text;
}

const time = (ts: number) => new Date(ts).toLocaleTimeString([], { hour12: false });

const KIND_TEXT: Record<Message['kind'], string> = {
  message: '',
  close_request: 'requests to close',
  close_accept: 'agrees to close',
  close_object: 'objects to closing',
  close_withdraw: 'withdrew the close request',
  closed: 'thread closed',
  expired: 'thread expired',
  notice: 'notice',
};

/**
 * One message as a stream event: header line plus indented body. Everything from the database goes
 * through clean/oneLine/quote: a message must not be able to send escape sequences to the terminal or
 * fake a header line (body lines are always indented).
 */
function renderEvent(realm: string, store: Store, m: Message): string {
  const head = `${paint('dim', time(m.created_at))} ${paint('magenta', realm)} ${paint('bold', `#${m.thread_id}`)} ${quote(m.subject)}`;
  let who: string;
  const label = KIND_TEXT[m.kind] ?? oneLine(m.kind);
  if (m.sender === SYSTEM_SENDER) {
    who = paint('yellow', label);
  } else {
    const to = (store.db.prepare('SELECT agent FROM participants WHERE thread_id = ? AND agent <> ? ORDER BY rowid').all(m.thread_id, m.sender) as Array<{ agent: string }>)
      .map((p) => oneLine(p.agent))
      .join(', ');
    who = `${paint('cyan', oneLine(m.sender))} → ${to}${label ? ` ${paint('yellow', `(${label})`)}` : ''}`;
  }
  const body = clean(m.body)
    .split('\n')
    .map((l) => `    ${l}`)
    .join('\n');
  return `${head}  ${who}\n${body}`;
}

function agentEvent(realm: string, text: string): string {
  return `${paint('dim', time(Date.now()))} ${paint('magenta', realm)} ${text}`;
}

// ------------------------------------------------------------------ realm selection

/** The realm --realm names (a realm name, or a directory standing for its realm), or null for all. */
function requestedRealm(): string | null {
  if (!values.realm) return null;
  try {
    const isDir = values.realm === '.' || values.realm.includes('/');
    return isDir ? directoryRealm(values.realm).realm : normalizeRealm(values.realm);
  } catch (err) {
    fail((err as Error).message);
  }
}

/** The realms a command covers right now: the requested one if it exists, else all of them. */
function targets(): Array<[string, Store]> {
  const realm = requestedRealm();
  if (realm === null) return realms.all();
  const store = realms.get(realm, { create: false });
  return store ? [[realm, store]] : [];
}

function messagesAfter(store: Store, afterId: number, limit?: number): Message[] {
  if (limit !== undefined) {
    return (
      store.db
        .prepare('SELECT m.*, t.subject FROM messages m JOIN threads t ON t.id = m.thread_id ORDER BY m.id DESC LIMIT ?')
        .all(limit) as unknown as Message[]
    ).reverse();
  }
  return store.db
    .prepare('SELECT m.*, t.subject FROM messages m JOIN threads t ON t.id = m.thread_id WHERE m.id > ? ORDER BY m.id')
    .all(afterId) as unknown as Message[];
}

/** Print a batch of messages from several realms in time order; return the last id per realm. */
function printMessages(batch: Array<[string, Store, Message[]]>, cursors: Map<string, number>): void {
  const events = batch.flatMap(([realm, store, msgs]) => msgs.map((m) => ({ realm, store, m })));
  events.sort((a, b) => a.m.created_at - b.m.created_at || a.m.id - b.m.id);
  for (const { realm, store, m } of events) {
    console.log(renderEvent(realm, store, m));
    cursors.set(realm, Math.max(cursors.get(realm) ?? 0, m.id));
  }
}

// ------------------------------------------------------------------ follow mode

/**
 * Print the last `backlog` messages, then stream new messages and presence changes. Polls the realm
 * files (SQLite WAL readers see every committed write), picks up realms that appear later (printing
 * all their messages, since they are all new), and never writes except the periodic expiry sweep.
 */
async function follow(backlog: number): Promise<never> {
  const cursors = new Map<string, number>(); // realm -> last printed message id
  const presence = new Map<string, string>(); // "realm/name" -> online | offline reason category
  const known = new Set<string>(); // realms already announced
  const atStart = new Set(targets().map(([realm]) => realm));
  const wanted = requestedRealm();
  let lastSweep = 0;
  if (wanted && !realms.exists(wanted)) console.log(paint('dim', `Waiting for realm "${wanted}" to appear…`));

  const state = (online: boolean, reason: string) => (online ? 'online' : reason.split(':')[0]!);

  for (;;) {
    const current = targets();
    if (Date.now() - lastSweep > 30_000) {
      lastSweep = Date.now();
      for (const [, store] of current) store.sweep();
    }

    const batch: Array<[string, Store, Message[]]> = [];
    for (const [realm, store] of current) {
      if (!known.has(realm)) {
        known.add(realm);
        const roster = store.listAgents();
        for (const a of roster) presence.set(`${realm}/${a.name}`, state(a.presence.online, a.presence.reason));
        const who = roster.map((a) => `${oneLine(a.name)} (${a.presence.online ? 'online' : 'offline'})`).join(', ');
        console.log(agentEvent(realm, paint('dim', `watching${who ? ` — ${who}` : ' — no agents yet'}`)));
        batch.push([realm, store, atStart.has(realm) ? messagesAfter(store, 0, backlog) : messagesAfter(store, 0)]);
        continue;
      }
      batch.push([realm, store, messagesAfter(store, cursors.get(realm) ?? 0)]);

      for (const a of store.listAgents()) {
        const key = `${realm}/${a.name}`;
        const next = state(a.presence.online, a.presence.reason);
        const prev = presence.get(key);
        if (prev === next) continue;
        presence.set(key, next);
        if (prev === undefined) {
          console.log(agentEvent(realm, `${paint('green', `+ ${oneLine(a.name)}`)} joined [${oneLine(a.kind)}] — ${oneLine(a.description)}`));
        } else if (a.presence.online) {
          console.log(agentEvent(realm, `${paint('green', oneLine(a.name))} is online`));
        } else {
          console.log(agentEvent(realm, `${paint('red', oneLine(a.name))} is offline (${a.presence.reason})`));
        }
      }
    }
    printMessages(batch, cursors);
    await sleep(500);
  }
}

// ------------------------------------------------------------------ commands

if (cmd === 'log' && values.follow) {
  process.on('SIGINT', () => {
    realms.closeAll();
    process.exit(0);
  });
  await follow(Number(arg ?? 30) || 30);
}

const selected = cmd === 'realms' ? [] : targets();
if (cmd !== 'realms' && !selected.length) {
  const wanted = requestedRealm();
  if (wanted) fail(`No realm "${wanted}". Existing: ${realms.names().join(', ') || '(none)'}`);
  console.log('No realms yet.');
}
for (const [, store] of selected) store.sweep();

switch (cmd) {
  case 'realms':
    console.log(realms.describe());
    break;
  case 'agents':
    for (const [realm, store] of selected) console.log(`[${realm}]\n${renderAgents(store.listAgents(), null, now)}\n`);
    break;
  case 'threads':
    for (const [realm, store] of selected) {
      const filter = values.all ? '' : "WHERE t.status IN ('open','closing')";
      const rows = store.db
        .prepare(
          `SELECT t.*, (SELECT group_concat(agent, ', ') FROM participants WHERE thread_id = t.id) AS people,
                  (SELECT COUNT(*) FROM messages WHERE thread_id = t.id) AS n
             FROM threads t ${filter} ORDER BY t.last_activity_at DESC`,
        )
        .all() as unknown as Array<Thread & { people: string; n: number }>;
      console.log(`[${realm}]`);
      if (!rows.length) console.log('  No threads.');
      for (const t of rows) {
        console.log(`  #${t.id} ${quote(t.subject)} [${statusLabel(t)}] ${oneLine(t.people ?? '')} — ${t.n} msg, last ${ago(t.last_activity_at, now)}`);
      }
    }
    break;
  case 'show': {
    if (selected.length > 1) fail(`Thread numbers are per realm; pass --realm (${selected.map(([r]) => r).join(', ')}).`);
    const [realm, store] = selected[0] ?? fail('No realms yet.');
    const id = Number(arg?.replace(/^#/, ''));
    const t = store.getThread(id) ?? fail(`No thread #${arg} in realm "${realm}".`);
    console.log(`[${realm}] #${t.id} ${quote(t.subject)} [${statusLabel(t)}], started by ${oneLine(t.created_by)} ${ago(t.created_at, now)}\n`);
    const msgs = store.db
      .prepare('SELECT m.*, t.subject FROM messages m JOIN threads t ON t.id = m.thread_id WHERE m.thread_id = ? ORDER BY m.id')
      .all(id) as unknown as Message[];
    for (const m of msgs) console.log(renderEvent(realm, store, m));
    break;
  }
  case 'log': {
    const n = Number(arg ?? 30) || 30;
    printMessages(
      selected.map(([realm, store]) => [realm, store, messagesAfter(store, 0, n)]),
      new Map(),
    );
    break;
  }
}
realms.closeAll();

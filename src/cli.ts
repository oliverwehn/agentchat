#!/usr/bin/env node
// Read-only observer for humans: see who is online and what the agents are saying.
// Never marks anything read and never creates a realm (it only expires stale threads).
import { parseArgs } from 'node:util';
import { loadConfig } from './config.ts';
import { ago, renderAgents, statusLabel } from './format.ts';
import { directoryRealm, normalizeRealm, Realms } from './realms.ts';
import type { Message, Store, Thread } from './store.ts';

const USAGE = `usage: agentchat [--realm <realm>|<dir>] <command>
  realms               realms and who is in them
  agents               agents per realm, presence and purpose
  threads [--all]      active threads (--all: include closed/expired)
  show <id>            full history of thread #id (needs --realm if there are several realms)
  log [n]              last n messages (default 30)
Without --realm, agents/threads/log cover every realm. --realm . (or any path) means the realm of that directory.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { realm: { type: 'string', short: 'r' }, all: { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h' } },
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

/** The realms a command covers: the --realm one (must exist), else all of them. */
function selected(): Array<[string, Store]> {
  if (!values.realm) return realms.all();
  let realm: string;
  try {
    const isDir = values.realm === '.' || values.realm.includes('/');
    realm = isDir ? directoryRealm(values.realm).realm : normalizeRealm(values.realm);
  } catch (err) {
    fail((err as Error).message);
  }
  const store = realms.get(realm, { create: false });
  if (!store) fail(`No realm "${realm}". Existing: ${realms.names().join(', ') || '(none)'}`);
  return [[realm, store]];
}

function line(m: Message): string {
  const indented = m.body.replace(/\n/g, '\n    ');
  return `  [${new Date(m.created_at).toLocaleString()}] ${m.sender}${m.kind === 'message' ? '' : ` (${m.kind})`}:\n    ${indented}`;
}

const targets = cmd === 'realms' ? [] : selected();
for (const [, store] of targets) store.sweep();
const multi = targets.length > 1;
if (cmd !== 'realms' && !targets.length) console.log('No realms yet.');

switch (cmd) {
  case 'realms':
    console.log(realms.describe());
    break;
  case 'agents':
    for (const [realm, store] of targets) console.log(`[${realm}]\n${renderAgents(store.listAgents(), null, now)}\n`);
    break;
  case 'threads':
    for (const [realm, store] of targets) {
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
        console.log(`  #${t.id} "${t.subject}" [${statusLabel(t)}] ${t.people} — ${t.n} msg, last ${ago(t.last_activity_at, now)}`);
      }
    }
    break;
  case 'show': {
    if (multi) fail(`Thread numbers are per realm; pass --realm (${targets.map(([r]) => r).join(', ')}).`);
    const [realm, store] = targets[0] ?? fail('No realms yet.');
    const id = Number(arg?.replace(/^#/, ''));
    const t = store.getThread(id) ?? fail(`No thread #${arg} in realm "${realm}".`);
    console.log(`[${realm}] #${t.id} "${t.subject}" [${statusLabel(t)}], started by ${t.created_by} ${ago(t.created_at, now)}`);
    const msgs = store.db.prepare('SELECT * FROM messages WHERE thread_id = ? ORDER BY id').all(id) as unknown as Message[];
    for (const m of msgs) console.log(line(m));
    break;
  }
  case 'log': {
    const n = Number(arg ?? 30) || 30;
    for (const [realm, store] of targets) {
      const msgs = (
        store.db
          .prepare('SELECT m.*, t.subject FROM messages m JOIN threads t ON t.id = m.thread_id ORDER BY m.id DESC LIMIT ?')
          .all(n) as unknown as Message[]
      ).reverse();
      let last = -1;
      for (const m of msgs) {
        if (m.thread_id !== last) console.log(`\n[${realm}] #${m.thread_id} "${m.subject}"`);
        last = m.thread_id;
        console.log(line(m));
      }
    }
    break;
  }
}
realms.closeAll();

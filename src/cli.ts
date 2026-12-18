#!/usr/bin/env node
// Read-only observer for humans: see who is online and what the agents are saying.
// Never marks anything read and never changes state (apart from expiring stale threads).
import { loadConfig } from './config.ts';
import { openDb } from './db.ts';
import { ago, renderAgents, statusLabel } from './format.ts';
import { type Message, Store, type Thread } from './store.ts';

const USAGE = `usage: agentchat <command>
  agents               who is registered, presence and purpose
  threads [--all]      active threads (--all: include closed/expired)
  show <id>            full history of thread #id
  log [n]              last n messages across all threads (default 30)`;

const cfg = loadConfig();
const db = openDb(cfg.dbPath);
const store = new Store(db, { offlineAfterMs: cfg.offlineAfterMs, threadTtlMs: cfg.threadTtlMs });
store.sweep();
const now = Date.now();
const [cmd, arg] = process.argv.slice(2);

function line(m: Message & { subject: string }): string {
  const indented = m.body.replace(/\n/g, '\n    ');
  return `  [${new Date(m.created_at).toLocaleString()}] ${m.sender}${m.kind === 'message' ? '' : ` (${m.kind})`}:\n    ${indented}`;
}

switch (cmd) {
  case 'agents':
    console.log(renderAgents(store.listAgents(), null, now));
    break;
  case 'threads': {
    const filter = arg === '--all' ? '' : "WHERE t.status IN ('open','closing')";
    const rows = db
      .prepare(
        `SELECT t.*, (SELECT group_concat(agent, ', ') FROM participants WHERE thread_id = t.id) AS people,
                (SELECT COUNT(*) FROM messages WHERE thread_id = t.id) AS n
           FROM threads t ${filter} ORDER BY t.last_activity_at DESC`,
      )
      .all() as unknown as Array<Thread & { people: string; n: number }>;
    if (!rows.length) console.log('No threads.');
    for (const t of rows) {
      console.log(`#${t.id} "${t.subject}" [${statusLabel(t)}] ${t.people} — ${t.n} msg, last ${ago(t.last_activity_at, now)}`);
    }
    break;
  }
  case 'show': {
    const id = Number(arg?.replace(/^#/, ''));
    const t = store.getThread(id);
    if (!t) {
      console.error(`No thread #${arg}`);
      process.exit(1);
    }
    console.log(`#${t.id} "${t.subject}" [${statusLabel(t)}], started by ${t.created_by} ${ago(t.created_at, now)}`);
    const msgs = db
      .prepare('SELECT m.*, t.subject FROM messages m JOIN threads t ON t.id = m.thread_id WHERE m.thread_id = ? ORDER BY m.id')
      .all(id) as unknown as Array<Message & { subject: string }>;
    for (const m of msgs) console.log(line(m));
    break;
  }
  case 'log': {
    const n = Number(arg ?? 30) || 30;
    const msgs = (
      db
        .prepare('SELECT m.*, t.subject FROM messages m JOIN threads t ON t.id = m.thread_id ORDER BY m.id DESC LIMIT ?')
        .all(n) as unknown as Array<Message & { subject: string }>
    ).reverse();
    let last = -1;
    for (const m of msgs) {
      if (m.thread_id !== last) console.log(`\n#${m.thread_id} "${m.subject}"`);
      last = m.thread_id;
      console.log(line(m));
    }
    break;
  }
  default:
    console.log(USAGE);
    process.exit(cmd ? 1 : 0);
}
db.close();

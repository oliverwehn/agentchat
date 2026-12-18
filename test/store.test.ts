import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { openDb } from '../src/db.ts';
import { type Binding, ChatError, Store } from '../src/store.ts';

const MIN = 60_000;
const DAY = 86_400_000;

let clock: number;
let alive: Set<number>;
let store: Store;

function binding(pid: number, key = 'proc', extra: Partial<Binding> = {}): Binding {
  return { pid, host: 'test-host', key, kind: 'claude', client: 'test', codexThread: null, ...extra };
}

beforeEach(() => {
  clock = 1_000_000;
  alive = new Set([1, 2, 3, 4]);
  store = new Store(openDb(':memory:'), {
    offlineAfterMs: 10 * MIN,
    threadTtlMs: 7 * DAY,
    now: () => clock,
    isAlive: (pid) => alive.has(pid),
  });
});

function online(name: string): boolean {
  return store.presence(store.getAgent(name)!).online;
}

describe('register', () => {
  it('rejects a name held by another live session', () => {
    store.register('alice', 'frontend', binding(1));
    assert.throws(() => store.register('Alice', 'impostor', binding(2)), /in use/);
  });

  it('lets a new session reclaim a name whose session ended, keeping its threads', () => {
    store.register('alice', 'frontend', binding(1));
    store.register('bob', 'backend', binding(2));
    store.startThread('alice', ['bob'], 'API', 'hi');
    alive.delete(1);
    const { resumed } = store.register('alice', 'frontend v2', binding(3));
    assert.equal(resumed, true);
    assert.equal(store.listThreads('alice', false).length, 1);
    assert.equal(store.getAgent('alice')!.description, 'frontend v2');
  });

  it('lets a session reclaim a name after the holder signed off', () => {
    store.register('alice', 'frontend', binding(1));
    store.release('alice', binding(1));
    assert.doesNotThrow(() => store.register('alice', 'frontend', binding(2)));
  });

  it('refuses a second name for the same session', () => {
    store.register('alice', 'frontend', binding(1));
    assert.throws(() => store.register('alice2', 'x', binding(1)), /already registered as "alice"/);
    assert.doesNotThrow(() => store.register('alice', 'updated', binding(1)));
  });

  it('keeps sessions apart by binding key within one process (pooled Codex threads)', () => {
    store.register('bob', 'a', binding(1, 'codex:T1', { kind: 'codex', codexThread: 'T1' }));
    store.register('carol', 'b', binding(1, 'codex:T2', { kind: 'codex', codexThread: 'T2' }));
    assert.equal(store.listAgents().length, 2);
  });

  it('validates names', () => {
    assert.throws(() => store.register('has space', 'x', binding(1)), ChatError);
    assert.throws(() => store.register('agentchat', 'x', binding(1)), /reserved/);
    assert.throws(() => store.register('ok', '  ', binding(1)), /purpose/);
  });

  it('rebinds a Codex thread to its previous name after a restart', () => {
    store.register('bob', 'codex', binding(1, 'codex:T1', { kind: 'codex', codexThread: 'T1' }));
    alive.delete(1);
    assert.equal(store.rebindCodexThread('T1', binding(2, 'codex:T1', { kind: 'codex', codexThread: 'T1' })), 'bob');
    assert.equal(store.getAgent('bob')!.pid, 2);
    assert.equal(store.rebindCodexThread('unknown', binding(2, 'codex:x')), null);
  });
});

describe('messaging', () => {
  beforeEach(() => {
    store.register('alice', 'frontend', binding(1));
    store.register('bob', 'backend', binding(2));
  });

  it('delivers to recipients but not back to the sender', () => {
    const { thread } = store.startThread('alice', ['bob'], 'API contract', 'Which fields?');
    assert.equal(store.readInbox('alice').messages.length, 0);
    const inbox = store.readInbox('bob');
    assert.deepEqual(inbox.messages.map((m) => [m.thread_id, m.sender, m.body]), [[thread.id, 'alice', 'Which fields?']]);
    assert.equal(store.readInbox('bob').messages.length, 0, 'returned messages are marked read');
  });

  it('rejects unknown recipients and self-only threads', () => {
    assert.throws(() => store.startThread('alice', ['nobody'], 's', 'm'), /Unknown agent\(s\): nobody/);
    assert.throws(() => store.startThread('alice', ['alice'], 's', 'm'), /at least one other/);
  });

  it('resolves recipient names case-insensitively to the canonical name', () => {
    const { thread } = store.startThread('alice', ['BOB'], 's', 'm');
    assert.equal(store.readInbox('bob').messages[0]!.thread_id, thread.id);
  });

  it('does not mark earlier unread messages read when replying', () => {
    const { thread } = store.startThread('alice', ['bob'], 's', 'first');
    store.reply('bob', thread.id, 'unrelated reply');
    assert.equal(store.unreadCount('bob'), 1);
  });

  it('limits a read and reports the remainder', () => {
    const { thread } = store.startThread('alice', ['bob'], 's', 'm1');
    store.reply('alice', thread.id, 'm2');
    store.reply('alice', thread.id, 'm3');
    const r = store.readInbox('bob', { limit: 2 });
    assert.deepEqual(r.messages.map((m) => m.body), ['m1', 'm2']);
    assert.equal(r.remaining, 1);
    assert.deepEqual(store.readInbox('bob').messages.map((m) => m.body), ['m3']);
  });

  it('only lets participants read or post', () => {
    store.register('carol', 'qa', binding(3));
    const { thread } = store.startThread('alice', ['bob'], 's', 'm');
    assert.throws(() => store.reply('carol', thread.id, 'x'), /No thread/);
    assert.throws(() => store.readThread('carol', thread.id), /No thread/);
  });

  it('readThread includes all unread messages even beyond the limit', () => {
    const { thread } = store.startThread('alice', ['bob'], 's', 'm0');
    for (let i = 1; i < 5; i++) store.reply('alice', thread.id, `m${i}`);
    const r = store.readThread('bob', thread.id, 2);
    assert.equal(r.messages.length, 5);
    assert.equal(store.unreadCount('bob'), 0);
  });
});

describe('presence', () => {
  beforeEach(() => {
    store.register('alice', 'frontend', binding(1));
    store.register('bob', 'backend', binding(2));
  });

  it('stays online while idle with no unread mail', () => {
    clock += 3 * DAY;
    assert.equal(online('bob'), true);
  });

  it('goes offline when mail stays unread too long, and back online after reading', () => {
    store.startThread('alice', ['bob'], 's', 'ping');
    clock += 9 * MIN;
    assert.equal(online('bob'), true);
    clock += 2 * MIN;
    assert.equal(online('bob'), false);
    assert.match(store.presence(store.getAgent('bob')!).reason, /not responding/);
    store.readInbox('bob');
    assert.equal(online('bob'), true);
  });

  it('ignores informational notices (closed/expired) for presence', () => {
    const { thread } = store.startThread('alice', ['bob'], 's', 'ping');
    store.readInbox('bob');
    store.requestClose('bob', thread.id, 'done');
    store.respondClose('alice', thread.id, 'accept', '');
    clock += 60 * MIN;
    assert.equal(online('bob'), true, 'unread "closed" notice must not count');
  });

  it('is offline after sign-off or when the session process is gone', () => {
    store.release('alice', binding(1));
    assert.equal(online('alice'), false);
    alive.delete(2);
    assert.equal(online('bob'), false);
  });
});

describe('closing threads', () => {
  let id: number;
  beforeEach(() => {
    store.register('alice', 'frontend', binding(1));
    store.register('bob', 'backend', binding(2));
    store.register('carol', 'qa', binding(3));
    id = store.startThread('alice', ['bob'], 'Task', 'please do X').thread.id;
  });

  it('closes when the other side accepts', () => {
    store.requestClose('bob', id, 'X is done');
    assert.equal(store.getThread(id)!.status, 'closing');
    assert.equal(store.respondClose('alice', id, 'accept', 'thanks').outcome, 'closed');
    assert.equal(store.getThread(id)!.status, 'closed');
    assert.throws(() => store.reply('alice', id, 'one more thing'), /closed/);
    const kinds = store.readInbox('bob').messages.map((m) => m.kind);
    assert.deepEqual(kinds, ['message', 'close_accept', 'closed']);
  });

  it('stays open when the other side objects', () => {
    store.requestClose('bob', id, 'done');
    assert.equal(store.respondClose('alice', id, 'object', 'tests missing').outcome, 'objected');
    assert.equal(store.getThread(id)!.status, 'open');
    assert.throws(() => store.respondClose('alice', id, 'accept', ''), /no pending close request/);
  });

  it('does not let the requester approve their own request, but lets them withdraw', () => {
    store.requestClose('bob', id, 'done');
    assert.throws(() => store.respondClose('bob', id, 'accept', ''), /other participants must accept/);
    assert.throws(() => store.requestClose('alice', id, 'me too'), /bob already requested/);
    assert.equal(store.respondClose('bob', id, 'object', '').outcome, 'withdrawn');
    assert.equal(store.getThread(id)!.status, 'open');
  });

  it('allows messages while a close request is pending', () => {
    store.requestClose('bob', id, 'done');
    assert.doesNotThrow(() => store.reply('alice', id, 'one question first'));
    assert.equal(store.getThread(id)!.status, 'closing');
  });

  it('needs every other participant to accept in group threads', () => {
    const g = store.startThread('alice', ['bob', 'carol'], 'Group', 'hi').thread.id;
    store.requestClose('alice', g, 'done');
    const first = store.respondClose('bob', g, 'accept', '');
    assert.deepEqual(first, { outcome: 'accepted', waitingFor: ['carol'] });
    assert.equal(store.respondClose('carol', g, 'accept', '').outcome, 'closed');
  });

  it('clears earlier votes when a new close request starts', () => {
    const g = store.startThread('alice', ['bob', 'carol'], 'Group', 'hi').thread.id;
    store.requestClose('alice', g, 'done');
    store.respondClose('bob', g, 'accept', '');
    store.respondClose('carol', g, 'object', 'not yet');
    store.requestClose('alice', g, 'now?');
    assert.equal(store.respondClose('carol', g, 'accept', '').outcome, 'accepted');
  });
});

describe('expiry', () => {
  beforeEach(() => {
    store.register('alice', 'frontend', binding(1));
    store.register('bob', 'backend', binding(2));
  });

  it('expires inactive threads, including unanswered close requests', () => {
    const a = store.startThread('alice', ['bob'], 'A', 'm').thread.id;
    const b = store.startThread('alice', ['bob'], 'B', 'm').thread.id;
    store.requestClose('alice', b, 'done?');
    clock += 6 * DAY;
    store.reply('alice', a, 'still alive');
    clock += 2 * DAY;
    assert.equal(store.sweep(), 1);
    assert.equal(store.getThread(a)!.status, 'open');
    assert.equal(store.getThread(b)!.status, 'expired');
    assert.throws(() => store.reply('bob', b, 'late'), /expired/);
    assert.ok(store.readInbox('bob').messages.some((m) => m.kind === 'expired' && m.thread_id === b));
    assert.equal(store.sweep(), 0);
  });
});

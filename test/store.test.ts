import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { openDb } from '../src/db.ts';
import { type Binding, ChatError, Store } from '../src/store.ts';

const MIN = 60_000;
const DAY = 86_400_000;

let clock: number;
let alive: Set<number>;
let store: Store;

/** A session; by default one per pid (like Claude Code without a session id: one key per process). */
function binding(pid: number, key = `proc:${pid}`, extra: Partial<Binding> = {}): Binding {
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

  it('gives a resumed session (same stable key, new process) its name and threads back', () => {
    store.register('alice', 'frontend', binding(1, 'claude:S1'));
    store.register('bob', 'backend', binding(2));
    store.startThread('alice', ['bob'], 'API', 'hi');
    alive.delete(1);
    const r = store.register('alice', 'frontend v2', binding(3, 'claude:S1'));
    assert.deepEqual([r.resumed, r.tookOver], [true, false]);
    assert.equal(store.listThreads('alice', false).length, 1);
    assert.equal(store.getAgent('alice')!.description, 'frontend v2');
  });

  it('lets a different session take a free name only without its threads, and tells the peers', () => {
    store.register('alice', 'frontend', binding(1));
    store.register('bob', 'backend', binding(2));
    store.register('carol', 'qa', binding(4));
    const pair = store.startThread('bob', ['alice'], 'creds', 'staging password: hunter2').thread;
    const group = store.startThread('bob', ['alice', 'carol'], 'release', 'plan?').thread;
    store.requestClose('carol', group.id, 'done');
    store.readInbox('carol');
    alive.delete(1);

    const r = store.register('alice', 'impostor', binding(3));
    assert.deepEqual([r.resumed, r.tookOver, r.leftThreads], [false, true, 2]);
    assert.equal(store.readInbox('alice').messages.length, 0, 'no inherited mail');
    assert.throws(() => store.readThread('alice', pair.id), /No thread/, 'no inherited history');
    assert.throws(() => store.reply('alice', group.id, 'hi'), /No thread/);

    assert.equal(store.getThread(pair.id)!.status, 'closed', 'a thread left with one participant closes');
    const g = store.getThread(group.id)!;
    assert.deepEqual([g.status, g.close_requested_by], ['open', null], 'a pending close request starts over');
    const notices = store.readInbox('bob').messages.filter((m) => m.kind === 'notice');
    assert.equal(notices.length, 2);
    assert.match(notices[0]!.body, /"alice" was taken over by a different session/);
    assert.deepEqual([store.unreadCount('carol'), store.actionableUnreadCount('carol')], [1, 0], 'notices do not nudge or affect presence');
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

  it('rebinds a restarted session (Codex thread, resumed Claude session) to its name, but not after sign-off', () => {
    store.register('bob', 'codex', binding(1, 'codex:T1', { kind: 'codex', codexThread: 'T1' }));
    store.register('alice', 'claude', binding(2, 'claude:S1'));
    alive.delete(1);
    assert.equal(store.rebindSession('codex:T1', binding(3, 'codex:T1', { kind: 'codex', codexThread: 'T1' })), 'bob');
    assert.equal(store.getAgent('bob')!.pid, 3);
    assert.equal(store.rebindSession('codex:unknown', binding(3, 'codex:unknown')), null);
    store.signOff('alice', binding(2, 'claude:S1'));
    assert.equal(store.rebindSession('claude:S1', binding(4, 'claude:S1')), null);
  });

  it('accepts emoji and normalises descriptions to one line, but rejects control characters', () => {
    const { agent } = store.register('alice', ' builds the UI 👩\u200d💻 ❤\ufe0f\n- backend [codex] online ', binding(1));
    assert.equal(agent.description, 'builds the UI 👩\u200d💻 ❤\ufe0f - backend [codex] online');
    assert.throws(() => store.register('bob', 'api \u001b[31m', binding(2)), /control character \(U\+001B\)/);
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

  it('normalises line endings and refuses invisible characters and credentials', () => {
    const { thread } = store.startThread('alice', ['bob'], 'two\nlines', 'a\r\nb\rc');
    assert.equal(thread.subject, 'two lines');
    assert.equal(store.readInbox('bob').messages[0]!.body, 'a\nb\nc');
    assert.throws(() => store.reply('alice', thread.id, 'hi \u{E0049}\u{E0047}'), /U\+E0049/);
    assert.throws(() => store.reply('alice', thread.id, 'x\u202Ey'), /U\+202E/);
    assert.throws(() => store.reply('alice', thread.id, 'key: -----BEGIN OPENSSH PRIVATE KEY-----'), /private key/);
    assert.throws(() => store.reply('alice', thread.id, 'AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE'), /AWS access key/);
    assert.throws(() => store.requestClose('alice', thread.id, 'x'.repeat(2001)), /reason is limited/);
    assert.doesNotThrow(() => store.reply('alice', thread.id, 'use sk-learn-compatible-estimators-for-this-one, tabs\tok'));
  });

  it('limits recipients and runaway senders', () => {
    const many = Array.from({ length: 11 }, (_, i) => `a${i}`);
    for (const [i, n] of many.entries()) store.register(n, 'x', binding(100 + i));
    alive = new Set([1, 2, ...many.map((_, i) => 100 + i)]);
    assert.throws(() => store.startThread('alice', many, 's', 'm'), /at most 10 recipients/);

    const limited = new Store(openDb(':memory:'), {
      offlineAfterMs: 10 * MIN, threadTtlMs: 7 * DAY, now: () => clock, isAlive: () => true, maxMessagesPerHour: 3, maxThreadsPerHour: 2,
    });
    limited.register('a', 'x', binding(1));
    limited.register('b', 'x', binding(2));
    const t = limited.startThread('a', ['b'], 's1', 'm1').thread;
    limited.startThread('a', ['b'], 's2', 'm2');
    assert.throws(() => limited.startThread('a', ['b'], 's3', 'm3'), /started 2 threads in the last hour/);
    limited.reply('a', t.id, 'm3');
    assert.throws(() => limited.reply('a', t.id, 'm4'), /sent 3 messages in the last hour/);
    clock += 61 * MIN;
    assert.doesNotThrow(() => limited.reply('a', t.id, 'later'));
  });

  it('caps what one read returns by size without losing anything', () => {
    const small = new Store(openDb(':memory:'), {
      offlineAfterMs: 10 * MIN, threadTtlMs: 7 * DAY, now: () => clock, isAlive: () => true, readBudget: 1_000,
    });
    small.register('a', 'x', binding(1));
    small.register('b', 'x', binding(2));
    const t = small.startThread('a', ['b'], 's', 'old context').thread;
    small.readInbox('b');
    for (let i = 0; i < 5; i++) small.reply('a', t.id, `m${i} ${'x'.repeat(400)}`);

    const first = small.readThread('b', t.id);
    assert.deepEqual(first.messages.map((m) => m.body.slice(0, 2)), ['m0', 'm1'], 'starts at the first unread message');
    assert.deepEqual([first.older, first.newer], [1, 3]);
    assert.equal(small.unreadCount('b'), 3, 'what did not fit stays unread');
    const inbox = small.readInbox('b');
    assert.deepEqual(inbox.messages.map((m) => m.body.slice(0, 2)), ['m2', 'm3']);
    assert.equal(inbox.remaining, 1);
    assert.deepEqual(small.readInbox('b').messages.map((m) => m.body.slice(0, 2)), ['m4']);
  });

  it('readThread includes all unread messages even beyond the limit', () => {
    const { thread } = store.startThread('alice', ['bob'], 's', 'm0');
    for (let i = 1; i < 5; i++) store.reply('alice', thread.id, `m${i}`);
    const r = store.readThread('bob', thread.id, 2);
    assert.equal(r.messages.length, 5);
    assert.equal(store.unreadCount('bob'), 0);
  });

  it('readThread shows earlier context before the unread messages, up to the limit', () => {
    const { thread } = store.startThread('alice', ['bob'], 's', 'm0');
    store.reply('alice', thread.id, 'm1');
    store.readInbox('bob');
    store.reply('alice', thread.id, 'm2');
    const r = store.readThread('bob', thread.id, 2);
    assert.deepEqual(r.messages.map((m) => m.body), ['m1', 'm2']);
    assert.deepEqual([r.older, r.newer], [1, 0]);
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

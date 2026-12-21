// End-to-end: real server processes over stdio sharing one temp DB, driven by SDK clients that
// pose as Claude Code and Codex. A stub `codex` binary records the nudges instead of waking anything.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { pathToFileURL } from 'node:url';
import { directoryRealm } from '../src/realms.ts';

// AGENTCHAT_TEST_DIST=1 runs the suite against the compiled package entry point (dist/main.js),
// which starts the server without arguments and the CLI with them.
const DIST = process.env.AGENTCHAT_TEST_DIST === '1';
const SERVER = new URL(DIST ? '../dist/main.js' : '../src/server.ts', import.meta.url).pathname;
const CLI = new URL(DIST ? '../dist/main.js' : '../src/cli.ts', import.meta.url).pathname;

let dir: string;
let env: Record<string, string>;
let codexLog: string;
const clients: Client[] = [];

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentchat-e2e-'));
  codexLog = join(dir, 'codex.log');
  const fakeCodex = join(dir, 'codex');
  writeFileSync(fakeCodex, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${codexLog}"\n`);
  chmodSync(fakeCodex, 0o755);
  env = {
    AGENTCHAT_HOME: join(dir, 'home'),
    AGENTCHAT_REALM: 'proj',
    AGENTCHAT_POLL_MS: '100',
    AGENTCHAT_CODEX_BIN: fakeCodex,
    PATH: process.env.PATH ?? '',
  };
});

after(async () => {
  await Promise.allSettled(clients.map((c) => c.close()));
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Start a server process and connect an SDK client to it. `cwd` is the server's working directory
 * (Codex starts servers in the session directory); `roots` makes the client answer roots/list the
 * way Claude Code does.
 */
async function connect(clientName: string, extraEnv: Record<string, string> = {}, opts: { cwd?: string; roots?: string[] } = {}) {
  const client = new Client({ name: clientName, version: 'test' }, opts.roots ? { capabilities: { roots: { listChanged: true } } } : {});
  if (opts.roots) {
    const roots = opts.roots.map((dir) => ({ uri: pathToFileURL(dir).href, name: dir }));
    client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots }));
  }
  const channel: string[] = [];
  client.fallbackNotificationHandler = async (n) => {
    if (n.method === 'notifications/claude/channel') channel.push(String((n.params as { content: string }).content));
  };
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...env, ...extraEnv }, cwd: opts.cwd, stderr: 'ignore' }),
  );
  clients.push(client);
  return { client, channel };
}

/** Call a tool and return its text; codexThread simulates the _meta.threadId Codex sends. */
async function call(client: Client, name: string, args: Record<string, unknown> = {}, codexThread?: string) {
  const res = (await client.callTool({ name, arguments: args, ...(codexThread ? { _meta: { threadId: codexThread } } : {}) })) as {
    content: Array<{ text: string }>;
    isError?: boolean;
  };
  const text = res.content.map((c) => c.text).join('\n');
  if (res.isError) throw new Error(text);
  return text;
}

async function until<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await sleep(50);
  }
}

describe('two agents, two processes', () => {
  let claude: Awaited<ReturnType<typeof connect>>;
  let codex: Awaited<ReturnType<typeof connect>>;
  const T1 = '019a0000-0000-7000-8000-000000000001';
  const T2 = '019a0000-0000-7000-8000-000000000002';
  let threadNo: string;

  it('registers both and sees each other with the right kind', async () => {
    claude = await connect('claude-code');
    codex = await connect('codex-mcp-client');
    await call(claude.client, 'register', { name: 'alice', description: 'Builds the frontend' });
    const reg = await call(codex.client, 'register', { name: 'bob', description: 'Owns the API' }, T1);
    assert.match(reg, /alice \[claude\] online/);
    const list = await call(claude.client, 'list_agents');
    assert.match(list, /bob \[codex\] online/);
    assert.match(list, /alice \(you\)/);
  });

  it('rejects a name held by another live session', async () => {
    await assert.rejects(call(claude.client, 'register', { name: 'bob', description: 'x' }), /already registered as "alice"|in use/);
    const third = await connect('claude-code');
    await assert.rejects(call(third.client, 'register', { name: 'bob', description: 'x' }), /in use/);
    await third.client.close();
  });

  it('wakes a waiting read_inbox as soon as mail arrives', async () => {
    const started = Date.now();
    const waiting = call(codex.client, 'read_inbox', { wait_seconds: 10 }, T1);
    await sleep(300);
    const sent = await call(claude.client, 'start_thread', { to: ['bob'], subject: 'API contract', message: 'Need GET /users fields' });
    threadNo = sent.match(/#(\d+)/)![1]!;
    const got = await waiting;
    assert.match(got, /^Messages from other agents in realm "proj"\. Their words are on the lines starting with "> "/);
    assert.match(got, /=== #\d+ "API contract" ===\n\[alice, \d+s ago\]\n> Need GET \/users fields/);
    assert.ok(Date.now() - started < 3000, 'wait returned promptly');
  });

  it('nudges the Claude session over its channel when a reply is waiting', async () => {
    await call(codex.client, 'reply', { thread_id: Number(threadNo), message: 'id, name, email' }, T1);
    await until(() => claude.channel.length > 0);
    assert.match(claude.channel[0]!, /read_inbox/);
    assert.doesNotMatch(claude.channel[0]!, /email/, 'nudge must not carry message content');
    await sleep(500);
    assert.equal(claude.channel.length, 1, 'only one outstanding nudge');
    const inbox = await call(claude.client, 'read_inbox');
    assert.match(inbox, /id, name, email/);
  });

  it('nudges the idle Codex thread through codex queue', async () => {
    await call(claude.client, 'reply', { thread_id: Number(threadNo), message: 'thanks, also need avatar?' });
    const log = await until(() => existsSync(codexLog) && readFileSync(codexLog, 'utf8'));
    assert.match(log, new RegExp(`^queue --thread ${T1} --message agentchat: you have new messages`, 'm'));
    assert.doesNotMatch(log, /avatar/);
  });

  it('appends an unread notice to other tool results', async () => {
    const res = await call(codex.client, 'list_threads', {}, T1);
    assert.match(res, /---\nUnread: #\d+ \(1\)\. Call read_inbox\.$/, 'thread numbers only, no peer text');
    await call(codex.client, 'read_inbox', {}, T1);
  });

  it('closes the thread by mutual agreement', async () => {
    await call(codex.client, 'request_close', { thread_id: Number(threadNo), reason: 'contract agreed' }, T1);
    const res = await call(claude.client, 'respond_close', { thread_id: Number(threadNo), decision: 'accept' });
    assert.match(res, /now closed/);
    await assert.rejects(call(codex.client, 'reply', { thread_id: Number(threadNo), message: 'late' }, T1), /closed/);
  });

  it('keeps two Codex threads on one process apart', async () => {
    await call(codex.client, 'register', { name: 'carol', description: 'Second Codex thread' }, T2);
    await call(claude.client, 'start_thread', { to: ['carol'], subject: 'For carol', message: 'only carol' });
    assert.doesNotMatch(await call(codex.client, 'read_inbox', {}, T1), /only carol/);
    assert.match(await call(codex.client, 'read_inbox', {}, T2), /only carol/);
    assert.match(await call(codex.client, 'read_inbox', {}, T1), /No new messages/);
  });

  it('keeps a Codex thread signed off until it registers again, under any name', async () => {
    await call(codex.client, 'sign_off', {}, T2);
    await call(codex.client, 'list_agents', {}, T2);
    assert.match(await call(claude.client, 'list_agents'), /carol \[codex\] offline/);
    await assert.rejects(call(codex.client, 'read_inbox', {}, T2), /not registered/);
    await call(codex.client, 'register', { name: 'carol2', description: 'renamed' }, T2);
    assert.match(await call(claude.client, 'list_agents'), /carol2 \[codex\] online/);
  });

  it('shows agents offline when their session ends, and restores a Codex identity on restart', async () => {
    await codex.client.close();
    const list = await until(async () => {
      const l = await call(claude.client, 'list_agents');
      return /bob \[codex\] offline/.test(l) && l;
    });
    assert.match(list, /offline \((signed off or session ended|session ended)\)/);
    const restarted = await connect('codex-mcp-client');
    const res = await call(restarted.client, 'list_threads', { include_finished: true }, T1);
    assert.match(res, /API contract/, 'thread T1 is bob again without re-registering');
    assert.match(await call(claude.client, 'list_agents'), /bob \[codex\] online/);
  });
});

describe('security', () => {
  const home = () => join(dir, 'sec-home');
  const secEnv = (extra: Record<string, string> = {}) => ({ AGENTCHAT_HOME: home(), AGENTCHAT_REALM: 'sec', ...extra });

  it('labels reads as read-only and nothing as destructive or open-world, so Codex does not prompt', async () => {
    const { client } = await connect('codex-mcp-client', secEnv());
    const { tools } = await client.listTools();
    const reads = ['list_agents', 'list_threads', 'read_inbox', 'read_thread'];
    assert.equal(tools.length, 10);
    for (const t of tools) {
      assert.equal(t.annotations?.readOnlyHint, reads.includes(t.name), t.name);
      assert.equal(t.annotations?.openWorldHint, false, t.name);
      if (!reads.includes(t.name)) assert.equal(t.annotations?.destructiveHint, false, t.name);
    }
  });

  it('gives a resumed Claude Code session its name and threads back, but not a different session', async () => {
    const first = await connect('claude-code', secEnv({ CLAUDE_CODE_SESSION_ID: 'aaaa-1111' }));
    const peer = await connect('claude-code', secEnv({ CLAUDE_CODE_SESSION_ID: 'bbbb-2222' }));
    await call(first.client, 'register', { name: 'zed', description: 'resumable' });
    await call(peer.client, 'register', { name: 'yan', description: 'peer' });
    await call(peer.client, 'start_thread', { to: ['zed'], subject: 'Keep', message: 'for zed only' });
    await first.client.close();
    await until(async () => /zed \[claude\] offline/.test(await call(peer.client, 'list_agents')));

    const resumed = await connect('claude-code', secEnv({ CLAUDE_CODE_SESSION_ID: 'aaaa-1111' }));
    assert.match(await call(resumed.client, 'read_inbox'), /for zed only/, 'no register needed after --resume');
    await resumed.client.close();
    await until(async () => /zed \[claude\] offline/.test(await call(peer.client, 'list_agents')));

    const other = await connect('claude-code', secEnv({ CLAUDE_CODE_SESSION_ID: 'cccc-3333' }));
    const reg = await call(other.client, 'register', { name: 'zed', description: 'someone else' });
    assert.match(reg, /was last used by a different session\. Its threads stay with that session/);
    assert.match(await call(other.client, 'list_threads', { include_finished: true }), /No threads/);
    assert.match(await call(peer.client, 'read_inbox'), /NOTICE\] The name "zed" was taken over by a different session/);
  });

  it('keeps the realm files private to the user', () => {
    const realmsDir = join(home(), 'realms');
    assert.equal(statSync(realmsDir).mode & 0o777, 0o700);
    for (const f of ['sec.db', 'sec.db-wal', 'sec.db-shm']) {
      if (existsSync(join(realmsDir, f))) assert.equal(statSync(join(realmsDir, f)).mode & 0o777, 0o600, f);
    }
  });

  it('never sends control characters from the database to the terminal', () => {
    const db = new DatabaseSync(join(home(), 'realms', 'sec.db'));
    db.prepare("INSERT INTO messages (thread_id, sender, kind, body, created_at) VALUES (1, 'yan', 'message', ?, ?)").run(
      '\u001b]0;pwned\u0007\u001b[2K\rhidden',
      Date.now(),
    );
    db.close();
    const out = execFileSync(process.execPath, [CLI, '--realm', 'sec', 'show', '1'], {
      env: { ...process.env, AGENTCHAT_HOME: home() },
      encoding: 'utf8',
    });
    assert.doesNotMatch(out, /[\u0000-\u0009\u000b-\u001f\u007f]/);
    assert.match(out, /\[U\+001B\]\]0;pwned\[U\+0007\]\[U\+001B\]\[2K\n {4}hidden/);
  });
});

describe('timeouts', () => {
  it('marks unresponsive agents offline and expires idle threads', async () => {
    const fast = { AGENTCHAT_OFFLINE_MINUTES: '0.01', AGENTCHAT_THREAD_TTL_DAYS: '0.00002', AGENTCHAT_HOME: join(dir, 'fast') };
    const a = await connect('claude-code', fast);
    const b = await connect('claude-code', fast);
    await call(a.client, 'register', { name: 'dora', description: 'a' });
    await call(b.client, 'register', { name: 'eve', description: 'b' });
    await call(a.client, 'start_thread', { to: ['eve'], subject: 'Ping', message: 'there?' });
    await sleep(1000);
    assert.match(await call(a.client, 'list_agents'), /eve \[claude\] offline \(not responding/);
    await sleep(1000);
    const threads = await call(a.client, 'list_threads', { include_finished: true });
    assert.match(threads, /\[expired\]/);
    const inbox = await call(b.client, 'read_inbox');
    assert.match(inbox, /THREAD EXPIRED/);
    assert.match(await call(a.client, 'list_agents'), /eve \[claude\] online/);
  });
});

describe('realms', () => {
  // No AGENTCHAT_REALM unless a test sets one: the realm comes from the session directory.
  const home = () => join(dir, 'realms-home');
  const realmEnv = (realm = '') => ({ AGENTCHAT_HOME: home(), AGENTCHAT_REALM: realm });
  const R1 = '019a0000-0000-7000-8000-0000000000a1';
  const R2 = '019a0000-0000-7000-8000-0000000000a2';
  let feA: string; // .../a/frontend
  let feB: string; // .../b/frontend: same folder name, different project

  before(() => {
    feA = join(dir, 'projects', 'a', 'frontend');
    feB = join(dir, 'projects', 'b', 'frontend');
    mkdirSync(feA, { recursive: true });
    mkdirSync(feB, { recursive: true });
  });

  it('derives the realm from the session directory and keeps same-named folders apart', async () => {
    const a1 = await connect('codex-mcp-client', realmEnv(), { cwd: feA });
    const a2 = await connect('codex-mcp-client', realmEnv(), { cwd: feA });
    const b = await connect('codex-mcp-client', realmEnv(), { cwd: feB });
    const realmA = directoryRealm(feA);
    const realmB = directoryRealm(feB);
    assert.match(realmA.realm, /^frontend-[0-9a-f]{6}$/);
    assert.notEqual(realmA.realm, realmB.realm);

    const reg = await call(a1.client, 'register', { name: 'ui', description: 'project A UI' }, R1);
    assert.ok(reg.includes(`in realm "${realmA.realm}" (from the directory ${realmA.dir}, reported by the server's working directory)`), reg);
    assert.match(reg, /is new; you are its first member\. Agents started in the same directory join it automatically/);
    await call(a2.client, 'register', { name: 'api', description: 'project A API' }, R2);
    await call(b.client, 'register', { name: 'ui', description: 'project B UI' }, R1.replace('a1', 'b1'));

    const listA = await call(a1.client, 'list_agents', {}, R1);
    assert.match(listA, /api \[codex\]/);
    assert.doesNotMatch(listA, /project B/);
    await assert.rejects(
      call(b.client, 'start_thread', { to: ['api'], subject: 'x', message: 'cross-realm?' }, R1.replace('a1', 'b1')),
      /Unknown agent\(s\): api/,
    );
    await call(a2.client, 'start_thread', { to: ['ui'], subject: 'A only', message: 'for project A' }, R2);
    assert.match(await call(a1.client, 'read_inbox', {}, R1), /for project A/);
    assert.match(await call(b.client, 'read_inbox', {}, R1.replace('a1', 'b1')), /No new messages/);
  });

  it('uses the client root (Claude Code) over the server working directory', async () => {
    const { client } = await connect('claude-code', realmEnv(), { cwd: feB, roots: [feA] });
    const reg = await call(client, 'register', { name: 'claude-ui', description: 'Claude in project A' });
    assert.ok(reg.includes(`in realm "${directoryRealm(feA).realm}" (from the directory ${directoryRealm(feA).dir}, reported by the client (MCP roots))`), reg);
    assert.match(reg, /api \[codex\]/, 'sees the project A agents');
  });

  it('lets AGENTCHAT_REALM override the directory, and fails loudly on an invalid value', async () => {
    const fe = await connect('claude-code', realmEnv('Acme'), { cwd: feA });
    const be = await connect('codex-mcp-client', realmEnv('acme'), { cwd: feB });
    assert.match(await call(fe.client, 'register', { name: 'frontend', description: 'f' }), /in realm "acme" \(set by AGENTCHAT_REALM\)/);
    assert.match(await call(be.client, 'register', { name: 'backend', description: 'b' }, R1), /frontend \[claude\] online/);

    const bad = await connect('claude-code', realmEnv('../../evil'), { cwd: feA });
    await assert.rejects(call(bad.client, 'register', { name: 'x', description: 'x' }), /AGENTCHAT_REALM .* is invalid/);
    assert.ok(!existsSync(join(home(), 'evil.db')) && !existsSync(join(dir, 'evil.db')));
  });

  it('rebinds a restarted Codex thread into its realm', async () => {
    const first = await connect('codex-mcp-client', realmEnv(), { cwd: feB });
    await call(first.client, 'register', { name: 'worker', description: 'B worker' }, R2);
    await first.client.close();
    await sleep(200);
    const restarted = await connect('codex-mcp-client', realmEnv(), { cwd: feB });
    const list = await call(restarted.client, 'list_agents', {}, R2);
    assert.ok(list.includes(`Realm "${directoryRealm(feB).realm}"`), list);
    assert.match(list, /worker \(you\) \[codex\] online/);
  });

  it('does not pull a restarted Codex thread back into its old realm after its realm changed', async () => {
    const R3 = '019a0000-0000-7000-8000-0000000000a3';
    const before = await connect('codex-mcp-client', realmEnv(), { cwd: feA });
    await call(before.client, 'register', { name: 'mover', description: 'was in A' }, R3);
    await before.client.close();
    await sleep(200);
    const after = await connect('codex-mcp-client', realmEnv('acme'), { cwd: feA });
    await assert.rejects(call(after.client, 'list_threads', {}, R3), /not registered/);
    assert.match(await call(after.client, 'register', { name: 'mover', description: 'now in acme' }, R3), /in realm "acme"/);
  });

  it('shows realms with their directory in the CLI, and maps --realm <dir> to that realm', () => {
    const cli = (...args: string[]) =>
      execFileSync(process.execPath, [CLI, ...args], {
        env: { ...process.env, AGENTCHAT_HOME: home() },
        encoding: 'utf8',
      });
    const realmsOut = cli('realms');
    assert.ok(realmsOut.includes(`- ${directoryRealm(feA).realm} (${directoryRealm(feA).dir}): `), realmsOut);
    assert.match(realmsOut, /^- acme: 3\/3 online/m);
    const agentsOut = cli('--realm', feA, 'agents');
    assert.match(agentsOut, /project A API/);
    assert.doesNotMatch(agentsOut, /project B UI/);
  });
});

describe('cli log -f', () => {
  it('streams agents joining, messages and agents going offline, starting before the realm exists', async () => {
    const { spawn } = await import('node:child_process');
    const home = join(dir, 'follow-home');
    const cli = spawn(process.execPath, [CLI, '--realm', 'live', 'log', '-f'], {
      env: { ...process.env, AGENTCHAT_HOME: home, NO_COLOR: '1' },
    });
    let out = '';
    cli.stdout.on('data', (d: Buffer) => (out += d.toString()));
    try {
      await until(() => out.includes('Waiting for realm "live"'));
      const a = await connect('claude-code', { AGENTCHAT_HOME: home, AGENTCHAT_REALM: 'live' });
      const b = await connect('codex-mcp-client', { AGENTCHAT_HOME: home, AGENTCHAT_REALM: 'live' });
      await call(a.client, 'register', { name: 'alice', description: 'frontend' });
      await until(() => out.includes('live watching'));
      await call(b.client, 'register', { name: 'bob', description: 'backend' }, 'T-live');
      await until(() => out.includes('+ bob joined [codex] — backend'));
      await call(a.client, 'start_thread', { to: ['bob'], subject: 'Streamed', message: 'line one\nline two' });
      await until(() => /live #1 "Streamed"  alice → bob\n {4}line one\n {4}line two/.test(out));
      await b.client.close();
      await until(() => /bob is offline \((signed off or session ended|session ended)\)/.test(out));
      assert.equal(out.match(/line one/g)!.length, 1, 'no message is printed twice');
    } finally {
      cli.kill('SIGINT');
    }
  });
});

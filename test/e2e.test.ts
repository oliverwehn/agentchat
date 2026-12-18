// End-to-end: real server processes over stdio sharing one temp DB, driven by SDK clients that
// pose as Claude Code and Codex. A stub `codex` binary records the nudges instead of waking anything.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const SERVER = new URL('../src/server.ts', import.meta.url).pathname;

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

async function connect(clientName: string, extraEnv: Record<string, string> = {}) {
  const client = new Client({ name: clientName, version: 'test' });
  const channel: string[] = [];
  client.fallbackNotificationHandler = async (n) => {
    if (n.method === 'notifications/claude/channel') channel.push(String((n.params as { content: string }).content));
  };
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...env, ...extraEnv }, stderr: 'ignore' }));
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
    assert.match(got, /=== #\d+ "API contract" ===/);
    assert.match(got, /Need GET \/users fields/);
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
    assert.match(res, /Unread: #\d+ "API contract" \(1\)\. Call read_inbox\./);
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
  // No AGENTCHAT_REALM here: every register names its realm explicitly.
  const realmEnv = () => ({ AGENTCHAT_HOME: join(dir, 'realms-home'), AGENTCHAT_REALM: '' });
  const R1 = '019a0000-0000-7000-8000-0000000000a1';
  const R2 = '019a0000-0000-7000-8000-0000000000a2';

  it('requires a realm when no default is configured, and rejects path-like names', async () => {
    const { client } = await connect('claude-code', realmEnv());
    await assert.rejects(call(client, 'register', { name: 'x', description: 'x' }), /Pass realm.*ask them/);
    for (const bad of ['../etc', 'a/b', 'has.dot', '']) {
      await assert.rejects(call(client, 'register', { realm: bad, name: 'x', description: 'x' }), /Invalid realm|Pass realm/);
    }
    assert.match(await call(client, 'list_realms'), /no realms yet/, 'failed registrations created no realm');
    await client.close();
  });

  it('keeps the same agent name in two realms apart, including their mail', async () => {
    const shopFe = await connect('claude-code', realmEnv());
    const shopApi = await connect('claude-code', realmEnv());
    const blogFe = await connect('claude-code', realmEnv());
    const first = await call(shopFe.client, 'register', { realm: 'Shop', name: 'frontend', description: 'shop UI' });
    assert.match(first, /in realm "shop"/, 'realm names are normalised to lowercase');
    assert.match(first, /Realm "shop" is new/);
    await call(shopApi.client, 'register', { realm: 'shop', name: 'api', description: 'shop API' });
    const blog = await call(blogFe.client, 'register', { realm: 'blog', name: 'frontend', description: 'blog UI' });
    assert.match(blog, /Realm "blog" is new; you are its first member\. Other realms: shop\. Only if your user meant one/);
    assert.doesNotMatch(blog, /shop UI|api/, 'no members or descriptions of other realms in the register result');

    const shopList = await call(shopFe.client, 'list_agents');
    assert.match(shopList, /Realm "shop"/);
    assert.match(shopList, /api \[claude\]/);
    assert.doesNotMatch(shopList, /blog UI/);
    await assert.rejects(
      call(blogFe.client, 'start_thread', { to: ['api'], subject: 'x', message: 'cross-realm?' }),
      /Unknown agent\(s\): api/,
    );

    await call(shopApi.client, 'start_thread', { to: ['frontend'], subject: 'Shop only', message: 'for the shop frontend' });
    assert.match(await call(shopFe.client, 'read_inbox'), /for the shop frontend/);
    assert.match(await call(blogFe.client, 'read_inbox'), /No new messages/);
    assert.match(await call(blogFe.client, 'list_realms'), /- blog: 1\/1 online — frontend\n- shop: 2\/2 online — frontend, api\n\nYou are in realm "blog"/);
  });

  it('ignores an invalid AGENTCHAT_REALM instead of using it as a path', async () => {
    const { client } = await connect('claude-code', { ...realmEnv(), AGENTCHAT_REALM: '../../evil' });
    await assert.rejects(call(client, 'register', { name: 'x', description: 'x' }), /Pass realm/);
    await client.close();
  });

  it('allows one realm per session; moving needs sign_off', async () => {
    const { client } = await connect('claude-code', realmEnv());
    await call(client, 'register', { realm: 'shop', name: 'mover', description: 'm' });
    await assert.rejects(call(client, 'register', { realm: 'blog', name: 'mover', description: 'm' }), /sign_off first/);
    await call(client, 'sign_off');
    assert.match(await call(client, 'register', { realm: 'blog', name: 'mover', description: 'm' }), /in realm "blog"/);
  });

  it('hosts Codex threads of different realms on one process and rebinds each after a restart', async () => {
    const codex = await connect('codex-mcp-client', realmEnv());
    await call(codex.client, 'register', { realm: 'shop', name: 'worker', description: 'shop codex' }, R1);
    await call(codex.client, 'register', { realm: 'blog', name: 'worker', description: 'blog codex' }, R2);
    assert.match(await call(codex.client, 'list_agents', {}, R1), /Realm "shop"[\s\S]*shop codex/);
    assert.match(await call(codex.client, 'list_agents', {}, R2), /Realm "blog"[\s\S]*blog codex/);
    await codex.client.close();
    await sleep(200);

    const restarted = await connect('codex-mcp-client', realmEnv());
    assert.match(await call(restarted.client, 'list_realms', {}, R1), /You are in realm "shop"/);
    assert.match(await call(restarted.client, 'list_realms', {}, R2), /You are in realm "blog"/);
  });
});

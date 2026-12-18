import { homedir } from 'node:os';
import { join } from 'node:path';

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number, got "${raw}"`);
  return n;
}

function flag(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return !['0', 'false', 'off', 'no'].includes(raw.toLowerCase());
}

export interface Config {
  /** Directory holding one SQLite file per realm (realms/<realm>.db). */
  home: string;
  /** Realm used when register is called without one (e.g. set per project in the MCP config). */
  defaultRealm: string | null;
  /** Unread mail older than this marks the recipient offline (non-responsive). */
  offlineAfterMs: number;
  /** Open threads with no activity for this long expire. */
  threadTtlMs: number;
  /** Upper bound for read_inbox wait_seconds. Must stay below the clients' tool-call timeouts (Codex: 300s). */
  maxWaitSeconds: number;
  /** How often a server process polls the DB for new mail (waits and nudges). */
  pollMs: number;
  /** Nudge idle Codex sessions via `codex queue`. */
  wakeCodex: boolean;
  codexBin: string;
  /** Nudge Claude Code sessions via channel notifications (only delivered if the session enabled channels). */
  wakeClaude: boolean;
}

export function loadConfig(): Config {
  return {
    home: process.env.AGENTCHAT_HOME || join(homedir(), '.agentchat'),
    defaultRealm: process.env.AGENTCHAT_REALM?.trim() || null,
    offlineAfterMs: num('AGENTCHAT_OFFLINE_MINUTES', 15) * 60_000,
    threadTtlMs: num('AGENTCHAT_THREAD_TTL_DAYS', 7) * 86_400_000,
    maxWaitSeconds: num('AGENTCHAT_MAX_WAIT_SECONDS', 180),
    pollMs: num('AGENTCHAT_POLL_MS', 1000),
    wakeCodex: flag('AGENTCHAT_WAKE_CODEX', true),
    codexBin: process.env.AGENTCHAT_CODEX_BIN || 'codex',
    wakeClaude: flag('AGENTCHAT_WAKE_CLAUDE', true),
  };
}

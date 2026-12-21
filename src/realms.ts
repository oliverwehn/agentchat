import { createHash } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { openDb } from './db.ts';
import { ChatError, Store, type StoreOptions } from './store.ts';
import { oneLine } from './text.ts';

// A realm is a project-scoped space. Each realm is its own SQLite file, so agents, threads and
// names of different projects cannot mix: there is no query that spans two realms.

const REALM_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** Realm names become file names: lowercase (macOS is case-insensitive), no dots or separators. */
export function normalizeRealm(raw: string): string {
  const realm = raw.trim().toLowerCase();
  if (!REALM_RE.test(realm)) {
    throw new ChatError(
      `Invalid realm "${raw}": use 1-40 characters from a-z, 0-9, "-" and "_", starting with a letter or digit (e.g. the project name).`,
    );
  }
  return realm;
}

/**
 * The realm for a working directory: its folder name plus a short hash of the full path, so two
 * unrelated projects that both live in a folder called "frontend" never share a realm.
 */
export function directoryRealm(dir: string): { realm: string; dir: string } {
  let full = resolve(dir);
  try {
    full = realpathSync(full);
  } catch {
    // keep the resolved path if it does not exist (any more)
  }
  const slug =
    basename(full)
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^[^a-z0-9]+|-+$/g, '')
      .slice(0, 30) || 'dir';
  const hash = createHash('sha256').update(full).digest('hex').slice(0, 6);
  return { realm: `${slug}-${hash}`, dir: full };
}

export class Realms {
  readonly dir: string;
  private readonly opts: StoreOptions;
  private readonly stores = new Map<string, Store>();

  constructor(home: string, opts: StoreOptions) {
    this.dir = join(home, 'realms');
    this.opts = opts;
  }

  /** Existing realms, sorted. */
  names(): string[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => f.endsWith('.db'))
      .map((f) => f.slice(0, -3))
      .filter((r) => REALM_RE.test(r))
      .sort();
  }

  exists(realm: string): boolean {
    return this.stores.has(realm) || existsSync(this.path(realm));
  }

  /**
   * Open a realm's store. Only `create: true` (registration) may bring a new realm into existence;
   * `origin` (e.g. the directory it stands for) is recorded when the realm is created.
   */
  get(realm: string, opts: { create: boolean; origin?: string }): Store | null {
    const cached = this.stores.get(realm);
    if (cached) return cached;
    if (!opts.create && !existsSync(this.path(realm))) return null;
    this.makePrivate(this.path(realm));
    const store = new Store(openDb(this.path(realm)), this.opts);
    if (opts.origin) store.db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('origin', ?)").run(opts.origin);
    this.stores.set(realm, store);
    return store;
  }

  /** Where a realm came from ("AGENTCHAT_REALM" or a directory), if recorded. */
  origin(store: Store): string | null {
    const row = store.db.prepare("SELECT value FROM meta WHERE key = 'origin'").get() as { value: string } | undefined;
    return row?.value ?? null;
  }

  /** Every existing realm's store (opens them as needed). An unreadable realm is skipped, not fatal. */
  all(): Array<[string, Store]> {
    const out: Array<[string, Store]> = [];
    for (const realm of this.names()) {
      try {
        out.push([realm, this.get(realm, { create: false })!]);
      } catch (err) {
        console.error(`[agentchat] skipping unreadable realm "${realm}":`, (err as Error).message);
      }
    }
    return out;
  }

  /** One line per realm with its members and who is online (names only, no descriptions or mail). */
  describe(): string {
    const lines = this.all().map(([realm, store]) => {
      try {
        const agents = store.listAgents();
        const online = agents.filter((a) => a.presence.online);
        const names = agents.map((a) => (a.presence.online ? oneLine(a.name) : `${oneLine(a.name)} (offline)`)).join(', ');
        const origin = this.origin(store);
        const from = origin && origin !== 'AGENTCHAT_REALM' ? ` (${oneLine(origin)})` : '';
        return `- ${realm}${from}: ${online.length}/${agents.length} online${names ? ` — ${names}` : ''}`;
      } catch (err) {
        return `- ${realm}: (unreadable: ${(err as Error).message})`;
      }
    });
    return lines.length ? lines.join('\n') : '(no realms yet)';
  }

  closeAll(): void {
    for (const store of this.stores.values()) store.db.close();
    this.stores.clear();
  }

  /**
   * The realm files hold the agents' conversations: owner-only, like ~/.ssh. The realms directory is
   * 0700 (that alone keeps other accounts out, including of existing files) and each file 0600. A new
   * database file is created 0600 before SQLite opens it, because SQLite gives the -wal and -shm files
   * the mode of the database file.
   */
  private makePrivate(path: string): void {
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      if ((statSync(this.dir).mode & 0o077) !== 0) chmodSync(this.dir, 0o700);
      try {
        closeSync(openSync(path, 'wx', 0o600));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      for (const file of [path, `${path}-wal`, `${path}-shm`]) {
        if (existsSync(file) && (statSync(file).mode & 0o077) !== 0) chmodSync(file, 0o600);
      }
    } catch (err) {
      throw new ChatError(
        `Cannot make the agentchat files in ${this.dir} private (${(err as Error).message}). They hold the agents' ` +
          'conversations. Ask your user to fix their ownership, or to point AGENTCHAT_HOME at a directory they own.',
      );
    }
  }

  private path(realm: string): string {
    return join(this.dir, `${realm}.db`);
  }
}

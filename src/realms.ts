import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from './db.ts';
import { ChatError, Store, type StoreOptions } from './store.ts';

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

  /** Open a realm's store. Only `create: true` (registration) may bring a new realm into existence. */
  get(realm: string, opts: { create: boolean }): Store | null {
    const cached = this.stores.get(realm);
    if (cached) return cached;
    if (!opts.create && !existsSync(this.path(realm))) return null;
    const store = new Store(openDb(this.path(realm)), this.opts);
    this.stores.set(realm, store);
    return store;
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
        const names = agents.map((a) => (a.presence.online ? a.name : `${a.name} (offline)`)).join(', ');
        return `- ${realm}: ${online.length}/${agents.length} online${names ? ` — ${names}` : ''}`;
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

  private path(realm: string): string {
    return join(this.dir, `${realm}.db`);
  }
}

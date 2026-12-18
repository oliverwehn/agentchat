import type { Agent, Message, Participant, Presence, Thread, ThreadSummary } from './store.ts';

export function ago(ts: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

export function presenceLabel(p: Presence): string {
  return p.online ? 'online' : `offline (${p.reason})`;
}

export function renderAgents(agents: Array<Agent & { presence: Presence }>, self: string | null, now: number): string {
  if (!agents.length) return 'No agents registered yet.';
  return agents
    .map((a) => {
      const you = self && a.name.toLowerCase() === self.toLowerCase() ? ' (you)' : '';
      return `- ${a.name}${you} [${a.kind}] ${presenceLabel(a.presence)}, last active ${ago(a.last_seen_at, now)}\n  ${a.description}`;
    })
    .join('\n');
}

const KIND_LABEL: Record<Message['kind'], string> = {
  message: '',
  close_request: 'REQUESTS TO CLOSE THIS THREAD',
  close_accept: 'agrees to close',
  close_object: 'OBJECTS to closing',
  close_withdraw: 'withdrew the close request',
  closed: 'THREAD CLOSED',
  expired: 'THREAD EXPIRED',
};

function renderMessage(m: Message, now: number): string {
  const label = KIND_LABEL[m.kind];
  const head = `[${m.sender}, ${ago(m.created_at, now)}${label ? ` — ${label}` : ''}]`;
  return `${head}\n${m.body}`;
}

/** Messages grouped by thread, in the order they arrived. */
export function renderMessages(messages: Message[], now: number): string {
  const groups = new Map<number, Message[]>();
  for (const m of messages) {
    const g = groups.get(m.thread_id);
    if (g) g.push(m);
    else groups.set(m.thread_id, [m]);
  }
  return [...groups.values()]
    .map((g) => `=== #${g[0]!.thread_id} "${g[0]!.subject}" ===\n${g.map((m) => renderMessage(m, now)).join('\n\n')}`)
    .join('\n\n');
}

export function renderThread(
  t: Thread,
  participants: Participant[],
  messages: Message[],
  older: number,
  now: number,
): string {
  const people = participants
    .map((p) => (t.status === 'closing' && p.close_vote === 'accept' ? `${p.agent} (accepted close)` : p.agent))
    .join(', ');
  const lines = [`#${t.id} "${t.subject}" — ${statusLabel(t)}`, `Participants: ${people}`];
  if (older > 0) lines.push(`(${older} older message(s) not shown)`);
  lines.push('', ...messages.map((m) => renderMessage(m, now)).join('\n\n').split('\n'));
  return lines.join('\n');
}

export function statusLabel(t: Thread): string {
  if (t.status === 'closing') return `close requested by ${t.close_requested_by}`;
  return t.status;
}

export function renderThreadList(threads: ThreadSummary[], now: number): string {
  if (!threads.length) return 'No threads.';
  return threads
    .map(
      (t) =>
        `- #${t.id} "${t.subject}" [${statusLabel(t)}] with ${t.participants.join(', ')}; ` +
        `last activity ${ago(t.last_activity_at, now)}${t.unread ? `; ${t.unread} unread` : ''}`,
    )
    .join('\n');
}

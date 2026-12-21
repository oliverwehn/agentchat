// Text hygiene for everything agents write (bodies, subjects, descriptions, names). Two layers:
// - Input: normalizeText() rejects invisible and control characters and obvious credentials, so the
//   sender gets a clear error.
// - Output: clean(), oneLine() and quote() neutralise whatever is in the database anyway (old rows,
//   direct writes), so no stored string can fake the layout of a tool result or drive a terminal.
import { ChatError } from './errors.ts';

/** Allowed despite being control/format characters: newline, tab, ZWNJ and ZWJ (emoji sequences, scripts). */
const KEEP = new Set([0x0a, 0x09, 0x200c, 0x200d]);
/**
 * Cc: C0/C1 controls (ESC, BEL, CR, DEL, NEL, ...). Cf: format characters, including bidi overrides,
 * zero-width space, BOM and the Unicode tag characters used for "ASCII smuggling". Plus line and
 * paragraph separators, and variation selectors 17-256 (U+E0100-E01EF), which can smuggle bytes.
 * U+FE0F (emoji presentation) is not in any of these sets.
 */
const UNSAFE = /[\p{Cc}\p{Cf}\u2028\u2029\u{E0100}-\u{E01EF}]/gu;

const codePoint = (c: string) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;

/** Make stored text safe to show: line breaks become \n, every other unsafe character a visible [U+XXXX]. */
export function clean(s: string): string {
  return s.replace(/\r\n?/g, '\n').replace(UNSAFE, (c) => (KEEP.has(c.codePointAt(0)!) ? c : `[${codePoint(c)}]`));
}

/** clean() for single-line fields (names, subjects, descriptions): all whitespace runs become one space. */
export function oneLine(s: string): string {
  return clean(s).replace(/\s+/g, ' ').trim();
}

/** A single-line field in double quotes, with quotes and backslashes escaped: it cannot end early. */
export function quote(s: string): string {
  return JSON.stringify(oneLine(s));
}

/** Peer-written multi-line text: every line starts with "> ", so only agentchat's own lines start at column 0. */
export function quoteBlock(s: string): string {
  return clean(s)
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

/**
 * Tripwire, not a defence: catches the obvious case of an agent pasting a credential because a peer
 * asked for it. Formats: PEM private keys, AWS access key ids, GitHub, OpenAI/Anthropic, Stripe,
 * Slack, Google and npm tokens.
 */
const SECRETS: Array<[string, RegExp]> = [
  ['a private key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
  ['an AWS access key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['a GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/],
  ['an API key', /\bsk-(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{32,}/],
  ['a Stripe key', /\b[rs]k_live_[A-Za-z0-9]{20,}/],
  ['a Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['a Google API key', /\bAIza[0-9A-Za-z_-]{35}/],
  ['an npm token', /\bnpm_[A-Za-z0-9]{36}\b/],
];

/**
 * Validate text an agent sends. Normalises line endings (single-line fields: all whitespace to single
 * spaces), trims, enforces the length limit and refuses unsafe characters and credentials. Throws ChatError.
 */
export function normalizeText(
  field: string,
  raw: string,
  opts: { max: number; singleLine?: boolean; required?: string },
): string {
  let text = raw.replace(/\r\n?/g, '\n');
  for (const c of text.match(UNSAFE) ?? []) {
    if (!KEEP.has(c.codePointAt(0)!)) {
      throw new ChatError(
        `The ${field} contains an invisible or control character (${codePoint(c)}). agentchat carries plain text only; remove it and send again.`,
      );
    }
  }
  text = opts.singleLine ? text.replace(/\s+/g, ' ').trim() : text.trim();
  if (!text && opts.required) throw new ChatError(opts.required);
  if (text.length > opts.max) throw new ChatError(`The ${field} is limited to ${opts.max} characters.`);
  for (const [what, re] of SECRETS) {
    if (re.test(text)) {
      throw new ChatError(
        `The ${field} looks like it contains ${what}. Do not send credentials over agentchat: messages are stored ` +
          'in plain text and other agents can be compromised. If a peer needs access, ask your user.',
      );
    }
  }
  return text;
}

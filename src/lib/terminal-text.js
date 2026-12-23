// Text that comes from a worker, a provider or a check, made safe to print:
// no escape sequences or other control characters (line break and tab stay),
// no characters that turn the writing direction around, and keys of
// well-known shape shown as `[hidden key]`. Bullswarm's own colours are added
// after this, so they stay.

const HIDDEN = '[hidden key]';

const KEY_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  /\bsk-ant-[A-Za-z0-9_-]{20,}/g,
  // A key has a digit: a long kebab-case name such as sk-learn-... stays.
  /\bsk-(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{20,}/g,
  /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g,
];

const KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
const KEY_CHAR = /[A-Za-z0-9+/=]/;
const KEY_ONLY = /^[A-Za-z0-9+/=]+\s*$/;
const KEY_ROW = 40;

// Where the run of key characters that ends at `end` starts.
function keyRunStart(text, end) {
  let at = end;
  while (at && KEY_CHAR.test(text[at - 1])) at -= 1;
  return at;
}

// Where a key written on one line begins, its breaks spelled as \n before the
// END mark; null when `text` does not end in one.
function inlineKeyStart(text) {
  let at = text.length;
  for (;;) {
    // Only a few characters are looked at, so a long line stays quick.
    const brk = /(?:\\{1,4}[rn]){1,2}$/.exec(text.slice(Math.max(0, at - 10), at));
    if (!brk) break;
    const stop = at - brk[0].length;
    let start = keyRunStart(text, stop);
    // The letter of the break before it is no part of the key.
    if (text[start - 1] === '\\' && /[rn]/.test(text[start])) start += 1;
    if (start >= stop) break;
    at = start;
  }
  return text.length - at >= KEY_ROW ? at : null;
}

// A private key of which only the end is here, because the text is the tail of
// a longer one: its END mark and the rows of the key above it. A row holds
// nothing but key characters after as many characters as stand before the END
// mark (a log's prefix), so a hash, a list or a sentence near a mark stays.
function hideKeyEnds(text) {
  if (!KEY_END.test(text)) return text;
  const out = [];
  for (const line of text.split('\n')) {
    const end = KEY_END.exec(line);
    if (!end) { out.push(line); continue; }
    const before = line.slice(0, end.index);
    const after = line.slice(end.index + end[0].length);
    const inline = inlineKeyStart(before);
    if (inline != null) { out.push(`${line.slice(0, inline)}${HIDDEN}${after}`); continue; }
    const key = (index) => (index >= 0 ? out[index].slice(before.length) : '');
    const row = (index) => key(index).trimEnd().length >= KEY_ROW && KEY_ONLY.test(key(index));
    let first = out.length;
    if (row(first - 2) && KEY_ONLY.test(key(first - 1))) first -= 1; // the last row is short
    while (row(first - 1)) first -= 1;
    if (after.trim() || first === out.length) { out.push(line); continue; }
    // The very first line may be what a cut left of a row; a word is not.
    if (first === 1) {
      const rest = out[0].trimEnd();
      const start = keyRunStart(rest, rest.length);
      if (start <= before.length && /[0-9+/]/.test(rest.slice(start))) first = 0;
    }
    out.length = first;
    out.push(`${before}${HIDDEN}`);
  }
  return out.join('\n');
}

/** `text` with keys of well-known shape replaced by `[hidden key]`. */
export function hideKeys(text) {
  if (text == null) return text;
  let out = String(text);
  for (const pattern of KEY_PATTERNS) out = out.replace(pattern, (match) => (
    match.startsWith('Bearer') ? `Bearer ${HIDDEN}` : HIDDEN
  ));
  return hideKeyEnds(out);
}

// Escape sequences: CSI, OSC / DCS / SOS / PM / APC strings ended by BEL or
// ST, the 8-bit forms, and any other ESC pair. A string never ended loses
// only its opening (the text after it stays), and an ESC keeps a line break.
const ESCAPES = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?|(?:\x1b[\]PX^_]|[\x90\x98\x9d\x9e\x9f])[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)|\x1b[^\n]?/g;
// Other control characters except line break and tab, and the direction marks.
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** `text` without escape sequences, control characters or direction marks. */
export function stripControls(text) {
  if (text == null) return text;
  return String(text).replace(ESCAPES, '').replace(CONTROLS, '');
}

/** Foreign text ready for a terminal line: no controls, keys hidden. */
export function terminalText(text) {
  if (text == null) return text;
  return hideKeys(stripControls(text));
}

/** As terminalText, on one line: line breaks of every kind and tabs become spaces. */
export function terminalLine(text) {
  if (text == null) return text;
  return terminalText(text).replace(/[\r\n\t\u2028\u2029]+/g, ' ');
}

// Text that comes from a worker, a provider or a check, made safe to print:
// no escape sequences or other control characters (line break and tab stay),
// no characters that turn the writing direction around, and keys of
// well-known shape shown as `[hidden key]`. Bullswarm's own colours are added
// after this, so they stay.

const HIDDEN = '[hidden key]';

const KEY_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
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

const KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const KEY_CHAR = /[A-Za-z0-9+/=]/;
const KEY_ONLY = /^[A-Za-z0-9+/=]+$/;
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
    // A short piece after other text is a word of it, not a row.
    if (at < text.length && start && stop - start < KEY_ROW && !/(?:\\[rn])$/.test(text.slice(Math.max(0, start - 2), start))) break;
    at = start;
  }
  return text.length - at >= KEY_ROW ? at : null;
}

// Capitals, small letters and digits: 40 characters of a key hold them all but
// for one time in thousands; a hash, a ruler or most names do not.
const mixed = (row) => /[A-Z]/.test(row) && /[a-z]/.test(row) && /[0-9]/.test(row);

// What stands before a key's row in a log, with every digit alike, so that a
// time of day in it may change from row to row.
const shape = (prefix) => prefix.replace(/\d/g, '0');

// A private key of which only the end is here, because the text is the tail of
// a longer one: its END mark and the rows of the key above it. A row is a line
// that starts as the END mark's line does and then holds nothing but key
// characters, a long one of every sort, so a hash, a path, a name, a ruler or
// a sentence near a mark stays.
function hideKeyEnds(text) {
  if (!KEY_END.test(text)) return text;
  const out = [];
  for (const line of text.split('\n')) {
    const end = KEY_END.exec(line);
    if (!end) { out.push(line); continue; }
    const before = line.slice(0, end.index);
    const after = line.slice(end.index + end[0].length).trimEnd();
    const inline = inlineKeyStart(before);
    if (inline != null) { out.push(`${line.slice(0, inline)}${HIDDEN}${after}`); continue; }
    const start = shape(before);
    const rowLength = (index) => {
      const rest = index >= 0 && shape(out[index].slice(0, before.length)) === start ? out[index].slice(before.length).trimEnd() : '';
      if (!KEY_ONLY.test(rest) || (rest.length >= KEY_ROW && !mixed(rest))) return 0;
      return rest.length;
    };
    let first = out.length;
    // At most two short rows end a key: the rest of its data and a checksum.
    let short = 0;
    while (short < 2 && rowLength(first - 1 - short) > 0 && rowLength(first - 1 - short) < KEY_ROW) short += 1;
    if (rowLength(first - 1 - short) >= KEY_ROW) first -= short;
    while (rowLength(first - 1) >= KEY_ROW) first -= 1;
    if (first === out.length) { out.push(line); continue; }
    out.length = first;
    out.push(`${before}${HIDDEN}${after}`);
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

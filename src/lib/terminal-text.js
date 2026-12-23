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
const KEY_ONLY = /^[A-Za-z0-9+/=]+$/;
const KEY_ROW = 40;

// Capitals, small letters and digits: 40 characters of a key hold them all but
// for one time in thousands; a hash, a ruler or most names do not.
const mixed = (row) => /[A-Z]/.test(row) && /[a-z]/.test(row) && /[0-9]/.test(row);

// How many characters of a key `text` is, 0 when it is no row of one.
const keyLength = (text) => (KEY_ONLY.test(text) && (text.length < KEY_ROW || mixed(text)) ? text.length : 0);

// How many of the rows before `count` belong to a key that ends there. At most
// two short rows end a key: the rest of its data and a checksum.
function keyRows(rowLength, count) {
  let first = count;
  let short = 0;
  while (short < 2 && rowLength(first - 1 - short) > 0 && rowLength(first - 1 - short) < KEY_ROW) short += 1;
  if (rowLength(first - 1 - short) >= KEY_ROW) first -= short;
  while (rowLength(first - 1) >= KEY_ROW) first -= 1;
  return count - first;
}

// Where a key written on one line begins, its breaks spelled as \n before the
// END mark; null when `text` does not end in one. `cut`: the text may begin in
// the middle of a row.
function inlineKeyStart(text, cut) {
  const parts = text.split(/((?:\\{1,4}[rn]){1,2})/); // row, break, row, break, …
  if (parts.length < 3 || parts.at(-1) !== '') return null;
  const count = (parts.length - 1) / 2;
  // The first row may follow the quote that opens its value.
  const opening = /^.*["']/.exec(parts[0])?.[0] ?? '';
  const row = (index) => (index < 0 ? '' : index ? parts[index * 2] : parts[0].slice(opening.length));
  let first = count - keyRows((index) => keyLength(row(index)), count);
  if (first === count) return null;
  // What a cut left of the row before; after a quote it is a word.
  if (cut && first === 1 && !opening && KEY_ONLY.test(row(0)) && mixed(row(0))) first = 0;
  return first ? parts.slice(0, first * 2).join('').length : opening.length;
}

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
    const inline = inlineKeyStart(before, out.length === 0);
    if (inline != null) { out.push(`${line.slice(0, inline)}${HIDDEN}${after}`); continue; }
    const start = shape(before);
    const first = out.length - keyRows((index) => (
      index >= 0 && shape(out[index].slice(0, before.length)) === start ? keyLength(out[index].slice(before.length).trimEnd()) : 0
    ), out.length);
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

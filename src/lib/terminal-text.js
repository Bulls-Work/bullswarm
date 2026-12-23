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
  if (parts.length < 3) return null;
  // The last row may stand right before the mark, without a break.
  const count = (parts.length - 1) / 2 + (parts.at(-1) === '' ? 0 : 1);
  // The first row may follow the quote that opens its value; nothing above
  // such a row belongs to the key.
  let opened = -1;
  const row = (index) => {
    if (index < 0 || index < opened) return '';
    const part = parts[index * 2];
    const quote = Math.max(part.lastIndexOf('"'), part.lastIndexOf("'"));
    if (quote >= 0) opened = index;
    return part.slice(quote + 1);
  };
  let first = count - keyRows((index) => keyLength(row(index)), count);
  if (first === count) return null;
  // What a cut left of the row before; after a quote it is a word.
  if (cut && first === 1 && opened < 0) {
    const rest = row(0); // may set `opened`
    if (opened < 0 && KEY_ONLY.test(rest) && mixed(rest)) first = 0;
  }
  const above = parts.slice(0, first * 2).join('').length;
  return above + parts[first * 2].length - row(first).length;
}

const isDigit = (char) => char >= '0' && char <= '9';

// Where `line` goes on after a log prefix like `prefix`, -1 when it starts in
// another way. A number in it may be another one, of another length too (a
// time of day, a counter); one at its very end keeps its length, since a row
// may begin with a digit.
function afterPrefix(line, prefix) {
  let at = 0;
  for (let i = 0; i < prefix.length;) {
    if (!isDigit(prefix[i])) {
      if (line[at] !== prefix[i]) return -1;
      at += 1; i += 1;
      continue;
    }
    let end = i;
    while (end < prefix.length && isDigit(prefix[end])) end += 1;
    const most = end === prefix.length ? end - i : Infinity;
    let digits = 0;
    while (digits < most && at < line.length && isDigit(line[at])) { digits += 1; at += 1; }
    if (!digits || (most !== Infinity && digits < most)) return -1;
    i = end;
  }
  return at;
}

// The rows of a key on lines of their own, at the end of `lines`, whose END
// mark follows `before` on the next line: how many lines, and what stands
// before the key on the mark's line; null when there are none. A row is a line
// that starts as the mark's line does and then holds nothing but key
// characters, a long one of every sort, so a hash, a path, a name, a ruler or
// a sentence near a mark stays.
function ownKeyRows(lines, before) {
  const rowsAbove = (prefix, last) => keyRows((index) => {
    if (index === lines.length) return keyLength(last);
    const from = index < 0 ? -1 : afterPrefix(lines[index], prefix);
    return from < 0 ? 0 : keyLength(lines[index].slice(from).trimEnd());
  }, lines.length + (last ? 1 : 0));
  const rows = rowsAbove(before, '');
  if (rows) return { rows, prefix: before };
  // The last row may stand right before the mark.
  let at = before.length;
  while (at && KEY_ONLY.test(before[at - 1])) at -= 1;
  if (at === before.length) return null;
  const glued = rowsAbove(before.slice(0, at), before.slice(at));
  return glued ? { rows: glued - 1, prefix: before.slice(0, at) } : null;
}

// A private key of which only the end is here, because the text is the tail of
// a longer one: its END mark and the rows of the key above it, or before it on
// the same line, where more than one key may stand.
function hideKeyEnds(text) {
  if (!KEY_END.test(text)) return text;
  const out = [];
  for (const line of text.split('\n')) {
    let shown = '';
    let rest = line;
    for (let end = KEY_END.exec(rest), first = true; end; end = KEY_END.exec(rest), first = false) {
      const before = rest.slice(0, end.index);
      const next = end.index + end[0].length;
      const start = inlineKeyStart(before, first && out.length === 0);
      const own = start == null && first ? ownKeyRows(out, before) : null;
      if (own) out.length -= own.rows;
      if (start != null) shown += `${before.slice(0, start)}${HIDDEN}`;
      else shown += own ? `${own.prefix}${HIDDEN}` : rest.slice(0, next);
      rest = own ? rest.slice(next).trimEnd() : rest.slice(next);
    }
    out.push(shown + rest);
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

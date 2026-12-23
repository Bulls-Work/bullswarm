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
const KEY_BODY = /[A-Za-z0-9+/=]{40}/;
const KEY_LAST_LINE = /^[\s|>]*[A-Za-z0-9+/=]+\s*$/;

// A private key of which only the end is here, because the text is the tail of
// a longer one: its END mark and the lines of the key above it.
function hideKeyEnds(text) {
  if (!KEY_END.test(text)) return text;
  const out = [];
  for (const line of text.split('\n')) {
    const end = KEY_END.exec(line);
    if (!end) { out.push(line); continue; }
    const before = line.slice(0, end.index);
    // A key on one line (its breaks written as \\n) has nothing above it.
    const alone = !KEY_BODY.test(before);
    let first = out.length;
    if (alone && first && KEY_LAST_LINE.test(out[first - 1])) first -= 1;
    while (alone && first && KEY_BODY.test(out[first - 1])) first -= 1;
    // The very first line may be what a cut left of one.
    if (first === 1 && first < out.length && KEY_LAST_LINE.test(out[0])) first = 0;
    if (alone && first === out.length) { out.push(line); continue; }
    out.length = first;
    out.push(`${HIDDEN}${line.slice(end.index + end[0].length)}`);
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

/** As terminalText, on one line: line breaks and tabs become spaces. */
export function terminalLine(text) {
  if (text == null) return text;
  return terminalText(text).replace(/[\r\n\t]+/g, ' ');
}

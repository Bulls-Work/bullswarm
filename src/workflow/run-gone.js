// A run that is deleted while a command follows it: nothing will ever happen
// there again, so `workflow watch` and `workflow wait` end instead of polling
// for ever.
import { statSync } from 'node:fs';

/** How long state.json must be missing before a run counts as deleted. */
export const RUN_GONE_AFTER_MS = 1000;

/**
 * A check to call once in every poll, also when the state was read: that is
 * what ends a short gap. It answers true once state.json has been
 * missing for RUN_GONE_AFTER_MS. Only "no such file" counts: a folder that
 * cannot be read right now is still there. While the file is missing, `soon`
 * caps the wait before the next poll, so a long interval does not delay it.
 * The clock is one that nobody can set back or forward.
 */
export function runGoneCheck(statePath, { now = () => performance.now() } = {}) {
  let missingSince = null;
  const check = () => {
    try {
      statSync(statePath);
      missingSince = null;
    } catch (err) {
      if (err?.code !== 'ENOENT') missingSince = null;
      else missingSince ??= now();
    }
    return missingSince != null && now() - missingSince >= RUN_GONE_AFTER_MS;
  };
  check.soon = (ms) => (missingSince == null ? ms : Math.min(ms, RUN_GONE_AFTER_MS));
  return check;
}

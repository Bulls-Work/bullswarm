import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isLegacyRunState } from './legacy-run-state.js';

// Operator intent is separate from the kernel-owned state snapshot. Readers
// overlay it immediately, including while a caller-planned run is paused.
export function withV2Cancellation(state, runDir) {
  // A legacy run has no cancellation to overlay; nothing can be driving it.
  if (isLegacyRunState(state)) return state;
  const path = join(runDir, 'cancellation.json');
  let text;
  // Read without asking first: the file can go with its whole run in between.
  try { text = readFileSync(path, 'utf8'); } catch (error) {
    if (error?.code === 'ENOENT') return state;
    throw error;
  }
  const request = JSON.parse(text);
  return request?.requested ? { ...state, cancellation: request } : state;
}

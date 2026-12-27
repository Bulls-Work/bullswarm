import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { rollupIndexPath, rollupPath } from './rollup.js';
import { generateShortId } from './short-id.js';

/**
 * A short id no run has. A finished run is looked up in the history index as
 * bytes, without parsing it; only a folder without `rollup.json` (a run still
 * going, or one that never finished) is opened. Reading every state.json
 * instead took 0.75 s of each start with 3,233 runs. The index also knows runs
 * whose folder is gone, so a packed run keeps its short id for itself.
 */
export function freeShortId(bullswarmDir, { make = generateShortId } = {}) {
  let index = null;
  try { index = readFileSync(rollupIndexPath(bullswarmDir)); } catch { /* nothing recorded yet: every folder is opened */ }
  const taken = new Set();
  let names = [];
  try { names = readdirSync(join(bullswarmDir, 'workflows')); } catch { /* the first run */ }
  for (const name of names) {
    if (!name.startsWith('wf-')) continue;
    const dir = join(bullswarmDir, 'workflows', name);
    if (index && existsSync(rollupPath(dir))) continue;
    try { taken.add(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))?.shortId); } catch { /* starting, torn, or gone meanwhile */ }
  }
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const id = make({ existing: taken });
    if (!index?.includes(`"shortId":"${id}"`)) return id;
    taken.add(id);
  }
  throw new Error('failed to generate a unique short runId after many attempts');
}

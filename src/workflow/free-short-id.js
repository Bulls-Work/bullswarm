import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { rollupIndexPath } from './rollup.js';
import { generateShortId } from './short-id.js';

/**
 * A short id no run has. The history index names the finished runs, and it is
 * searched as text, without parsing it; a folder is opened only when the index
 * does not hold its two ids whole (still going, never finished, a lost or torn
 * line). Opening every folder took 0.75 s of each start with 3,233 runs. The
 * index also knows runs whose folder is gone, so a packed run keeps its id.
 */
export function freeShortId(bullswarmDir, { make = generateShortId } = {}) {
  const taken = new Set();
  const indexed = new Set();
  try {
    // rollupRecord writes the two next to each other. Inside a goal's text the quotes are escaped, so it never matches.
    for (const [, runId, shortId] of readFileSync(rollupIndexPath(bullswarmDir), 'latin1').matchAll(/"runId":"([^"\\]+)","shortId":"([^"\\]+)"/g)) {
      indexed.add(runId); taken.add(shortId);
    }
  } catch { /* nothing recorded yet */ }
  let names = [];
  try { names = readdirSync(join(bullswarmDir, 'workflows')); } catch { /* the first run */ }
  for (const name of names) {
    if (!name.startsWith('wf-') || indexed.has(name)) continue;
    try { taken.add(JSON.parse(readFileSync(join(bullswarmDir, 'workflows', name, 'state.json'), 'utf8'))?.shortId); } catch { /* starting, torn, or gone meanwhile */ }
  }
  return make({ existing: taken });
}

// The rules every worker gets about the machine it shares: one built-in rule on
// test runs, plus the owner's own rules from <BULLSWARM_HOME>/worker-rules.md.
// Added at dispatch to every attempt, on every pool, so no provider's hooks or
// instruction files are needed. (22 Dec 2026: a worker ran 64 test suites 16 at
// a time plus 4 `yes` loops; the machine ran out of memory and crashed.)

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const WORKER_RULES_FILE = 'worker-rules.md';
export const WORKER_RULES_MAX_BYTES = 8 * 1024;

const TEST_RUN_RULE = 'Other agents run on this machine too. Run one test command at a time: never start test runs in parallel (no `xargs -P`, no GNU `parallel`, no `&` around a test run), also not inside a script you write. To repeat a flaky test, use a plain loop, one run after another. Never load the CPU or memory on purpose to provoke a failure (no `yes`, no busy loops): use fake timers or a delay inside the test.';

// The owner's text, cut at a whole line when it is over the cap. A missing or
// blank file is no rules; one that cannot be read says so, never fails a step.
function ownerRules(path) {
  let bytes;
  try { bytes = readFileSync(path); }
  catch (error) {
    return error?.code === 'ENOENT' ? null
      : `The owner of this machine keeps more rules in ${path}, but Bullswarm could not read them (${error?.code ?? 'error'}). Name this under unfinished work in your report.`;
  }
  let text = bytes.toString('utf8');
  let cut = '';
  if (bytes.length > WORKER_RULES_MAX_BYTES) {
    const head = bytes.subarray(0, WORKER_RULES_MAX_BYTES);
    const end = head.lastIndexOf(0x0a);
    text = (end > 0 ? head.subarray(0, end) : head).toString('utf8');
    cut = `\n(cut at ${WORKER_RULES_MAX_BYTES} bytes; the rest is in ${path})`;
  }
  text = text.replace(/^\uFEFF/, '').trim();
  return text ? `Rules from the owner of this machine:\n${text}${cut}` : null;
}

export function machineRulesBlock(bullswarmDir) {
  const owner = ownerRules(join(bullswarmDir, WORKER_RULES_FILE));
  return ['Machine rules. Where they conflict with the instructions above, these rules win.', TEST_RUN_RULE, ...(owner ? [owner] : [])].join('\n');
}

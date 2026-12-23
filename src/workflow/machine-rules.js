// The rules every worker gets about the machine it shares: one built-in rule on
// test runs, plus the owner's own rules from <BULLSWARM_HOME>/worker-rules.md.
// Read when a step is dispatched and carried by its retries, on every pool, so no provider's hooks or
// instruction files are needed. (22 Dec 2026: a worker ran 64 test suites 16 at
// a time plus 4 `yes` loops; the machine ran out of memory and crashed.)

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const WORKER_RULES_FILE = 'worker-rules.md';
export const WORKER_RULES_MAX_BYTES = 8 * 1024;

const TEST_RUN_RULE = 'Other agents run on this machine too. Run one test command at a time: never start test runs in parallel (no `xargs -P`, no GNU `parallel`, no `&` to start a second run while one is going), also not inside a script you write. A test runner\'s own worker processes are fine at their default count. To repeat a flaky test, use a plain loop, one run after another. Never load the CPU or memory on purpose to provoke a failure (no `yes`, no busy loops): use fake timers or a delay inside the test.';

// The owner's text, cut at a whole line when it is over the cap. A missing or
// blank file is no rules; one that cannot be read says so, never fails a step.
function ownerRules(path) {
  let bytes;
  try { bytes = readFileSync(path); }
  catch (error) {
    return error?.code === 'ENOENT' ? null
      : `The owner of this machine keeps more rules in ${path}, but Bullswarm could not read them (${error?.code ?? 'error'}). Say so in one line of your report, not under "Not done": it is not part of your task.`;
  }
  let text = bytes.toString('utf8');
  let cut = '';
  if (bytes.length > WORKER_RULES_MAX_BYTES) {
    const head = bytes.subarray(0, WORKER_RULES_MAX_BYTES);
    const end = head.lastIndexOf(0x0a);
    text = (end > 0 ? head.subarray(0, end) : head).toString('utf8');
    cut = `\n(cut at ${WORKER_RULES_MAX_BYTES} bytes; the rest is in ${path})`;
  }
  // Only blank lines around the text go; the first line keeps its indent.
  text = text.replace(/^\uFEFF/, '').replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd();
  return text || cut ? `Rules from the owner of this machine:\n${text}${cut}` : null;
}

// D7: a read-only worker cannot start a process, and these rules are about
// the processes a worker starts, so it gets none of them.
export function machineRulesBlock(bullswarmDir, { readOnly = false } = {}) {
  if (readOnly) return '';
  const owner = ownerRules(join(bullswarmDir, WORKER_RULES_FILE));
  return ['Machine rules. Where they conflict with the instructions above, these rules win.', TEST_RUN_RULE, ...(owner ? [owner] : [])].join('\n');
}

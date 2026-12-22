import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_QUOTA_SIGNATURES,
  DEFAULT_THROTTLE_SIGNATURES,
  DEFAULT_WINDOW_SIGNATURES,
  MAX_THROTTLE_RETRIES,
  THROTTLE_BACKOFF_MS,
  THROTTLE_MAX_WAIT_MS,
  QUOTA_METER_SPENT_PCT,
  classifyQuotaLimit,
  decideUsageLimit,
  findQuotaFailure,
  formatResetClock,
  meterReadingOf,
  parseQuotaResetAt,
  throttleBackoffMs,
  GENERIC_QUOTA_SIGNATURES,
  ERROR_SHAPED_LINE,
} from '../src/lib/quota.js';
import { matchLikelyAuthFailure, matchModelPlanSignature, providerErrorRecords } from '../src/lib/provider-errors.js';
import { validateProvider } from '../src/provider-cli.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const connectorOf = (path) => JSON.parse(readFileSync(join(REPO, path), 'utf8'));

// One fixed clock for every parse assertion: 2026-09-08T10:00:00Z.
const NOW = Date.parse('2026-09-08T10:00:00Z');
const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());
/** The signature of the limit notice findQuotaFailure reads in `text`, or null. */
const noticeOf = (connector, text) => findQuotaFailure(connector, text)?.signature ?? null;

test('the real Claude session-limit message parses to its Hong Kong reset instant', () => {
  const message = "You've hit your session limit · resets 8:20pm (Asia/Hong_Kong)";
  // 20:20 in Asia/Hong_Kong (UTC+8) on the same day = 12:20Z.
  assert.equal(iso(parseQuotaResetAt(message, { now: NOW })), '2026-09-08T12:20:00.000Z');
});

test('a named zone whose wall clock already passed today rolls to the next occurrence', () => {
  // 09:00 Asia/Hong_Kong = 01:00Z, already past at 10:00Z -> tomorrow.
  const at = parseQuotaResetAt('usage limit reached · resets 9:00am (Asia/Hong_Kong)', { now: NOW });
  assert.equal(iso(at), '2026-09-09T01:00:00.000Z');
  assert.ok(at - NOW <= 24 * 60 * 60_000, 'a bare wall clock is never more than 24h ahead');
});

test('an unknown zone label falls back to the caller-supplied zone', () => {
  const at = parseQuotaResetAt('usage limit reached · resets 8:20pm (Middle/Earth)', {
    now: NOW, timeZone: 'Asia/Hong_Kong',
  });
  assert.equal(iso(at), '2026-09-08T12:20:00.000Z');
});

test('absolute, relative and ISO reset forms all resolve', () => {
  const cases = [
    ['Error: usage limit reached, resets at 3pm', '2026-09-08T15:00:00.000Z'],
    ['usage limit reached · resets 14:30', '2026-09-08T14:30:00.000Z'],
    ['You have hit your limit. resets in 2 hours', '2026-09-08T12:00:00.000Z'],
    ['rate limit exceeded, in 45 minutes', '2026-09-08T10:45:00.000Z'],
    ['too many requests; try again in 30 seconds', '2026-09-08T10:00:30.000Z'],
    ['quota exceeded — resets Sep 9 at 3pm', '2026-09-09T15:00:00.000Z'],
    ['usage limit reached (resets 2026-09-08T12:20:00Z)', '2026-09-08T12:20:00.000Z'],
  ];
  for (const [text, expected] of cases) {
    assert.equal(iso(parseQuotaResetAt(text, { now: NOW, timeZone: 'UTC' })), expected, text);
  }
});

test('a reset already in the past, too far ahead, or absent is rejected', () => {
  const opts = { now: NOW, timeZone: 'UTC' };
  assert.equal(parseQuotaResetAt('usage limit reached; resets 2026-09-08T09:00:00Z', opts), null);
  assert.equal(parseQuotaResetAt('usage limit reached; resets 2026-09-30T15:00:00Z', opts), null);
  assert.equal(parseQuotaResetAt('usage limit reached; resets in 9 days', opts), null);
  assert.equal(parseQuotaResetAt('usage limit reached; no reset stated', opts), null);
  assert.equal(parseQuotaResetAt('', opts), null);
});

test('a failure timestamp never becomes the deadline when a real reset is stated', () => {
  const text = "hit your session limit at 2026-09-08T09:59:00Z, resets in 2 hours";
  assert.equal(iso(parseQuotaResetAt(text, { now: NOW, timeZone: 'UTC' })), '2026-09-08T12:00:00.000Z');
});

test('reset wording alone is not a usage-limit signature', () => {
  assert.ok(!DEFAULT_QUOTA_SIGNATURES.some((s) => /^resets/i.test(s)));
  assert.equal(noticeOf({}, 'Weekly window resets at 3pm; 26% used.'), null);
  assert.equal(noticeOf({}, 'Weekly window resets in 2 hours.'), null);
});

test('a short line leading with the signature is quota-shaped', () => {
  const connector = { quotaSignatures: ['hit your session limit'] };
  assert.equal(
    noticeOf(connector, "You've hit your session limit · resets 8:20pm (Asia/Hong_Kong)"),
    'hit your session limit',
  );
  // Error-shaped lines qualify even when the phrase starts past character 40.
  assert.equal(
    noticeOf({}, 'Error: the upstream provider replied 429 too many requests'),
    'too many requests',
  );
});

test('a report that merely discusses limits is not a quota failure', () => {
  const report = 'Completed the dispatcher audit. The classifier now maps a provider that reports '
    + 'rate limit exceeded onto the mechanical kind quota, and the regression checks all passed '
    + 'with no remaining failures in the routing suite.';
  assert.ok(report.length < 300 && report.indexOf('rate limit exceeded') > 40);
  assert.ok(report.includes('rate limit exceeded'), 'the words are present');
  assert.equal(noticeOf({}, report), null, 'but the phrase is buried in prose');

  // A line long enough to be a paragraph is never a provider notice, even when
  // the phrase happens to land inside the head window.
  const paragraph = 'The quota exceeded path is now covered end to end: the watcher kills the '
    + 'attempt, the dispatcher records the mechanical kind, core state carries the reset deadline '
    + 'the provider named, and every later dispatch of this run and of other runs skips the pool '
    + 'until that deadline passes without any operator action.';
  assert.ok(paragraph.length > 300 && paragraph.indexOf('quota exceeded') < 40);
  assert.equal(noticeOf({}, paragraph), null);

  // Same words, short line, but the phrase sits past the head window and the
  // line is ordinary prose rather than a provider error.
  const bullet = '- the retry path now treats usage limit reached as its own kind';
  assert.ok(bullet.length < 300);
  assert.equal(noticeOf({}, bullet), null);
});

test('generic phrases count only as a bare notice, never as narration about another service', () => {
  // Third-party services emit the same words. An agent telling us it was
  // rate limited by GitHub is not out of OUR quota, whichever branch admits
  // the line (lead position or error-shaped).
  for (const narration of [
    'Rate limited by the GitHub API while listing PRs, retrying in 30s',
    'Error: rate limited by npm registry, waiting before the next publish',
    'The retry path now treats a provider that reports quota exceeded as its own failure kind.',
    'Too many requests were made against the staging API during the audit; see the notes below.',
  ]) {
    assert.ok(DEFAULT_QUOTA_SIGNATURES.some((phrase) => narration.toLowerCase().includes(phrase)), `words are present: ${narration}`);
    assert.equal(noticeOf({}, narration), null, narration);
  }
  // Bare notices still count: nothing but punctuation, a reset/retry clause,
  // a parenthesised detail or a number may follow the phrase.
  assert.equal(noticeOf({}, 'Rate limit exceeded · resets 3pm'), 'rate limit exceeded');
  assert.equal(noticeOf({}, '429 Too Many Requests'), 'too many requests');
  assert.equal(noticeOf({}, 'Too many requests. Please retry after 30 seconds.'), 'too many requests');
  assert.equal(noticeOf({}, 'Error: rate limited'), 'rate limited');
  assert.equal(noticeOf({}, 'quota exceeded (resets in 2 hours)'), 'quota exceeded');
  // Provider first-person wording is not generic and keeps the plain rule.
  assert.equal(
    noticeOf({}, "You've hit your usage limit for this session and cannot continue right now"),
    'hit your usage limit',
  );
  assert.ok(GENERIC_QUOTA_SIGNATURES.every((s) => DEFAULT_QUOTA_SIGNATURES.includes(s)));
});

test('connector-declared signatures extend the defaults', () => {
  assert.equal(noticeOf({ quotaSignatures: ['seat is spent'] }, 'the seat is spent'), 'seat is spent');
  assert.equal(noticeOf({}, 'the seat is spent'), null);
  assert.equal(noticeOf({ quotaSignatures: [] }, 'usage_credits_required'), 'usage_credits_required');
});

// Q5: a transient throttle retries on the same pool; only a spent window is a usage limit.

/** The two provider limit notices observed in real runs (2026-09). */
const COMMAND_CODE_THROTTLE = 'Error: Rate limit exceeded. Please wait a moment and try again.';
const CLAUDE_SESSION_WINDOW = "You've hit your session limit · resets 7pm (Asia/Hong_Kong)";
/** Claude Code's newer window-specific wording, observed 2026-11. */
const CLAUDE_FIVE_HOUR_WINDOW = "You've hit your 5-hour limit · resets 2:30pm (Asia/Hong_Kong)";
const CLAUDE_WEEKLY_WINDOW = "You've hit your weekly limit · resets 2am (Asia/Hong_Kong)";

const PROVIDER_CONNECTORS = {
  'claude-code': 'src/providers/claude-code/connector.json',
  codex: 'src/providers/codex/connector.json',
  grok: 'src/providers/grok/connector.json',
  echo: 'src/providers/echo/connector.json',
  'command-code': 'providers/contrib/command-code/connector.json',
  opencode: 'providers/contrib/opencode/connector.json',
};

const limitOf = (connector, text) => {
  const hit = findQuotaFailure(connector, text, { now: NOW, timeZone: 'UTC' });
  return hit && { signature: hit.signature, limit: hit.limit, transient: hit.transient, waitMs: hit.waitMs };
};

test('the default table splits into window and throttle wording with nothing lost', () => {
  assert.deepEqual(
    [...DEFAULT_WINDOW_SIGNATURES, ...DEFAULT_THROTTLE_SIGNATURES].sort(),
    [...DEFAULT_QUOTA_SIGNATURES].sort(),
  );
  assert.ok(DEFAULT_THROTTLE_SIGNATURES.every((s) => !DEFAULT_WINDOW_SIGNATURES.includes(s)));
  assert.deepEqual(DEFAULT_THROTTLE_SIGNATURES, [
    'rate limit exceeded', 'rate_limit_exceeded', 'rate limited', 'too many requests',
    'inference request per min rate reached', 'please wait and consider throttling your request speed',
  ]);
  for (const phrase of ['hit your session limit', 'usage limit reached', 'usage_credits_required', 'quota exceeded', 'insufficient_quota', 'out of credits']) {
    assert.ok(DEFAULT_WINDOW_SIGNATURES.includes(phrase), phrase);
  }
});

test("command-code's real rate-limit notice is a transient throttle, not a spent window", () => {
  // This exact line kept command-code out for ~4 hours while its meter read 5%.
  const connector = connectorOf(PROVIDER_CONNECTORS['command-code']);
  assert.deepEqual(limitOf(connector, COMMAND_CODE_THROTTLE), {
    signature: 'rate limit exceeded', limit: 'throttle', transient: true, waitMs: null,
  });
  // Still a detected limit notice: the attempt ends, it is simply not a spent window.
  assert.equal(noticeOf(connector, COMMAND_CODE_THROTTLE), 'rate limit exceeded');
});

test("claude-code's real session-limit notice is a spent window that names its reset", () => {
  const connector = connectorOf(PROVIDER_CONNECTORS['claude-code']);
  assert.deepEqual(limitOf(connector, CLAUDE_SESSION_WINDOW), {
    signature: 'hit your session limit', limit: 'window', transient: false,
    // 19:00 Asia/Hong_Kong = 11:00Z, one hour after the fixed clock.
    waitMs: 60 * 60_000,
  });
});

test("claude-code's 5-hour and weekly limit notices are spent windows that name their resets", () => {
  const connector = connectorOf(PROVIDER_CONNECTORS['claude-code']);
  assert.deepEqual(limitOf(connector, CLAUDE_FIVE_HOUR_WINDOW), {
    signature: 'hit your 5-hour limit', limit: 'window', transient: false,
    // 14:30 Asia/Hong_Kong = 06:30Z, already past the 10:00Z clock, so the
    // reset rolls to tomorrow: 20.5 hours ahead.
    waitMs: 20.5 * 60 * 60_000,
  });
  assert.deepEqual(limitOf(connector, CLAUDE_WEEKLY_WINDOW), {
    signature: 'hit your weekly limit', limit: 'window', transient: false,
    // 02:00 Asia/Hong_Kong tomorrow = 18:00Z today, eight hours ahead.
    waitMs: 8 * 60 * 60_000,
  });
  // An ordinary sentence that merely mentions the 5-hour limit in prose is
  // not a provider notice, even with the words near the front of the line.
  assert.equal(
    findQuotaFailure(connector, 'The 5-hour limit on the caller pool resets Monday, so pace the run until then.'),
    null,
  );
});

// L8: the record grok 1.0.x printed when its Grok Build balance ran out
// (2026-09-25). Before its phrase was listed the attempt read as a verified
// reply, and the step failed later on a missing report, twice on grok itself.
const GROK_SPENT_BALANCE = JSON.stringify({
  type: 'error',
  message: 'Internal error: {\n  "message": "API error (status 402 Payment Required): Grok Build usage balance exhausted",\n  "http_status": 402\n}',
});

test("grok's real spent-balance error event (HTTP 402) is a spent window with no reset named (L8)", () => {
  const grok = connectorOf(PROVIDER_CONNECTORS.grok);
  const channel = providerErrorRecords(GROK_SPENT_BALANCE, []);
  assert.deepEqual(limitOf(grok, channel), {
    signature: 'usage balance exhausted', limit: 'window', transient: true, waitMs: null,
  });
  // HTTP 402 is error-shaped like 401/403/429: the phrase sits past the head window.
  assert.ok(ERROR_SHAPED_LINE.test('"message": "API error (status 402 Payment Required): Grok Build usage balance exhausted",'));
  assert.ok(ERROR_SHAPED_LINE.test('HTTP 402 Payment Required'));
  // The phrase is grok's own wording; the other connectors do not claim it.
  assert.equal(limitOf(connectorOf(PROVIDER_CONNECTORS['claude-code']), channel), null);
  // A report line that mentions it is prose, not a notice.
  assert.equal(limitOf(grok, '- noted that the grok usage balance exhausted last week, per the billing page'), null);
  // A raw record too long to be a notice line does not hide its own sentence.
  const long = JSON.stringify({
    type: 'error', code: 'billing_limit', request_id: 'req-' + '0'.repeat(40),
    message: 'Internal error: {\n  "message": "API error (status 402 Payment Required): Grok Build usage balance exhausted",\n  "http_status": 402,\n  "details": "Your team has used its included Grok Build credit for this billing cycle. Add credit or wait for the next cycle to continue."\n}',
  });
  assert.ok(long.length > 300);
  assert.equal(limitOf(grok, providerErrorRecords(long, []))?.signature, 'usage balance exhausted');
});

// Out of credit is a usage limit, never a sign-in failure. Each sentence is the CLI's own wording, read from its
// installed code on 2026-09-25 (claude 2.1.282, codex 0.155.1,
// command-code 1.65.0, opencode 1.18.31, grok 1.0.40).
const OUT_OF_CREDIT = {
  'claude-code': ['Credit balance is too low', 'Credit balance too low · Add funds: https://platform.claude.com/settings/billing'],
  codex: [
    'Your workspace is out of credits. Add credits to continue.',
    "You're out of credits.",
    'You hit your spend cap set in your workspace settings.',
    "You've reached your workspace credit limit",
  ],
  'command-code': [
    'Error: You have insufficient credits to make this request. Please purchase more credits.',
    'Premium credits exhausted',
    "You've reached your weekly usage limit.",
    "You've reached today's limit on gpt-6-luna.",
  ],
  opencode: ['Quota exceeded. Check your plan and billing details.'],
  grok: ['API error (status 402 Payment Required): Grok Build usage balance exhausted'],
};

test('every provider reads its own out-of-credit wording as a spent window, never a sign-in failure', () => {
  for (const [name, lines] of Object.entries(OUT_OF_CREDIT)) {
    const connector = connectorOf(PROVIDER_CONNECTORS[name]);
    for (const line of lines) {
      assert.equal(limitOf(connector, line)?.limit, 'window', `${name}: ${line}`);
    }
  }
  // Quota is matched before sign-in everywhere, but claude-code no longer lists
  // its billing wording as a sign-in phrase at all.
  assert.equal(connectorOf(PROVIDER_CONNECTORS['claude-code']).authSignatures.includes('credit balance'), false);
});

test('every provider classifies both wordings: throttle retries, window is a usage limit', () => {
  for (const [name, path] of Object.entries(PROVIDER_CONNECTORS)) {
    const connector = connectorOf(path);
    assert.equal(limitOf(connector, COMMAND_CODE_THROTTLE)?.limit, 'throttle', `${name}: throttle`);
    assert.equal(limitOf(connector, '429 Too Many Requests')?.limit, 'throttle', `${name}: 429`);
    assert.equal(limitOf(connector, 'Error: usage limit reached')?.limit, 'window', `${name}: window`);
    assert.equal(limitOf(connector, CLAUDE_SESSION_WINDOW)?.limit, 'window', `${name}: session window`);
  }
  // Each provider's own declared window wording is window wording through its connector.
  const codex = connectorOf(PROVIDER_CONNECTORS.codex);
  assert.equal(limitOf(codex, 'usage_credits_required')?.limit, 'window');
  const claude = connectorOf(PROVIDER_CONNECTORS['claude-code']);
  assert.equal(limitOf(claude, "You've hit your limit · resets 3pm (Asia/Hong_Kong)")?.limit, 'window');
  // Every connector that declares throttle wording declares a list of strings.
  for (const [name, path] of Object.entries(PROVIDER_CONNECTORS)) {
    const declared = connectorOf(path).throttleSignatures;
    assert.ok(declared === undefined || (Array.isArray(declared) && declared.every((s) => typeof s === 'string')), name);
  }
});

// command-code 1.72.3's refusal of a model its plan does not include.
const COMMAND_CODE_NOT_IN_PLAN = '403 MODEL_NOT_IN_PLAN: Claude Fable 5.1 available in Provider and above plans or extra on demand usage';

test('a plan refusal is neither a usage limit nor a sign-in on any provider, and Command Code names it', () => {
  for (const [name, path] of Object.entries(PROVIDER_CONNECTORS)) {
    const connector = connectorOf(path);
    assert.equal(limitOf(connector, COMMAND_CODE_NOT_IN_PLAN), null, `${name}: not a limit`);
    assert.equal(matchLikelyAuthFailure(connector, COMMAND_CODE_NOT_IN_PLAN), null, `${name}: not a sign-in`);
    const declared = connector.modelPlanSignatures;
    assert.ok(declared === undefined || (Array.isArray(declared) && declared.every((s) => typeof s === 'string' && s.trim())), name);
  }
  const commandCode = connectorOf(PROVIDER_CONNECTORS['command-code']);
  assert.equal(matchModelPlanSignature(commandCode, COMMAND_CODE_NOT_IN_PLAN), 'MODEL_NOT_IN_PLAN');
  assert.equal(matchModelPlanSignature(commandCode, `Error: ${COMMAND_CODE_NOT_IN_PLAN}`), 'MODEL_NOT_IN_PLAN');
  assert.equal(matchModelPlanSignature(commandCode, JSON.stringify({ type: 'error', message: COMMAND_CODE_NOT_IN_PLAN })), 'MODEL_NOT_IN_PLAN');
  // Prose that mentions the code is not the provider's refusal.
  assert.equal(matchModelPlanSignature(commandCode, 'Completed: the handler now maps MODEL_NOT_IN_PLAN to a message.'), null);
  // Only a connector that declares the wording reads it (doctrine 3).
  assert.equal(matchModelPlanSignature(connectorOf(PROVIDER_CONNECTORS.codex), COMMAND_CODE_NOT_IN_PLAN), null);
});

test('provider validate refuses a modelPlanSignatures that is not a list of non-empty strings', () => {
  const home = mkdtempSync(join(tmpdir(), 'bullswarm-plan-validate-'));
  try {
    const dir = join(home, 'providers', 'plan-fixture');
    mkdirSync(dir, { recursive: true });
    const pool = {
      name: 'plan-fixture', spawn: { cmd: ['plan-fixture', '{taskFile}'] }, outputExtraction: { strategy: 'stdout' },
      meter: { type: 'none' }, lanes: ['build'],
    };
    const errorsWith = (modelPlanSignatures) => {
      writeFileSync(join(dir, 'connector.json'), JSON.stringify({ ...pool, ...(modelPlanSignatures === undefined ? {} : { modelPlanSignatures }) }));
      return validateProvider(home, dir).pools[0].errors.filter((error) => error.startsWith('modelPlanSignatures'));
    };
    assert.deepEqual(errorsWith(undefined), []);
    assert.deepEqual(errorsWith(['MODEL_NOT_IN_PLAN']), []);
    assert.equal(errorsWith('MODEL_NOT_IN_PLAN').length, 1);
    assert.equal(errorsWith(['']).length, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('no provider lists transient throttle wording as an auth signature', () => {
  // An auth hit is a sign-in failure before the limit rule is asked; grok
  // listed "rate limit" there until 0.35.2, so its 429 read as a dead credential.
  for (const [name, path] of Object.entries(PROVIDER_CONNECTORS)) {
    for (const phrase of connectorOf(path).authSignatures ?? []) {
      assert.doesNotMatch(phrase, /rate.?limit|too many requests|429/i, `${name}: "${phrase}"`);
    }
  }
});

test('throttle wording that also names a spent window is window wording; a long wait is not', () => {
  assert.equal(limitOf({}, 'Rate limit exceeded: weekly usage limit reached').limit, 'window');
  assert.equal(limitOf({}, 'Error: rate limit exceeded: quota for this month is spent').limit, 'window');
  assert.equal(limitOf({}, 'Too many requests (credits exhausted)').limit, 'window');
  // Window wording on the line after the notice counts; unrelated text further on does not.
  assert.equal(limitOf({}, 'Error: rate limited\nYour weekly limit resets Monday.').limit, 'window');
  assert.equal(
    limitOf({}, `${COMMAND_CODE_THROTTLE}\n\nlater: agent notes\nthe usage limit docs were read`).limit,
    'throttle',
  );
  // A throttle naming its own reset hours away still says nothing about a
  // spent window (Q6): it is a throttle whose wait is too long to sit out on
  // the same pool, so the attempt falls over instead.
  const fiveHours = findQuotaFailure({}, 'Rate limit exceeded · resets 3pm', { now: NOW, timeZone: 'UTC' });
  assert.equal(fiveHours.limit, 'throttle');
  assert.equal(fiveHours.transient, true);
  assert.equal(fiveHours.waitMs, 5 * 60 * 60_000);
  assert.equal(fiveHours.retrySamePool, false);
  // A short named wait stays a throttle and is the backoff.
  const shortWait = limitOf({}, 'too many requests; try again in 30 seconds');
  assert.deepEqual(shortWait, { signature: 'too many requests', limit: 'throttle', transient: true, waitMs: 30_000 });
  const edge = findQuotaFailure({}, `rate limited, try again in ${THROTTLE_MAX_WAIT_MS / 60_000} minutes`, { now: NOW });
  assert.equal(edge.limit, 'throttle');
  assert.equal(edge.retrySamePool, true);
  const beyond = findQuotaFailure({}, `rate limited, try again in ${THROTTLE_MAX_WAIT_MS / 60_000 + 1} minutes`, { now: NOW });
  assert.equal(beyond.limit, 'throttle');
  assert.equal(beyond.retrySamePool, false);
});

test('connector throttle wording extends the defaults; the wording decides, not the list', () => {
  const connector = { quotaSignatures: ['seat is spent'], throttleSignatures: ['slow down please'] };
  assert.deepEqual(limitOf(connector, 'slow down please'), {
    signature: 'slow down please', limit: 'throttle', transient: true, waitMs: null,
  });
  assert.equal(limitOf(connector, 'seat is spent').limit, 'window');
  assert.equal(limitOf({}, 'slow down please'), null, 'undeclared phrases are not limits');
  // An installed connector copy that listed a generic throttle phrase as window
  // wording (merged before the split) still gets the throttle behaviour.
  assert.equal(limitOf({ quotaSignatures: ['rate limit exceeded'] }, COMMAND_CODE_THROTTLE).limit, 'throttle');
  // The Q2 shape gate applies to throttle wording too.
  assert.equal(findQuotaFailure(connector, 'The agent wrote a longer note about the API, which said slow down please.'), null);
  // Narration about another service is still not a limit at all.
  assert.equal(findQuotaFailure({}, 'Rate limited by the GitHub API while listing PRs, retrying in 30s'), null);
});

test('classifyQuotaLimit reads the notice it is given', () => {
  assert.deepEqual(
    classifyQuotaLimit({}, { signature: 'rate limit exceeded', line: COMMAND_CODE_THROTTLE }, { now: NOW }),
    { limit: 'throttle', waitMs: null, resetAt: null, explicit: false },
  );
  // Window wording without a reset is not proof on its own (Q6).
  assert.deepEqual(
    classifyQuotaLimit({}, { signature: 'usage limit reached', line: 'usage limit reached' }, { now: NOW }),
    { limit: 'window', waitMs: null, resetAt: null, explicit: false },
  );
  const named = classifyQuotaLimit({}, {
    signature: 'hit your session limit', line: CLAUDE_SESSION_WINDOW,
  }, { now: NOW });
  assert.equal(named.explicit, true);
  assert.equal(iso(named.resetAt), '2026-09-08T11:00:00.000Z');
  // Wording that names no window is a throttle, never a spent window.
  assert.equal(classifyQuotaLimit({}, { signature: 'mystery', line: 'mystery' }, { now: NOW }).limit, 'throttle');
});

test('throttle backoff is short: the named wait, else the fixed schedule', () => {
  assert.deepEqual(THROTTLE_BACKOFF_MS, [20_000, 60_000]);
  assert.equal(MAX_THROTTLE_RETRIES, 2);
  assert.equal(throttleBackoffMs(1), 20_000);
  assert.equal(throttleBackoffMs(2), 60_000);
  assert.equal(throttleBackoffMs(9), 60_000);
  assert.equal(throttleBackoffMs(0), 20_000);
  assert.equal(throttleBackoffMs(1, { waitMs: 30_000 }), 30_000);
  assert.equal(throttleBackoffMs(1, { waitMs: 10 }), 1000);
  assert.equal(throttleBackoffMs(1, { waitMs: 99 * 60_000 }), THROTTLE_MAX_WAIT_MS);
  assert.equal(throttleBackoffMs(2, { waitMs: null }), 60_000);
});

test('throttle backoff jitter spreads parallel workers: up to half again the fixed step, never a named wait', () => {
  assert.equal(throttleBackoffMs(1, { jitter: 0 }), 20_000);
  assert.equal(throttleBackoffMs(1, { jitter: 0.5 }), 25_000);
  assert.equal(throttleBackoffMs(2, { jitter: 0.5 }), 75_000);
  assert.ok(throttleBackoffMs(1, { jitter: 0.999999 }) < 30_000);
  assert.ok(throttleBackoffMs(2, { jitter: 0.999999 }) < 90_000);
  // A wait the provider named is kept as named.
  assert.equal(throttleBackoffMs(1, { waitMs: 30_000, jitter: 0.5 }), 30_000);
  // Out-of-range jitter is clamped, not trusted.
  assert.equal(throttleBackoffMs(1, { jitter: 7 }), 20_000 + 10_000 - 1);
  assert.equal(throttleBackoffMs(1, { jitter: -1 }), 20_000);
  assert.equal(throttleBackoffMs(1, { jitter: Number.NaN }), 20_000);
});

// Cloudflare's API-level limit, code 971, seen 8 times on 2026-11-24 and read
// as a provider failure by 0.40.3 (bs-provider-kill-1124).
test('the Cloudflare 971 notice and any 429 line with a JSON body are throttle notices', () => {
  const cf971 = 'Too Many Requests: {"success":false,"errors":[{"code":971,"message":"Please wait and consider throttling your request speed"}],"messages":[],"result":null}';
  const hit = findQuotaFailure({}, cf971, { now: NOW });
  assert.ok(hit, '971 found');
  assert.equal(hit.limit, 'throttle');
  assert.equal(hit.retrySamePool, true);
  // HTTP 429's own reason phrase with whatever JSON body a provider sends.
  const other = findQuotaFailure({}, 'Too Many Requests: {"error":{"code":"slow_down","message":"try later"}}', { now: NOW });
  assert.ok(other, 'a 429 JSON body found');
  assert.equal(other.limit, 'throttle');
  // Prose about too many requests stays prose.
  assert.equal(findQuotaFailure({}, 'too many requests to the GitHub API slowed the crawl down', { now: NOW }), null);
});

test('the Workers AI 3021 wording is a throttle notice', () => {
  const line = 'Too Many Requests: {"errors":[{"message":"AiError: AiError: rate limiting: inference request per min rate reached (6d1ea148)","code":3021}]}';
  const hit = findQuotaFailure({}, line, { now: NOW });
  assert.ok(hit, 'found');
  assert.equal(hit.limit, 'throttle');
  assert.equal(hit.retrySamePool, true);
  // A line that mentions it past the head, and is not error-shaped, is not a
  // notice (narration quoted on the error channel).
  assert.equal(findQuotaFailure({}, 'When we load-tested the staging account last week, Cloudflare said inference request per min rate reached.', { now: NOW }), null);
});

// Strict review of 0.40.3 (28 Nov): Cloudflare's own wording counts only in
// Cloudflare's error shape, which may be a bare JSON body or a long one; and a
// 429 line is no longer "error-shaped" for the auth and plan gates.
const CF_BODY = (msg, extra = '') => `{"errors":[{"message":"${msg}","code":3021}],"success":false,"result":{},"messages":[]${extra}}`;
const CF_MSG = 'AiError: AiError: rate limiting: inference request per min rate reached (6d1ea148-0f94-4f01-adde-9e65e2f09183)';

test('a Workers AI 3021 body counts bare, and when longer than a notice line', () => {
  for (const [label, text] of [
    ['bare body', CF_BODY(CF_MSG)],
    ['429 line past 300 chars', `Too Many Requests: ${CF_BODY(CF_MSG, `,"meta":"${'x'.repeat(200)}"`)}`],
    ['AiError line', 'AiError: AiError: rate limiting: inference request per min rate reached (6d1ea148)'],
    ['971 bare body', '{"success":false,"errors":[{"code":971,"message":"Please wait and consider throttling your request speed"}],"messages":[],"result":null}'],
  ]) {
    const hit = findQuotaFailure({}, text, { now: NOW });
    assert.ok(hit, `${label}: found`);
    assert.equal(hit.limit, 'throttle', label);
    assert.equal(hit.retrySamePool, true, label);
  }
});

test('prose that quotes the Cloudflare wording is not a throttle', () => {
  for (const line of [
    'Cloudflare said inference request per min rate reached, so I waited and retried.',
    'Inference request per min rate reached is the 3021 wording; I added a test for it.',
    'Please wait and consider throttling your request speed, the docs say, for code 971.',
  ]) {
    assert.equal(findQuotaFailure({}, line, { now: NOW }), null, line);
  }
});

test('a 429 line with an auth or plan word is not a sign-in failure', () => {
  assert.equal(ERROR_SHAPED_LINE.test('Too many requests: GitHub throttled the search API, so I read files locally instead.'), false);
  const connector = { authSignatures: ['unauthorized', 'not authenticated'] };
  assert.equal(matchLikelyAuthFailure(connector, 'Too many requests: the relay said unauthorized for some calls, I retried them'), null);
  assert.equal(matchLikelyAuthFailure(connector, 'Too Many Requests: rate limiting for this API key; not authenticated callers get 10 rpm'), null);
  // The 429 JSON line itself is still a throttle notice.
  assert.equal(findQuotaFailure({}, `Too Many Requests: ${CF_BODY(CF_MSG)}`, { now: NOW })?.limit, 'throttle');
});

// Second strict review (28 Nov): Cloudflare's wording counts where an error
// line opens with it or with an error class, status or code; prose that only
// mentions AiError or a code does not.
test('Cloudflare wording counts in every error framing, and not in prose that names AiError or a code', () => {
  for (const line of [
    'Error: Inference request per min rate reached for model @cf/zai-org/glm-5.3',
    '429 Inference request per min rate reached',
    'HTTP 429: please wait and consider throttling your request speed',
    'AI_APICallError: Inference request per min rate reached',
    '3021: inference request per min rate reached',
    '"message": "Please wait and consider throttling your request speed"',
    'Inference request per min rate reached (6d1ea148)',
    'Too Many Requests: rate limiting: inference request per min rate reached (code 3021)',
  ]) {
    assert.equal(findQuotaFailure({}, line, { now: NOW })?.limit, 'throttle', line);
  }
  for (const line of [
    'The SDK throws AiError: inference request per min rate reached when we exceed 20 rpm; I added a backoff.',
    '- AiError: inference request per min rate reached is now a throttle',
    'I matched {"code": 3021} with the wording inference request per min rate reached in quota.js.',
  ]) {
    assert.equal(findQuotaFailure({}, line, { now: NOW }), null, line);
  }
});

// Third strict review (28 Nov): the error token must sit right before the
// wording, after any log prefix; prose that only opens like an error is not a
// notice. A window phrase inside a 429 body keeps its own signature.
test('Cloudflare wording counts after a log prefix and right after an error token, not in prose that opens like one', () => {
  const P = 'inference request per min rate reached';
  for (const line of [
    `2026-11-28T10:00:00.000Z ERROR AiError: ${P}`,
    `opencode: error: ${P}`,
    `Unhandled rejection: AiError: ${P}`,
    `Too Many Requests: AiError: ${P}`,
    `Too Many Requests. ${P}`,
    `Too Many Requests - ${P}`,
  ]) {
    assert.equal(findQuotaFailure({}, line, { now: NOW })?.limit, 'throttle', line);
  }
  for (const line of [
    `Error handling: when we see "${P}" we back off.`,
    `error code 3021 means ${P}; we retry.`,
    `3021 is the code for "${P}" in Cloudflare's docs.`,
    `429 is returned with "${P}" message per their docs.`,
    `error.message === "${P}"`,
    `{"note":"the doc says ${P} for 3021"}`,
    `"message": "I explained that ${P} is a throttle"`,
  ]) {
    assert.equal(findQuotaFailure({}, line, { now: NOW }), null, line);
  }
});

// Fourth strict review (28 Nov): a "message" key counts only in JSON, an
// escaped body counts, and prose after the phrase means it is not a notice.
test('Cloudflare wording: JSON keys only in JSON, escaped bodies count, prose after the phrase does not', () => {
  const P = 'inference request per min rate reached';
  for (const line of [
    String.raw`Error: "{\"errors\":[{\"message\":\"AiError: ${P}\",\"code\":3021}]}"`,
    `{"errors":[{"message":" ${P}","code":3021}]}`,
  ]) {
    assert.equal(findQuotaFailure({}, line, { now: NOW })?.limit, 'throttle', line);
  }
  for (const line of [
    `I matched "message": "${P}" in tests.`,
    `Error: ${P} would be classified as a throttle, I added that.`,
  ]) {
    assert.equal(findQuotaFailure({}, line, { now: NOW }), null, line);
  }
});

// CLOUDFLARE_LINE_CHARS (4000, src/lib/quota.js) is not exported, so the
// literal is restated here: a longer line returns before the Cloudflare
// matcher runs, and every line this check measures must stay under it.
const CLOUDFLARE_LINE_CAP = 4000;
// 4x the line may cost at most 8x the CPU: linear matching costs about 4x plus a constant, a quadratic one about 16x.
const MATCHER_GROWTH_BOUND = 8;

// The per-call CPU cost of each line, the best (minimum) of `reps` paired
// measurements, so one busy window cannot inflate one size only and the
// least noise a loaded machine leaves is what remains.
function matcherCostPerCall(lines, reps = 5, inner = 40) {
  const best = lines.map(() => Infinity);
  for (let rep = 0; rep < reps; rep += 1) {
    lines.forEach((line, i) => {
      const started = process.cpuUsage();
      for (let c = 0; c < inner; c += 1) findQuotaFailure({}, line, { now: NOW });
      const used = process.cpuUsage(started);
      best[i] = Math.min(best[i], (used.user + used.system) / inner);
    });
  }
  return best;
}

// `count` and `4 * count` repeats of `unit` must stay under the cap and cost
// the matcher at most MATCHER_GROWTH_BOUND times apart: that keeps the power
// to catch super-linear matching without an absolute budget a loaded machine
// breaks.
function assertMatcherScalesLinearly(unit, count, tail, label) {
  const lines = [count, count * 4].map((k) => unit.repeat(k) + tail);
  for (const line of lines) {
    assert.ok(line.length < CLOUDFLARE_LINE_CAP, `${label}: ${line.length} chars is not under the matcher's ${CLOUDFLARE_LINE_CAP}-char cap`);
  }
  for (const line of lines) findQuotaFailure({}, line, { now: NOW });
  const [small, big] = matcherCostPerCall(lines);
  const growth = big / small;
  assert.ok(growth < MATCHER_GROWTH_BOUND, `${label}: 4x the line cost ${growth.toFixed(2)}x the CPU (${lines[0].length} to ${lines[1].length} chars), above the ${MATCHER_GROWTH_BOUND}x bound only a super-linear matcher crosses`);
}

// Fifth strict review (28 Nov): a ':' lead only after a log-prefix shape,
// a '"' lead only in JSON, an "error" key like "message", a period before the
// closing quote, and no exponential matching time.
test('Cloudflare wording: log prefixes, not prose ending in an error token; JSON error keys; bounded time', () => {
  const P = 'inference request per min rate reached';
  for (const line of [
    '{"result":null,"success":false,"errors":[{"code":971,"message":"Please wait and consider throttling your request speed."}]}',
    `{"error":"${P}"}`,
    `"error": "${P}"`,
    `[cf] AiError: ${P}`,
  ]) {
    assert.equal(findQuotaFailure({}, line, { now: NOW })?.limit, 'throttle', line);
  }
  for (const line of [
    `Root cause: Error: ${P}`,
    `The log shows: AiError: ${P}`,
    `I got: Error: ${P}`,
    `Cloudflare replied: 429: ${P}`,
    `He wrote "AiError: ${P}"`,
    `{"type":"text","text":"The run failed: AiError: ${P}"}`,
  ]) {
    assert.equal(findQuotaFailure({}, line, { now: NOW }), null, line);
  }
  for (const [unit, count, sep] of [['error', 180, 'x '], ['a.error', 128, '! '], ['error.', 150, 'x '], ['error:', 150, 'x '], ['Error. ', 128, 'x ']]) {
    assertMatcherScalesLinearly(unit, count, `${sep}${P}`, `slow on ${unit}`);
  }
});

// cf:deepseek review (28 Nov): a bracket after the wording holds an id or a
// code, not words; after a closing quote only JSON punctuation follows.
test('Cloudflare wording: brackets hold an id, and a closing quote ends the JSON value', () => {
  const P = 'inference request per min rate reached';
  for (const line of [
    `AiError: ${P} (6d1ea148-0f94-4f01-adde-9e65e2f09183)`,
    `Too Many Requests: rate limiting: ${P} (code 3021)`,
    `${P} (6d1ea148)`,
    `"message": "${P}",`,
  ]) {
    assert.equal(findQuotaFailure({}, line, { now: NOW })?.limit, 'throttle', line);
  }
  for (const line of [
    `Error: ${P} (see the docs).`,
    `AiError: ${P} (I added a test for this).`,
    `[cf] AiError: ${P} (quoted from the docs)`,
    `INFO AiError: ${P} (in my report)`,
    `"message": "${P}" is what I matched in the test.`,
    `Inference request per min rate reached (this is the 3021 wording)`,
  ]) {
    assert.equal(findQuotaFailure({}, line, { now: NOW }), null, line);
  }
});

// Opus re-check (28 Nov, i6kuma): 429 framings before the reason phrase,
// square-bracket codes and retry clauses count; prose before "rejection:"
// does not; a run of level words and error tokens stays fast.
test('Cloudflare wording: 429 framings, bracket codes and retry clauses count; prose rejection leads do not; fast on word runs', () => {
  const P = 'inference request per min rate reached';
  for (const line of [
    `429 Too Many Requests: ${P}`,
    `HTTP 429 Too Many Requests: ${P}`,
    `Error: Too Many Requests: ${P}`,
    `AI_APICallError: Too Many Requests: ${P}`,
    `[stderr] Too Many Requests: ${P}`,
    `Inference request per min rate reached [code: 3021]`,
    `AiError: ${P} [3021]`,
    `AiError: ${P}; retry after 60s`,
    `Unhandled promise rejection: AiError: ${P}`,
  ]) {
    assert.equal(findQuotaFailure({}, line, { now: NOW })?.limit, 'throttle', line);
  }
  assert.equal(findQuotaFailure({}, `I handled every promise rejection: AiError: ${P}`, { now: NOW }), null);
  for (const [unit, count] of [['error ', 165], ['[x] ', 247], ['fatal error ', 82], ['2026-11-28T10:00:00Z ', 45]]) {
    assertMatcherScalesLinearly(unit, count, `!${P}`, `slow on ${unit}`);
  }
});

test('a window phrase inside a Too Many Requests body keeps its own signature', () => {
  const hit = findQuotaFailure({}, 'Too Many Requests: {"error":{"type":"usage_limit","code":"usage_credits_required","message":"Add credits to continue"}}', { now: NOW });
  assert.equal(hit?.signature, 'usage_credits_required');
});

// Q6: a limit's reset is known only two ways — the pool's own meter at >= 95%,
// or a provider line that says a usage window is spent AND names the reset.

/** The meter claude-code read when a transient line kept it out (2026-09-21). */
const INCIDENT_METER = {
  captured_at: '2026-09-08T09:55:00Z',
  pool: 'claude-code',
  five_hour: { utilization: 48, resets_at: '2026-09-08T12:00:00Z' },
  seven_day: { utilization: 78, resets_at: '2026-09-11T12:00:00Z' },
  monthly: null,
};

const decide = (connector, text, opts = {}) => decideUsageLimit({
  connector,
  failure: findQuotaFailure(connector, text, { now: NOW, timeZone: 'UTC' }),
  meter: INCIDENT_METER,
  now: NOW,
  timeZone: 'UTC',
  ...opts,
});

test('the real command-code and claude-code transient lines name no reset', () => {
  for (const name of ['command-code', 'claude-code']) {
    const connector = connectorOf(PROVIDER_CONNECTORS[name]);
    const decision = decide(connector, COMMAND_CODE_THROTTLE);
    assert.equal(decision.rule, 'transient', name);
    assert.equal(decision.until, null, name);
    assert.equal(decision.retrySamePool, true, name);
    assert.equal(decision.line, COMMAND_CODE_THROTTLE, name);
    // The why names the line and the reading it was decided on.
    assert.equal(
      decision.why,
      `rate limited (transient): "${COMMAND_CODE_THROTTLE}" · meter 5h 48% · weekly 78%, `
        + 'below 95%; no spent window with a reset named',
      name,
    );
  }
});

test('a meter at 96% is a spent window until that window resets, whatever the line says', () => {
  const connector = connectorOf(PROVIDER_CONNECTORS['claude-code']);
  const meter = { ...INCIDENT_METER, seven_day: { utilization: 96, resets_at: '2026-09-11T12:00:00Z' } };
  const decision = decide(connector, COMMAND_CODE_THROTTLE, { meter });
  assert.equal(decision.rule, 'meter');
  assert.equal(iso(decision.until), '2026-09-11T12:00:00.000Z');
  assert.deepEqual(decision.meterWindow, { window: 'weekly', usedPct: 96, resetsAt: '2026-09-11T12:00:00.000Z' });
  assert.equal(decision.meter.readAt, '2026-09-08T09:55:00.000Z');
  assert.match(decision.why, /^usage window spent: meter reads weekly 96% \(>= 95%\) · back at Fri 11 Sep 12:00 \(weekly reset\) · provider said "Error: Rate limit exceeded/);
  // The threshold is the documented 95%: 94.9% is below it, 95% is at it.
  assert.equal(QUOTA_METER_SPENT_PCT, 95);
  const below = decide(connector, COMMAND_CODE_THROTTLE, {
    meter: { ...INCIDENT_METER, five_hour: { utilization: 94.9, resets_at: '2026-09-08T12:00:00Z' } },
  });
  assert.equal(below.rule, 'transient');
  assert.equal(below.until, null);
  const at = decide(connector, COMMAND_CODE_THROTTLE, {
    meter: { ...INCIDENT_METER, five_hour: { utilization: 95, resets_at: '2026-09-08T12:00:00Z' } },
  });
  assert.equal(at.rule, 'meter');
  assert.equal(iso(at.until), '2026-09-08T12:00:00.000Z');
  // Two full windows: the fullest one gives the reset.
  const both = decide(connector, COMMAND_CODE_THROTTLE, {
    meter: {
      ...INCIDENT_METER,
      five_hour: { utilization: 100, resets_at: '2026-09-08T12:00:00Z' },
      seven_day: { utilization: 97, resets_at: '2026-09-11T12:00:00Z' },
    },
  });
  assert.equal(both.meterWindow.window, '5h');
  assert.equal(iso(both.until), '2026-09-08T12:00:00.000Z');
});

test('an explicit exhaustion line that names its reset is back at that reset', () => {
  const connector = connectorOf(PROVIDER_CONNECTORS['claude-code']);
  const decision = decide(connector, CLAUDE_SESSION_WINDOW);
  assert.equal(decision.rule, 'message');
  // 19:00 Asia/Hong_Kong = 11:00Z, one hour after the fixed clock.
  assert.equal(iso(decision.until), '2026-09-08T11:00:00.000Z');
  assert.equal(decision.resetsAt, '2026-09-08T11:00:00.000Z');
  assert.equal(decision.line, CLAUDE_SESSION_WINDOW);
  assert.equal(
    decision.why,
    `usage window spent: provider said "${CLAUDE_SESSION_WINDOW}" · back at 11:00 (the reset it named)`
      + ' · meter 5h 48% · weekly 78%',
  );
});

test('window wording without a reset, or a long throttle wait, names no reset below 95%', () => {
  for (const text of ['Error: usage limit reached', 'usage_credits_required', 'Rate limit exceeded · resets 3pm']) {
    const decision = decide(connectorOf(PROVIDER_CONNECTORS.codex), text);
    assert.equal(decision.rule, 'transient', text);
    assert.equal(decision.until, null, text);
  }
  assert.equal(decide({}, 'Rate limit exceeded · resets 3pm').retrySamePool, false);
  // No meter at all names no reset either.
  const unread = decide({}, 'Error: usage limit reached', { meter: null });
  assert.equal(unread.until, null);
  // A spent window with no reset says so in plain words.
  assert.equal(unread.why, 'usage window spent: provider said "Error: usage limit reached" · no reset named · meter not read');
});

test('both wordings are pinned for every provider: throttle retries, a named spent window has its reset', () => {
  const windowWithReset = 'Error: usage limit reached · resets 3pm';
  for (const [name, path] of Object.entries(PROVIDER_CONNECTORS)) {
    const connector = connectorOf(path);
    for (const throttle of [COMMAND_CODE_THROTTLE, '429 Too Many Requests']) {
      const decision = decide(connector, throttle);
      assert.equal(decision.until, null, `${name}: ${throttle}`);
    }
    const spent = decide(connector, windowWithReset);
    assert.equal(spent.rule, 'message', `${name}: spent window`);
    assert.equal(iso(spent.until), '2026-09-08T15:00:00.000Z', name);
    assert.equal(decide(connector, CLAUDE_SESSION_WINDOW).rule, 'message', `${name}: session window`);
  }
});

test('synthetic refusal windows and windows already over are not meter evidence', () => {
  const marker = {
    captured_at: '2026-09-08T09:59:00Z',
    source: 'quota-refusal',
    quota_refusal: { refused_at: '2026-09-08T09:59:00Z', resets_at: '2026-09-08T12:00:00Z', window: '5h' },
    five_hour: { utilization: 100, resets_at: '2026-09-08T12:00:00Z', source: 'quota-refusal' },
    seven_day: { utilization: 40, resets_at: '2026-09-11T12:00:00Z' },
  };
  const reading = meterReadingOf(marker, { now: NOW });
  assert.deepEqual(reading, {
    readAt: null,
    windows: [{ window: 'weekly', usedPct: 40, resetsAt: '2026-09-11T12:00:00.000Z' }],
  });
  assert.equal(decide({}, COMMAND_CODE_THROTTLE, { meter: marker }).until, null);
  const over = { captured_at: '2026-09-08T04:00:00Z', five_hour: { utilization: 100, resets_at: '2026-09-08T05:00:00Z' } };
  assert.equal(meterReadingOf(over, { now: NOW }), null);
  assert.equal(decide({}, COMMAND_CODE_THROTTLE, { meter: over }).until, null);
});

test('the meter is read from the home when not passed, and a state.json switch changes nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bullswarm-quota-home-'));
  try {
    mkdirSync(join(dir, 'meters'), { recursive: true });
    writeFileSync(join(dir, 'meters', 'claude-code.json'), `${JSON.stringify({
      ...INCIDENT_METER, five_hour: { utilization: 99, resets_at: '2026-09-08T12:00:00Z' },
    })}\n`);
    const connector = connectorOf(PROVIDER_CONNECTORS['claude-code']);
    const failure = findQuotaFailure(connector, COMMAND_CODE_THROTTLE);
    const read = decideUsageLimit({ connector, failure, pool: 'claude-code', bullswarmDir: dir, now: NOW });
    assert.equal(read.rule, 'meter');
    // An old home may still say `strategy.pausing: "off"`; nothing reads it.
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ strategy: { pausing: 'off' } }));
    assert.deepEqual(decideUsageLimit({ connector, failure, pool: 'claude-code', bullswarmDir: dir, now: NOW }), read);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a reset reads as a local clock today, else with its day', () => {
  assert.equal(formatResetClock(NOW + 60 * 60_000, { now: NOW, timeZone: 'Asia/Hong_Kong' }), '19:00');
  assert.equal(formatResetClock(Date.parse('2026-09-11T12:00:00Z'), { now: NOW, timeZone: 'UTC' }), 'Fri 11 Sep 12:00');
  assert.equal(formatResetClock(null, { now: NOW }), '?');
});

test('every decision has one shape: the reset when it is known, and no pause field', () => {
  const claude = connectorOf(PROVIDER_CONNECTORS['claude-code']);
  const fullMeter = { ...INCIDENT_METER, seven_day: { utilization: QUOTA_METER_SPENT_PCT, resets_at: '2026-09-11T12:00:00Z' } };
  const results = [
    decide(claude, CLAUDE_SESSION_WINDOW),
    decide(claude, COMMAND_CODE_THROTTLE, { meter: fullMeter }),
    decide(claude, COMMAND_CODE_THROTTLE),
  ];
  assert.deepEqual(results.map((result) => result.rule), ['message', 'meter', 'transient']);
  assert.deepEqual(results.map((result) => iso(result.until)), ['2026-09-08T11:00:00.000Z', '2026-09-11T12:00:00.000Z', null]);
  for (const result of results) {
    assert.deepEqual(Object.keys(result).sort(), [
      'decidedAt', 'limit', 'line', 'meter', 'meterWindow', 'resetsAt', 'retrySamePool', 'rule', 'until', 'waitMs', 'why',
    ], result.rule);
  }
});

test('every decision names the wording it read: limit window for a spent window or balance, throttle for request pacing', () => {
  const claude = connectorOf(PROVIDER_CONNECTORS['claude-code']);
  const fullMeter = { ...INCIDENT_METER, five_hour: { utilization: 100, resets_at: '2026-09-08T12:00:00Z' } };
  const cases = [
    ['Credit balance is too low', 'window'],
    ["You've hit your session limit", 'window'],
    [CLAUDE_SESSION_WINDOW, 'window'],
    ['Too many requests', 'throttle'],
    ['429 Too Many Requests', 'throttle'],
  ];
  for (const [text, limit] of cases) {
    for (const [meterName, meter] of [['below 95%', INCIDENT_METER], ['full', fullMeter], ['none', null]]) {
      const decision = decide(claude, text, { meter });
      const label = `${text} · meter ${meterName}`;
      assert.equal(decision.line, text, label);
      // The wording is read whatever the rule decided: a throttle can still
      // be spent on a full meter, and a spent window can still name no reset.
      assert.equal(decision.limit, limit, label);
    }
  }
  // The rules each case lands on, pinned so `limit` is seen to be
  // independent of them.
  assert.equal(decide(claude, 'Credit balance is too low').rule, 'transient');
  assert.equal(decide(claude, "You've hit your session limit").rule, 'transient');
  assert.equal(decide(claude, CLAUDE_SESSION_WINDOW).rule, 'message');
  assert.equal(decide(claude, 'Too many requests').rule, 'transient');
  assert.equal(decide(claude, 'Too many requests', { meter: fullMeter }).rule, 'meter');
  // No notice at all reads as a throttle: nothing says a window is spent.
  assert.equal(decideUsageLimit({ text: null, meter: null, now: NOW }).limit, 'throttle');
});

// The old deadline chain (message, else the cached 5h reset,
// else a flat 30 minutes), the raw substring matchers and the pause machinery
// (the switch, the proof check and the pause texts) had no caller left. A
// reset is only ever measured (Q3); findQuotaFailure is the one matcher.
test('the dead quota helpers stay deleted', async () => {
  const quota = await import('../src/lib/quota.js');
  for (const name of [
    'quotaQuarantineUntil', 'DEFAULT_QUOTA_QUARANTINE_MS', 'matchQuotaSignature', 'matchLikelyQuotaFailure',
    'decideQuotaPause', 'quotaPauseProven', 'pausingEnabled', 'readPausing', 'describePoolPause',
    'pauseWord', 'pauseProof', 'dropQuotaRefusalSnapshot', 'QUOTA_PAUSE_METER_PCT', 'formatPauseClock',
  ]) {
    assert.equal(Object.hasOwn(quota, name), false, name);
  }
  // Without a named reset or a full meter, nothing supplies a reset.
  const noReset = decideUsageLimit({ text: 'usage limit reached', meter: null, now: NOW });
  assert.deepEqual([noReset.rule, noReset.until, noReset.resetsAt], ['transient', null, null]);
});

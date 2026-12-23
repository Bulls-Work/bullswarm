// bullswarm claude-code provider — every Claude Code login on this machine
// as a pool, metered through the Anthropic OAuth usage endpoint (the same
// data the /usage slash command shows).
//
// One account = one config dir (`~/.claude` by default, or CLAUDE_CONFIG_DIR).
// Extra homes live next to it as `~/.claude-<slug>`. Credentials:
//   macOS Keychain `Claude Code-credentials` for ~/.claude (workers run with
//   CLAUDE_CONFIG_DIR unset), `Claude Code-credentials-<sha256(absPath)[:8]>`
//   for any other home (workers run with it set; see claudeHomeLaunch)
//   plus `$dir/.credentials.json` on every platform.
// No refresh flow — Claude Code rotates the token itself.

import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { retryAfterMsFromHeaders } from '../../meters/framework.js';
import { withPoolEnv } from '../../lib/worker-argv.js';
import { assertCliAccess, assertLoginAccess, underNodeTest } from '../../lib/login-access.js';
import {
  buildTranscriptIndex as buildClaudeTranscriptIndex,
  readTranscriptUsage as readClaudeTranscriptUsage,
} from '../../lib/transcripts/claude-code.js';
import { BAD_SIGN_IN_KEY, badSignInKey } from '../../lib/sign-in-key.js';

export const name = 'claude-code';
export const displayName = 'Claude';

const DISCOVERY_TIMEOUT_MS = 15_000;
const DISCOVERY_ARGS = [
  '-p',
  '--input-format', 'stream-json',
  '--output-format', 'stream-json',
  '--verbose',
  '--safe-mode',
  '--no-session-persistence',
];
const DISCOVERY_REQUEST = {
  type: 'control_request',
  request_id: 'bullswarm-model-discovery',
  request: { subtype: 'initialize' },
};

const USAGE_ENDPOINT = 'https://api.anthropic.com/api/oauth/usage';
const BETA_HEADER = 'oauth-2025-04-20';
const EXPIRY_SKEW_MS = 60_000;
const HOME_MARKERS = ['.credentials.json', '.claude.json', 'settings.json', 'projects'];

function inferredClaudeId(description) {
  const match = String(description ?? '').match(/\b(Opus|Fable|Sonnet|Haiku)\s+(\d+(?:\.\d+)*)\b/i);
  if (!match) return null;
  return `claude-${match[1].toLowerCase()}-${match[2].replaceAll('.', '-')}`;
}

/**
 * Normalize the initialize control response into stable model choices.
 * Claude currently returns aliases for some rows. For those rows the concrete
 * family/version is inferred from the CLI's own display name or description and is
 * labelled as such; a literal full ID is never rewritten. The explicit [1m]
 * selector remains part of the model ID because it is meaningful to --model.
 */
export function parseClaudeModelDiscovery(output) {
  const events = String(output ?? '').split(/\r?\n/).filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
  const response = events.find((event) => event.type === 'control_response'
    && event.response?.subtype === 'success'
    && Array.isArray(event.response?.response?.models));
  if (!response) throw new Error('Claude Code did not return initialize models (CLI may be too old)');
  const models = [];
  const seen = new Set();
  for (const row of response.response.response.models) {
    const value = typeof row?.value === 'string' ? row.value.trim() : '';
    if (!value) continue;
    const literal = value.startsWith('claude-');
    // An alias row names its model in displayName ("Opus 5.5") on current
    // CLIs, in the description ("Sonnet 5.5 · …") on older ones and for
    // `default`, whose displayName is "Default (recommended)".
    const fromName = literal ? null : inferredClaudeId(row.displayName);
    const inferred = literal
      ? value.replace(/\[1m\]$/, '')
      : fromName ?? inferredClaudeId(row.description);
    if (!inferred) continue;
    const context = value.endsWith('[1m]') ? '[1m]' : '';
    // `default` describes the base model; the separate explicit 1M row keeps
    // the context selector. This also gives rungs a stable non-alias ID.
    const id = literal ? value : `${inferred}${value === 'default' ? '' : context}`;
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      displayName: typeof row.displayName === 'string' ? row.displayName : null,
      alias: literal ? null : value,
      idSource: literal ? 'cli' : fromName ? 'display-name-inferred' : 'description-inferred',
    });
  }
  if (!models.length) throw new Error('Claude Code initialize returned no usable models');
  return models;
}

function runClaudeDiscovery({ command, args, env, input, timeoutMs }) {
  // Starting the real CLI with the real home reads its login.
  assertCliAccess('Starting claude for model discovery', env);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let pending = '';
    let stderr = '';
    let settled = false;
    const finish = (error = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Discovery owns the process lifetime. kill() is harmless after exit and
      // ensures a CLI that answered but did not close cannot linger.
      child.kill('SIGKILL');
      if (error) reject(error);
      else resolve(stdout);
    };
    const timer = setTimeout(() => finish(new Error(`Claude Code model discovery timed out after ${timeoutMs}ms`)), timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      pending += chunk;
      let newline;
      while ((newline = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        if (!line) continue;
        try {
          const event = JSON.parse(line);
          if (event.type === 'control_response'
            && event.response?.subtype === 'success'
            && Array.isArray(event.response?.response?.models)) finish();
        } catch { /* parser reports malformed/old output after process close */ }
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', finish);
    child.once('close', (code) => {
      if (code === 0) finish();
      else finish(new Error(`Claude Code model discovery exited ${code}${stderr.trim() ? `: ${stderr.trim()}` : ''}`));
    });
    // A command that exits before it reads its input breaks this pipe (EPIPE).
    // The write failing is not the story: the close handler reports the exit
    // code and stderr, so this only keeps the error from going uncaught.
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export async function discoverModels(connector, { executor = runClaudeDiscovery } = {}) {
  const timeoutMs = Number(connector?.modelDiscovery?.timeoutMs ?? DISCOVERY_TIMEOUT_MS);
  const command = connector?.bin ?? connector?.spawn?.cmd?.[0] ?? 'claude';
  const output = await executor({
    command,
    args: DISCOVERY_ARGS,
    env: withPoolEnv(process.env, connector),
    input: `${JSON.stringify(DISCOVERY_REQUEST)}\n`,
    timeoutMs,
  });
  return {
    command: [command, ...DISCOVERY_ARGS],
    models: parseClaudeModelDiscovery(output),
  };
}

export class ClaudeMeterError extends Error {
  constructor(message, code, { status = null, retryAfterMs = null, keyExpiresAt = null } = {}) {
    super(message);
    this.code = code; // no_token | expired | http | parse | network
    // `expired` only: when the key lapsed (ms), never the key itself.
    if (keyExpiresAt != null) this.keyExpiresAt = keyExpiresAt;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    // No login at all is a dead sign-in (registry.js meterSignInFailed), as a
    // 401 is: a pool's workers read the same login its meter reads (the
    // default home's with CLAUDE_CONFIG_DIR removed), so every step sent there
    // would fail sign-in. It keeps the pool out of picks only while this
    // reading holds. An expired token is not one: Claude Code refreshes it.
    if (code === 'no_token') this.signInFailed = true;
  }
}

export const DEFAULT_KEYCHAIN_SERVICE = 'Claude Code-credentials';

// --- credentials ----------------------------------------------------------------

export function isUsable(creds, now = Date.now(), skewMs = EXPIRY_SKEW_MS) {
  return Boolean(creds) && creds.expiresAt - skewMs > now;
}

// `security find-generic-password` takes 100–300 ms and blocks the caller;
// the dashboard used to pay it on every one-second tick. A login changes the
// keychain entry rarely, so one read serves a minute of callers.
const KEYCHAIN_CACHE_MS = 60_000;
const keychainCache = new Map();

// A service can hold more than one item, one per account name, and
// `find-generic-password -s` returns only the first. Seen 14 Dec: an
// `unknown` item holding only an MCP server's sign-in (`mcpOAuth`) came first,
// hid the `claudeAiOauth` item beside it, and the login left `bullswarm pools`.
// So when the first item has no Claude token, every account of the service is
// tried and the token that lasts longest wins.
export function readFromMacKeychain(service = DEFAULT_KEYCHAIN_SERVICE, { now = Date.now(), run = execFileSync } = {}) {
  // Only the real `security` command is guarded; an injected runner is a test's.
  if (run === execFileSync) {
    assertLoginAccess({ what: 'Reading the Claude login from the macOS keychain', keychain: true });
    if (underNodeTest()) return null;
  }
  const cached = keychainCache.get(service);
  if (cached && now - cached.at < KEYCHAIN_CACHE_MS) return cached.value;
  const security = (args) => run('security', args, { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' });
  const read = (args) => {
    try {
      return extractCredentials(security(args));
    } catch {
      return null;
    }
  };
  let value = read(['find-generic-password', '-s', service, '-w']);
  if (!value) {
    for (const account of keychainAccounts(service, security)) {
      const got = read(['find-generic-password', '-s', service, '-a', account, '-w']);
      if (got && (!value || got.expiresAt > value.expiresAt)) value = got;
    }
  }
  keychainCache.set(service, { at: now, value });
  return value;
}

// The account names of the generic-password items under one service, read
// from `security dump-keychain` without -d: attributes only, no secret.
export function keychainAccounts(service, security) {
  let dump = '';
  try {
    dump = security(['dump-keychain']);
  } catch {
    return [];
  }
  const accounts = [];
  for (const item of String(dump).split(/^keychain: /m)) {
    const svce = item.match(/"svce"<blob>="(.*)"\s*$/m)?.[1];
    const acct = item.match(/"acct"<blob>="(.*)"\s*$/m)?.[1];
    if (svce === service && acct !== undefined && !accounts.includes(acct)) accounts.push(acct);
  }
  return accounts;
}

export function extractCredentials(blob) {
  try {
    const oauth = JSON.parse(blob)?.claudeAiOauth;
    const accessToken = typeof oauth?.accessToken === 'string' ? oauth.accessToken : null;
    const expiresAt = typeof oauth?.expiresAt === 'number' ? oauth.expiresAt : null;
    if (!accessToken || expiresAt === null) return null;
    return {
      accessToken,
      expiresAt,
      subscriptionType: typeof oauth?.subscriptionType === 'string' && oauth.subscriptionType.trim()
        ? oauth.subscriptionType.trim()
        : null,
      rateLimitTier: typeof oauth?.rateLimitTier === 'string' && oauth.rateLimitTier.trim()
        ? oauth.rateLimitTier.trim()
        : null,
    };
  } catch {
    return null;
  }
}

/**
 * A human plan label from Claude Code's local OAuth metadata. The raw
 * subscriptionType and rateLimitTier are retained on the snapshot as well;
 * this label is only a convenience for a reader and price-table lookup.
 */
export function claudePlanName({ subscriptionType = null, rateLimitTier = null } = {}) {
  const subscription = typeof subscriptionType === 'string' ? subscriptionType.trim().toLowerCase() : '';
  const tier = typeof rateLimitTier === 'string' ? rateLimitTier.trim().toLowerCase() : '';
  const combined = `${subscription} ${tier}`;
  // Team and enterprise seats can carry a Max-shaped usage tier; that tier is
  // a limit multiplier, not the seat's individual billing plan.
  if (subscription.includes('team') || subscription.includes('enterprise')) return subscriptionType.trim();
  const max = combined.match(/max[^0-9]*(5|10|20)\s*x?/i);
  if (max) return `max ${max[1]}x`;
  if (subscription.includes('pro') || tier.includes('pro')) return 'pro';
  if (subscription.includes('free') || tier.includes('free')) return 'free';
  if (subscription) return subscriptionType.trim();
  if (tier) return rateLimitTier.trim();
  return null;
}

// --- home discovery and pool naming ------------------------------------------------

export function defaultClaudeHome(homeDir = homedir()) {
  return resolve(join(homeDir, '.claude'));
}

/**
 * How a worker for one Claude home is launched, and the keychain entry that
 * worker's `claude` will read. One function answers both so the token the
 * meter checks is always the token the worker uses.
 *
 * On macOS `claude` reads `Claude Code-credentials` only while
 * CLAUDE_CONFIG_DIR is unset. Once the variable is set, even to exactly
 * `~/.claude`, it reads `Claude Code-credentials-<first 8 hex of
 * sha256(path)>`. So the default home is launched with the variable removed
 * (not inherited: the caller may itself run under another home), and every
 * other home is launched with it set to that home.
 *
 * Returns `{ configDir, env, unsetEnv, keychainService }`; `env` and
 * `unsetEnv` are the pool fields of the same names.
 */
export function claudeHomeLaunch(configDir, homeDir = homedir()) {
  const resolved = resolve(configDir);
  const env = resolved === defaultClaudeHome(homeDir) ? {} : { CLAUDE_CONFIG_DIR: resolved };
  return {
    configDir: resolved,
    env,
    unsetEnv: env.CLAUDE_CONFIG_DIR ? [] : ['CLAUDE_CONFIG_DIR'],
    keychainService: keychainServiceForLaunchEnv(env),
  };
}

/** The keychain entry `claude` reads under a launch env from claudeHomeLaunch. */
export function keychainServiceForLaunchEnv(env) {
  const dir = env?.CLAUDE_CONFIG_DIR;
  if (!dir) return DEFAULT_KEYCHAIN_SERVICE;
  const hash = createHash('sha256').update(dir).digest('hex').slice(0, 8);
  return `${DEFAULT_KEYCHAIN_SERVICE}-${hash}`;
}

export function accountSlugForConfigDir(configDir, homeDir = homedir()) {
  const resolved = resolve(configDir);
  if (resolved === defaultClaudeHome(homeDir)) return null;
  const base = basename(resolved);
  if (base.startsWith('.claude-')) {
    const slug = base.slice('.claude-'.length);
    return slug.length > 0 ? slug : 'alt';
  }
  if (base.startsWith('.claude')) {
    const rest = base.slice('.claude'.length).replace(/^-+/, '');
    return rest.length > 0 ? rest : 'alt';
  }
  return base || 'alt';
}

export function poolNameForSlug(slug) {
  return slug ? `claude-code:${slug}` : 'claude-code';
}

export function looksLikeClaudeHome(dir) {
  try {
    if (!statSync(dir).isDirectory()) return false;
  } catch {
    return false;
  }
  return HOME_MARKERS.some((marker) => existsSync(join(dir, marker)));
}

export function discoverClaudeConfigDirs(opts = {}) {
  const homeDir = opts.homeDir ?? homedir();
  const found = [];
  const seen = new Set();
  const add = (dir) => {
    const resolved = resolve(dir);
    if (seen.has(resolved)) return;
    if (!looksLikeClaudeHome(resolved)) return;
    seen.add(resolved);
    found.push(resolved);
  };
  add(join(homeDir, '.claude'));
  try {
    for (const entry of readdirSync(homeDir)) {
      if (!entry.startsWith('.claude-')) continue;
      add(join(homeDir, entry));
    }
  } catch { /* unreadable home */ }
  const envDir = opts.envConfigDir ?? process.env.CLAUDE_CONFIG_DIR;
  if (envDir && String(envDir).trim()) add(String(envDir).trim());
  return found;
}

function readCredentialsFile(path) {
  // Outside the try: a refusal must stop the read, not read as "no login".
  assertLoginAccess({ what: 'Reading the Claude login file', path });
  try {
    return extractCredentials(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

export function readAccountCredentials(configDir, opts = {}) {
  const homeDir = opts.homeDir ?? homedir();
  const nowMs = opts.nowMs ?? Date.now();
  const os = opts.platform ?? platform();
  const keychainRead = opts.readKeychain ?? readFromMacKeychain;
  const usableOnly = opts.usableOnly !== false;

  const fileCreds = readCredentialsFile(join(configDir, '.credentials.json'));
  let keychainCreds = null;
  if (os === 'darwin') {
    keychainCreds = keychainRead(claudeHomeLaunch(configDir, homeDir).keychainService);
  }
  const extraFile = resolve(configDir) === defaultClaudeHome(homeDir)
    ? readCredentialsFile(join(homeDir, '.config', 'claude', 'credentials.json'))
    : null;

  const candidates = [];
  // macOS keychain entries historically contain only the token and expiry.
  // Merge the file's non-secret plan metadata into that token so detection is
  // still sourced from `.credentials.json`, without ever shelling out to read
  // the plan itself.
  const mergedKeychain = keychainCreds && fileCreds
    ? {
      ...fileCreds,
      ...keychainCreds,
      subscriptionType: fileCreds.subscriptionType ?? keychainCreds.subscriptionType ?? null,
      rateLimitTier: fileCreds.rateLimitTier ?? keychainCreds.rateLimitTier ?? null,
    }
    : keychainCreds;
  if (mergedKeychain) candidates.push({ creds: mergedKeychain, source: 'keychain' });
  if (fileCreds) candidates.push({ creds: fileCreds, source: 'file' });
  if (extraFile) candidates.push({ creds: extraFile, source: 'file' });
  for (const c of candidates) {
    if (!usableOnly || isUsable(c.creds, nowMs)) return c;
  }
  return null;
}

// The shell command that opens `claude` on this home exactly as its workers
// run, so a sign-in made with it lands in the keychain entry they read.
// Quoted for a POSIX shell, so it can be pasted as is (a home path may
// contain a space); left bare when it has no character a shell treats specially.
export function profileCommand(configDir, bin = 'claude', homeDir = homedir()) {
  const launch = claudeHomeLaunch(configDir, homeDir);
  return launch.env.CLAUDE_CONFIG_DIR
    ? `CLAUDE_CONFIG_DIR=${shellQuote(launch.env.CLAUDE_CONFIG_DIR)} ${shellQuote(bin)}`
    : `env -u CLAUDE_CONFIG_DIR ${shellQuote(bin)}`;
}

function shellQuote(text) {
  const value = String(text);
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

// The Anthropic account a home is logged into, as recorded by `claude` itself.
// A token string cannot answer this: signing the same account in twice mints
// two unrelated access tokens, so token equality sees two accounts where the
// subscription — and its quota — is one.
//
// Read from where `claude` keeps it under the env its workers run with
// (claudeHomeLaunch): `$CLAUDE_CONFIG_DIR/.claude.json` for a home launched
// with the variable set, and `~/.claude.json` (the user's home directory, not
// ~/.claude) for the default home, launched with it removed. A
// `~/.claude/.claude.json` left by workers that once ran with the variable
// set to ~/.claude is no longer updated, so it is not read.
export function claudeConfigFile(configDir, homeDir = homedir()) {
  return claudeHomeLaunch(configDir, homeDir).env.CLAUDE_CONFIG_DIR
    ? join(resolve(configDir), '.claude.json')
    : join(homeDir, '.claude.json');
}

export function accountIdentity(configDir, opts = {}) {
  const read = opts.readClaudeConfig ?? ((path) => readFileSync(path, 'utf8'));
  const file = claudeConfigFile(configDir, opts.homeDir ?? homedir());
  // Outside the try: a refusal must stop the read, not read as "no account".
  if (!opts.readClaudeConfig) assertLoginAccess({ what: 'Reading the Claude account file', path: file });
  try {
    const uuid = JSON.parse(read(file))?.oauthAccount?.accountUuid;
    return typeof uuid === 'string' && uuid.length > 0 ? `account:${uuid}` : null;
  } catch {
    // No .claude.json, unreadable, or a home that predates the field.
    return null;
  }
}

/**
 * The Claude logins on this machine, one per account. By default only homes
 * whose access key is live now. `everyLogin: true` lists every login that
 * exists: a home whose key lapsed (nobody used it for some hours; Claude Code
 * renews the key on its next use) and a home that records an account but has
 * no readable key (`creds` null, `source` null). A pool list built from live
 * keys alone lost an unused login without a word (23 Dec 2026). Of two homes
 * on one account the one with a live key wins, then a lapsed one.
 */
export function discoverClaudeAccounts(opts = {}) {
  const homeDir = opts.homeDir ?? homedir();
  const dirs = discoverClaudeConfigDirs({
    homeDir,
    envConfigDir: opts.envConfigDir,
  });
  const read = (configDir, usableOnly) => readAccountCredentials(configDir, { ...opts, usableOnly });
  const homes = [];
  for (const configDir of dirs) {
    const live = read(configDir, opts.everyLogin === true || opts.usableOnly !== false);
    const got = live ?? (opts.everyLogin === true ? read(configDir, false) : null);
    const identity = got || opts.everyLogin === true ? accountIdentity(configDir, { ...opts, homeDir }) : null;
    if (!got && !identity) continue;
    homes.push({ configDir, identity, got: got ?? { creds: null, source: null }, rank: live ? 0 : got ? 1 : 2 });
  }
  homes.sort((a, b) => a.rank - b.rank); // stable: `dirs` order within a rank
  const accounts = [];
  const seen = new Set();
  for (const { configDir, identity, got } of homes) {
    // Keyed on the account when the home records one, on the raw token when it
    // does not. `dirs` starts at the default home, so first-wins keeps the
    // caller's own login and drops the duplicate — routing never hands work to
    // the subscription already running the session.
    const key = identity ?? `token:${got.creds.accessToken}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const slug = accountSlugForConfigDir(configDir, homeDir);
    accounts.push({
      configDir,
      slug,
      pool: poolNameForSlug(slug),
      command: profileCommand(configDir, opts.bin ?? 'claude', homeDir),
      creds: got.creds,
      source: got.source,
    });
  }
  accounts.sort((a, b) => {
    if (a.slug === null) return -1;
    if (b.slug === null) return 1;
    return a.slug.localeCompare(b.slug);
  });
  return accounts;
}

// --- pools -----------------------------------------------------------------------

const STRICT_MCP_FLAG = '--strict-mcp-config';

/**
 * The packaged `claude-code` connector once per login. The default home keeps
 * the historical pool name `claude-code` and runs its workers with
 * CLAUDE_CONFIG_DIR removed (`unsetEnv`); extra homes become
 * `claude-code:<slug>` with CLAUDE_CONFIG_DIR in env so spawn bills that seat.
 * Discovery is filesystem-driven — never a hardcoded profile list. A login
 * whose key has lapsed or cannot be read is still a pool: its meter says why.
 *
 * ctx.opts carries test injection: `accounts`, `homeDir`, `envConfigDir`,
 * `disabled`, and `platform`, `readKeychain`, `nowMs` (readAccountCredentials).
 */
export function connectors(ctx = {}) {
  const base = ctx.template;
  if (!base) return [];
  const opts = ctx.opts ?? {};
  const env = ctx.env ?? process.env;
  const homeDir = opts.homeDir ?? ctx.home;
  const bin = base.bin ?? 'claude';
  // The default home's workers run with CLAUDE_CONFIG_DIR removed, so they
  // use the same keychain entry the meter reads (claudeHomeLaunch). Set
  // before any early return: with extra homes turned off the default pool
  // must still not inherit the caller's home.
  const baseEnv = { ...(base.env ?? {}) };
  delete baseEnv.CLAUDE_CONFIG_DIR;
  // With the variable removed `claude` reads ~/.claude.json, which lists the
  // user's own MCP servers (a worker with CLAUDE_CONFIG_DIR=~/.claude read
  // ~/.claude/.claude.json, which lists none of its own). A default-pool
  // worker runs with permissions skipped, so it must not start them.
  // --strict-mcp-config cannot leave those out alone: it ignores every MCP
  // configuration but --mcp-config, which Bullswarm never passes. So a
  // default-pool worker has NO MCP server: no user-scope server, and also
  // none of the plugin servers (enabledPlugins) or claude.ai connectors that
  // a 0.38.11 worker under ~/.claude still loaded. A named home's worker
  // starts with --strict-mcp-config too: its login's MCP servers stay off
  // unless the step asks for them (`connectedTools: true`, `run
  // --connected-tools`), which drops the flag for that worker only
  // (worker-argv.js connectorForStep). The default home cannot take such a
  // step: its config file ~/.claude.json is the user's own, shared with their
  // interactive sessions, so it declares no `connectedTools`.
  // The packaged connector.json carries the flag itself, so a custom provider
  // built on it starts none either; it is added here only when missing.
  const baseSpawn = structuredClone(base.spawn ?? null);
  const useDefault = (defaultDir) => {
    const launch = claudeHomeLaunch(defaultDir, homeDir);
    base.env = { ...baseEnv, ...launch.env };
    base.unsetEnv = launch.unsetEnv;
    if (Array.isArray(baseSpawn?.cmd)) {
      const strict = !launch.env.CLAUDE_CONFIG_DIR && !baseSpawn.cmd.includes(STRICT_MCP_FLAG);
      base.spawn = { ...baseSpawn, cmd: strict ? [...baseSpawn.cmd, STRICT_MCP_FLAG] : [...baseSpawn.cmd] };
    }
    base.profile = { slug: null, configDir: launch.configDir, command: profileCommand(defaultDir, bin, homeDir) };
  };
  useDefault(defaultClaudeHome(homeDir));
  // Under a node test, do not scan the operator's real extra Claude homes
  // unless the test injects `accounts` or `homeDir`. A real Bullswarm that
  // somebody's own test starts is no test (underNodeTest).
  if (underNodeTest({ env }) && opts.accounts == null && opts.homeDir == null) {
    return [base];
  }
  if (opts.disabled === true) return [base];
  if (env.BULLSWARM_DISABLE_CLAUDE_PROFILES === '1') return [base];
  const accounts = opts.accounts ?? discoverClaudeAccounts({
    homeDir,
    envConfigDir: opts.envConfigDir,
    bin,
    platform: opts.platform,
    readKeychain: opts.readKeychain,
    nowMs: opts.nowMs,
    everyLogin: true,
  });
  const defaultDir = accounts.find((a) => a.slug == null)?.configDir;
  if (defaultDir) useDefault(defaultDir);
  const pools = [base];
  const names = new Set([base.name]);
  for (const account of accounts) {
    if (!account.slug) continue;
    const poolName = account.pool;
    if (names.has(poolName)) continue;
    names.add(poolName);
    const clone = structuredClone(base);
    clone.name = poolName;
    // A named home runs with no MCP server by default, like the default
    // home; a step that asks for connected tools runs without the flag.
    if (Array.isArray(baseSpawn?.cmd)) {
      clone.spawn = {
        ...structuredClone(baseSpawn),
        cmd: baseSpawn.cmd.includes(STRICT_MCP_FLAG) ? [...baseSpawn.cmd] : [...baseSpawn.cmd, STRICT_MCP_FLAG],
      };
      clone.connectedTools = { offArgs: [STRICT_MCP_FLAG] };
    } else if (baseSpawn) clone.spawn = structuredClone(baseSpawn);
    // No credentialGroup, deliberately: each home is a SEPARATE subscription
    // with its own credential and its own window. One seat's auth failure
    // says nothing about the next one, so a dispatch never skips one for
    // another's sign-in failure (contrast the opencode provider, where three
    // pools share one relay).
    const launch = claudeHomeLaunch(account.configDir, homeDir);
    clone.env = { ...baseEnv, ...launch.env };
    clone.unsetEnv = launch.unsetEnv;
    clone.configDirs = [account.configDir];
    clone.flags = { ...(base.flags ?? {}), isCaller: false };
    clone.profile = {
      slug: account.slug,
      configDir: account.configDir,
      command: account.command,
    };
    pools.push(clone);
  }
  return pools;
}

// --- meter -----------------------------------------------------------------------

function normalizeWindow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    utilization: typeof raw.utilization === 'number' ? raw.utilization : null,
    resets_at: typeof raw.resets_at === 'string' ? raw.resets_at : null,
  };
}

export function parseClaudeUsage(body, pool = 'claude-code', credentials = null) {
  if (!body || typeof body !== 'object') {
    throw new ClaudeMeterError('Claude usage response missing body', 'parse');
  }
  const subscriptionType = typeof credentials?.subscriptionType === 'string' && credentials.subscriptionType.trim()
    ? credentials.subscriptionType.trim()
    : null;
  const rateLimitTier = typeof credentials?.rateLimitTier === 'string' && credentials.rateLimitTier.trim()
    ? credentials.rateLimitTier.trim()
    : null;
  const planName = claudePlanName({ subscriptionType, rateLimitTier });
  return {
    captured_at: new Date().toISOString(),
    pool,
    five_hour: normalizeWindow(body.five_hour) ?? { utilization: null, resets_at: null },
    seven_day: normalizeWindow(body.seven_day) ?? { utilization: null, resets_at: null },
    monthly: null,
    seven_day_opus: normalizeWindow(body.seven_day_opus),
    seven_day_sonnet: normalizeWindow(body.seven_day_sonnet),
    // Keep `plan_type` consistent with other provider snapshots while also
    // exposing the two exact fields Claude Code persists locally. Prefer the
    // canonical tier label when both fields make one available.
    plan_type: planName ?? subscriptionType ?? rateLimitTier,
    plan_name: planName,
    subscription_type: subscriptionType,
    rate_limit_tier: rateLimitTier,
  };
}

// The command that signs a pool's home in where its meter and workers read
// the login (profileCommand): the pool's own when it carries one, the default
// home's for `claude-code`, null for an extra home that was not found.
function loginCommandFor(pool, poolName, homeDir) {
  if (typeof pool?.profile?.command === 'string' && pool.profile.command) return pool.profile.command;
  if (!poolName || poolName === 'claude-code' || poolName === 'claude') return profileCommand(defaultClaudeHome(homeDir), pool?.bin ?? 'claude', homeDir);
  return null;
}

export async function fetchClaudeUsageWithCredentials(creds, pool = 'claude-code', { loginCommand = null } = {}) {
  if (!creds) {
    // A plain `claude` inherits the caller's CLAUDE_CONFIG_DIR and would sign
    // in to another home's keychain entry.
    const command = loginCommand ?? profileCommand(defaultClaudeHome());
    throw new ClaudeMeterError(`No Claude Code OAuth token. Run \`${command}\` to log in.`, 'no_token');
  }
  if (!isUsable(creds)) {
    throw new ClaudeMeterError(
      'Claude OAuth token expired; open Claude Code to refresh it.',
      'expired',
      { keyExpiresAt: creds.expiresAt },
    );
  }

  if (badSignInKey(creds.accessToken)) throw new ClaudeMeterError(BAD_SIGN_IN_KEY, 'no_token');
  let res;
  try {
    res = await fetch(USAGE_ENDPOINT, {
      headers: {
        Authorization: `Bearer ${creds.accessToken}`,
        'anthropic-beta': BETA_HEADER,
        'User-Agent': 'bullswarm',
      },
    });
  } catch (err) {
    throw new ClaudeMeterError(`Network error reaching Anthropic: ${err.message}`, 'network');
  }
  if (!res.ok) {
    throw new ClaudeMeterError(`Usage endpoint returned ${res.status}`, 'http', {
      status: res.status,
      retryAfterMs: retryAfterMsFromHeaders(res.headers),
    });
  }
  let body;
  try {
    body = await res.json();
  } catch (err) {
    throw new ClaudeMeterError(`Failed to parse usage response: ${err.message}`, 'parse');
  }
  return parseClaudeUsage(body, pool, creds);
}

/**
 * The usage snapshot for one pool (`claude-code`, `claude-code:<slug>`, or the
 * legacy `claude` alias), read with that home's own credential.
 */
export async function readUsage(pool, ctx = {}) {
  const poolName = typeof pool === 'string' ? pool : pool?.name;
  const opts = ctx.opts ?? {};
  // readKeychain, platform and nowMs are test seams (readAccountCredentials).
  const discover = (which) => discoverClaudeAccounts({
    homeDir: opts.homeDir ?? ctx.home,
    envConfigDir: opts.envConfigDir,
    readKeychain: opts.readKeychain,
    platform: opts.platform,
    nowMs: opts.nowMs,
    ...which,
  });
  const slug = poolName?.startsWith('claude-code:') ? poolName.slice('claude-code:'.length) : null;
  const find = (accounts) => accounts.find((a) => poolNameForSlug(a.slug) === poolName)
    ?? accounts.find((a) => a.slug === slug);
  // The same search as the pool list (connectors), so a pool is read from the
  // home it runs on. A lapsed key is a login all the same: Claude Code
  // refreshes it on its next run, so it reads `expired`, never `no_token` (a
  // sign-in failure that would keep the pool out of picks). The second search
  // is for the default home when a named home holds its account.
  const account = find(discover({ everyLogin: true })) ?? find(discover({ usableOnly: false }));
  const homeDir = opts.homeDir ?? ctx.home;
  const loginCommand = account?.command ?? loginCommandFor(typeof pool === 'object' ? pool : null, poolName, homeDir);
  if (!account?.creds) {
    throw new ClaudeMeterError(
      loginCommand
        ? `No Claude Code OAuth token for pool ${poolName}. Log in with \`${loginCommand}\` (it opens claude on that pool's home).`
        : `No Claude Code OAuth token for pool ${poolName}. Log in with CLAUDE_CONFIG_DIR pointing at that home.`,
      'no_token',
    );
  }
  return fetchClaudeUsageWithCredentials(account.creds, poolName, { loginCommand });
}

export function readTranscriptUsage(args = {}) {
  return readClaudeTranscriptUsage(args);
}

// One pass over the store serves every lookup of a bulk reprice.
export function buildTranscriptIndex(args = {}) {
  return buildClaudeTranscriptIndex(args);
}

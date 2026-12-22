import './home-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keychainAccounts, readFromMacKeychain } from '../src/providers/claude-code/provider.mjs';

// Two items under one service, as seen 14 Dec on ~/.claude-amanda: the first
// (`unknown`) holds only an MCP sign-in, the second the Claude token.
const DUMP = [
  'keychain: "/Users/x/Library/Keychains/login.keychain-db"',
  'class: "genp"',
  'attributes:',
  '    "acct"<blob>="other"',
  '    "svce"<blob>="Something else"',
  'keychain: "/Users/x/Library/Keychains/login.keychain-db"',
  'class: "genp"',
  'attributes:',
  '    "acct"<blob>="unknown"',
  '    "mdat"<timedate>=0x3230  "20261214162543Z\\000"',
  '    "svce"<blob>="Claude Code-credentials-test1"',
  'keychain: "/Users/x/Library/Keychains/login.keychain-db"',
  'class: "genp"',
  'attributes:',
  '    "acct"<blob>="cowcow02"',
  '    "svce"<blob>="Claude Code-credentials-test1"',
  '',
].join('\n');

const MCP_ONLY = JSON.stringify({ mcpOAuth: { 'bullseye|abc': { accessToken: 'mcp' } } });
const claude = (token, expiresAt) => JSON.stringify({ claudeAiOauth: { accessToken: token, expiresAt, subscriptionType: 'max' } });

function fakeSecurity(items, calls = []) {
  return (cmd, args) => {
    calls.push(args.join(' '));
    if (args[0] === 'dump-keychain') return DUMP;
    const service = args[args.indexOf('-s') + 1];
    const at = args.indexOf('-a');
    const list = items[service] ?? [];
    const hit = at === -1 ? list[0] : list.find((item) => item.account === args[at + 1]);
    if (!hit) throw new Error('not found');
    return hit.blob;
  };
}

test('keychainAccounts lists every account of one service from the attribute dump', () => {
  assert.deepEqual(keychainAccounts('Claude Code-credentials-test1', () => DUMP), ['unknown', 'cowcow02']);
  assert.deepEqual(keychainAccounts('Claude Code-credentials-none', () => DUMP), []);
  assert.deepEqual(keychainAccounts('x', () => { throw new Error('locked'); }), []);
});

test('a first item with only an MCP sign-in no longer hides the Claude token beside it', () => {
  const calls = [];
  const run = fakeSecurity({ 'Claude Code-credentials-test1': [
    { account: 'unknown', blob: MCP_ONLY },
    { account: 'cowcow02', blob: claude('tok-b', 2_000) },
  ] }, calls);
  const got = readFromMacKeychain('Claude Code-credentials-test1', { now: 1_000_001, run });
  assert.equal(got?.accessToken, 'tok-b');
  assert.ok(calls.includes('find-generic-password -s Claude Code-credentials-test1 -a cowcow02 -w'));
});

test('when the first item has the token, no other item is read', () => {
  const calls = [];
  const run = fakeSecurity({ 'Claude Code-credentials-test2': [{ account: 'cowcow02', blob: claude('tok-a', 5_000) }] }, calls);
  const got = readFromMacKeychain('Claude Code-credentials-test2', { now: 1_000_002, run });
  assert.equal(got?.accessToken, 'tok-a');
  assert.deepEqual(calls, ['find-generic-password -s Claude Code-credentials-test2 -w']);
});

test('with no Claude token in any item the read is null', () => {
  const run = fakeSecurity({ 'Claude Code-credentials-test1': [
    { account: 'unknown', blob: MCP_ONLY },
    { account: 'cowcow02', blob: MCP_ONLY },
  ] });
  assert.equal(readFromMacKeychain('Claude Code-credentials-test1', { now: 9_000_003, run }), null);
});

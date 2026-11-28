import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ruxt-agy-test-'));
process.env.USERPROFILE = home;
process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local'); // no real agy on PATH/AppData: exercise the token-file path
process.env.PATH = path.join(home, 'emptybin');
const { acpService } = await import('../../services/acpService.js');

const writeToken = (dir, data) => {
  fs.mkdirSync(path.join(dir, 'antigravity-acp'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'antigravity-acp', 'acp_token.json'), JSON.stringify(data));
};

test('no token means not authenticated (no fake fallback)', () => {
  const info = acpService.getAccountInfo();
  assert.equal(info.authenticated, false);
  assert.equal(info.email, null);
});

test('shared profile token counts until sign out, then is ignored and never touched', async () => {
  const shared = path.join(home, '.gemini', 'antigravity');
  writeToken(shared, { refresh_token: 'x', email: 'a@example.com' });
  assert.equal(acpService.getAccountInfo().email, 'a@example.com');

  await acpService.signOut();
  const after = acpService.getAccountInfo();
  assert.equal(after.authenticated, false);
  assert.equal(after.signedOut, true);
  assert.ok(fs.existsSync(path.join(shared, 'antigravity-acp', 'acp_token.json')), 'other apps token left alone');
});

test('RuXt own token is backed up on sign out and a new login re-enables the account', async () => {
  const own = acpService.getRuxtProfileDir();
  writeToken(own, { refresh_token: 'y', email: 'b@example.com' });
  assert.equal(acpService.getAccountInfo().email, 'b@example.com');

  const res = await acpService.signOut();
  assert.equal(res.backedUp.length, 1);
  assert.ok(fs.existsSync(res.backedUp[0]));
  assert.equal(acpService.getAccountInfo().authenticated, false);

  writeToken(own, { refresh_token: 'z', email: 'c@example.com' });
  assert.equal(acpService.getAccountInfo().email, 'c@example.com');
});

test('OpenMausBot snapshot email is not shown for a RuXt-own login without an email', () => {
  const snapDir = path.join(home, '.openmausbot', 'providers');
  fs.mkdirSync(snapDir, { recursive: true });
  fs.writeFileSync(path.join(snapDir, 'engine-status.json'), JSON.stringify({ engines: [{ instanceId: 'antigravity', snapshot: { account: { email: 'stale@example.com' } } }] }));
  writeToken(acpService.getRuxtProfileDir(), { refresh_token: 'w' }); // agy tokens carry no email
  try { fs.unlinkSync(acpService.getSignedOutMarker()); } catch (_) {}
  const info = acpService.getAccountInfo();
  assert.equal(info.authenticated, true);
  assert.equal(info.email, null);
});

test('validateBinaryPath rejects empty, missing, folder and wrong-name paths', async () => {
  assert.equal((await acpService.validateBinaryPath('')).valid, false);
  assert.equal((await acpService.validateBinaryPath(path.join(home, 'nope.exe'))).valid, false);
  assert.equal((await acpService.validateBinaryPath(home)).valid, false);
  const other = path.join(home, 'notepad.exe');
  fs.writeFileSync(other, '');
  const r = await acpService.validateBinaryPath(other);
  assert.equal(r.valid, false);
  assert.match(r.reason, /agy/);
});

// ---- official agy: the login lives in the Windows Credential Manager ----
const winOnly = { skip: process.platform !== 'win32' };

test('agy login is detected from the credential store (dummy target, real login untouched)', winOnly, async () => {
  const { execFileSync } = await import('child_process');
  const agy = path.join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe');
  fs.mkdirSync(path.dirname(agy), { recursive: true });
  fs.writeFileSync(agy, '');
  acpService.osCredentialTarget = 'ruxt-test:antigravity-' + process.pid;
  const target = acpService.osCredentialTarget;
  try {
    acpService.osLoginCache = null;
    assert.equal(acpService.getAccountInfo().authenticated, false, 'no credential -> not signed in');

    execFileSync(acpService.cmdkeyPath(), [`/generic:${target}`, '/user:test', '/pass:test'], { stdio: 'ignore' });
    acpService.osLoginCache = null;
    const info = acpService.getAccountInfo();
    assert.equal(info.authenticated, true, 'credential present -> signed in even without any token file');
    assert.equal(info.signedOut, false);
  } finally {
    try { execFileSync(acpService.cmdkeyPath(), [`/delete:${target}`], { stdio: 'ignore' }); } catch (_) {}
    acpService.osLoginCache = null;
  }
  assert.equal(acpService.getAccountInfo().authenticated, false, 'credential removed -> signed out');
});

test('email comes from the latest agy login log, if any', () => {
  const dir = path.join(home, '.gemini', 'antigravity-cli', 'log');
  fs.mkdirSync(dir, { recursive: true });
  assert.equal(acpService.readLastLoginEmail(), null);
  fs.writeFileSync(path.join(dir, 'acp-login-20260101_000000-1.log'), 'consumerOAuth: authenticated successfully as old@example.com\n');
  fs.writeFileSync(path.join(dir, 'acp-login-20260102_000000-2.log'), 'x\nconsumerOAuth: authenticated successfully as new@example.com\n');
  assert.equal(acpService.readLastLoginEmail(), 'new@example.com');
});

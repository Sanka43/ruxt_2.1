import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ruxt-cli-test-'));
process.env.USERPROFILE = home;
process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
process.env.PATH = path.join(home, 'emptybin');
const { findCli, validatePath, execCapture, CLI_PROVIDERS } = await import('../../services/cliBridge.js');

const touch = (p) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, ''); return p; };

test('nothing found on a clean machine', () => {
  assert.equal(findCli('codex'), null);
  assert.equal(findCli('cursor'), null);
});

test('Codex: finds npm codex.cmd, ignores VS Code and the python openai tool', () => {
  touch(path.join(home, 'AppData', 'Local', 'Programs', 'Microsoft VS Code', 'bin', 'code.cmd'));
  touch(path.join(home, 'AppData', 'Roaming', 'npm', 'openai.cmd'));
  assert.equal(findCli('codex'), null);
  const cmd = touch(path.join(home, 'AppData', 'Roaming', 'npm', 'codex.cmd'));
  assert.equal(findCli('codex'), cmd);
});

test('Cursor: the editor (Cursor.exe, cursor.cmd) is never the agent CLI', async () => {
  const editor = touch(path.join(home, 'AppData', 'Local', 'Programs', 'cursor', 'resources', 'app', 'bin', 'cursor.cmd'));
  touch(path.join(home, 'AppData', 'Local', 'Programs', 'cursor', 'Cursor.exe'));
  assert.equal(findCli('cursor'), null);
  assert.equal(findCli('cursor', editor), editor, 'an explicit custom path is honoured by find, but validate rejects it');
  const v = await validatePath('cursor', editor);
  assert.equal(v.valid, false);
  assert.match(v.reason, /editor/);
  const agent = touch(path.join(home, 'AppData', 'Local', 'cursor-agent', 'agent.exe'));
  assert.equal(findCli('cursor'), agent);
});

test('validatePath rejects empty, missing, folder and wrong names', async () => {
  assert.equal((await validatePath('codex', '')).valid, false);
  assert.equal((await validatePath('codex', path.join(home, 'nope', 'codex'))).valid, false);
  assert.equal((await validatePath('codex', home)).valid, false);
  const other = touch(path.join(home, 'tools', 'notcodex.exe'));
  assert.equal((await validatePath('codex', other)).valid, false);
});

test('Codex status parsing', () => {
  const { parseStatus } = CLI_PROVIDERS.codex;
  assert.equal(parseStatus({ code: 0, text: 'Logged in using ChatGPT' }).loggedIn, true);
  assert.equal(parseStatus({ code: 0, text: 'Logged in using ChatGPT' }).authMethod, 'chatgpt');
  assert.equal(parseStatus({ code: 1, text: 'Not logged in' }).loggedIn, false);
  assert.equal(parseStatus({ code: 1, text: '' }).loggedIn, false);
});

test('Cursor status parsing', () => {
  const { parseStatus } = CLI_PROVIDERS.cursor;
  assert.equal(parseStatus({ text: 'Not logged in' }).loggedIn, false);
  assert.equal(parseStatus({ text: 'Logged in as dev@example.com' }).email, 'dev@example.com');
  assert.equal(parseStatus({ text: 'something unexpected' }).loggedIn, null);
});

test('execCapture passes stdin, captures output and never rejects', async () => {
  const ok = await execCapture(process.execPath, ['-e', 'process.stdin.on("data",d=>console.log("got:"+d))'], { input: 'hello', timeout: 10000 });
  assert.equal(ok.ok, true);
  assert.match(ok.stdout, /got:hello/);
  const fail = await execCapture(process.execPath, ['-e', 'process.exit(3)'], { timeout: 10000 });
  assert.equal(fail.ok, false);
  assert.equal(fail.code, 3);
  const missing = await execCapture(path.join(home, 'no-such-binary.exe'), [], { timeout: 5000 });
  assert.equal(missing.ok, false);
});

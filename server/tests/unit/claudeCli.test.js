import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ruxt-claude-test-'));
process.env.USERPROFILE = home;
process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
process.env.PATH = path.join(home, 'emptybin');
const { findClaudeCli, validateClaudePath } = await import('../../services/claudeCli.js');

const touch = (p) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, ''); return p; };

test('finds nothing when no CLI is installed', () => {
  assert.equal(findClaudeCli(), null);
});

test('never returns the Claude Desktop GUI exe', () => {
  touch(path.join(home, 'AppData', 'Local', 'AnthropicClaude', 'claude.exe'));
  assert.equal(findClaudeCli(), null);
});

test('finds ~/.local/bin/claude.exe and prefers a valid custom path', () => {
  const native = touch(path.join(home, '.local', 'bin', 'claude.exe'));
  assert.equal(findClaudeCli(), native);
  const custom = touch(path.join(home, 'tools', 'claude.exe'));
  assert.equal(findClaudeCli(custom), custom);
  assert.equal(findClaudeCli(path.join(home, 'missing', 'claude.exe')), native);
});

test('finds the newest bundled CLI from the Claude Desktop app', () => {
  fs.rmSync(path.join(home, '.local'), { recursive: true, force: true });
  touch(path.join(home, 'AppData', 'Roaming', 'Claude', 'claude-code', '2.1.9', 'aaa', 'claude.exe'));
  const newest = touch(path.join(home, 'AppData', 'Roaming', 'Claude', 'claude-code', '2.1.330', 'bbb', 'claude.exe'));
  assert.equal(findClaudeCli(), newest);
});

test('validateClaudePath rejects empty, missing, folder, desktop app and wrong names', async () => {
  assert.equal((await validateClaudePath('')).valid, false);
  assert.equal((await validateClaudePath(path.join(home, 'nope', 'claude.exe'))).valid, false);
  assert.equal((await validateClaudePath(home)).valid, false);
  const desktop = path.join(home, 'AppData', 'Local', 'AnthropicClaude', 'claude.exe');
  assert.match((await validateClaudePath(desktop)).reason, /Desktop/);
  const other = touch(path.join(home, 'tools', 'notclaude.exe'));
  assert.equal((await validateClaudePath(other)).valid, false);
});

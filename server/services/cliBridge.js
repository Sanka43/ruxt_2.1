import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { cliSpawnTarget } from './safeExec.js';

/**
 * Generic CLI bridge for provider CLIs (Codex, Cursor Agent).
 * Same shape as the Claude bridge: find a real CLI, read version and login state,
 * sign in inside RuXt (link / device code / pasted code), test, update, run one prompt.
 * Commands are taken from each vendor's documentation; nothing is run until a button is used,
 * except the cached read-only `--version` and status calls.
 */

const isWin = process.platform === 'win32';
const E = () => process.env;
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

function isFile(p) { try { return fs.statSync(p).isFile(); } catch (_) { return false; } }

function pathCandidates(names) {
  const exts = isWin ? (E().PATHEXT || '.EXE;.CMD;.BAT').split(';').map(e => e.toLowerCase()) : [''];
  const out = [];
  for (const dir of (E().PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const n of names) for (const ext of ['', ...exts]) out.push(path.join(dir, `${n}${ext}`));
  }
  return out;
}

export const CLI_PROVIDERS = {
  codex: {
    id: 'codex',
    label: 'Codex CLI',
    exeName: 'codex',
    settingKey: 'codex_custom_path',
    installUrl: 'https://developers.openai.com/codex/cli',
    nameRe: /^codex(\.exe|\.cmd|\.bat)?$/i,
    versionRe: /codex/i,
    candidates: () => [
      path.join(E().USERPROFILE || '', '.codex', 'bin', 'codex.exe'),
      path.join(E().APPDATA || '', 'npm', 'codex.cmd'),
      path.join(E().APPDATA || '', 'npm', 'codex'),
      path.join(E().LOCALAPPDATA || '', 'Programs', 'codex', 'codex.exe'),
      path.join(E().LOCALAPPDATA || '', 'OpenAI', 'codex.exe'),
      ...pathCandidates(['codex']),
    ],
    statusArgs: ['login', 'status'],
    parseStatus: ({ code, text }) => {
      if (/not logged in|not signed in|no credentials/i.test(text)) return { loggedIn: false };
      if (code === 0 && /logged in|signed in|api key/i.test(text)) {
        return { loggedIn: true, authMethod: /chatgpt/i.test(text) ? 'chatgpt' : /api key/i.test(text) ? 'api-key' : 'login', email: (text.match(/[\w.+-]+@[\w-]+\.[\w.-]+/) || [])[0] || null };
      }
      return code === 0 ? { loggedIn: null } : { loggedIn: false };
    },
    loginArgs: (mode) => (mode === 'device' ? ['login', '--device-auth'] : ['login']),
    loginUrlRe: /https:\/\/[^\s]*(openai|chatgpt)[^\s]*/i,
    loginEnv: {},
    codeInput: false,
    logoutArgs: ['logout'],
    updateArgs: null, // npm/installer managed
    updateHint: 'Update Codex with: npm i -g @openai/codex',
    // prompt goes over stdin
    promptArgs: () => ['exec', '--skip-git-repo-check', '-'],
    promptViaStdin: true,
    modes: [{ id: 'browser', label: 'Sign in with ChatGPT' }, { id: 'device', label: 'Use a device code' }],
  },
  cursor: {
    id: 'cursor',
    label: 'Cursor Agent CLI',
    exeName: 'cursor-agent',
    settingKey: 'cursor_custom_path',
    installUrl: 'https://cursor.com/docs/cli/installation',
    // The IDE launcher "cursor"/"Cursor.exe" is not the agent CLI.
    nameRe: /^(cursor-agent|agent)(\.exe|\.cmd|\.bat|\.ps1)?$/i,
    versionRe: /./,
    candidates: () => [
      path.join(E().LOCALAPPDATA || '', 'cursor-agent', 'agent.exe'),
      path.join(E().LOCALAPPDATA || '', 'cursor-agent', 'cursor-agent.cmd'),
      path.join(E().LOCALAPPDATA || '', 'cursor-agent', 'cursor-agent.exe'),
      path.join(E().LOCALAPPDATA || '', 'cursor-agent', 'bin', 'agent.exe'),
      path.join(E().USERPROFILE || '', '.local', 'bin', 'agent.exe'),
      path.join(E().USERPROFILE || '', '.local', 'bin', 'cursor-agent.exe'),
      path.join(E().USERPROFILE || '', '.local', 'bin', 'cursor-agent'),
      ...pathCandidates(['cursor-agent']),
    ],
    statusArgs: ['status'],
    parseStatus: ({ text }) => {
      if (/not logged in|not authenticated|please log ?in|logged out/i.test(text)) return { loggedIn: false };
      if (/logged in|authenticated|signed in/i.test(text)) {
        return { loggedIn: true, authMethod: 'cursor', email: (text.match(/[\w.+-]+@[\w-]+\.[\w.-]+/) || [])[0] || null };
      }
      return { loggedIn: null };
    },
    loginArgs: () => ['login'],
    loginUrlRe: /https:\/\/[^\s]*cursor[^\s]*/i,
    loginEnv: { NO_OPEN_BROWSER: '1' },
    codeInput: false,
    logoutArgs: ['logout'],
    updateArgs: ['update'],
    promptArgs: (prompt) => ['-p', '--output-format', 'text', prompt],
    promptViaStdin: false,
    maxPromptChars: 24000,
    modes: [{ id: 'browser', label: 'Sign in with Cursor' }],
  },
};

const getProvider = (id) => {
  const p = CLI_PROVIDERS[id];
  if (!p) throw new Error(`Unknown CLI provider: ${id}`);
  return p;
};

export function findCli(id, customPath = null) {
  const p = getProvider(id);
  const custom = String(customPath || '').trim().replace(/^"(.*)"$/, '$1');
  if (custom && isFile(custom)) return custom;
  return p.candidates().find(c => c && isFile(c) && p.nameRe.test(path.basename(c))) || null;
}

/** Run a CLI to completion, capturing output. Never rejects. */
export function execCapture(bin, args, { timeout = 12000, input = null, env = {}, cwd = null } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      const t = cliSpawnTarget(bin, args);
      child = spawn(t.file, t.args, { ...t.options, env: { ...process.env, ...env }, cwd: cwd || os.tmpdir(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) { return resolve({ ok: false, code: null, stdout: '', stderr: '', error: e.message }); }
    let stdout = '', stderr = '', done = false;
    const end = (r) => { if (done) return; done = true; clearTimeout(timer); resolve({ stdout: stdout.replace(ANSI, ''), stderr: stderr.replace(ANSI, ''), ...r }); };
    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} end({ ok: false, code: null, error: `Timed out after ${Math.round(timeout / 1000)}s` }); }, timeout);
    child.stdout.on('data', c => { stdout += c; });
    child.stderr.on('data', c => { stderr += c; });
    child.on('error', (e) => end({ ok: false, code: null, error: e.message }));
    child.on('close', (code) => end({ ok: code === 0, code, error: code === 0 ? null : `Exited with code ${code}` }));
    child.stdin.on('error', () => {});
    child.stdin.end(input == null ? undefined : input);
  });
}

export async function readVersion(id, bin) {
  const p = getProvider(id);
  const r = await execCapture(bin, ['--version'], { timeout: 12000 });
  const text = `${r.stdout} ${r.stderr}`;
  const m = r.ok && text.match(/\d+\.\d+\.\d+/);
  return { version: m ? m[0] : null, ok: Boolean(r.ok && m && p.versionRe.test(text)) };
}

export async function readAuth(id, bin) {
  const p = getProvider(id);
  const r = await execCapture(bin, p.statusArgs, { timeout: 15000 });
  if (r.error && r.code == null) return { loggedIn: null, authMethod: null, email: null, known: false };
  const parsed = p.parseStatus({ code: r.code, text: `${r.stdout}\n${r.stderr}` });
  return { loggedIn: parsed.loggedIn ?? null, authMethod: parsed.authMethod || null, email: parsed.email || null, known: parsed.loggedIn != null };
}

export async function validatePath(id, candidate) {
  const p = getProvider(id);
  const f = String(candidate || '').trim().replace(/^"(.*)"$/, '$1');
  if (!f) return { valid: false, reason: 'Path is empty.' };
  if (!isFile(f)) return { valid: false, reason: fs.existsSync(f) ? `That is a folder. Point to ${p.exeName} itself.` : 'File not found.' };
  if (!p.nameRe.test(path.basename(f))) {
    return { valid: false, reason: id === 'cursor' ? 'Expected cursor-agent / agent. Cursor.exe and cursor.cmd are the editor, not the agent CLI.' : `Expected a file named ${p.exeName}.` };
  }
  const v = await readVersion(id, f);
  if (!v.ok) return { valid: false, reason: `This file did not answer like ${p.label} (--version failed).` };
  return { valid: true, binaryPath: f, version: v.version };
}

// ---- cached snapshots so provider scans stay instant ----
const snaps = {};
const emptySnap = () => ({ version: null, loggedIn: null, authMethod: null, email: null });

export function getSnapshot(id, customPath = null, maxAgeMs = 30000) {
  const bin = findCli(id, customPath);
  if (!bin) return { binaryPath: null, ...emptySnap() };
  const s = (snaps[id] ||= { key: null, at: 0, busy: false, data: emptySnap() });
  if (s.key !== bin) { s.key = bin; s.at = 0; s.data = emptySnap(); }
  if (!s.busy && Date.now() - s.at > maxAgeMs) refreshSnapshot(id, bin);
  return { binaryPath: bin, ...s.data };
}

export async function refreshSnapshot(id, bin) {
  const s = (snaps[id] ||= { key: null, at: 0, busy: false, data: emptySnap() });
  if (s.busy) return;
  s.busy = true;
  try {
    const [v, a] = await Promise.all([readVersion(id, bin), readAuth(id, bin)]);
    s.key = bin;
    s.data = { version: v.version, loggedIn: a.known ? a.loggedIn : null, authMethod: a.authMethod, email: a.email };
    s.at = Date.now();
  } finally { s.busy = false; }
}

export function invalidateSnapshot(id) { if (snaps[id]) snaps[id].at = 0; }

// ---- in-app sign-in ----
const logins = {}; // id -> { child, state }
const blankLogin = () => ({ running: false, done: false, success: false, error: null, authUrl: null, deviceCode: null, awaitingCode: false, codeSent: false });

export function startLogin(id, bin, { mode = 'browser' } = {}) {
  const p = getProvider(id);
  if (logins[id]?.state.running) return { ...logins[id].state, alreadyRunning: true };
  let child;
  try {
    const t = cliSpawnTarget(bin, p.loginArgs(mode));
    const env = { ...process.env, ...p.loginEnv };
    if (id === 'codex') delete env.OPENAI_API_KEY; // a key in the environment would skip the ChatGPT login
    child = spawn(t.file, t.args, { ...t.options, env, cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  } catch (e) {
    throw new Error(`Could not start ${path.basename(bin)} (${e.code || e.message}).`);
  }
  const state = { ...blankLogin(), running: true, startedAt: Date.now() };
  logins[id] = { child, state };
  let out = '';
  const onData = (c) => {
    out = (out + String(c)).replace(ANSI, '');
    const u = out.match(p.loginUrlRe);
    if (u && !state.authUrl) state.authUrl = u[0];
    const code = out.match(/\b[A-Z0-9]{4,5}-[A-Z0-9]{4,5}\b/);
    if (code && !state.deviceCode && mode === 'device') state.deviceCode = code[0];
    if (p.codeInput && state.authUrl) state.awaitingCode = true;
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.stdin.on('error', () => {});
  const finish = async (error) => {
    if (state.done) return;
    state.running = false; state.done = true; state.awaitingCode = false;
    let ok = false;
    try { ok = (await readAuth(id, bin)).loggedIn === true; } catch (_) {}
    state.success = ok;
    state.error = ok ? null : (error || 'Sign-in did not complete. Try again.');
    invalidateSnapshot(id);
    logins[id].child = null;
  };
  child.on('error', (e) => finish(e.message));
  child.on('exit', () => finish(null));
  return { ...state };
}

export function cancelLogin(id) {
  const l = logins[id];
  if (!l) return;
  if (l.child) { try { l.child.kill(); } catch (_) {} }
  if (l.state.running) Object.assign(l.state, { running: false, done: true, success: false, error: 'Cancelled', awaitingCode: false });
}

export function getLoginStatus(id) { return logins[id]?.state || blankLogin(); }

export async function logout(id, bin) {
  const p = getProvider(id);
  cancelLogin(id);
  const r = await execCapture(bin, p.logoutArgs, { timeout: 20000 });
  invalidateSnapshot(id);
  return r;
}

export async function update(id, bin) {
  const p = getProvider(id);
  if (!p.updateArgs) return { ok: false, error: p.updateHint || 'This CLI is updated by its installer.', stdout: '', stderr: '' };
  const r = await execCapture(bin, p.updateArgs, { timeout: 180000 });
  invalidateSnapshot(id);
  return r;
}

/** Run one prompt through the CLI. Rejects with a readable message on failure. */
export async function runPrompt(id, bin, prompt, { timeoutMs = 120000 } = {}) {
  const p = getProvider(id);
  if (!p.promptViaStdin && p.maxPromptChars && prompt.length > p.maxPromptChars) {
    throw new Error(`Prompt is too long for ${p.label} (${prompt.length} > ${p.maxPromptChars} chars).`);
  }
  const r = await execCapture(bin, p.promptArgs(p.promptViaStdin ? '' : prompt), { timeout: timeoutMs, input: p.promptViaStdin ? prompt : null });
  const text = r.stdout.trim();
  if (r.ok && text) return text;
  throw new Error((r.stderr.trim() || text || r.error || `${p.label} failed`).slice(0, 300));
}

export async function testCli(id, bin) {
  const started = Date.now();
  try {
    const reply = await runPrompt(id, bin, 'Reply with exactly the single word: OK', { timeoutMs: 90000 });
    return { ok: true, reply: reply.slice(0, 200), latencyMs: Date.now() - started };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

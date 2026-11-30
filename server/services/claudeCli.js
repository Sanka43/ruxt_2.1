import { spawn, execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execCliSync } from './safeExec.js';

/**
 * Claude Code CLI bridge.
 * Finds a real `claude` CLI (never the Claude Desktop GUI exe), reads its version and
 * login state, runs the in-app sign-in (link + pasted code) and a real "ping" test.
 */

const env = () => process.env;
const isWin = process.platform === 'win32';

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch (_) { return false; }
}

/** The Claude Desktop app is a GUI: it cannot run `-p`, so it is never a CLI candidate. */
function isDesktopApp(p) {
  return /[\\/]AnthropicClaude[\\/]/i.test(p) || /[\\/]Programs[\\/]Claude[\\/]/i.test(p) || /[\\/]Program Files[\\/]Claude[\\/]/i.test(p);
}

function compareVersions(a, b) {
  const pa = a.split('.').map(n => parseInt(n, 10) || 0);
  const pb = b.split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

/** Newest claude.exe bundled with the Claude Desktop app (…\Claude\claude-code\<ver>\…\claude.exe). */
function bundledCliCandidates() {
  const root = path.join(env().APPDATA || '', 'Claude', 'claude-code');
  const out = [];
  try {
    const vers = fs.readdirSync(root).filter(v => /^\d+(\.\d+)*$/.test(v)).sort(compareVersions).reverse();
    for (const v of vers) {
      for (const sub of fs.readdirSync(path.join(root, v))) {
        out.push(path.join(root, v, sub, 'claude.exe'));
        out.push(path.join(root, v, sub, 'claude'));
      }
    }
  } catch (_) {}
  return out;
}

export function findClaudeCli(customPath = null) {
  const custom = String(customPath || '').trim().replace(/^"(.*)"$/, '$1');
  if (custom && isFile(custom)) return custom;

  const home = env().USERPROFILE || '';
  const candidates = [
    path.join(home, '.local', 'bin', 'claude.exe'),
    path.join(home, '.local', 'bin', 'claude'),
    path.join(home, '.claude', 'local', 'claude.exe'),
    path.join(home, '.claude', 'local', 'claude'),
    path.join(env().APPDATA || '', 'npm', 'claude.cmd'),
  ];
  const exts = isWin ? (env().PATHEXT || '.EXE;.CMD;.BAT').split(';').map(e => e.toLowerCase()) : [''];
  for (const dir of (env().PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const ext of ['', ...exts]) candidates.push(path.join(dir, `claude${ext}`));
  }
  candidates.push(...bundledCliCandidates());
  return candidates.find(c => c && !isDesktopApp(c) && isFile(c)) || null;
}

function runQuick(bin, args, timeout = 12000) {
  return new Promise((resolve) => {
    const finish = (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), error: err?.message || null });
    if (isWin && /\.(cmd|bat)$/i.test(bin)) {
      setImmediate(() => {
        try { finish(null, execCliSync(bin, args, { timeout, encoding: 'utf8', stdio: 'pipe', windowsHide: true }), ''); }
        catch (e) { finish(e, e.stdout, e.stderr); }
      });
      return;
    }
    execFile(bin, args, { timeout, windowsHide: true, maxBuffer: 1024 * 1024 }, finish);
  });
}

export async function readClaudeVersion(bin) {
  const r = await runQuick(bin, ['--version'], 10000);
  const m = r.ok && r.stdout.match(/\d+\.\d+\.\d+/);
  const isClaudeCode = r.ok && /claude code/i.test(r.stdout);
  return m ? { version: m[0], isClaudeCode } : { version: null, isClaudeCode: false };
}

export async function readClaudeAuth(bin) {
  const r = await runQuick(bin, ['auth', 'status'], 12000);
  const raw = r.stdout.trim();
  try {
    const j = JSON.parse(raw);
    return {
      loggedIn: Boolean(j.loggedIn),
      authMethod: j.authMethod || null,
      email: j.email || j.account?.email || j.userEmail || null,
      known: true,
    };
  } catch (_) {
    return { loggedIn: null, authMethod: null, email: null, known: false };
  }
}

export async function validateClaudePath(candidate) {
  const p = String(candidate || '').trim().replace(/^"(.*)"$/, '$1');
  if (!p) return { valid: false, reason: 'Path is empty.' };
  if (!isFile(p)) return { valid: false, reason: fs.existsSync(p) ? 'That is a folder. Point to claude.exe itself.' : 'File not found.' };
  if (isDesktopApp(p)) return { valid: false, reason: 'That is the Claude Desktop app, not the Claude Code CLI. Use claude.exe from .local\\bin or install Claude Code.' };
  if (!/^claude(\.exe|\.cmd|\.bat)?$/i.test(path.basename(p))) return { valid: false, reason: 'Expected a file named claude.exe (or claude.cmd).' };
  const v = await readClaudeVersion(p);
  if (!v.isClaudeCode) return { valid: false, reason: 'This file did not answer like Claude Code (--version failed).' };
  return { valid: true, binaryPath: p, version: v.version };
}

// ---- cached snapshot so provider scans stay instant ----
const snap = { key: null, at: 0, data: { version: null, loggedIn: null, authMethod: null, email: null }, busy: false };

export function getClaudeSnapshot(customPath = null, maxAgeMs = 30000) {
  const bin = findClaudeCli(customPath);
  if (!bin) return { binaryPath: null, version: null, loggedIn: null, authMethod: null, email: null };
  if (snap.key !== bin) { snap.key = bin; snap.at = 0; snap.data = { version: null, loggedIn: null, authMethod: null, email: null }; }
  if (!snap.busy && Date.now() - snap.at > maxAgeMs) refreshClaudeSnapshot(bin);
  return { binaryPath: bin, ...snap.data };
}

export async function refreshClaudeSnapshot(bin) {
  if (snap.busy) return;
  snap.busy = true;
  try {
    const [v, a] = await Promise.all([readClaudeVersion(bin), readClaudeAuth(bin)]);
    snap.key = bin;
    snap.data = { version: v.version, loggedIn: a.known ? a.loggedIn : null, authMethod: a.authMethod, email: a.email };
    snap.at = Date.now();
  } finally { snap.busy = false; }
}

export function invalidateClaudeSnapshot() { snap.at = 0; }

// ---- in-app sign-in ----
let login = null; // { child, state }

function cleanEnv() {
  const e = { ...process.env, BROWSER: process.env.BROWSER };
  delete e.ANTHROPIC_API_KEY; // a key in the environment would skip the subscription login
  return e;
}

export function startClaudeLogin(bin, { mode = 'claudeai', onDone = null } = {}) {
  if (login?.state.running) return { ...login.state, alreadyRunning: true };
  const args = ['auth', 'login', mode === 'console' ? '--console' : '--claudeai'];
  let child;
  try {
    child = spawn(bin, args, { env: cleanEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  } catch (e) {
    throw new Error(`Could not start ${path.basename(bin)} (${e.code || e.message}). Use the real claude.exe path, not a .cmd wrapper.`);
  }
  const state = { running: true, startedAt: Date.now(), done: false, success: false, error: null, authUrl: null, awaitingCode: false, codeSent: false };
  login = { child, state };
  let out = '';
  const onData = (c) => {
    out += String(c);
    const m = out.match(/https:\/\/\S+/);
    if (m && !state.authUrl && /claude|anthropic/i.test(m[0])) { state.authUrl = m[0]; state.awaitingCode = true; }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.stdin.on('error', () => {});
  const finish = async (error) => {
    if (state.done) return;
    state.running = false; state.done = true; state.awaitingCode = false;
    let ok = false;
    try { ok = (await readClaudeAuth(bin)).loggedIn === true; } catch (_) {}
    state.success = ok;
    state.error = ok ? null : (error || 'Sign-in did not complete. Try again.');
    invalidateClaudeSnapshot();
    login.child = null;
    if (onDone) { try { onDone(state); } catch (_) {} }
  };
  child.on('error', (e) => finish(e.message));
  child.on('exit', () => finish(null));
  return { ...state };
}

export function submitClaudeLoginCode(code) {
  const text = String(code || '').trim();
  if (!login?.child || !login.state.running) return { ok: false, error: 'No sign-in is running. Start it again.' };
  if (!text || text.length > 4096 || /[\r\n]/.test(text)) return { ok: false, error: 'Paste the code as a single line.' };
  try {
    login.child.stdin.write(text + '\n');
    login.state.codeSent = true;
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
}

export function cancelClaudeLogin() {
  if (login?.child) { try { login.child.kill(); } catch (_) {} }
  if (login?.state.running) Object.assign(login.state, { running: false, done: true, success: false, error: 'Cancelled', awaitingCode: false });
}

export function getClaudeLoginStatus() {
  return login?.state || { running: false, done: false, success: false, error: null, authUrl: null, awaitingCode: false, codeSent: false };
}

export async function claudeLogout(bin) {
  cancelClaudeLogin();
  const r = await runQuick(bin, ['auth', 'logout'], 20000);
  invalidateClaudeSnapshot();
  return r;
}

// ---- real test and update ----
export function testClaudeCli(bin, { timeoutMs = 90000 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let child;
    try {
      child = spawn(bin, ['-p', '--no-session-persistence'], { env: cleanEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, cwd: env().TEMP || undefined });
    } catch (e) {
      return resolve({ ok: false, error: `Could not start Claude CLI (${e.code || e.message}).` });
    }
    let out = '', err = '';
    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} resolve({ ok: false, error: `No answer within ${Math.round(timeoutMs / 1000)}s.` }); }, timeoutMs);
    let streamBuf = '', streamText = '', finalText = null, finalError = null;
    const handleLine = (line) => {
      let evt; try { evt = JSON.parse(line); } catch (_) { return; }
      if (evt.type === 'assistant') for (const b of evt.message?.content || []) if (b.type === 'text') streamText += (streamText ? '\n' : '') + b.text;
      if (evt.type === 'result') { if (evt.is_error) finalError = evt.result || 'Claude CLI error'; else finalText = evt.result; }
      try { onEvent(evt); } catch (_) {}
    };
    child.stdout.on('data', c => {
      if (!onEvent) { out += c; return; }
      streamBuf += c;
      let nl;
      while ((nl = streamBuf.indexOf('\n')) >= 0) { const line = streamBuf.slice(0, nl).trim(); streamBuf = streamBuf.slice(nl + 1); if (line) handleLine(line); }
    });
    child.stderr.on('data', c => { err += c; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: e.message }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const text = out.trim();
      if (code === 0 && text) resolve({ ok: true, reply: text.slice(0, 200), latencyMs: Date.now() - started });
      else resolve({ ok: false, error: (err.trim() || text || `Exited with code ${code}`).slice(0, 300) });
    });
    child.stdin.on('error', () => {});
    child.stdin.end('Reply with exactly the single word: OK');
  });
}

export async function updateClaudeCli(bin) {
  const r = await runQuick(bin, ['update'], 180000);
  invalidateClaudeSnapshot();
  return r;
}

/**
 * Run one prompt through the CLI (used as the Claude fallback when no API key is set).
 * With `mcp` ({ config, allowedTools }) the agent's MCP servers are attached and ONLY those tools are allowed,
 * so an agent like Omer can drive Blender through the signed-in CLI.
 */
export function runClaudePrompt(bin, prompt, { timeoutMs = 120000, mcp = null, model = null, onEvent = null } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    let cfgFile = null;
    const args = ['-p', '--no-session-persistence'];
    if (onEvent) args.push('--verbose', '--output-format', 'stream-json');
    if (model && /^[\w.\-[\]]+$/.test(model)) args.push('--model', model);
    if (mcp?.allowedTools?.length) {
      cfgFile = path.join(os.tmpdir(), `ruxt-mcp-${process.pid}-${Date.now()}.json`);
      fs.writeFileSync(cfgFile, JSON.stringify(mcp.config));
      args.push('--mcp-config', cfgFile, '--strict-mcp-config', '--allowedTools', ...mcp.allowedTools);
    }
    const cleanup = () => { if (cfgFile) { try { fs.unlinkSync(cfgFile); } catch (_) {} } };
    try {
      child = spawn(bin, args, { env: cleanEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, cwd: env().TEMP || undefined });
    } catch (e) { cleanup(); return reject(e); }
    let out = '', err = '';
    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} cleanup(); reject(new Error('Claude CLI timed out')); }, timeoutMs);
    // stream-json mode: one JSON event per line (tool calls, real token usage, final result)
    let streamBuf = '', streamText = '', finalText = null, finalError = null;
    const handleLine = (line) => {
      let evt; try { evt = JSON.parse(line); } catch (_) { return; }
      if (evt.type === 'assistant') for (const b of evt.message?.content || []) if (b.type === 'text') streamText += (streamText ? '\n' : '') + b.text;
      if (evt.type === 'result') { if (evt.is_error) finalError = evt.result || 'Claude CLI error'; else finalText = evt.result; }
      try { onEvent(evt); } catch (_) {}
    };
    child.stdout.on('data', c => {
      if (!onEvent) { out += c; return; }
      streamBuf += c;
      let nl;
      while ((nl = streamBuf.indexOf('\n')) >= 0) { const line = streamBuf.slice(0, nl).trim(); streamBuf = streamBuf.slice(nl + 1); if (line) handleLine(line); }
    });
    child.stderr.on('data', c => { err += c; });
    child.on('error', (e) => { clearTimeout(timer); cleanup(); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      cleanup();
      if (onEvent) {
        if (streamBuf.trim()) handleLine(streamBuf.trim());
        if (finalError) return reject(new Error(String(finalError).slice(0, 300)));
        out = (finalText ?? streamText) || '';
      }
      if (code === 0 && out.trim()) resolve(out.trim());
      else reject(new Error((err.trim() || out.trim() || `Claude CLI exited with code ${code}`).slice(0, 300)));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}

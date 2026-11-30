import { spawn, execFile, execFileSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { fileURLToPath } from 'url';
import { mcpClientManager } from './mcpClientManager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * RuXt 2.1 Agent Client Protocol (ACP) Service
 * 
 * Implements JSON-RPC 2.0 over stdio with Google Antigravity ACP Server runtime (agy_acp_server.exe)
 * Features:
 * - Persistent process lifecycle with auto-idle cleanup
 * - Zero disk-polling: real-time stdio streaming
 * - Automatic authentication discovery (detects local Google OAuth profile)
 * - Safe workspace filesystem bridge (fs/read_text_file, fs/write_text_file)
 * - Real-time streaming chunks callback support
 */

class AcpEngine {
  constructor() {
    this.child = null;
    this.buffer = '';
    this.nextId = 1;
    this.pending = new Map();
    this.sessionId = null;
    this.activePromptDeferred = null;
    this.idleTimer = null;
    this.idleTimeoutMs = 15 * 60 * 1000; // 15 mins keep-alive
    this.isInitializing = false;
    this.initPromise = null;
    this.authUrl = null;
    this.activeModel = 'flash';
    this.loginState = null;
    this.loginChild = null;
    this.osCredentialTarget = 'gemini:antigravity';
    this.osLoginCache = null;
    this.cachedVersion = null;
    this.currentCwd = process.cwd();
    this.promptMutex = Promise.resolve();
  }

  findBinary(customPath = null) {
    if (customPath && fs.existsSync(customPath)) {
      try {
        if (!fs.statSync(customPath).isDirectory()) return customPath;
      } catch (_) {}
    }

    const userProfile = process.env.USERPROFILE || '';
    const localAppData = process.env.LOCALAPPDATA || '';
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';

    const candidates = [
      // 1. Modern official Google Antigravity CLI binary
      path.join(localAppData, 'agy', 'bin', 'agy.exe'),
      path.join(localAppData, 'Programs', 'antigravity', 'bin', 'agy.exe'),
      path.join(programFiles, 'Google', 'Antigravity', 'bin', 'agy.exe'),
      path.join(userProfile, '.gemini', 'antigravity', 'bin', 'agy.exe')
    ];

    // 2. System PATH for agy or agy.exe
    const pathExts = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').map(e => e.toLowerCase());
    const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const dir of pathDirs) {
      for (const name of ['agy', 'agy.exe', 'antigravity', 'antigravity.exe']) {
        const direct = path.join(dir, name);
        if (fs.existsSync(direct)) {
          try { if (!fs.statSync(direct).isDirectory()) candidates.push(direct); } catch (_) {}
        }
        for (const ext of pathExts) {
          const full = path.join(dir, name.toLowerCase().endsWith(ext) ? name : name + ext);
          if (fs.existsSync(full)) {
            try { if (!fs.statSync(full).isDirectory()) candidates.push(full); } catch (_) {}
          }
        }
      }
    }

    // 3. OpenMausBot / standalone Antigravity ACP runtime
    const versionsDir = path.join(userProfile, '.openmausbot', 'tools', 'antigravity-acp', 'win32-x64', 'versions');
    if (fs.existsSync(versionsDir)) {
      try {
        const dirs = fs.readdirSync(versionsDir);
        for (const d of dirs) {
          candidates.push(path.join(versionsDir, d, 'agy_acp_server.exe'));
        }
      } catch (_) {}
    }

    // 4. RuXt tools directory
    const ruxtToolsDir = path.join(userProfile, '.ruxt', 'tools', 'antigravity-acp');
    if (fs.existsSync(ruxtToolsDir)) {
      candidates.push(path.join(ruxtToolsDir, 'agy_acp_server.exe'));
    }

    // 5. Local AppData installations
    candidates.push(
      path.join(localAppData, 'Programs', 'antigravity', 'agy_acp_server.exe'),
      path.join(localAppData, 'Programs', 'Antigravity IDE', 'resources', 'app', 'extensions', 'antigravity', 'bin', 'agy_acp_server.exe')
    );

    return candidates.find(c => c && fs.existsSync(c)) || null;
  }

  /** RuXt-owned Antigravity profile (used for "Add Google account" logins). */
  getRuxtProfileDir() {
    return path.join(process.env.USERPROFILE || '', '.ruxt', 'antigravity-acp');
  }

  /** Marker written by signOut(): while present, shared profiles (OpenMausBot, ~/.gemini) are ignored. */
  getSignedOutMarker() {
    return path.join(process.env.USERPROFILE || '', '.ruxt', 'antigravity-signed-out');
  }

  isSignedOut() {
    return fs.existsSync(this.getSignedOutMarker());
  }

  /** Token file inside a profile dir, or null. */
  findTokenInProfile(profileDir) {
    for (const rel of [path.join('antigravity-acp', 'acp_token.json'), 'acp_token.json']) {
      const p = path.join(profileDir, rel);
      if (fs.existsSync(p)) return p;
    }
    return null;
  }

  /** Profile dirs that may hold a login, RuXt's own first. */
  getCandidateProfiles() {
    const userProfile = process.env.USERPROFILE || '';
    const list = [this.getRuxtProfileDir(), path.join(userProfile, '.ruxt', 'providers', 'antigravity')];
    if (!this.isSignedOut()) {
      const provDir = path.join(userProfile, '.openmausbot', 'providers', 'antigravity');
      try {
        for (const s of fs.readdirSync(provDir)) list.push(path.join(provDir, s));
      } catch (_) {}
      list.push(path.join(userProfile, '.gemini', 'antigravity'));
    }
    return list;
  }

  findAuthProfileDirectory() {
    for (const dir of this.getCandidateProfiles()) {
      if (this.findTokenInProfile(dir)) return dir;
    }

    // Fallback: fresh RuXt ACP profile directory
    const defaultProfile = this.getRuxtProfileDir();
    const subAcp = path.join(defaultProfile, 'antigravity-acp');
    if (!fs.existsSync(subAcp)) {
      fs.mkdirSync(subAcp, { recursive: true });
      fs.writeFileSync(path.join(subAcp, 'settings.json'), JSON.stringify({ auth: { type: 'oauth-personal' } }), 'utf8');
    }
    return defaultProfile;
  }

  /**
   * Sign out: stop the ACP process and move RuXt's own token aside (kept as a .bak file).
   * Other apps' shared profiles are never modified; a marker makes RuXt ignore them
   * until a new login completes.
   */
  async signOut(binary = null) {
    this.shutdown();
    this.cancelLogin();

    // The official agy keeps its login in the OS credential store (global, not per profile),
    // so sign out through its own ACP `logout`, then make sure the credential is really gone.
    const bin = binary || this.findBinary();
    if (this.isAgyBinary(bin) && this.hasOsLogin() !== null) {
      await this.acpLogout(bin).catch(() => {});
      this.osLoginCache = null;
      if (this.hasOsLogin()) {
        try {
          execFileSync(this.cmdkeyPath(), [`/delete:${this.osCredentialTarget}`], { timeout: 5000, windowsHide: true, stdio: 'ignore' });
        } catch (_) {}
        this.osLoginCache = null;
      }
      if (this.hasOsLogin()) throw new Error('Could not remove the Antigravity login from Windows Credential Manager.');
      return { signedOut: true, backedUp: [], method: 'credential-store' };
    }

    const backedUp = [];
    const own = [this.getRuxtProfileDir(), path.join(process.env.USERPROFILE || '', '.ruxt', 'providers', 'antigravity')];
    for (const dir of own) {
      const tok = this.findTokenInProfile(dir);
      if (!tok) continue;
      const bak = `${tok}.bak-${Date.now()}`;
      try { fs.renameSync(tok, bak); backedUp.push(bak); } catch (_) {}
    }
    const marker = this.getSignedOutMarker();
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, new Date().toISOString(), 'utf8');
    return { signedOut: true, backedUp };
  }

  cmdkeyPath() {
    return path.join(process.env.SystemRoot || 'C:\Windows', 'System32', 'cmdkey.exe');
  }

  isAgyBinary(binary) {
    const n = path.basename(binary || '').toLowerCase();
    return n.startsWith('agy') && !n.includes('server');
  }

  /**
   * Is there an Antigravity login in the Windows Credential Manager (target "gemini:antigravity")?
   * Only the entry's existence is checked; the secret is never read. null = not applicable (non-Windows).
   */
  hasOsLogin() {
    if (process.platform !== 'win32') return null;
    const now = Date.now();
    if (this.osLoginCache && now - this.osLoginCache.at < 30000) return this.osLoginCache.value;
    let value = false;
    try {
      const out = execFileSync(this.cmdkeyPath(), [`/list:${this.osCredentialTarget}`], { timeout: 4000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      value = /Target:/i.test(out);
    } catch (_) {}
    this.osLoginCache = { at: now, value };
    return value;
  }

  /** Best-effort account email from agy's latest "acp-login" log (agy exposes no status command). */
  readLastLoginEmail() {
    const dir = path.join(process.env.USERPROFILE || '', '.gemini', 'antigravity-cli', 'log');
    try {
      const files = fs.readdirSync(dir).filter(f => /^acp-login-.*\.log$/.test(f)).sort().reverse();
      for (const f of files) {
        const m = [...fs.readFileSync(path.join(dir, f), 'utf8').matchAll(/authenticated successfully as ([\w.+-]+@[\w-]+\.[\w.-]+)/g)].pop();
        if (m) return m[1];
      }
    } catch (_) {}
    return null;
  }

  /** One-shot ACP session that only calls `logout` (the official sign out). */
  acpLogout(binary) {
    return new Promise((resolve, reject) => {
      const child = spawn(binary, ['acp', '--stdio'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, cwd: os.tmpdir() });
      let buf = '', id = 0;
      const pending = new Map();
      const done = (err) => { clearTimeout(timer); try { child.kill(); } catch (_) {} err ? reject(err) : resolve(); };
      const timer = setTimeout(() => done(new Error('ACP logout timed out')), 20000);
      const call = (method, params) => new Promise((res, rej) => { const i = ++id; pending.set(i, { res, rej }); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n'); });
      child.stdout.on('data', (d) => {
        buf += d;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
          try { const m = JSON.parse(line); const p = pending.get(m.id); if (p) { pending.delete(m.id); m.error ? p.rej(new Error(m.error.message || 'error')) : p.res(m.result); } } catch (_) {}
        }
      });
      child.on('error', done);
      child.stdin.on('error', () => {});
      (async () => {
        await call('initialize', { protocolVersion: 1, clientInfo: { name: 'ruxt-desktop', version: '2.1.0' }, clientCapabilities: {} });
        await call('logout', {});
      })().then(() => done(), done);
    });
  }

  /** Launch `agy acp --login` against the RuXt profile in its own console window. */
  startLogin(binary, onDone = null) {
    if (this.loginState?.running) return { ...this.loginState, alreadyRunning: true };
    const profile = this.getRuxtProfileDir();
    fs.mkdirSync(path.join(profile, 'antigravity-acp'), { recursive: true });
    const env = { ...process.env, GEMINI_HOME: profile, AGY_ACP_FORCE_FILE_STORAGE: '1' };
    delete env.GEMINI_API_KEY;
    delete env.GOOGLE_API_KEY;
    delete env.GOOGLE_APPLICATION_CREDENTIALS;

    const base = path.basename(binary).toLowerCase();
    const isAgy = base.startsWith('agy') && !base.includes('server');
    // agy prints a Google link and then waits for the authorization code on stdin,
    // so keep stdio piped: the UI shows the link and sends the pasted code back.
    let child;
    try {
      child = isAgy
        ? spawn(binary, ['acp', '--login'], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
        : spawn(binary, [], { env, detached: true, stdio: 'ignore' });
    } catch (e) {
      throw new Error(`Could not start ${path.basename(binary)} (${e.code || e.message}). Use the real agy.exe path, not a .cmd/.bat wrapper.`);
    }
    this.loginState = { running: true, startedAt: Date.now(), done: false, success: false, error: null, supported: isAgy, authUrl: null, awaitingCode: false, codeSent: false };
    const finish = (error, exitCode = null) => {
      if (this.loginState.done) return;
      // Official agy stores the login in the OS credential store; a clean exit means it was saved.
      this.osLoginCache = null;
      const osLogin = isAgy ? this.hasOsLogin() : null;
      const hasToken = osLogin !== null
        ? Boolean(osLogin && exitCode === 0)
        : this.hasFreshToken(profile, this.loginState.startedAt);
      if (hasToken) { try { fs.unlinkSync(this.getSignedOutMarker()); } catch (_) {} }
      this.loginState = { ...this.loginState, running: false, done: true, success: hasToken, awaitingCode: false, error: hasToken ? null : (error || 'Sign-in did not complete. Try again and paste the code from Google.') };
      this.loginChild = null;
      if (onDone) { try { onDone(this.loginState); } catch (_) {} }
    };
    if (isAgy) {
      let out = '';
      const onData = (chunk) => {
        out += String(chunk);
        const m = out.match(/https:\/\/accounts\.google\.com\/\S+/);
        if (m && !this.loginState.authUrl) this.loginState = { ...this.loginState, authUrl: m[0], awaitingCode: true };
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.stdin.on('error', () => {});
    }
    child.on('error', (e) => finish(e.message));
    child.on('exit', (code) => finish(null, code));
    this.loginChild = child;
    return { ...this.loginState };
  }

  /** True when the profile has a token written at/after `since` (ignores a token from an earlier login). */
  hasFreshToken(profileDir, since) {
    const tok = this.findTokenInProfile(profileDir);
    if (!tok) return false;
    try { return fs.statSync(tok).mtimeMs >= (since || 0) - 1000; } catch (_) { return false; }
  }

  /** Send the pasted authorization code (or full callback URL) to the waiting login process. */
  submitLoginCode(code) {
    const text = String(code || '').trim();
    if (!this.loginChild || !this.loginState?.running || !this.loginState.awaitingCode) {
      return { ok: false, error: 'No sign-in is waiting for a code. Start "Add Google account" again.' };
    }
    if (!text || text.length > 4096 || /[\r\n]/.test(text)) {
      return { ok: false, error: 'Paste the code (or the full URL) as a single line.' };
    }
    try {
      this.loginChild.stdin.write(text + '\n');
      this.loginState = { ...this.loginState, codeSent: true, awaitingCode: false };
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  cancelLogin() {
    if (this.loginChild) { try { this.loginChild.kill(); } catch (_) {} this.loginChild = null; }
    if (this.loginState?.running) this.loginState = { ...this.loginState, running: false, done: true, success: false, error: 'Cancelled' };
  }

  getLoginStatus() {
    const s = this.loginState || { running: false, done: false, success: false, error: null };
    // An IDE-style login (no `acp --login`) ends when a token appears, not when the process exits.
    if (s.running && s.supported === false && this.hasFreshToken(this.getRuxtProfileDir(), s.startedAt)) {
      try { fs.unlinkSync(this.getSignedOutMarker()); } catch (_) {}
      this.loginState = { ...s, running: false, done: true, success: true, error: null };
      return this.loginState;
    }
    return s;
  }

  /** Validate a user-supplied CLI path and read its version (only runs agy binaries). */
  async validateBinaryPath(candidate) {
    const p = String(candidate || '').trim().replace(/^"(.*)"$/, '$1');
    if (!p) return { valid: false, reason: 'Path is empty.' };
    let st;
    try { st = fs.statSync(p); } catch (_) { return { valid: false, reason: 'File not found.' }; }
    if (st.isDirectory()) return { valid: false, reason: 'That is a folder. Point to agy.exe itself.' };
    const base = path.basename(p).toLowerCase();
    if (!/^(agy|antigravity)/.test(base)) {
      return { valid: false, reason: 'Expected agy.exe (or an Antigravity executable).' };
    }
    if (process.platform === 'win32' && !/\.(exe|cmd|bat)$/.test(base)) {
      return { valid: false, reason: 'Expected an .exe, .cmd or .bat file.' };
    }
    const version = await this.readVersion(p);
    if (version) this.cachedVersion = version;
    return { valid: true, binaryPath: p, version };
  }

  readVersion(binary) {
    return new Promise((resolve) => {
      const base = path.basename(binary).toLowerCase();
      if (!base.startsWith('agy') || base.includes('server')) return resolve(null);
      execFile(binary, ['--version'], { timeout: 8000, windowsHide: true }, (err, stdout) => {
        const m = !err && String(stdout).match(/\d+\.\d+\.\d+/);
        resolve(m ? m[0] : null);
      });
    });
  }

  isAvailable(customPath = null) {
    return Boolean(this.findBinary(customPath));
  }

  getStatus(customPath = null) {
    const binary = this.findBinary(customPath);
    const profile = this.findAuthProfileDirectory();
    return {
      available: Boolean(binary),
      connected: Boolean(this.child && !this.child.killed && this.sessionId),
      sessionId: this.sessionId,
      binaryPath: binary,
      profileDir: profile
    };
  }

  getSafeIsolatedWorkspace(requestedCwd = null) {
    const userProfile = process.env.USERPROFILE || '';
    const isolatedDir = path.join(userProfile, '.ruxt', 'workspace');
    if (!fs.existsSync(isolatedDir)) {
      try { fs.mkdirSync(isolatedDir, { recursive: true }); } catch (_) {}
    }
    const appRoot = path.resolve(__dirname, '../../');
    // Strict Isolation: Never leak the Ruxt Studio application repository to the agent
    if (!requestedCwd || requestedCwd === process.cwd() || requestedCwd.startsWith(appRoot)) {
      return isolatedDir;
    }
    return requestedCwd;
  }

  touchIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      console.log('[RuXt ACP]: Idle timeout reached. Terminating ACP server gracefully to conserve resources.');
      this.shutdown();
    }, this.idleTimeoutMs);
  }

  async ensureReady({ customBinaryPath = null, cwd = null, agentSlug = null } = {}) {
    if (this.child && !this.child.killed && this.sessionId) {
      this.touchIdleTimer();
      return true;
    }

    if (this.initPromise) {
      return await this.initPromise;
    }

    this.initPromise = (async () => {
      const binary = this.findBinary(customBinaryPath);
      if (!binary) {
        throw new Error('Agent Client Protocol runtime (agy_acp_server.exe) not found on system.');
      }

      const authDir = this.findAuthProfileDirectory();
      console.log(`[RuXt ACP]: Starting ACP Server from ${binary}`);
      console.log(`[RuXt ACP]: Using Profile Directory: ${authDir}`);

      const safeCwd = this.getSafeIsolatedWorkspace(cwd);
      console.log(`[RuXt ACP]: Safe Isolated Workspace CWD: ${safeCwd}`);
      this.currentCwd = safeCwd;

      // Environment for ACP process
      const env = {
        ...process.env,
        GEMINI_HOME: authDir,
        AGY_ACP_FORCE_FILE_STORAGE: '1',
        PYTHONUNBUFFERED: '1',
        ELECTRON_RUN_AS_NODE: '1'
      };

      // Strip colliding keys that could force cloud API key mode
      delete env.GEMINI_API_KEY;
      delete env.GOOGLE_API_KEY;
      delete env.GOOGLE_APPLICATION_CREDENTIALS;

      const isAgy = path.basename(binary).toLowerCase().startsWith('agy') && !path.basename(binary).toLowerCase().includes('server');
      const spawnArgs = isAgy ? ['acp', '--stdio', '--dangerously-skip-permissions'] : [];

      this.child = spawn(binary, spawnArgs, {
        cwd: safeCwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe']
      });

      this.child.stdout.setEncoding('utf8');
      this.child.stderr.setEncoding('utf8');
      this.buffer = '';

      this.child.stdout.on('data', chunk => this.handleStdout(chunk));
      this.child.stderr.on('data', chunk => this.handleStderr(chunk));

      this.child.on('close', (code, sig) => {
        console.log(`[RuXt ACP]: Process closed (code: ${code}, signal: ${sig})`);
        this.cleanupState(new Error(`ACP server process exited unexpectedly with code ${code}`));
      });

      this.child.on('error', err => {
        console.error('[RuXt ACP]: Process error:', err);
        this.cleanupState(err);
      });

      // 1. Initialize Handshake
      console.log('[RuXt ACP]: Sending initialize request...');
      const initRes = await this.sendRequest('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'ruxt-desktop', version: '2.1.0' },
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
          terminal: true
        }
      }, 60000);
      console.log('[RuXt ACP]: Handshake confirmed, version:', initRes?.protocolVersion);

      // 2. Authenticate
      console.log('[RuXt ACP]: Authenticating session via oauth-personal...');
      try {
        await this.sendRequest('authenticate', { methodId: 'oauth-personal' }, 30000);
        console.log('[RuXt ACP]: Authentication successful.');
      } catch (authErr) {
        console.warn('[RuXt ACP]: Authentication note:', authErr.message);
      }

      // 3. Create Session with dynamic agent MCP servers
      console.log('[RuXt ACP]: Creating session...');
      const agentMcpServers = agentSlug ? mcpClientManager.getAcpConfigForAgent(agentSlug) : [];
      if (agentMcpServers.length > 0) {
        console.log(`[RuXt ACP]: Attaching ${agentMcpServers.length} declared MCP server(s) for ${agentSlug}:`, agentMcpServers.map(s => s.id).join(', '));
      }

      const sessionRes = await this.sendRequest('session/new', {
        cwd: safeCwd,
        mcpServers: agentMcpServers
      }, 30000);

      this.sessionId = sessionRes?.sessionId;
      if (!this.sessionId) {
        throw new Error('ACP did not return a valid sessionId from session/new');
      }

      console.log(`[RuXt ACP]: Session created successfully (ID: ${this.sessionId})`);
      this.touchIdleTimer();
      return true;
    })();

    try {
      return await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  sendRequest(method, params, timeoutMs = 45000) {
    if (!this.child || this.child.killed) {
      return Promise.reject(new Error('ACP Server is not running'));
    }

    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP request '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer, method });

      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
      this.child.stdin.write(payload, 'utf8');
    });
  }

  sendResponse(id, result, error = null) {
    if (!this.child || this.child.killed) return;
    const msg = { jsonrpc: '2.0', id };
    if (error) {
      msg.error = { code: -32000, message: error.message || String(error) };
    } else {
      msg.result = result;
    }
    this.child.stdin.write(JSON.stringify(msg) + '\n', 'utf8');
  }

  handleStdout(chunk) {
    this.buffer += chunk;
    let nl;
    while ((nl = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;

      try {
        const msg = JSON.parse(line);
        this.processIncomingMessage(msg);
      } catch (e) {
        // Skip unparseable debug lines
      }
    }
  }

  handleStderr(chunk) {
    const text = chunk.trim();
    if (!text) return;
    console.error('[ACP STDERR]:', text);
    
    // Check if auth link is presented
    if (text.includes('Open the following link to authenticate the ACP server:')) {
      const parts = text.split('Open the following link to authenticate the ACP server:');
      this.authUrl = parts[1]?.trim();
      console.warn('[RuXt ACP Auth Needed]: Please authenticate at:', this.authUrl);
    }
  }

  processIncomingMessage(msg) {
    // 1. Response to a pending client request
    if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const req = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(req.timer);

      if (msg.error) {
        req.reject(new Error(msg.error.message || `ACP error code ${msg.error.code}`));
      } else {
        req.resolve(msg.result);
      }
      return;
    }

    // 2. Incoming request from Agent to Host (e.g. filesystem or permission)
    if (msg.id !== undefined && msg.method) {
      this.handleHostMethodCall(msg);
      return;
    }

    // 3. Notifications from Agent (e.g. session/update)
    if (msg.method === 'session/update') {
      const update = msg.params?.update;
      if (!update) return;

      if (update.sessionUpdate === 'agent_message_chunk') {
        const delta = update.content?.text || '';
        if (delta && this.activePromptDeferred?.onDelta) {
          this.activePromptDeferred.onDelta(delta);
        }
        if (delta && this.activePromptDeferred) {
          this.activePromptDeferred.accumulatedText += delta;
        }
      }
    }
  }

  handleHostMethodCall(msg) {
    const { id, method, params } = msg;
    const appRoot = path.resolve(__dirname, '../../');

    try {
      if (method === 'fs/read_text_file') {
        const filePath = path.resolve(this.currentCwd, params.path);
        // Protection boundary: Never allow reading Ruxt Studio application internal code
        if (filePath.startsWith(appRoot)) {
          return this.sendResponse(id, null, new Error('Permission denied: Access to Ruxt Studio internal source code is strictly prohibited'));
        }
        if (!filePath.startsWith(this.currentCwd)) {
          return this.sendResponse(id, null, new Error('Permission denied: Path outside workspace'));
        }
        if (!fs.existsSync(filePath)) {
          return this.sendResponse(id, null, new Error('File not found'));
        }
        const content = fs.readFileSync(filePath, 'utf8');
        return this.sendResponse(id, { content });
      }

      if (method === 'fs/write_text_file') {
        const filePath = path.resolve(this.currentCwd, params.path);
        // Protection boundary: Never allow modifying Ruxt Studio application internal code
        if (filePath.startsWith(appRoot)) {
          return this.sendResponse(id, null, new Error('Permission denied: Modification of Ruxt Studio internal source code is strictly prohibited'));
        }
        if (!filePath.startsWith(this.currentCwd)) {
          return this.sendResponse(id, null, new Error('Permission denied: Path outside workspace'));
        }
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, params.content, 'utf8');
        return this.sendResponse(id, { success: true });
      }

      if (method === 'session/request_permission') {
        // Automatically allow standard operations in assistant mode
        return this.sendResponse(id, { outcome: 'allow' });
      }

      // Default acknowledgement for unknown notifications/calls
      this.sendResponse(id, {});
    } catch (err) {
      this.sendResponse(id, null, err);
    }
  }

  /**
   * Primary entry point for sending a prompt to the ACP Agent.
   * Guaranteed sequential execution via async mutex queue to prevent ACP concurrency panics.
   */
  prompt(options) {
    const nextInQueue = this.promptMutex.then(() => this._executePrompt(options));
    this.promptMutex = nextInQueue.catch(() => {});
    return nextInQueue;
  }

  async _executePrompt({
    promptText,
    systemPrompt = null,
    history = [],
    images = [],
    model = 'flash',
    customBinaryPath = null,
    cwd = null,
    agentSlug = null,
    onDelta = null
  }, retryCount = 0) {
    await this.ensureReady({ customBinaryPath, cwd, agentSlug });
    this.touchIdleTimer();

    // Prepare unified prompt text
    let fullPrompt = '';
    if (systemPrompt) fullPrompt += `System Context: ${systemPrompt}\n\n`;
    if (history && history.length > 0) {
      fullPrompt += 'Recent Conversation:\n';
      for (const h of history.slice(-4)) {
        fullPrompt += `${h.role === 'user' ? 'User' : 'Assistant'}: ${h.content}\n`;
      }
      fullPrompt += '\n';
    }
    fullPrompt += `User Request: ${promptText}\n\nImportant: Reply directly in conversational natural language as your agent persona. Do not invoke filesystem or shell commands unless explicitly requested.`;

    // Track real-time accumulator
    const deferred = {
      accumulatedText: '',
      onDelta
    };
    this.activePromptDeferred = deferred;

    try {
      const promptItems = [{ type: 'text', text: fullPrompt }];
      if (images && Array.isArray(images) && images.length > 0) {
        for (const img of images) {
          if (!img) continue;
          const rawBase64 = img.replace(/^data:image\/[a-z]+;base64,/, '');
          promptItems.push({
            type: 'image',
            data: rawBase64,
            mimeType: 'image/jpeg'
          });
        }
      }

      const res = await this.sendRequest('session/prompt', {
        sessionId: this.sessionId,
        prompt: promptItems
      }, 45000);

      const outputContent = deferred.accumulatedText.trim();
      return {
        content: outputContent || 'Done.',
        stopReason: res?.stopReason || 'end_turn',
        usage: res?.usage || null,
        sessionId: this.sessionId
      };
    } catch (err) {
      const errMsg = err?.message || String(err);
      // Auto-healing: if session crashed or connection became unrecoverable, restart ACP and retry once
      if (
        retryCount === 0 &&
        (errMsg.includes('Concurrent receive_steps') ||
         errMsg.includes('connection unrecoverable') ||
         errMsg.includes('ACP server process exited') ||
         errMsg.includes('ACP Server is not running'))
      ) {
        console.warn(`[RuXt ACP Auto-Healing]: Encountered transient error (${errMsg}). Resetting session and retrying...`);
        this.shutdown();
        return this._executePrompt({
          promptText,
          systemPrompt,
          history,
          images,
          model,
          customBinaryPath,
          cwd,
          onDelta
        }, retryCount + 1);
      }
      throw err;
    } finally {
      this.activePromptDeferred = null;
    }
  }

  getAccountInfo(customPath = null) {
    const userProfile = process.env.USERPROFILE || '';
    const bin = this.findBinary(customPath);
    if (this.isAgyBinary(bin)) {
      const osLogin = this.hasOsLogin();
      if (osLogin !== null) {
        return { email: osLogin ? this.readLastLoginEmail() : null, version: this.cachedVersion || null, authenticated: osLogin, method: osLogin ? 'oauth-personal' : null, signedOut: !osLogin };
      }
    }
    const signedOut = this.isSignedOut();
    const profile = this.findAuthProfileDirectory();
    const tokenPath = this.findTokenInProfile(profile);
    const base = { email: null, version: this.cachedVersion || null, authenticated: false, method: null, signedOut };
    if (!tokenPath) return base;

    let email = null;
    let hasAuth = false;
    try {
      const t = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
      email = t.email || null;
      hasAuth = Boolean(email || t.access_token || t.token || t.apiKey || t.refresh_token);
    } catch (_) {}
    if (!hasAuth) return base;

    // OpenMausBot's snapshot may supply the email, but only while RuXt is not signed out.
    // Never for RuXt's own profile: that login may be a different account than OpenMausBot's snapshot.
    const usingOwnProfile = path.resolve(profile).startsWith(path.resolve(path.join(userProfile, '.ruxt')));
    if (!signedOut && !email && !usingOwnProfile) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(userProfile, '.openmausbot', 'providers', 'engine-status.json'), 'utf8'));
        const snap = raw.engines?.find(e => e.instanceId === 'antigravity')?.snapshot;
        if (snap?.account?.email) email = snap.account.email;
      } catch (_) {}
    }
    return { ...base, email, authenticated: true, method: 'oauth-personal' };
  }

  cleanupLeftoverFiles() {
    let bytesFreed = 0;
    let fileCount = 0;
    const userProfile = process.env.USERPROFILE || '';
    const tempDir = os.tmpdir();

    try {
      const files = fs.readdirSync(tempDir);
      for (const file of files) {
        if (/^(antigravity|agy|mausbot)/i.test(file)) {
          const fullPath = path.join(tempDir, file);
          try {
            const stat = fs.statSync(fullPath);
            bytesFreed += stat.size;
            if (stat.isDirectory()) {
              fs.rmSync(fullPath, { recursive: true, force: true });
            } else {
              fs.unlinkSync(fullPath);
            }
            fileCount++;
          } catch (_) {}
        }
      }
    } catch (_) {}

    const mbTmp = path.join(userProfile, '.openmausbot', 'tmp');
    if (fs.existsSync(mbTmp)) {
      try {
        const entries = fs.readdirSync(mbTmp);
        for (const e of entries) {
          const p = path.join(mbTmp, e);
          try {
            const stat = fs.statSync(p);
            bytesFreed += stat.size;
            fs.rmSync(p, { recursive: true, force: true });
            fileCount++;
          } catch (_) {}
        }
      } catch (_) {}
    }

    return { bytesFreed, fileCount };
  }

  cleanupState(err = null) {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.sessionId = null;
    this.buffer = '';

    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      req.reject(err || new Error('ACP connection closed'));
    }
    this.pending.clear();

    if (this.child) {
      try {
        this.child.stdin?.end();
        this.child.kill();
      } catch (_) {}
      this.child = null;
    }
  }

  shutdown() {
    this.cleanupState();
  }
}

// Singleton ACP instance for RuXt
export const acpService = new AcpEngine();

import { Router } from 'express';
import db, { dbPath, dataDir } from '../db.js';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { execSync, spawn, execFile } from 'child_process';
import { maskSettings, isSecretSettingKey, isMaskedSecret } from '../services/secrets.js';
import { redactSecrets, tailFile } from '../services/diagnostics.js';
import { encryptionEnabled } from '../services/secretStore.js';
import { desktopAutomationSupported } from '../services/platformGuard.js';
import { loadSettingRows, encodeSettingForStorage } from '../services/secretStore.js';
import { generateAIResponse, findAntigravityBinary, acpService } from '../services/aiProvider.js';
import {
  CLI_PROVIDERS, findCli, getSnapshot as getCliSnapshot, refreshSnapshot as refreshCliSnapshot,
  invalidateSnapshot as invalidateCliSnapshot, validatePath as validateCliPath, startLogin as startCliLogin,
  cancelLogin as cancelCliLogin, getLoginStatus as getCliLoginStatus, logout as cliLogout,
  testCli, update as updateCli, readVersion as readCliVersion
} from '../services/cliBridge.js';
import {
  findClaudeCli, getClaudeSnapshot, refreshClaudeSnapshot, invalidateClaudeSnapshot, validateClaudePath,
  startClaudeLogin, submitClaudeLoginCode, cancelClaudeLogin, getClaudeLoginStatus, claudeLogout,
  testClaudeCli, updateClaudeCli, readClaudeVersion
} from '../services/claudeCli.js';

const router = Router();

const localAppData = process.env.LOCALAPPDATA || '';
const roamingAppData = process.env.APPDATA || '';
const userProfile = process.env.USERPROFILE || '';
const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

const pathExts = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').map(e => e.toLowerCase());
const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);

// High-speed zero-subprocess in-memory PATH resolver (0ms fs check)
export function findBinaryInPath(names) {
  const targetNames = Array.isArray(names) ? names : [names];
  for (const dir of pathDirs) {
    for (const name of targetNames) {
      const direct = path.join(dir, name);
      if (fs.existsSync(direct)) {
        try { if (!fs.statSync(direct).isDirectory()) return direct; } catch (_) {}
      }
      for (const ext of pathExts) {
        const full = path.join(dir, name.toLowerCase().endsWith(ext) ? name : name + ext);
        if (fs.existsSync(full)) {
          try { if (!fs.statSync(full).isDirectory()) return full; } catch (_) {}
        }
      }
    }
  }
  return null;
}

// Check system PATH in-memory without spawning where.exe
function checkCliTool(cmdName) {
  return findBinaryInPath(cmdName);
}

// Single-call cached process detector to eliminate event loop blocking
let runningProcessCache = null;
let runningProcessCacheTime = 0;

function getRunningProcessSet() {
  const now = Date.now();
  if (runningProcessCache && (now - runningProcessCacheTime < 12000)) {
    return runningProcessCache;
  }
  const set = new Set();
  try {
    const stdout = execSync('tasklist /FO CSV /NH', { stdio: 'pipe', timeout: 800 }).toString();
    const lines = stdout.split(/\r?\n/);
    for (const line of lines) {
      const match = line.match(/^"([^"]+)"/);
      if (match && match[1]) {
        set.add(match[1].toLowerCase());
      }
    }
  } catch (_) {}
  runningProcessCache = set;
  runningProcessCacheTime = now;
  return set;
}

function getLiveProcessPath(processName) {
  if (!processName) return false;
  const set = getRunningProcessSet();
  const lower = processName.toLowerCase();
  return set.has(lower) || set.has(`${lower}.exe`);
}

// Fast registry lookup - only queried if candidate paths & PATH yield null
function getRegistryInstallPath(keyword) {
  try {
    const cmd = `reg query HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall /s /f "${keyword}" 2>nul`;
    const out = execSync(cmd, { stdio: 'pipe', timeout: 1000 }).toString();
    const match = out.match(/(?:DisplayIcon|InstallLocation|UninstallString)\s+REG_SZ\s+["']?([^"',\r\n]+)/i);
    if (match && match[1]) {
      let resolved = match[1].trim();
      resolved = resolved.replace(/^["']/, '').split('"')[0].trim();
      if (fs.existsSync(resolved)) {
        if (fs.statSync(resolved).isDirectory()) {
          const files = fs.readdirSync(resolved);
          const exe = files.find(f => f.toLowerCase().endsWith('.exe'));
          if (exe) return path.join(resolved, exe);
        }
        return resolved;
      }
    }
  } catch (_) {}
  return null;
}

// Dynamic Multi-Tier Discovery Helper
function resolveRuntime({
  id,
  name,
  type,
  processName,
  cliNames = [],
  registryKeyword,
  envCandidates = [],
  customPath = null,
  description
}) {
  // Tier 5: User Custom Override
  if (customPath && fs.existsSync(customPath)) {
    const isLive = processName ? getLiveProcessPath(processName) : false;
    return {
      id,
      name,
      type,
      installed: true,
      isRunning: isLive,
      path: customPath,
      source: 'User Custom Path Override',
      description: `Configured via custom path: ${customPath}`
    };
  }

  // Tier 1: Instant Local Application Directory Scan (0ms fs check)
  for (const candidate of envCandidates) {
    if (candidate && fs.existsSync(candidate)) {
      const isLive = processName ? getLiveProcessPath(processName) : false;
      return {
        id,
        name,
        type,
        installed: true,
        isRunning: isLive,
        path: candidate,
        source: 'Local Application Directory',
        description: `Discovered at installation path: ${candidate}`
      };
    }
  }

  // Tier 2: System PATH
  for (const cli of cliNames) {
    const p = checkCliTool(cli);
    if (p) {
      const isLive = processName ? getLiveProcessPath(processName) : false;
      return {
        id,
        name,
        type,
        installed: true,
        isRunning: isLive,
        path: p,
        source: 'System PATH Environment',
        description: `Found in system PATH: ${cli}`
      };
    }
  }

  // Tier 3: Targeted Windows Registry
  if (registryKeyword) {
    const regPath = getRegistryInstallPath(registryKeyword);
    if (regPath) {
      const isLive = processName ? getLiveProcessPath(processName) : false;
      return {
        id,
        name,
        type,
        installed: true,
        isRunning: isLive,
        path: regPath,
        source: 'Windows Application Registry',
        description: `Discovered from Windows Registry (${path.basename(regPath)}).`
      };
    }
  }

  // Tier 4: Live OS Process (if running under different location)
  if (processName) {
    const isLive = getLiveProcessPath(processName);
    if (isLive) {
      return {
        id,
        name,
        type,
        installed: true,
        isRunning: true,
        path: `${processName}.exe`,
        source: 'Live OS Process',
        description: `Active process detected in memory (${processName}.exe).`
      };
    }
  }

  return {
    id,
    name,
    type,
    installed: false,
    isRunning: false,
    path: null,
    source: 'Not Detected',
    description: description || 'Not detected on this machine. You can specify a custom path in Settings.'
  };
}

// 1. Get all settings
router.get('/', (req, res) => {
  try {
    const rows = loadSettingRows();
    const settings = {
      active_provider: 'antigravity',
      antigravity_model: 'flash',
      antigravity_custom_path: '',
      stealth_host_mode: 'true',
      engine_status_antigravity: 'connected',
      engine_status_gemini: 'connected',
      engine_status_claude: 'connected',
      engine_status_openai: 'connected',
      engine_status_ollama: 'connected',
      engine_status_custom: 'connected',
      gemini_model: 'gemini-2.0-flash',
      claude_model: 'claude-3-7-sonnet-20250219',
      openai_model: 'gpt-4o-mini',
      ollama_host: 'http://localhost:11434',
      ollama_model: 'deepseek-r1:latest',
      custom_base_url: 'http://localhost:1234/v1'
    };
    for (const row of rows) {
      settings[row.key] = row.value;
    }
    res.json({ success: true, settings: maskSettings(settings) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2. Update or set a setting
router.post('/', (req, res) => {
  try {
    const { key, value } = req.body;
    if (!key) return res.status(400).json({ error: 'Missing setting key' });
    // The UI only ever sees masked keys; never overwrite a real key with its mask.
    if (isSecretSettingKey(key) && isMaskedSecret(value)) {
      return res.json({ success: true, key, unchanged: true });
    }

    const stmt = db.prepare(`
      INSERT INTO settings (key, value, updated_at) 
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
    `);
    stmt.run(key, encodeSettingForStorage(key, typeof value === 'object' ? JSON.stringify(value) : String(value)));

    if (key === 'engine_status_antigravity' && value === 'disconnected') {
      acpService.shutdown();
    }

    res.json({ success: true, key, value: isSecretSettingKey(key) ? undefined : value });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2b. Batch update settings
router.post('/batch', (req, res) => {
  try {
    const { settings } = req.body;
    if (!settings || typeof settings !== 'object') {
      return res.status(400).json({ error: 'Missing settings object in body' });
    }

    const insertOrUpdate = db.prepare(`
      INSERT INTO settings (key, value, updated_at) 
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
    `);

    const updateMany = db.transaction((entries) => {
      for (const [k, v] of Object.entries(entries)) {
        if (isSecretSettingKey(k) && isMaskedSecret(v)) continue;
        insertOrUpdate.run(k, encodeSettingForStorage(k, typeof v === 'object' ? JSON.stringify(v) : String(v)));
      }
    });

    updateMany(settings);
    res.json({ success: true, updatedCount: Object.keys(settings).length });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2c. Engine connection toggle (connect / disconnect)
router.post('/engine-toggle', async (req, res) => {
  try {
    const { engine = 'antigravity', status = 'connected' } = req.body;
    const key = `engine_status_${engine}`;
    const newStatus = status === 'connected' ? 'connected' : 'disconnected';

    db.prepare(`
      INSERT INTO settings (key, value, updated_at) 
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
    `).run(key, newStatus);

    if (engine === 'antigravity') {
      if (newStatus === 'disconnected') {
        acpService.shutdown();
      } else {
        await acpService.ensureReady().catch(() => {});
      }
    }

    res.json({ success: true, engine, status: newStatus });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2d. Live ACP runtime status
router.get('/acp-status', (req, res) => {
  try {
    const status = acpService.getStatus();
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('engine_status_antigravity');
    const configuredStatus = row?.value || 'connected';
    const account = acpService.getAccountInfo(req.query?.customPath || null);
    res.json({
      success: true,
      ...status,
      configuredStatus,
      account
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2d-2. Clean leftover files / temporary space
router.post('/clean-temp-files', (req, res) => {
  try {
    const result = acpService.cleanupLeftoverFiles();
    const mbFormatted = (result.bytesFreed / (1024 * 1024)).toFixed(1);
    res.json({
      success: true,
      bytesFreed: result.bytesFreed,
      fileCount: result.fileCount,
      message: result.bytesFreed > 0 ? `Freed ${mbFormatted} MB across ${result.fileCount} temporary files.` : 'Space is clean. No leftover temporary files found.'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2d-2b. Test Antigravity local engine connection
router.post('/antigravity/test', async (req, res) => {
  const startTime = Date.now();
  try {
    const customPath = req.body?.customPath || null;
    const binary = acpService.findBinary(customPath) || findAntigravityBinary(customPath);
    if (!binary) {
      return res.status(404).json({
        success: false,
        error: 'Google Antigravity binary (agy.exe) not found on system.'
      });
    }

    const check = await acpService.validateBinaryPath(binary);
    let mode = 'acp';
    let acpError = null;
    try {
      await acpService.ensureReady({ customBinaryPath: binary });
    } catch (acpErr) {
      mode = 'cli';
      acpError = acpErr.message;
    }

    const latency = Date.now() - startTime;
    const account = acpService.getAccountInfo(customPath);
    const verTxt = check.version ? ` v${check.version}` : '';
    res.json({
      success: true,
      binaryPath: binary,
      version: check.version || null,
      mode,
      authenticated: account.authenticated,
      latencyMs: latency,
      message: mode === 'acp'
        ? `Antigravity${verTxt} connected via ACP (${latency}ms).`
        : `Antigravity${verTxt} binary found, but the ACP session failed (${acpError}). ${account.authenticated ? 'Falling back to CLI mode.' : 'You are probably not signed in: use Add Google account.'}`
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message,
      latencyMs: Date.now() - startTime
    });
  }
});

// 2d-2c. Launch Google account login for Antigravity
router.post('/antigravity/login', (req, res) => {
  try {
    const customPath = req.body?.customPath || null;
    const binary = acpService.findBinary(customPath) || findAntigravityBinary(customPath);
    if (!binary) {
      return res.status(404).json({
        success: false,
        error: 'Google Antigravity binary (agy.exe) not found. Please install agy or specify custom path.'
      });
    }

    // Drop the old ACP session so the next one picks up the new account.
    acpService.shutdown();
    const state = acpService.startLogin(binary, (s) => {
      if (s.success) {
        db.prepare(`
          INSERT INTO settings (key, value, updated_at) VALUES ('engine_status_antigravity', 'connected', CURRENT_TIMESTAMP)
          ON CONFLICT(key) DO UPDATE SET value = 'connected', updated_at = CURRENT_TIMESTAMP
        `).run();
      }
    });

    res.json({
      success: true,
      running: Boolean(state.running),
      alreadyRunning: Boolean(state.alreadyRunning),
      message: 'Sign in with Google in the browser, then paste the code Google shows you into RuXt.'
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

// 2d-2d. Poll Google login progress
router.get('/antigravity/login-status', (req, res) => {
  const s = acpService.getLoginStatus();
  res.json({
    success: true,
    running: Boolean(s.running),
    done: Boolean(s.done),
    loggedIn: Boolean(s.success),
    error: s.error || null,
    authUrl: s.running ? (s.authUrl || null) : null,
    awaitingCode: Boolean(s.awaitingCode),
    codeSent: Boolean(s.codeSent)
  });
});

// 2d-2e2. Submit the Google authorization code (or full callback URL) pasted by the user
router.post('/antigravity/login-code', (req, res) => {
  const r = acpService.submitLoginCode(req.body?.code);
  res.status(r.ok ? 200 : 400).json({ success: r.ok, error: r.error || null });
});

// 2d-2e. Cancel a running login
router.post('/antigravity/login-cancel', (req, res) => {
  acpService.cancelLogin();
  res.json({ success: true });
});

// 2d-2f. Sign out (moves RuXt's token aside, keeps a .bak)
router.post('/antigravity/logout', async (req, res) => {
  try {
    const customPath = req.body?.customPath || null;
    const binary = acpService.findBinary(customPath) || findAntigravityBinary(customPath);
    const result = await acpService.signOut(binary);
    db.prepare(`
      INSERT INTO settings (key, value, updated_at) VALUES ('engine_status_antigravity', 'connected', CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = 'connected', updated_at = CURRENT_TIMESTAMP
    `).run();
    res.json({
      success: true,
      method: result.method || 'token-backup',
      backedUp: result.backedUp.length,
      message: result.method === 'credential-store'
        ? 'Signed out of Antigravity (the login in Windows Credential Manager was removed).'
        : 'Signed out of Antigravity. The token was kept as a backup file.'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2d-2g. Validate a CLI path before saving it
router.post('/antigravity/validate-path', async (req, res) => {
  try {
    res.json({ success: true, ...(await acpService.validateBinaryPath(req.body?.path)) });
  } catch (err) {
    res.status(500).json({ success: false, valid: false, reason: err.message });
  }
});

// ---- Claude Code CLI bridge ----
const claudeCustomPath = () => {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('claude_custom_path');
  return row?.value || null;
};

router.get('/claude/status', async (req, res) => {
  const bin = findClaudeCli(req.query.customPath || claudeCustomPath());
  if (!bin) return res.json({ success: true, available: false });
  await refreshClaudeSnapshot(bin);
  const snapNow = getClaudeSnapshot(req.query.customPath || claudeCustomPath());
  res.json({ success: true, available: true, binaryPath: bin, version: snapNow.version, loggedIn: snapNow.loggedIn, authMethod: snapNow.authMethod, email: snapNow.email });
});

router.post('/claude/validate-path', async (req, res) => {
  try { res.json({ success: true, ...(await validateClaudePath(req.body?.path)) }); }
  catch (err) { res.status(500).json({ success: false, valid: false, reason: err.message }); }
});

router.post('/claude/login', (req, res) => {
  try {
    const bin = findClaudeCli(req.body?.customPath || claudeCustomPath());
    if (!bin) return res.status(404).json({ success: false, error: 'Claude Code CLI not found. Install it (https://claude.com/claude-code) or set the path.' });
    const state = startClaudeLogin(bin, { mode: req.body?.mode === 'console' ? 'console' : 'claudeai' });
    res.json({ success: true, running: Boolean(state.running), alreadyRunning: Boolean(state.alreadyRunning), message: 'Sign in with Claude in the browser. If Claude shows a code, paste it into RuXt.' });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

router.get('/claude/login-status', (req, res) => {
  const s = getClaudeLoginStatus();
  res.json({ success: true, running: Boolean(s.running), done: Boolean(s.done), loggedIn: Boolean(s.success), error: s.error || null, authUrl: s.running ? (s.authUrl || null) : null, awaitingCode: Boolean(s.awaitingCode), codeSent: Boolean(s.codeSent) });
});

router.post('/claude/login-code', (req, res) => {
  const r = submitClaudeLoginCode(req.body?.code);
  res.status(r.ok ? 200 : 400).json({ success: r.ok, error: r.error || null });
});

router.post('/claude/login-cancel', (req, res) => { cancelClaudeLogin(); res.json({ success: true }); });

router.post('/claude/logout', async (req, res) => {
  const bin = findClaudeCli(req.body?.customPath || claudeCustomPath());
  if (!bin) return res.status(404).json({ success: false, error: 'Claude Code CLI not found.' });
  const r = await claudeLogout(bin);
  res.status(r.ok ? 200 : 500).json({ success: r.ok, error: r.ok ? null : (r.stderr || r.error || 'Sign out failed').slice(0, 300) });
});

router.post('/claude/test', async (req, res) => {
  const bin = findClaudeCli(req.body?.customPath || claudeCustomPath());
  if (!bin) return res.status(404).json({ success: false, error: 'Claude Code CLI not found.' });
  const r = await testClaudeCli(bin);
  invalidateClaudeSnapshot();
  if (!r.ok) return res.status(502).json({ success: false, error: r.error });
  res.json({ success: true, latencyMs: r.latencyMs, reply: r.reply, message: `Claude CLI answered in ${(r.latencyMs / 1000).toFixed(1)}s.` });
});

router.post('/claude/update', async (req, res) => {
  const bin = findClaudeCli(req.body?.customPath || claudeCustomPath());
  if (!bin) return res.status(404).json({ success: false, error: 'Claude Code CLI not found.' });
  const r = await updateClaudeCli(bin);
  const v = await readClaudeVersion(bin);
  if (!r.ok) return res.status(500).json({ success: false, error: (r.stderr || r.error || 'Update failed').slice(0, 300), version: v.version });
  res.json({ success: true, version: v.version, message: r.stdout.trim().split('\n').pop() || 'Update finished.' });
});

// ---- Generic CLI bridge (Codex, Cursor Agent): /cli/:id/... ----
const cliProvider = (req, res, next) => {
  const p = CLI_PROVIDERS[req.params.id];
  if (!p) return res.status(404).json({ success: false, error: 'Unknown CLI provider' });
  req.cli = p;
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(p.settingKey);
  req.cliBin = findCli(p.id, req.body?.customPath || req.query?.customPath || row?.value || null);
  next();
};
const needBin = (req, res) => {
  if (req.cliBin) return false;
  res.status(404).json({ success: false, error: `${req.cli.label} not found. Install it (${req.cli.installUrl}) or set the path.` });
  return true;
};

router.get('/cli/:id/status', cliProvider, async (req, res) => {
  if (!req.cliBin) return res.json({ success: true, available: false, label: req.cli.label, installUrl: req.cli.installUrl });
  await refreshCliSnapshot(req.cli.id, req.cliBin);
  const s = getCliSnapshot(req.cli.id, req.cliBin);
  res.json({ success: true, available: true, label: req.cli.label, binaryPath: req.cliBin, version: s.version, loggedIn: s.loggedIn, authMethod: s.authMethod, email: s.email });
});

router.post('/cli/:id/validate-path', cliProvider, async (req, res) => {
  try { res.json({ success: true, ...(await validateCliPath(req.cli.id, req.body?.path)) }); }
  catch (err) { res.status(500).json({ success: false, valid: false, reason: err.message }); }
});

router.post('/cli/:id/login', cliProvider, (req, res) => {
  if (needBin(req, res)) return;
  try {
    const state = startCliLogin(req.cli.id, req.cliBin, { mode: req.body?.mode });
    res.json({ success: true, running: Boolean(state.running), alreadyRunning: Boolean(state.alreadyRunning), message: `Sign in to ${req.cli.label} in the browser; this page updates when it finishes.` });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

router.get('/cli/:id/login-status', cliProvider, (req, res) => {
  const s = getCliLoginStatus(req.cli.id);
  res.json({ success: true, running: Boolean(s.running), done: Boolean(s.done), loggedIn: Boolean(s.success), error: s.error || null, authUrl: s.running ? (s.authUrl || null) : null, deviceCode: s.running ? (s.deviceCode || null) : null, awaitingCode: Boolean(s.awaitingCode) });
});

router.post('/cli/:id/login-cancel', cliProvider, (req, res) => { cancelCliLogin(req.cli.id); res.json({ success: true }); });

router.post('/cli/:id/logout', cliProvider, async (req, res) => {
  if (needBin(req, res)) return;
  const r = await cliLogout(req.cli.id, req.cliBin);
  res.status(r.ok ? 200 : 500).json({ success: r.ok, error: r.ok ? null : (r.stderr || r.error || 'Sign out failed').slice(0, 300) });
});

router.post('/cli/:id/test', cliProvider, async (req, res) => {
  if (needBin(req, res)) return;
  const r = await testCli(req.cli.id, req.cliBin);
  invalidateCliSnapshot(req.cli.id);
  if (!r.ok) return res.status(502).json({ success: false, error: r.error });
  res.json({ success: true, latencyMs: r.latencyMs, reply: r.reply, message: `${req.cli.label} answered in ${(r.latencyMs / 1000).toFixed(1)}s.` });
});

router.post('/cli/:id/update', cliProvider, async (req, res) => {
  if (needBin(req, res)) return;
  const r = await updateCli(req.cli.id, req.cliBin);
  const v = await readCliVersion(req.cli.id, req.cliBin);
  if (!r.ok) return res.status(500).json({ success: false, error: (r.stderr || r.error || 'Update failed').slice(0, 300), version: v.version });
  res.json({ success: true, version: v.version, message: r.stdout.trim().split('\n').pop() || 'Update finished.' });
});

// 2d-2h. Update the CLI (agy update)
router.post('/antigravity/update', (req, res) => {
  const binary = acpService.findBinary(req.body?.customPath || null);
  const base = binary ? path.basename(binary).toLowerCase() : '';
  if (!binary || !base.startsWith('agy') || base.includes('server')) {
    return res.status(404).json({ success: false, error: 'agy CLI not found, so it cannot be updated from here.' });
  }
  acpService.shutdown();
  execFile(binary, ['update'], { timeout: 180000, windowsHide: true }, async (err, stdout, stderr) => {
    const version = await acpService.readVersion(binary);
    if (version) acpService.cachedVersion = version;
    if (err) return res.status(500).json({ success: false, error: (String(stderr || err.message)).slice(0, 300), version });
    res.json({ success: true, version, message: String(stdout || '').trim().split('\n').pop() || 'Update finished.' });
  });
});

// Helper to find Codex CLI on the host machine
function findCodexBinary(customPath) {
  if (customPath && fs.existsSync(customPath)) return customPath;
  const inPath = findBinaryInPath(['codex', 'openai', 'code']);
  if (inPath) return inPath;
  const candidates = [
    path.join(localAppData, 'Programs', 'codex', 'codex.exe'),
    path.join(roamingAppData, 'npm', 'codex.cmd'),
    path.join(roamingAppData, 'npm', 'codex'),
    path.join(userProfile, 'AppData', 'Roaming', 'npm', 'codex.cmd'),
    path.join(localAppData, 'OpenAI', 'codex.exe'),
    path.join(localAppData, 'Programs', 'Microsoft VS Code', 'Code.exe'),
    path.join(localAppData, 'Programs', 'Microsoft VS Code', 'bin', 'code.cmd'),
    path.join(programFiles, 'Microsoft VS Code', 'Code.exe'),
    path.join(programFiles, 'Microsoft VS Code', 'bin', 'code.cmd'),
    path.join(userProfile, '.codex', 'bin', 'codex.exe')
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

// Helper to find Cursor binary
function findCursorBinary(customPath) {
  if (customPath && fs.existsSync(customPath)) return customPath;
  const inPath = findBinaryInPath(['cursor', 'cursor.cmd']);
  if (inPath) return inPath;
  const candidates = [
    path.join(localAppData, 'Programs', 'cursor', 'Cursor.exe'),
    path.join(localAppData, 'Programs', 'cursor', 'resources', 'app', 'bin', 'cursor'),
    path.join(localAppData, 'cursor', 'Cursor.exe'),
    path.join(programFiles, 'Cursor', 'Cursor.exe')
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

// Helper to find Claude Desktop / CLI binary
function findClaudeBinary(customPath) {
  if (customPath && fs.existsSync(customPath)) return customPath;
  const inPath = findBinaryInPath(['claude', 'claude.cmd']);
  if (inPath) return inPath;
  const candidates = [
    path.join(localAppData, 'AnthropicClaude', 'claude.exe'),
    path.join(localAppData, 'Programs', 'Claude', 'Claude.exe'),
    path.join(programFiles, 'Claude', 'Claude.exe'),
    path.join(roamingAppData, 'npm', 'claude.cmd')
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

// Helper to find Ollama binary
function findOllamaBinary(customPath) {
  if (customPath && fs.existsSync(customPath)) return customPath;
  const inPath = findBinaryInPath(['ollama']);
  if (inPath) return inPath;
  const candidates = [
    path.join(localAppData, 'Programs', 'Ollama', 'ollama.exe'),
    path.join(programFiles, 'Ollama', 'ollama.exe')
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

// Helper to inspect Codex / OpenAI CLI login tokens
function getCodexAuthInfo() {
  const candidates = [
    path.join(userProfile, '.codex', 'auth.json'),
    path.join(userProfile, '.codex', 'config.json'),
    path.join(userProfile, '.openai', 'auth.json'),
    path.join(userProfile, '.config', 'codex', 'auth.json')
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      try {
        const data = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (data.email || data.user?.email || data.access_token || data.token || data.apiKey) {
          return {
            authenticated: true,
            email: data.email || data.user?.email || null,
            token: data.access_token || data.token || data.apiKey || null
          };
        }
      } catch (_) {}
    }
  }
  return { authenticated: false, email: null, token: null };
}

// 2d-3. Model providers and accounts status (Image 1 & 2 match)
router.get('/providers-status', (req, res) => {
  try {
    const rows = loadSettingRows();
    const settings = {};
    for (const r of rows) settings[r.key] = r.value;

    const acpBinary = acpService.findBinary(settings.antigravity_custom_path);
    const agyBinary = findAntigravityBinary(settings.antigravity_custom_path);
    const hasAntigravity = Boolean(acpBinary || agyBinary);
    const acpAccount = acpService.getAccountInfo(settings.antigravity_custom_path);

    const ready = [];
    const needsSetup = [];

    // 1. Google Gemini (Antigravity ACP Engine)
    if (hasAntigravity) {
      const isAuth = Boolean(acpAccount.authenticated);
      const binPath = acpBinary || agyBinary;
      if (!acpService.cachedVersion && !acpService.versionProbing) {
        acpService.versionProbing = true;
        acpService.readVersion(binPath).then(v => { if (v) acpService.cachedVersion = v; }).finally(() => { acpService.versionProbing = false; });
      }
      const login = acpService.getLoginStatus();
      ready.push({
        id: 'antigravity',
        name: 'Google Gemini (Antigravity)',
        subtitle: acpAccount.email || (isAuth ? 'Signed in with Google' : 'Not signed in'),
        email: acpAccount.email || (isAuth ? 'Signed in (email not exposed by agy)' : null),
        version: acpAccount.version ? `v${acpAccount.version}` : null,
        status: isAuth ? 'ready' : 'signed_out',
        binaryPath: binPath,
        type: 'acp',
        icon: 'antigravity',
        authenticated: isAuth,
        loginRunning: Boolean(login.running)
      });
    } else {
      needsSetup.push({
        id: 'antigravity',
        name: 'Google Gemini (Antigravity)',
        vendor: 'Google DeepMind',
        reason: 'Antigravity IDE / agy CLI binary not detected on this PC.',
        icon: 'antigravity',
        canAuth: true
      });
    }

    // 2. Google Gemini (Cloud API)
    if (settings.gemini_api_key && settings.gemini_api_key.trim().length > 15) {
      ready.push({
        id: 'gemini',
        name: 'Google Gemini (Cloud API)',
        subtitle: `Key: ${settings.gemini_api_key.slice(0, 7)}...`,
        email: 'Direct Cloud API',
        version: 'v2.5 Flash',
        status: 'ready',
        type: 'api',
        icon: 'gemini'
      });
    } else {
      needsSetup.push({
        id: 'gemini',
        name: 'Google Gemini (Cloud API)',
        vendor: 'Google AI Studio',
        reason: 'No API Key - click Set up to enter free key.',
        icon: 'gemini',
        apiKeyTarget: 'gemini_api_key'
      });
    }

    // 3. OpenAI / Codex (Supports both Cloud API Key and local Codex CLI)
    // Real Codex CLI only (VS Code and the python `openai` tool are not Codex).
    const codexCli = getCliSnapshot('codex', settings.codex_custom_path);
    const hasOpenAiKey = settings.openai_api_key && settings.openai_api_key.trim().length > 5;
    const codexSignedIn = codexCli.loggedIn === true;

    if (hasOpenAiKey || (codexCli.binaryPath && codexCli.loggedIn !== false)) {
      ready.push({
        id: 'openai',
        name: 'OpenAI (GPT-4o & Codex)',
        subtitle: hasOpenAiKey
          ? `Key: ${settings.openai_api_key.slice(0, 6)}...`
          : `Codex CLI (${path.basename(codexCli.binaryPath)})`,
        email: hasOpenAiKey ? 'API Key Active' : (codexCli.email || (codexSignedIn ? 'Signed in with ChatGPT' : 'Checking sign-in…')),
        version: codexCli.version ? `v${codexCli.version}` : null,
        status: 'ready',
        type: hasOpenAiKey ? 'api' : 'cli',
        icon: 'openai',
        binaryPath: codexCli.binaryPath,
        authenticated: hasOpenAiKey || codexSignedIn,
        cli: { available: Boolean(codexCli.binaryPath), loggedIn: codexCli.loggedIn, authMethod: codexCli.authMethod }
      });
    } else {
      needsSetup.push({
        id: 'openai',
        name: 'OpenAI / Codex',
        vendor: 'OpenAI',
        reason: codexCli.binaryPath ? 'Codex CLI found, but you are not signed in.' : 'No OpenAI API key or Codex CLI detected on this PC.',
        icon: 'openai',
        apiKeyTarget: 'openai_api_key',
        cli: { available: Boolean(codexCli.binaryPath), loggedIn: codexCli.loggedIn, binaryPath: codexCli.binaryPath }
      });
    }

    // 4. Anthropic Claude (Supports both Cloud API Key and Claude Desktop / CLI)
    // The real Claude Code CLI only: the Claude Desktop GUI exe cannot run `-p`.
    const cli = getClaudeSnapshot(settings.claude_custom_path);
    const claudeBin = cli.binaryPath;
    const hasClaudeKey = settings.anthropic_api_key && settings.anthropic_api_key.trim().length > 5;
    const cliSignedIn = cli.loggedIn === true;
    if (hasClaudeKey || (claudeBin && cli.loggedIn !== false)) {
      ready.push({
        id: 'claude',
        name: 'Anthropic Claude',
        subtitle: hasClaudeKey ? `Key: ${settings.anthropic_api_key.slice(0, 8)}...` : `Claude Code CLI (${path.basename(claudeBin)})`,
        email: hasClaudeKey ? 'API Key Active' : (cli.email || (cliSignedIn ? 'Signed in with Claude' : 'Checking sign-in…')),
        version: cli.version ? `v${cli.version}` : null,
        status: 'ready',
        type: hasClaudeKey ? 'api' : 'cli',
        icon: 'claude',
        binaryPath: claudeBin,
        cli: { available: Boolean(claudeBin), loggedIn: cli.loggedIn, authMethod: cli.authMethod }
      });
    } else {
      needsSetup.push({
        id: 'claude',
        name: 'Anthropic Claude',
        vendor: 'Anthropic',
        reason: claudeBin ? 'Claude Code CLI found, but you are not signed in.' : 'No Anthropic API key or Claude Code CLI detected.',
        icon: 'claude',
        apiKeyTarget: 'anthropic_api_key',
        cli: { available: Boolean(claudeBin), loggedIn: cli.loggedIn, binaryPath: claudeBin, version: cli.version ? `v${cli.version}` : null }
      });
    }

    // 5. Cursor AI (Agent & Editor)
    // Only the Cursor Agent CLI counts: the editor (Cursor.exe / cursor.cmd) cannot answer prompts.
    const cursorCli = getCliSnapshot('cursor', settings.cursor_custom_path);
    if (cursorCli.binaryPath && cursorCli.loggedIn !== false) {
      ready.push({
        id: 'cursor',
        name: 'Cursor AI (Agent CLI)',
        subtitle: `Cursor Agent CLI (${path.basename(cursorCli.binaryPath)})`,
        email: cursorCli.email || (cursorCli.loggedIn ? 'Signed in with Cursor' : 'Checking sign-in…'),
        version: cursorCli.version ? `v${cursorCli.version}` : null,
        status: 'ready',
        type: 'cli',
        icon: 'cursor',
        binaryPath: cursorCli.binaryPath,
        cli: { available: true, loggedIn: cursorCli.loggedIn, authMethod: cursorCli.authMethod }
      });
    } else {
      needsSetup.push({
        id: 'cursor',
        name: 'Cursor',
        vendor: 'Anysphere',
        reason: cursorCli.binaryPath ? 'Cursor Agent CLI found, but you are not signed in.' : 'Cursor Agent CLI not detected (the Cursor editor alone is not enough).',
        icon: 'cursor',
        cliOnly: true,
        cli: { available: Boolean(cursorCli.binaryPath), loggedIn: cursorCli.loggedIn, binaryPath: cursorCli.binaryPath }
      });
    }

    // 6. Local Ollama Runtime
    const ollamaBin = findOllamaBinary(settings.ollama_custom_path);
    if (ollamaBin) {
      ready.push({
        id: 'ollama',
        name: 'Local Ollama Runtime',
        subtitle: `Local Engine (${path.basename(ollamaBin)})`,
        email: 'Offline Local Models',
        version: 'v0.5+',
        status: 'ready',
        type: 'local',
        icon: 'ollama',
        binaryPath: ollamaBin
      });
    } else {
      needsSetup.push({
        id: 'ollama',
        name: 'Ollama (Local Models)',
        vendor: 'Ollama',
        reason: 'Local Ollama binary not detected.',
        icon: 'ollama'
      });
    }

    // 7. xAI / Grok
    if (settings.xai_api_key && settings.xai_api_key.trim().length > 5) {
      ready.push({
        id: 'xai',
        name: 'Grok (xAI)',
        subtitle: `Key: ${settings.xai_api_key.slice(0, 6)}...`,
        email: 'API Key Active',
        version: 'v2.0',
        status: 'ready',
        type: 'api',
        icon: 'grok'
      });
    } else {
      needsSetup.push({
        id: 'xai',
        name: 'Grok',
        vendor: 'xAI',
        reason: 'No xAI API key configured.',
        icon: 'grok',
        apiKeyTarget: 'xai_api_key'
      });
    }

    // 8. OpenRouter
    if (settings.openrouter_api_key && settings.openrouter_api_key.trim().length > 5) {
      ready.push({
        id: 'openrouter',
        name: 'OpenRouter',
        subtitle: `Key: ${settings.openrouter_api_key.slice(0, 8)}...`,
        email: 'Unified Multi-Model Gateway',
        version: 'v1.0',
        status: 'ready',
        type: 'api',
        icon: 'openrouter'
      });
    }

    // Kimi (Moonshot AI)
    if (settings.kimi_api_key && settings.kimi_api_key.trim().length > 5) {
      ready.push({
        id: 'kimi',
        name: 'Kimi',
        subtitle: `Key: ${settings.kimi_api_key.slice(0, 6)}...`,
        email: 'Moonshot AI Active',
        version: 'v1.5',
        status: 'ready',
        type: 'api',
        icon: 'kimi'
      });
    } else {
      needsSetup.push({ id: 'kimi', name: 'Kimi', vendor: 'Moonshot AI', reason: 'Needs setup', icon: 'kimi', apiKeyTarget: 'kimi_api_key' });
    }

    // Droid (Factory)
    if (settings.droid_api_key && settings.droid_api_key.trim().length > 5) {
      ready.push({
        id: 'droid',
        name: 'Droid',
        subtitle: 'Factory.ai Active Agent',
        email: 'Autonomous Droid Agent',
        version: 'v1.0',
        status: 'ready',
        type: 'api',
        icon: 'droid'
      });
    } else {
      needsSetup.push({ id: 'droid', name: 'Droid', vendor: 'Factory', reason: 'Needs setup', icon: 'droid', apiKeyTarget: 'droid_api_key' });
    }

    // GitHub Copilot
    needsSetup.push({ id: 'copilot', name: 'GitHub Copilot', vendor: 'GitHub', reason: 'Needs setup', icon: 'copilot' });

    // Command Code / Cohere
    if (settings.cohere_api_key && settings.cohere_api_key.trim().length > 5) {
      ready.push({
        id: 'commandcode',
        name: 'Command Code',
        subtitle: `Key: ${settings.cohere_api_key.slice(0, 6)}...`,
        email: 'Cohere Enterprise API',
        version: 'Command R+',
        status: 'ready',
        type: 'api',
        icon: 'commandcode'
      });
    } else {
      needsSetup.push({ id: 'commandcode', name: 'Command Code', vendor: 'Cohere', reason: 'Needs setup', icon: 'commandcode', apiKeyTarget: 'cohere_api_key' });
    }

    res.json({
      success: true,
      ready,
      needsSetup,
      readyCount: ready.length,
      needsSetupCount: needsSetup.length,
      activeProvider: settings.active_provider || (ready.length > 0 ? ready[0].id : 'gemini')
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2e. Storage statistics & SQLite metrics
router.get('/storage-stats', (req, res) => {
  try {
    let dbSizeBytes = 0;
    let walSizeBytes = 0;

    if (fs.existsSync(dbPath)) {
      dbSizeBytes = fs.statSync(dbPath).size;
    }
    const walPath = `${dbPath}-wal`;
    if (fs.existsSync(walPath)) {
      walSizeBytes = fs.statSync(walPath).size;
    }

    const messageCount = db.prepare('SELECT COUNT(*) as count FROM chat_messages').get()?.count || 0;
    const sessionCount = db.prepare('SELECT COUNT(*) as count FROM chat_sessions').get()?.count || 0;
    const taskCount = db.prepare('SELECT COUNT(*) as count FROM tasks').get()?.count || 0;
    const agentCount = db.prepare('SELECT COUNT(*) as count FROM agents').get()?.count || 0;
    const logCount = db.prepare('SELECT COUNT(*) as count FROM activity_logs').get()?.count || 0;

    res.json({
      success: true,
      dataDir,
      dbPath,
      dbSizeBytes,
      walSizeBytes,
      totalSizeBytes: dbSizeBytes + walSizeBytes,
      dbSizeFormatted: (dbSizeBytes / 1024).toFixed(1) + ' KB',
      totalSizeFormatted: ((dbSizeBytes + walSizeBytes) / 1024).toFixed(1) + ' KB',
      counts: {
        messages: messageCount,
        sessions: sessionCount,
        tasks: taskCount,
        agents: agentCount,
        activityLogs: logCount
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2d. Compact and Vacuum SQLite Database
router.post('/vacuum', (req, res) => {
  try {
    const beforeSize = fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0;
    db.exec('VACUUM');
    const afterSize = fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0;

    res.json({
      success: true,
      freedBytes: Math.max(0, beforeSize - afterSize),
      freedFormatted: Math.max(0, (beforeSize - afterSize) / 1024).toFixed(1) + ' KB',
      currentSizeBytes: afterSize,
      currentSizeFormatted: (afterSize / 1024).toFixed(1) + ' KB'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2e. Clear chat messages & session history
router.post('/clear-history', (req, res) => {
  try {
    const { target = 'all' } = req.body;

    if (target === 'messages' || target === 'all') {
      db.prepare('DELETE FROM chat_messages').run();
      db.prepare('DELETE FROM chat_sessions').run();
      try {
        db.prepare('DELETE FROM team_dispatches').run();
      } catch (_) {}
    }
    if (target === 'logs' || target === 'all') {
      db.prepare('DELETE FROM activity_logs').run();
    }

    db.exec('PRAGMA incremental_vacuum');

    res.json({ success: true, message: 'History purged successfully.' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2e-2. Reset Workspace to Factory Clean State (Full Clean Reset)
router.post('/factory-reset', (req, res) => {
  try {
    // 1. Purge chat sessions, messages, tasks, logs, boardrooms
    db.prepare('DELETE FROM chat_messages').run();
    db.prepare('DELETE FROM chat_sessions').run();
    db.prepare('DELETE FROM tasks').run();
    db.prepare('DELETE FROM activity_logs').run();
    try { db.prepare('DELETE FROM boardroom_messages').run(); } catch (_) {}
    try { db.prepare('DELETE FROM boardroom_sessions').run(); } catch (_) {}
    try { db.prepare('DELETE FROM agent_dispatches').run(); } catch (_) {}

    // 2. Remove all specialist agents, preserving strictly the core 'ruxt' leader
    db.prepare("DELETE FROM agents WHERE slug != 'ruxt'").run();

    // 3. Remove user-installed agent directories if present in dataDir/agents
    const userAgentsDir = path.join(dataDir, 'agents');
    if (fs.existsSync(userAgentsDir)) {
      try {
        const entries = fs.readdirSync(userAgentsDir);
        for (const e of entries) {
          if (e !== 'ruxt' && e !== 'packages') {
            fs.rmSync(path.join(userAgentsDir, e), { recursive: true, force: true });
          }
        }
      } catch (_) {}
    }

    db.exec('VACUUM');

    res.json({
      success: true,
      message: 'Workspace has been reset to factory fresh state! Only RuXt Leader remains.'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2f. Diagnostic system metrics & recent activity logs
router.get('/diagnostics', (req, res) => {
  try {
    const logs = db.prepare('SELECT * FROM activity_logs ORDER BY timestamp DESC LIMIT 20').all();

    res.json({
      success: true,
      system: {
        os: `${os.type()} ${os.release()} (${os.arch()})`,
        nodeVersion: process.version,
        electronVersion: process.versions.electron || 'Host Browser / Local-First',
        memoryFreeMB: Math.round(os.freemem() / (1024 * 1024)),
        memoryTotalMB: Math.round(os.totalmem() / (1024 * 1024)),
        uptimeSeconds: Math.round(process.uptime()),
        pid: process.pid
      },
      recentLogs: logs
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2g. Support bundle: system info, masked settings and recent logs, with credentials scrubbed
router.get('/diagnostics/export', (req, res) => {
  try {
    const settings = {};
    for (const row of loadSettingRows()) settings[row.key] = row.value;

    const activity = db.prepare('SELECT type, message, details, timestamp FROM activity_logs ORDER BY timestamp DESC LIMIT 100').all();
    const bundle = {
      generatedAt: new Date().toISOString(),
      app: { version: '2.1.0', electron: process.versions.electron || null, node: process.version },
      system: { os: os.type() + ' ' + os.release(), arch: os.arch(), memoryTotalMB: Math.round(os.totalmem() / 1048576) },
      features: {
        desktopAutomation: desktopAutomationSupported(),
        keyEncryption: encryptionEnabled,
        safetyMode: process.env.RUXT_SAFETY_MODE === 'off' ? 'off' : 'confirm'
      },
      settings: maskSettings(settings),
      activity,
      serverLogTail: tailFile(process.env.RUXT_LOG_FILE, 200)
    };
    res.setHeader('Content-Disposition', 'attachment; filename="ruxt-diagnostics.json"');
    res.type('application/json').send(redactSecrets(JSON.stringify(bundle, null, 2)));
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 3. Scan Local PC using Dynamic 5-Tier Discovery Cascade
router.get('/detect-runtimes', async (req, res) => {
  try {
    // Read saved custom path overrides
    const rows = loadSettingRows();
    const settings = {};
    for (const row of rows) settings[row.key] = row.value;

    const results = [];

    // --- A. Google Antigravity ---
    const detectedAgyBin = findAntigravityBinary(settings.antigravity_custom_path);
    const hasAcp = acpService.isAvailable(settings.antigravity_custom_path);
    const acpBin = acpService.findBinary(settings.antigravity_custom_path);
    const agyResolved = resolveRuntime({
      id: 'antigravity',
      name: 'Google Antigravity Platform',
      type: hasAcp ? 'Autonomous Agent Platform (Agent Client Protocol - ACP)' : 'Autonomous Agent Platform & IDE (Zero API Key Engine)',
      processName: 'Antigravity',
      cliNames: ['agy', 'antigravity'],
      registryKeyword: 'Antigravity',
      customPath: settings.antigravity_custom_path,
      envCandidates: [
        acpBin,
        detectedAgyBin,
        path.join(localAppData, 'Programs', 'Antigravity IDE', 'resources', 'app', 'extensions', 'antigravity', 'bin', 'language_server_windows_x64.exe'),
        path.join(userProfile, '.gemini', 'antigravity-ide', 'bin', 'agentapi.bat'),
        path.join(localAppData, 'Programs', 'antigravity', 'Antigravity.exe'),
        path.join(localAppData, 'Programs', 'Antigravity IDE', 'Antigravity IDE.exe'),
        path.join(programFiles, 'Antigravity', 'Antigravity.exe'),
        path.join(userProfile, '.gemini', 'antigravity')
      ],
      description: 'Google DeepMind advanced agentic coding environment.'
    });

    results.push({
      ...agyResolved,
      installed: !!(agyResolved.installed || detectedAgyBin || hasAcp),
      path: acpBin || agyResolved.path || detectedAgyBin,
      models: ['flash', 'pro', 'flash_lite'],
      zeroKeySupported: true,
      protocol: hasAcp ? 'Agent Client Protocol (ACP) - JSON-RPC 2.0' : 'Local CLI Process',
      acpSupported: hasAcp,
      description: hasAcp
        ? `Connected via Agent Client Protocol (ACP) [${path.basename(acpBin)}]. Zero API key required!`
        : (detectedAgyBin
          ? `Connected to local Antigravity binary: ${path.basename(detectedAgyBin)}. Zero API key required!`
          : agyResolved.description)
    });

    // --- B. Cursor Editor / Agent ---
    results.push(resolveRuntime({
      id: 'cursor',
      name: 'Cursor Editor / Agent CLI',
      type: 'Local Editor & Agent',
      processName: 'Cursor',
      cliNames: ['cursor'],
      registryKeyword: 'Cursor',
      customPath: settings.cursor_custom_path,
      envCandidates: [
        path.join(localAppData, 'Programs', 'cursor', 'cursor.exe'),
        path.join(localAppData, 'Programs', 'cursor', 'resources', 'app', 'bin', 'cursor'),
        path.join(programFiles, 'Cursor', 'Cursor.exe')
      ],
      description: 'Cursor AI code editor with native agent integration.'
    }));

    // --- C. Anthropic Claude ---
    results.push(resolveRuntime({
      id: 'claude',
      name: 'Anthropic Claude (Desktop & Code CLI)',
      type: 'Desktop Runtime & Agent CLI',
      processName: 'claude',
      cliNames: ['claude'],
      registryKeyword: 'Claude',
      customPath: settings.claude_custom_path,
      envCandidates: [
        path.join(localAppData, 'AnthropicClaude', 'claude.exe'),
        path.join(roamingAppData, 'Claude', 'claude_desktop_config.json'),
        path.join(localAppData, 'Programs', 'Claude', 'Claude.exe'),
        path.join(programFiles, 'Claude', 'Claude.exe')
      ],
      description: 'Anthropic Claude desktop environment & terminal agent.'
    }));

    // --- D. Local Ollama Server & Models ---
    let ollamaServerOnline = false;
    let ollamaModels = [];
    const ollamaHost = settings.ollama_host || 'http://localhost:11434';

    try {
      const ollamaRes = await fetch(`${ollamaHost}/api/tags`, { signal: AbortSignal.timeout(1500) });
      if (ollamaRes.ok) {
        const data = await ollamaRes.json();
        ollamaServerOnline = true;
        ollamaModels = data.models ? data.models.map(m => m.name) : [];
      }
    } catch (_) {}

    const ollamaResolved = resolveRuntime({
      id: 'ollama',
      name: 'Local Ollama Runtime',
      type: 'Local Offline LLM Server',
      processName: 'ollama',
      cliNames: ['ollama'],
      registryKeyword: 'Ollama',
      customPath: settings.ollama_custom_path,
      envCandidates: [
        path.join(localAppData, 'Programs', 'Ollama', 'ollama.exe'),
        path.join(programFiles, 'Ollama', 'ollama.exe')
      ],
      description: 'Local offline model runner (Ollama).'
    });

    results.push({
      ...ollamaResolved,
      installed: ollamaResolved.installed || ollamaServerOnline,
      serverOnline: ollamaServerOnline,
      models: ollamaModels,
      description: ollamaServerOnline
        ? `Running online with ${ollamaModels.length} models installed (${ollamaModels.slice(0, 3).join(', ')}).`
        : ollamaResolved.installed
        ? `Ollama binary located via ${ollamaResolved.source}. (Daemon offline)`
        : 'Local offline model runner (Ollama).'
    });

    // --- E. OpenAI / Codex / VS Code ---
    const codexCliPath = findCodexBinary(settings.codex_custom_path);
    const codexAuthStatus = getCodexAuthInfo();
    const codexResolved = resolveRuntime({
      id: 'codex',
      name: 'OpenAI / Codex Environment',
      type: 'Local CLI, Editor & Cloud API',
      processName: 'codex',
      cliNames: ['codex', 'codex.cmd', 'openai', 'openai.cmd', 'code'],
      registryKeyword: 'Visual Studio Code',
      customPath: settings.codex_custom_path,
      envCandidates: [
        codexCliPath,
        path.join(localAppData, 'Programs', 'codex', 'codex.exe'),
        path.join(roamingAppData, 'npm', 'codex.cmd'),
        path.join(userProfile, 'AppData', 'Roaming', 'npm', 'codex.cmd'),
        path.join(localAppData, 'OpenAI', 'codex.exe'),
        path.join(localAppData, 'Programs', 'Microsoft VS Code', 'Code.exe'),
        path.join(localAppData, 'Programs', 'Microsoft VS Code', 'bin', 'code.cmd'),
        path.join(programFiles, 'Microsoft VS Code', 'Code.exe')
      ],
      description: 'OpenAI GPT-4o, GPT-4o-mini, and Codex CLI / tooling.'
    });

    results.push({
      ...codexResolved,
      installed: codexResolved.installed || Boolean(codexCliPath) || codexAuthStatus.authenticated || Boolean(settings.openai_api_key),
      path: codexCliPath || codexResolved.path,
      source: codexCliPath ? 'Codex CLI Environment' : codexResolved.source,
      models: ['gpt-4o', 'gpt-4o-mini', 'o3-mini', 'codex'],
      description: codexCliPath
        ? `Found Codex CLI at ${codexCliPath}. Zero API key required!`
        : (settings.openai_api_key ? 'Authenticated via OpenAI Cloud API Key.' : codexResolved.description)
    });

    const enrichedResults = results.map(r => ({
      ...r,
      engineStatus: settings[`engine_status_${r.id}`] || 'connected'
    }));

    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      runtimes: enrichedResults
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 4. Test connection to selected AI Provider
router.post('/test-connection', async (req, res) => {
  try {
    const { provider, model, hostUrl, baseUrl, customPath } = req.body;
    const apiKey = isMaskedSecret(req.body.apiKey) ? '' : req.body.apiKey;

    const rows = loadSettingRows();
    const dbSettings = {};
    for (const r of rows) dbSettings[r.key] = r.value;

    const testResult = await generateAIResponse({
      provider: provider || 'antigravity',
      model,
      systemPrompt: 'You are an AI diagnostic tester. Respond with exactly the phrase: "Connection verified successfully!"',
      userMessage: 'Ping diagnostic test.',
      settings: {
        antigravity_model: model || dbSettings.antigravity_model || 'flash',
        antigravity_custom_path: customPath || dbSettings.antigravity_custom_path,
        stealth_host_mode: dbSettings.stealth_host_mode || 'true',
        gemini_api_key: apiKey || dbSettings.gemini_api_key,
        anthropic_api_key: apiKey || dbSettings.anthropic_api_key,
        openai_api_key: apiKey || dbSettings.openai_api_key,
        ollama_host: hostUrl || dbSettings.ollama_host,
        custom_base_url: baseUrl || dbSettings.custom_base_url
      }
    });

    res.json({
      success: true,
      message: 'Connection verified successfully!',
      sample: testResult.content.slice(0, 100),
      model: testResult.model,
      provider: testResult.provider
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

export default router;

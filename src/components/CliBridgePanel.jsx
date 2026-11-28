import React, { useState, useEffect, useRef, useCallback } from 'react';

const post = async (url, body = {}) => {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return res.json().catch(() => ({ success: false, error: `HTTP ${res.status}` }));
};

// Per-provider wording and endpoints. Claude has its own routes; Codex and Cursor share /cli/:id.
const CONFIG = {
  claude: {
    apiBase: '/api/settings/claude',
    title: 'Claude Code CLI',
    settingKey: 'claude_custom_path',
    example: 'C:\\Users\\<User>\\.local\\bin\\claude.exe',
    exe: 'claude.exe',
    installUrl: 'https://claude.com/claude-code',
    installNote: 'The Claude Desktop app itself does not work as a CLI.',
    signIn: 'Sign in with Claude',
    switchLabel: '+ Switch Claude account',
    modes: [{ id: 'claudeai', label: 'Sign in with Claude' }],
    codeBox: true,
    canUpdate: true,
    fallbackNote: 'Used as the Claude fallback when no Anthropic API key is set.',
  },
  codex: {
    apiBase: '/api/settings/cli/codex',
    title: 'Codex CLI',
    settingKey: 'codex_custom_path',
    example: 'C:\\Users\\<User>\\AppData\\Roaming\\npm\\codex.cmd',
    exe: 'codex',
    installUrl: 'https://developers.openai.com/codex/cli',
    installNote: 'Install with: npm i -g @openai/codex',
    signIn: 'Sign in with ChatGPT',
    switchLabel: '+ Switch account',
    modes: [{ id: 'browser', label: 'Sign in with ChatGPT' }, { id: 'device', label: 'Use a device code' }],
    codeBox: false,
    canUpdate: false,
    fallbackNote: 'Used as the OpenAI fallback when no OpenAI API key is set.',
  },
  cursor: {
    apiBase: '/api/settings/cli/cursor',
    title: 'Cursor Agent CLI',
    settingKey: 'cursor_custom_path',
    example: 'C:\\Users\\<User>\\AppData\\Local\\cursor-agent\\agent.exe',
    exe: 'cursor-agent',
    installUrl: 'https://cursor.com/docs/cli/installation',
    installNote: 'Windows install (PowerShell): irm \'https://cursor.com/install?win32=true\' | iex. The Cursor editor alone is not the agent CLI.',
    signIn: 'Sign in with Cursor',
    switchLabel: '+ Switch account',
    modes: [{ id: 'browser', label: 'Sign in with Cursor' }],
    codeBox: false,
    canUpdate: true,
    fallbackNote: 'Used when Cursor is the Active Brain.',
  },
};

/**
 * CLI bridge panel: status, sign in, path, test, update. Works for Claude, Codex and Cursor.
 */
export default function CliBridgePanel({ provider = 'claude', localSettings = {}, handleChange, onSaveSetting, showNotification, onChanged }) {
  const cfg = CONFIG[provider];
  const [status, setStatus] = useState(null);
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [busy, setBusy] = useState(null);
  const [feedback, setFeedback] = useState(null);
  const [loginWaiting, setLoginWaiting] = useState(false);
  const [loginInfo, setLoginInfo] = useState({ authUrl: null, deviceCode: null, awaitingCode: false, codeSent: false });
  const [codeInput, setCodeInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const pollRef = useRef(null);
  const openedRef = useRef(false);

  const customPath = localSettings?.[cfg.settingKey];
  const notify = (msg, type = 'info') => showNotification?.(msg, type);

  const loadStatus = useCallback(async () => {
    setLoadingStatus(true);
    try {
      const qs = customPath ? `?customPath=${encodeURIComponent(customPath)}` : '';
      const data = await (await fetch(`${cfg.apiBase}/status${qs}`)).json();
      if (data.success) setStatus(data);
    } catch (_) { /* keep previous */ }
    finally { setLoadingStatus(false); }
  }, [cfg.apiBase, customPath]);

  useEffect(() => { loadStatus(); }, [loadStatus]);
  useEffect(() => () => { if (pollRef.current) clearInterval(pollRef.current); }, []);

  const stopPoll = () => {
    if (pollRef.current) clearInterval(pollRef.current);
    pollRef.current = null;
    setLoginWaiting(false);
    setLoginInfo({ authUrl: null, deviceCode: null, awaitingCode: false, codeSent: false });
    setCodeInput('');
    openedRef.current = false;
  };

  const startLogin = async (mode) => {
    if (loginWaiting) return;
    setFeedback(null);
    const data = await post(`${cfg.apiBase}/login`, { mode, customPath });
    if (!data.success) { setFeedback({ type: 'error', text: data.error || 'Could not start sign-in.' }); return; }
    notify(data.message, 'info');
    setLoginWaiting(true);
    const startedAt = Date.now();
    pollRef.current = setInterval(async () => {
      try {
        const st = await (await fetch(`${cfg.apiBase}/login-status`)).json();
        if (st.running) {
          setLoginInfo({ authUrl: st.authUrl, deviceCode: st.deviceCode, awaitingCode: st.awaitingCode, codeSent: st.codeSent });
          // Device-code flow: the user opens the page and types the code, so only auto-open the plain link.
          if (st.authUrl && !openedRef.current && !st.deviceCode && provider !== 'codex') {
            openedRef.current = true;
            window.open(st.authUrl, '_blank', 'noopener');
          }
        }
        if (st.done || !st.running) {
          stopPoll();
          if (st.loggedIn) notify(`${cfg.title} connected.`, 'success');
          else setFeedback({ type: 'error', text: st.error || 'Sign-in was not completed.' });
          await loadStatus();
          onChanged?.();
        } else if (Date.now() - startedAt > 5 * 60 * 1000) {
          await post(`${cfg.apiBase}/login-cancel`);
          stopPoll();
          setFeedback({ type: 'error', text: 'Sign-in timed out after 5 minutes.' });
        }
      } catch (_) { /* keep polling */ }
    }, 2000);
  };

  const cancelLogin = async () => {
    await post(`${cfg.apiBase}/login-cancel`).catch(() => {});
    stopPoll();
    loadStatus();
  };

  const submitCode = async () => {
    if (!codeInput.trim()) return;
    setSubmitting(true);
    const data = await post(`${cfg.apiBase}/login-code`, { code: codeInput.trim() });
    setSubmitting(false);
    if (data.success) { setCodeInput(''); notify('Code sent. Finishing sign-in…', 'info'); }
    else setFeedback({ type: 'error', text: data.error || 'Could not send the code.' });
  };

  const run = async (kind, action, okFallback) => {
    setBusy(kind);
    setFeedback(null);
    try {
      const data = await post(`${cfg.apiBase}/${action}`, { customPath });
      setFeedback(data.success
        ? { type: 'success', text: data.message || okFallback }
        : { type: 'error', text: data.error || 'Failed.' });
      await loadStatus();
      onChanged?.();
    } catch (e) {
      setFeedback({ type: 'error', text: e.message });
    } finally { setBusy(null); }
  };

  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const signOut = async () => {
    setConfirmSignOut(false);
    setBusy('logout');
    const data = await post(`${cfg.apiBase}/logout`, { customPath });
    setBusy(null);
    if (data.success) notify(`Signed out of ${cfg.title}.`, 'success');
    else setFeedback({ type: 'error', text: data.error || 'Sign out failed.' });
    await loadStatus();
    onChanged?.();
  };

  const savePath = async () => {
    const value = (customPath || '').trim();
    setBusy('save');
    setFeedback(null);
    try {
      if (!value) {
        onSaveSetting?.(cfg.settingKey, '');
        setFeedback({ type: 'success', text: `Custom path cleared. RuXt will auto-detect ${cfg.title}.` });
      } else {
        const check = await post(`${cfg.apiBase}/validate-path`, { path: value });
        if (!check.valid) { setFeedback({ type: 'error', text: check.reason || 'Invalid path.' }); return; }
        handleChange?.(cfg.settingKey, check.binaryPath);
        onSaveSetting?.(cfg.settingKey, check.binaryPath);
        setFeedback({ type: 'success', text: `Saved. Found ${cfg.title}${check.version ? ` v${check.version}` : ''}.` });
      }
      setTimeout(() => { loadStatus(); onChanged?.(); }, 300);
    } finally { setBusy(null); }
  };

  const signedIn = status?.loggedIn === true;
  const cliFound = Boolean(status?.available);
  const unknownAuth = cliFound && status?.loggedIn == null;

  return (
    <div className="w-full mt-1 p-3.5 rounded-xl bg-slate-950/90 border border-slate-800/80 text-xs space-y-3 basis-full">
      <div className="flex items-center justify-between gap-2">
        <span className="font-bold text-white">{cfg.title}</span>
        <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border ${
          loadingStatus && !status ? 'text-slate-400 border-slate-700'
            : !cliFound ? 'text-rose-300 border-rose-500/30 bg-rose-500/10'
            : signedIn ? 'text-emerald-300 border-emerald-500/30 bg-emerald-500/10'
            : unknownAuth ? 'text-slate-300 border-slate-600'
            : 'text-amber-300 border-amber-500/30 bg-amber-500/10'}`}>
          {loadingStatus && !status ? 'Checking…' : !cliFound ? 'Not installed' : signedIn ? 'Signed in' : unknownAuth ? 'Sign-in unknown' : 'Sign in needed'}
        </span>
      </div>

      <div className="space-y-1 font-mono text-[11px]">
        <div className="flex justify-between gap-3"><span className="text-slate-500">Binary</span><span className="text-indigo-300 truncate">{status?.binaryPath || 'Not found'}</span></div>
        {status?.version && <div className="flex justify-between gap-3"><span className="text-slate-500">Version</span><span className="text-slate-300">v{status.version}</span></div>}
        {signedIn && <div className="flex justify-between gap-3"><span className="text-slate-500">Account</span><span className="text-slate-300">{status.email || `Signed in (${status.authMethod || 'account'})`}</span></div>}
      </div>

      {!cliFound && !loadingStatus && (
        <p className="text-slate-400 leading-relaxed">
          {cfg.title} was not found. Install it from <a className="text-indigo-300 hover:underline" href={cfg.installUrl} target="_blank" rel="noopener noreferrer">{cfg.installUrl.replace('https://', '')}</a>, or paste the path to <span className="font-mono">{cfg.exe}</span> below. {cfg.installNote}
        </p>
      )}

      {cliFound && (
        <div className="flex flex-wrap items-center gap-2">
          {loginWaiting ? (
            <>
              <span className="text-amber-300 animate-pulse">Waiting for sign-in…</span>
              <button onClick={cancelLogin} className="font-semibold text-slate-400 hover:text-white cursor-pointer">Cancel</button>
            </>
          ) : (
            cfg.modes.map((m, i) => (
              <button key={m.id} onClick={() => startLogin(m.id)}
                className={`px-3 py-1.5 rounded-lg font-semibold cursor-pointer ${i === 0 ? 'bg-emerald-600 hover:bg-emerald-500 text-white' : 'border border-slate-700 bg-slate-800 hover:bg-slate-700 text-white'}`}>
                {i === 0 && signedIn ? cfg.switchLabel : m.label}
              </button>
            ))
          )}
          {(signedIn || unknownAuth) && !loginWaiting && (confirmSignOut ? (
            <span className="inline-flex items-center gap-2 px-2 py-1 rounded-lg border border-rose-500/40 bg-rose-950/20">
              <span className="text-rose-300">Sign out of {cfg.title}?</span>
              <button onClick={signOut} className="px-2.5 py-1 rounded-md bg-rose-600 hover:bg-rose-500 text-white font-semibold cursor-pointer">Yes, sign out</button>
              <button onClick={() => setConfirmSignOut(false)} className="font-semibold text-slate-400 hover:text-white cursor-pointer">Cancel</button>
            </span>
          ) : (
            <button onClick={() => setConfirmSignOut(true)} disabled={busy === 'logout'} className="px-3 py-1.5 rounded-lg border border-slate-700 text-slate-300 hover:text-rose-300 font-semibold cursor-pointer disabled:opacity-50">
              {busy === 'logout' ? 'Signing out…' : 'Sign out'}
            </button>
          ))}
          <button onClick={() => run('test', 'test', `${cfg.title} works.`)} disabled={busy === 'test' || status?.loggedIn === false} title={status?.loggedIn === false ? 'Sign in first' : ''} className="px-3 py-1.5 rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 text-white font-semibold cursor-pointer disabled:opacity-50">
            {busy === 'test' ? 'Testing (can take ~20s)…' : 'Test CLI'}
          </button>
          {cfg.canUpdate && (
            <button onClick={() => run('update', 'update', 'Update finished.')} disabled={busy === 'update'} className="px-3 py-1.5 rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 text-white font-semibold cursor-pointer disabled:opacity-50">
              {busy === 'update' ? 'Updating…' : 'Update CLI'}
            </button>
          )}
        </div>
      )}

      {loginWaiting && (
        <div className="p-3 rounded-lg border border-amber-500/30 bg-amber-950/20 space-y-2">
          <ol className="list-decimal pl-4 text-slate-400 space-y-1">
            <li>
              {loginInfo.authUrl
                ? <a href={loginInfo.authUrl} target="_blank" rel="noopener noreferrer" className="text-indigo-300 hover:underline">Open the sign-in page</a>
                : 'Preparing the sign-in link…'}{' '}and approve access.
            </li>
            {loginInfo.deviceCode && (
              <li>Enter this one-time code: <span className="font-mono text-white text-sm tracking-wider select-all">{loginInfo.deviceCode}</span></li>
            )}
            {cfg.codeBox && <li>If a code is shown, copy it and paste it below. Otherwise this finishes by itself.</li>}
          </ol>
          {cfg.codeBox && (
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={codeInput}
                onChange={(e) => setCodeInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') submitCode(); }}
                disabled={submitting}
                placeholder={loginInfo.codeSent ? 'Code sent, waiting…' : 'Paste code (optional)'}
                className="flex-1 bg-slate-900 border border-slate-700 rounded-lg px-3 py-1.5 text-white placeholder-slate-500 font-mono disabled:opacity-60"
              />
              <button onClick={submitCode} disabled={submitting || !codeInput.trim()} className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-semibold cursor-pointer disabled:opacity-50">
                {submitting ? 'Sending…' : 'Submit code'}
              </button>
            </div>
          )}
        </div>
      )}

      <div className="pt-2 border-t border-slate-800 space-y-2">
        <label className="text-[11px] font-semibold text-slate-400">Custom {cfg.exe} path (optional)</label>
        <div className="flex items-center gap-2">
          <input
            type="text"
            value={customPath || ''}
            onChange={(e) => handleChange?.(cfg.settingKey, e.target.value)}
            placeholder={`e.g. ${cfg.example}`}
            className="flex-1 bg-slate-900 border border-slate-700 rounded-lg px-3 py-1.5 text-white placeholder-slate-500 font-mono"
          />
          <button onClick={savePath} disabled={busy === 'save'} className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-semibold cursor-pointer disabled:opacity-50">
            Validate &amp; save
          </button>
        </div>
        <p className="text-[11px] text-slate-500">Leave empty to auto-detect. {cfg.fallbackNote}</p>
      </div>

      {feedback && (
        <div className={`p-2 rounded-lg border ${feedback.type === 'success' ? 'bg-emerald-950/40 border-emerald-500/30 text-emerald-300' : 'bg-rose-950/40 border-rose-500/30 text-rose-300'}`}>
          {feedback.text}
        </div>
      )}
    </div>
  );
}

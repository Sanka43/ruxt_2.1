import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Globe, Pause, Play, Hand, Square, ChevronDown, ChevronUp, Check, X, Loader2, BellRing } from 'lucide-react';

// Floating live view for agents that are driving a browser (the built-in browser tools).
// Only appears while a browser window is open (or an agent is waiting for the person).
// Shows what the agent is doing step by step, a preview of the page, and the user's controls:
// Pause / Resume, Take over / Hand back, Stop. Nothing renders while no agent has a browser open.

const MODE_LABEL = { agent: 'Agent is working', paused: 'Paused', user: 'You are in control' };
const MODE_STYLE = { agent: 'bg-emerald-500/15 text-emerald-300', paused: 'bg-amber-500/15 text-amber-300', user: 'bg-sky-500/15 text-sky-300' };

function StepIcon({ status }) {
  if (status === 'ok') return <Check size={12} className="text-emerald-400" />;
  if (status === 'error') return <X size={12} className="text-red-400" />;
  return <Loader2 size={12} className="animate-spin text-zinc-400" />;
}

export default function BrowserLivePanel() {
  const [sessions, setSessions] = useState([]);
  const [selected, setSelected] = useState(null);
  const [collapsed, setCollapsed] = useState(false);
  const [shot, setShot] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const stepsEnd = useRef(null);
  const shotUrl = useRef(null);

  // sessions (page, mode, steps)
  useEffect(() => {
    let alive = true;
    let timer;
    const poll = async () => {
      let next = [];
      try {
        const res = await fetch('/api/browser-live/sessions');
        if (res.ok) next = (await res.json()).sessions || [];
      } catch (_) { /* server restarting */ }
      if (!alive) return;
      // an agent whose browser is closed (or was never opened) has nothing to show, unless it is waiting for the person
      setSessions(next.filter((x) => x.open || x.waiting));
      timer = setTimeout(poll, next.length ? 1200 : 3000);
    };
    poll();
    return () => { alive = false; clearTimeout(timer); };
  }, []);

  // an agent that needs the person (login, CAPTCHA...) comes first
  const current = sessions.find((s) => s.waiting) || sessions.find((s) => s.slug === selected) || sessions[0] || null;
  const slug = current?.slug;
  const open = !!current?.open;
  const expanded = !!current && !collapsed;

  // page preview, only while the panel is open and a page exists; the previous frame stays until the next one arrives
  useEffect(() => {
    if (!slug || !open || !expanded) return undefined;
    let alive = true;
    let timer;
    const grab = async () => {
      try {
        const res = await fetch(`/api/browser-live/${slug}/screenshot`);
        if (res.ok && alive) {
          const url = URL.createObjectURL(await res.blob());
          if (shotUrl.current) URL.revokeObjectURL(shotUrl.current);
          shotUrl.current = url;
          setShot(url);
        }
      } catch (_) { /* try again next tick */ }
      if (alive) timer = setTimeout(grab, 1500);
    };
    grab();
    return () => { alive = false; clearTimeout(timer); };
  }, [slug, open, expanded]);

  // never leave a request for the person hidden in a collapsed panel
  const isWaiting = !!current?.waiting;
  useEffect(() => { if (isWaiting) setCollapsed(false); }, [isWaiting]);

  useEffect(() => () => { if (shotUrl.current) URL.revokeObjectURL(shotUrl.current); }, []);
  useEffect(() => { stepsEnd.current?.scrollIntoView({ block: 'nearest' }); }, [current?.actions?.length]);

  const act = useCallback(async (action) => {
    if (!slug) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`/api/browser-live/${slug}/${action}`, { method: 'POST' });
      if (!res.ok) setError((await res.json().catch(() => ({}))).error || `Request failed (${res.status})`);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }, [slug]);

  if (!current) return null;
  const mode = current.mode || 'agent';
  const steps = (current.actions || []).slice(-12);
  const btn = 'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium disabled:opacity-50';

  return (
    <div className="rx-force-dark fixed bottom-4 right-4 z-[9000] w-[26rem] max-w-[calc(100vw-2rem)] rounded-xl border border-zinc-700 bg-zinc-900 text-zinc-100 shadow-2xl" role="region" aria-label="Live browser">
      <div className="flex items-center gap-2 border-b border-zinc-800 px-3 py-2">
        <Globe size={16} className="text-sky-400" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium">{current.slug} {sessions.length > 1 ? `(+${sessions.length - 1} more)` : ''}</div>
          <div className="truncate text-[11px] text-zinc-400" title={current.url}>{open ? (current.url || 'blank page') : 'Browser closed'}</div>
        </div>
        <span className={`rounded-full px-2 py-0.5 text-[11px] ${MODE_STYLE[mode]}`}>{current.waiting ? 'Waiting for you' : MODE_LABEL[mode]}</span>
        <button onClick={() => setCollapsed(!collapsed)} className="rounded p-1 text-zinc-400 hover:bg-zinc-800" aria-label={collapsed ? 'Expand' : 'Collapse'}>
          {collapsed ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
        </button>
      </div>

      {!collapsed && (
        <>
          {sessions.length > 1 && (
            <div className="flex gap-1 overflow-x-auto border-b border-zinc-800 px-3 py-1.5">
              {sessions.map((s) => (
                <button key={s.slug} onClick={() => { setSelected(s.slug); setShot(null); }} className={`rounded px-2 py-0.5 text-xs ${s.slug === slug ? 'bg-zinc-700' : 'bg-zinc-800 text-zinc-400'}`}>{s.slug}</button>
              ))}
            </div>
          )}

          {current.waiting && (
            <div className="flex items-start gap-2 border-b border-amber-500/40 bg-amber-500/10 px-3 py-2.5" role="alert">
              <BellRing size={16} className="mt-0.5 shrink-0 text-amber-300" />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-amber-200">Needs you</div>
                <div className="break-words text-xs text-amber-100/90">{current.waiting.message}</div>
                <div className="mt-1 text-[11px] text-zinc-400">Do it in the browser window, then press the button. The agent carries on from there.</div>
              </div>
              <button disabled={busy} onClick={() => act('handback')} className="shrink-0 rounded-md bg-amber-400 px-2.5 py-1.5 text-xs font-semibold text-black hover:bg-amber-300 disabled:opacity-50">I'm done, continue</button>
            </div>
          )}

          <div className="aspect-video w-full bg-zinc-950">
            {shot && open
              ? <img src={shot} alt="Current page" className="h-full w-full object-contain" />
              : <div className="flex h-full items-center justify-center text-xs text-zinc-500">{open ? 'Loading preview...' : 'No page open'}</div>}
          </div>

          <ol className="max-h-40 space-y-1 overflow-y-auto px-3 py-2 text-xs">
            {steps.length === 0 && <li className="text-zinc-500">Waiting for the first step...</li>}
            {steps.map((a) => (
              <li key={a.n} className="flex items-start gap-2">
                <span className="mt-0.5"><StepIcon status={a.status} /></span>
                <span className="min-w-0 flex-1 break-words text-zinc-300">
                  {a.summary}
                  {a.status === 'error' && a.error && <span className="block text-red-300/80">{a.error}</span>}
                </span>
              </li>
            ))}
            <li ref={stepsEnd} />
          </ol>

          {error && <div className="px-3 pb-1 text-xs text-red-300">{error}</div>}

          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-zinc-800 px-3 py-2">
            {mode === 'agent' && (
              <button disabled={busy || !open} onClick={() => act('pause')} className={`${btn} border border-zinc-600 hover:bg-zinc-800`}><Pause size={13} /> Pause</button>
            )}
            {mode === 'paused' && (
              <button disabled={busy} onClick={() => act('resume')} className={`${btn} border border-zinc-600 hover:bg-zinc-800`}><Play size={13} /> Resume</button>
            )}
            {mode !== 'user' ? (
              <button disabled={busy || !open} onClick={() => act('takeover')} className={`${btn} border border-sky-500/50 text-sky-300 hover:bg-sky-500/10`}><Hand size={13} /> Take over</button>
            ) : (
              <button disabled={busy} onClick={() => act('handback')} className={`${btn} bg-sky-500 text-black hover:bg-sky-400`}><Play size={13} /> Hand back to agent</button>
            )}
            <button disabled={busy || !open} onClick={() => act('stop')} className={`${btn} bg-red-600 text-white hover:bg-red-500`}><Square size={13} /> Stop</button>
          </div>
        </>
      )}
    </div>
  );
}

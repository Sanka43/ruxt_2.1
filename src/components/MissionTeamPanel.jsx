import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, Send, MessageCircle, GitBranch, Wand2, AlertTriangle, FileText, X } from 'lucide-react';
import { agentStateInfo, versionsInfo, isTerminal, timeLabel, QUICK_QUESTIONS } from '../lib/missionUi.js';

// The people on a mission: what each one is doing, a chat with one of them about their own work,
// and the "Update this" box that asks the team for a change after the mission is finished.

const BASE = '/api/teams-flow';
async function api(method, url, body) {
  const res = await fetch(`${BASE}${url}`, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
  let json = null;
  try { json = await res.json(); } catch (_) { /* not json */ }
  if (!res.ok || json?.success === false) throw new Error(json?.error || `Request failed (${res.status})`);
  return json;
}

const TONE = {
  ok: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-300',
  busy: 'bg-sky-500/15 text-sky-600 dark:text-sky-300',
  you: 'bg-amber-500/20 text-amber-700 dark:text-amber-300',
  bad: 'bg-red-500/15 text-red-600 dark:text-red-300',
  idle: 'bg-[var(--rx-soft)] text-[var(--rx-muted)]'
};
const card = 'rounded-2xl border border-[var(--rx-line)] bg-[var(--rx-card)]';
const btn = 'inline-flex items-center justify-center gap-1.5 px-3.5 min-h-[38px] rounded-xl text-sm font-semibold transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed';
const btnPrimary = `${btn} bg-[var(--rx-green)] text-white hover:opacity-90`;
const btnPlain = `${btn} border border-[var(--rx-line)] text-[var(--rx-ink)] hover:bg-[var(--rx-soft)]`;
const field = 'w-full rounded-xl border border-[var(--rx-line)] bg-[var(--rx-bg)] text-[var(--rx-ink)] px-3 py-2 text-sm outline-none focus:border-[var(--rx-green)]';

function Chip({ tone = 'idle', children }) {
  return <span className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold whitespace-nowrap ${TONE[tone]}`}>{children}</span>;
}

// ───────────────────────── versions ─────────────────────────

export function VersionBar({ mission, onOpen }) {
  const list = versionsInfo(mission);
  if (list.length < 2) return null;
  return (
    <nav className="flex flex-wrap items-center gap-1.5 text-xs" aria-label="Versions of this project">
      <GitBranch className="w-3.5 h-3.5 text-[var(--rx-muted)]" />
      {list.map((v) => (
        <button key={v.id} type="button" onClick={() => !v.current && onOpen(v.id)} aria-current={v.current ? 'true' : undefined} title={v.goal}
          className={`px-2.5 py-1 rounded-full border font-semibold ${v.current ? 'border-[var(--rx-green)] bg-[var(--rx-soft)] cursor-default' : 'border-[var(--rx-line)] hover:bg-[var(--rx-soft)] cursor-pointer'}`}>
          v{v.version}{v.active ? ' (in progress)' : ''}
        </button>
      ))}
    </nav>
  );
}

// ───────────────────────── "Update this" ─────────────────────────

export function UpdateCard({ mission, busy, onSubmit }) {
  const [text, setText] = useState('');
  if (mission.status !== 'done') return null;
  const running = versionsInfo(mission).find((v) => v.active && !v.current);
  return (
    <section className={`${card} p-4 space-y-2`} aria-label="Ask the team for a change">
      <h3 className="font-bold flex items-center gap-2"><Wand2 className="w-5 h-5 text-[var(--rx-green)]" /> Want something changed?</h3>
      {running ? (
        <p className="text-sm text-[var(--rx-muted)]">An update is already in progress (version {running.version}). Open it from the version list above.</p>
      ) : (
        <>
          <p className="text-sm text-[var(--rx-muted)]">Tell the team what to change. They keep working on the same files, the leader plans only what is needed, and you approve it like before.</p>
          <textarea className={field} rows={3} value={text} onChange={(e) => setText(e.target.value)} disabled={busy} aria-label="What should change" placeholder="Example: Make the start button bigger and add a dark mode." />
          <button type="button" className={btnPrimary} disabled={busy || text.trim().length < 3} onClick={() => onSubmit(text.trim())}>
            {busy ? <><Loader2 className="w-4 h-4 animate-spin" /> The leader is planning…</> : <><Send className="w-4 h-4" /> Ask for this change</>}
          </button>
        </>
      )}
    </section>
  );
}

// ───────────────────────── chat with one teammate ─────────────────────────

function AgentChat({ missionId, agent, onClose }) {
  const [messages, setMessages] = useState([]);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const end = useRef(null);

  useEffect(() => {
    let live = true;
    setMessages([]); setError('');
    api('GET', `/missions/${encodeURIComponent(missionId)}/agents/${encodeURIComponent(agent.slug)}/chat`)
      .then((r) => { if (live) setMessages(r.messages); })
      .catch((e) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [missionId, agent.slug]);
  useEffect(() => { end.current?.scrollIntoView?.({ block: 'nearest' }); }, [messages, sending]);

  const send = async (msg) => {
    const m = String(msg ?? text).trim();
    if (!m || sending) return;
    setSending(true); setError(''); setText('');
    setMessages((cur) => [...cur, { id: `pending-${Date.now()}`, role: 'user', content: m }]);
    try {
      const r = await api('POST', `/missions/${encodeURIComponent(missionId)}/agents/${encodeURIComponent(agent.slug)}/chat`, { message: m });
      setMessages(r.messages);
    } catch (e) {
      setError(e.message);
      setMessages((cur) => cur.filter((x) => !String(x.id).startsWith('pending-')));
      setText(m);
    } finally { setSending(false); }
  };

  return (
    <section className={`${card} p-4 space-y-3`} aria-label={`Chat with ${agent.name}`}>
      <div className="flex items-center gap-2">
        <MessageCircle className="w-5 h-5 text-[var(--rx-green)]" />
        <h3 className="font-bold flex-1 min-w-0 truncate">Chat with {agent.name}</h3>
        <button type="button" onClick={onClose} aria-label="Close chat" className="cursor-pointer"><X className="w-4 h-4" /></button>
      </div>
      <p className="text-xs text-[var(--rx-muted)]">{agent.name} answers from the real mission record: their steps, results and files. Nothing is changed from this chat. To change the work, use "Want something changed?" after the mission finishes.</p>
      <div className="max-h-72 overflow-y-auto space-y-2" aria-live="polite">
        {messages.length === 0 && !sending ? (
          <div className="flex flex-wrap gap-1.5">
            {QUICK_QUESTIONS.map((q) => <button key={q} type="button" className="px-3 py-1 rounded-full border border-[var(--rx-line)] text-xs hover:bg-[var(--rx-soft)] cursor-pointer" onClick={() => send(q)}>{q}</button>)}
          </div>
        ) : null}
        {messages.map((m) => (
          <div key={m.id} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
            <div className={`max-w-[85%] rounded-2xl px-3 py-2 text-sm whitespace-pre-wrap break-words ${m.role === 'user' ? 'bg-[var(--rx-green)] text-white' : 'bg-[var(--rx-soft)]'}`}>{m.content}</div>
          </div>
        ))}
        {sending ? <div className="flex items-center gap-2 text-sm text-[var(--rx-muted)]"><Loader2 className="w-4 h-4 animate-spin" /> {agent.name} is thinking…</div> : null}
        <div ref={end} />
      </div>
      {error ? <div role="alert" className="flex items-center gap-2 text-sm text-red-600 dark:text-red-300"><AlertTriangle className="w-4 h-4 shrink-0" /> {error}</div> : null}
      <form onSubmit={(e) => { e.preventDefault(); send(); }} className="flex gap-2">
        <input className={field} value={text} onChange={(e) => setText(e.target.value)} placeholder={`Ask ${agent.name} how it is going`} aria-label={`Message ${agent.name}`} disabled={sending} maxLength={2000} />
        <button type="submit" className={btnPrimary} disabled={sending || !text.trim()} aria-label="Send"><Send className="w-4 h-4" /></button>
      </form>
    </section>
  );
}

// ───────────────────────── who is doing what ─────────────────────────

export function TeamPanel({ mission, getAgentAvatar }) {
  const [agents, setAgents] = useState(null);
  const [error, setError] = useState('');
  const [chatSlug, setChatSlug] = useState(null);
  const settled = isTerminal(mission.status);

  const load = useCallback(async () => {
    try { setAgents((await api('GET', `/missions/${encodeURIComponent(mission.id)}/agents`)).agents); setError(''); } catch (e) { setError(e.message); }
  }, [mission.id]);
  useEffect(() => { setAgents(null); setChatSlug(null); }, [mission.id]);
  useEffect(() => {
    load();
    if (settled) return undefined;
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, [load, settled, mission.status]);

  if (error && !agents) return <div role="alert" className="text-sm text-red-600">{error}</div>;
  if (!agents?.length) return null;
  const open = agents.find((a) => a.slug === chatSlug);

  return (
    <section aria-label="The team" className="space-y-3">
      <h3 className="text-sm font-bold">The team</h3>
      <ul className="grid sm:grid-cols-2 gap-2">
        {agents.map((a) => {
          const st = agentStateInfo(a.state);
          const lastStep = a.steps.find((s) => s.reviewScore != null);
          return (
            <li key={a.slug} className={`${card} p-3 space-y-1.5 ${chatSlug === a.slug ? 'border-[var(--rx-green)]' : ''}`}>
              <div className="flex items-center gap-2">
                {getAgentAvatar ? <img src={getAgentAvatar(a.slug)} alt="" className="w-8 h-8 rounded-full object-cover" onError={(e) => { e.target.style.visibility = 'hidden'; }} /> : null}
                <div className="min-w-0 flex-1">
                  <div className="font-bold text-sm truncate">{a.name}</div>
                  <div className="text-[11px] text-[var(--rx-muted)] truncate">{a.role}</div>
                </div>
                <Chip tone={st.tone}>{a.state === 'working' ? <span className="w-1.5 h-1.5 rounded-full bg-sky-500 animate-pulse" aria-hidden="true" /> : null}{st.label}</Chip>
              </div>
              {a.current ? <div className="text-sm break-words">{a.current}</div> : null}
              <div className="text-xs text-[var(--rx-muted)] flex flex-wrap gap-x-3 gap-y-0.5">
                <span>{a.steps.filter((s) => s.status === 'done').length}/{a.steps.length} steps</span>
                {a.files.length ? <span className="inline-flex items-center gap-1"><FileText className="w-3 h-3" /> {a.files.length} file{a.files.length === 1 ? '' : 's'}</span> : null}
                {lastStep ? <span>review {lastStep.reviewScore}/100</span> : null}
              </div>
              {a.steps.some((s) => s.error) ? <div className="text-xs text-red-600 dark:text-red-300 break-words">{a.steps.find((s) => s.error).error}</div> : null}
              {a.lastEvent ? <div className="text-[11px] text-[var(--rx-muted)] truncate" title={a.lastEvent.message}>{timeLabel(a.lastEvent.at)} · {a.lastEvent.message}</div> : null}
              <button type="button" className={`${btnPlain} !min-h-[32px] !text-xs`} onClick={() => setChatSlug(chatSlug === a.slug ? null : a.slug)} aria-pressed={chatSlug === a.slug}>
                <MessageCircle className="w-3.5 h-3.5" /> {chatSlug === a.slug ? 'Close chat' : `Ask ${a.name.split(' ')[0]}`}
              </button>
            </li>
          );
        })}
      </ul>
      {open ? <AgentChat missionId={mission.id} agent={open} onClose={() => setChatSlug(null)} /> : null}
    </section>
  );
}

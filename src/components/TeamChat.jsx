import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, AlertTriangle, ChevronDown, ChevronRight, Play, RefreshCw, ExternalLink, RotateCcw, Pause, X, Trash2, Download } from 'lucide-react';
import { PlanCard, QuestionsCard, ApprovalCard, FilesCard, StepRow, Activity, downloadReport } from './MissionControlView.jsx';
import { VersionBar, TeamPanel } from './MissionTeamPanel.jsx';
import TeamComposer from './TeamComposer.jsx';
import {
  statusInfo, isTerminal, controlsFor, progressOf, attentionOf, timeLabel,
  coverageRows, chipsFor, joinChoices, feedEvents
} from '../lib/missionUi.js';

// The team chat: the main way to work with a team. Talk to the leader until the idea is complete,
// press the start chip, and then follow the work, approve and review right here in the thread.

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

const STARTERS = ['Website ekak hadanna', 'App ekak hadanna', 'Report / document ekak hadanna'];

function Chip({ tone = 'idle', children }) {
  return <span className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold whitespace-nowrap ${TONE[tone]}`}>{children}</span>;
}

// ───────────────────────── a mission, followed inside the chat ─────────────────────────

function MissionInline({ missionId, onFocus, onFollowUp, getAgentAvatar, pinned = false, onClose }) {
  const [mission, setMission] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [details, setDetails] = useState(false);
  const inflight = useRef(false);

  const load = useCallback(async () => {
    if (inflight.current) return;
    inflight.current = true;
    try { setMission((await api('GET', `/missions/${encodeURIComponent(missionId)}`)).mission); } catch (e) { if (/not found/i.test(e.message)) setError('This mission was deleted.'); } finally { inflight.current = false; }
  }, [missionId]);
  useEffect(() => { setMission(null); load(); }, [load]);
  const settled = !!mission && isTerminal(mission.status) && !attentionOf(mission);
  useEffect(() => {
    if (settled) return undefined;
    const t = setInterval(load, 2000);
    return () => clearInterval(t);
  }, [settled, load]);

  const run = async (fn) => {
    setBusy(true); setError('');
    try { const r = await fn(); if (r?.mission) setMission(r.mission); } catch (e) { setError(e.message); } finally { setBusy(false); }
  };
  const id = encodeURIComponent(missionId);
  const decide = (d) => run(() => (d.kind === 'plan'
    ? api('POST', `/missions/${id}/plan-approval`, { decision: d.decision, feedback: d.feedback })
    : api('POST', `/missions/${id}/approvals/${d.approvalId}`, { decision: d.decision, feedback: d.feedback, stepIdxs: d.stepIdxs })));
  const post = (path) => run(() => api('POST', `/missions/${id}/${path}`));
  const remove = () => {
    if (!window.confirm('Delete this project and its files? This cannot be undone.')) return;
    run(async () => { await api('DELETE', `/missions/${id}`); setError('This mission was deleted.'); setMission(null); });
  };

  if (!mission) return <div className={`${card} p-3 text-sm text-[var(--rx-muted)] flex items-center gap-2`}>{error ? <><AlertTriangle className="w-4 h-4" /> {error}</> : <><Loader2 className="w-4 h-4 animate-spin" /> Loading the mission…</>}</div>;

  const info = statusInfo(mission.status);
  const ctl = controlsFor(mission);
  const prog = progressOf(mission.steps);
  const planApproval = mission.pendingApprovals?.find((a) => a.gate === 'plan') || (mission.status === 'awaiting_plan_approval' ? mission.pendingApproval : null);
  const gates = (mission.pendingApprovals || []).filter((a) => a.gate !== 'plan');
  const lines = feedEvents(mission.events);
  const hasSteps = mission.steps.length > 0 && mission.status !== 'awaiting_plan_approval';

  return (
    <div id={`mission-card-${mission.id}`} className="space-y-3 w-full max-w-3xl" data-testid="mission-inline">
      <div className={`${card} p-3 space-y-2`}>
        <div className="flex flex-wrap items-start gap-2">
          <div className="flex-1 min-w-[160px] font-bold text-sm break-words">{mission.goal}</div>
          <Chip tone={info.tone}>{mission.status === 'planning' || mission.status === 'running' ? <Loader2 className="w-3 h-3 animate-spin" /> : null}{info.label}</Chip>
          {pinned && onClose ? <button type="button" className="p-1 rounded-lg hover:bg-[var(--rx-soft)] cursor-pointer" onClick={onClose} aria-label="Close this project view"><X className="w-4 h-4" /></button> : null}
        </div>
        <VersionBar mission={mission} onOpen={onFocus} />
        {hasSteps ? (
          <div>
            <div className="h-1.5 rounded-full bg-[var(--rx-soft)] overflow-hidden" role="progressbar" aria-valuenow={prog.percent} aria-valuemin={0} aria-valuemax={100} aria-label="Progress"><div className="h-full bg-[var(--rx-green)] transition-all" style={{ width: `${prog.percent}%` }} /></div>
            <div className="text-xs text-[var(--rx-muted)] mt-1">{prog.done} of {prog.total} steps done</div>
          </div>
        ) : null}
        {mission.status === 'planning' ? <div className="text-sm flex items-center gap-2 text-[var(--rx-muted)]"><Loader2 className="w-4 h-4 animate-spin" /> The leader is working out the plan…</div> : null}
        {lines.length ? (
          <ul className="space-y-0.5 text-xs text-[var(--rx-muted)]">
            {lines.map((e) => <li key={e.id} className="flex gap-2"><span className="tabular-nums shrink-0">{timeLabel(e.created_at)}</span><span className="break-words">{e.message}</span></li>)}
          </ul>
        ) : null}
        <div className="flex flex-wrap gap-2">
          {ctl.canStart ? <button type="button" className={btnPrimary} disabled={busy} onClick={() => post('start')}><Play className="w-4 h-4" /> Start the team</button> : null}
          {ctl.canResume ? <button type="button" className={btnPrimary} disabled={busy} onClick={() => post('resume')}><Play className="w-4 h-4" /> Resume</button> : null}
          {ctl.canRetry ? <button type="button" className={btnPrimary} disabled={busy} onClick={() => post('retry')}><RefreshCw className="w-4 h-4" /> Try the stuck steps again</button> : null}
          {ctl.canPause ? <button type="button" className={btnPlain} disabled={busy} onClick={() => post('pause')}><Pause className="w-4 h-4" /> Pause</button> : null}
          {ctl.canCancel ? <button type="button" className={btnPlain} disabled={busy} onClick={() => post('cancel')}><X className="w-4 h-4" /> Cancel</button> : null}
          {mission.steps.some((s) => s.output) ? <button type="button" className={btnPlain} onClick={() => downloadReport(mission)}><Download className="w-4 h-4" /> Report</button> : null}
          {ctl.canDelete ? <button type="button" className={btnPlain} disabled={busy} onClick={remove}><Trash2 className="w-4 h-4" /> Delete</button> : null}
          {hasSteps ? <button type="button" className={btnPlain} onClick={() => setDetails((d) => !d)} aria-expanded={details}>{details ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />} {details ? 'Hide details' : 'Steps, team and activity'}</button> : null}
        </div>
        {mission.status === 'plan_failed' || mission.status === 'needs_attention' ? <div role="alert" className="text-sm text-red-600 dark:text-red-300 break-words">{mission.error}</div> : null}
        {error ? <div role="alert" className="text-sm text-red-600 dark:text-red-300 break-words">{error}</div> : null}
      </div>
      {mission.status === 'clarifying' ? <QuestionsCard key={mission.updated_at} mission={mission} busy={busy} onAnswer={(answers) => run(() => api('POST', `/missions/${id}/answers`, { answers }))} /> : null}
      {planApproval ? <PlanCard key={planApproval.id} mission={mission} approval={planApproval} busy={busy} onDecide={decide} /> : null}
      {gates.map((a) => <ApprovalCard key={a.id} mission={mission} approval={a} busy={busy} onDecide={decide} />)}
      <FilesCard mission={mission} />
      {details && hasSteps ? (
        <div className="space-y-3">
          <section aria-label="Steps"><h3 className="text-sm font-bold mb-2">Steps</h3><ul className="space-y-2">{mission.steps.map((s) => <StepRow key={s.id} step={s} />)}</ul></section>
          {mission.status !== 'planning' ? <TeamPanel mission={mission} getAgentAvatar={getAgentAvatar} /> : null}
          <Activity events={mission.events || []} />
        </div>
      ) : null}
    </div>
  );
}

// ───────────────────────── the project idea so far ─────────────────────────

function IdeaCard({ draft, onStartOver, disabled }) {
  const [open, setOpen] = useState(true);
  const rows = coverageRows(draft.coverage);
  return (
    <section className={`${card} p-3 space-y-2`} aria-label="Project idea so far">
      <div className="flex items-center gap-2">
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex items-center gap-1.5 text-sm font-bold cursor-pointer flex-1 text-left">
          {open ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />} Project idea <span className="font-normal text-[var(--rx-muted)]">{draft.percent}% clear</span>
        </button>
        <button type="button" onClick={onStartOver} disabled={disabled} className="text-xs text-[var(--rx-muted)] hover:underline inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"><RotateCcw className="w-3 h-3" /> Start over</button>
      </div>
      <div className="h-1.5 rounded-full bg-[var(--rx-soft)] overflow-hidden" role="progressbar" aria-valuenow={draft.percent} aria-valuemin={0} aria-valuemax={100} aria-label="How clear the idea is"><div className="h-full bg-[var(--rx-green)] transition-all" style={{ width: `${draft.percent}%` }} /></div>
      {open ? (
        <ul className="grid sm:grid-cols-2 gap-x-4 gap-y-1 text-sm">
          {rows.map((r) => (
            <li key={r.key} className="flex gap-2 min-w-0">
              <span className={`shrink-0 w-4 text-center ${r.state === 'known' ? 'text-emerald-600' : r.state === 'assumed' ? 'text-amber-600' : 'text-[var(--rx-muted)]'}`} aria-hidden="true">{r.mark}</span>
              <span className="min-w-0"><span className="font-semibold">{r.label}</span>{r.value ? <span className="text-[var(--rx-muted)]">: {r.value}{r.state === 'assumed' ? ' (leader assumed)' : ''}</span> : null}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

// ───────────────────────── answer chips ─────────────────────────

function Chips({ chips, disabled, onPick }) {
  const [chosen, setChosen] = useState([]);
  useEffect(() => { setChosen([]); }, [chips.id]);
  if (chips.multi) {
    return (
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Pick any that fit">
        {chips.options.map((o) => {
          const on = chosen.includes(o.label);
          return (
            <button key={o.label} type="button" aria-pressed={on} disabled={disabled}
              onClick={() => setChosen((c) => (c.includes(o.label) ? c.filter((x) => x !== o.label) : [...c, o.label]))}
              className={`px-3.5 min-h-[36px] rounded-full text-sm font-medium cursor-pointer border transition disabled:opacity-50 ${on ? 'bg-[var(--rx-ink)] text-[var(--rx-bg)] border-[var(--rx-ink)]' : 'border-[var(--rx-line)] bg-[var(--rx-soft)] hover:border-[var(--rx-ink)]'}`}>{on ? '✓ ' : ''}{o.label}</button>
          );
        })}
        <button type="button" className={btnPrimary} disabled={disabled || chosen.length === 0} onClick={() => onPick({ message: joinChoices(chips.options, chosen) })}>Done</button>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap gap-2" role="group" aria-label="Quick answers">
      {chips.options.map((o, i) => (
        <button key={o.label} type="button" disabled={disabled} onClick={() => onPick({ message: o.change || o.label, action: o.action, missionId: o.missionId })}
          className={`px-3.5 min-h-[36px] rounded-full text-sm font-medium cursor-pointer border transition disabled:opacity-50 ${o.action === 'start_plan' ? 'bg-[var(--rx-ink)] text-[var(--rx-bg)] border-[var(--rx-ink)] hover:opacity-90' : 'border-[var(--rx-line)] bg-[var(--rx-soft)] hover:border-[var(--rx-ink)]'}`}>{o.label}</button>
      ))}
    </div>
  );
}

// ───────────────────────── the chat ─────────────────────────

export default function TeamChat({ team, getAgentAvatar, focusMission = null }) {
  const [data, setData] = useState(null);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [pendingText, setPendingText] = useState('');
  const [files, setFiles] = useState([]); // plain-text files attached to the next message
  const [chatId, setChatId] = useState(null); // null = the most recent chat
  const [projects, setProjects] = useState([]);
  const [pinned, setPinned] = useState(null); // a project opened from the Projects row that has no card in this thread
  const end = useRef(null);
  const inFlight = useRef(false);
  const teamId = encodeURIComponent(team.id);

  const load = useCallback(async () => {
    try { setData(await api('GET', `/teams/${teamId}/chat${chatId ? `?chat=${encodeURIComponent(chatId)}` : ''}`)); } catch (e) { setError((cur) => cur || e.message); }
  }, [teamId, chatId]);
  const loadProjects = useCallback(async () => {
    try { setProjects((await api('GET', `/missions?teamId=${teamId}`)).missions || []); } catch (_) { /* keep the old row */ }
  }, [teamId]);
  useEffect(() => { setChatId(null); setPinned(null); }, [teamId]);
  useEffect(() => { loadProjects(); }, [loadProjects, data?.messages?.length]);
  useEffect(() => {
    const t = setInterval(loadProjects, 8000);
    return () => clearInterval(t);
  }, [loadProjects]);
  // open a project: jump to its card in this thread, or show it under the thread if it was made elsewhere
  const focusProject = (id) => {
    const el = document.getElementById(`mission-card-${id}`);
    if (el) { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); return; }
    setPinned(id);
  };
  useEffect(() => {
    if (!focusMission?.id || !data) return undefined;
    const t = setTimeout(() => focusProject(focusMission.id), 150);
    return () => clearTimeout(t);
  }, [focusMission?.id, focusMission?.n, !!data]); // eslint-disable-line react-hooks/exhaustive-deps
  const followUp = (missionId, change) => send({ message: change, action: 'follow_up', missionId });
  useEffect(() => { setData(null); setError(''); load(); }, [load]);

  useEffect(() => {
    if (sending) return undefined;
    const t = setInterval(load, 6000);
    return () => clearInterval(t);
  }, [load, sending]);
  useEffect(() => { end.current?.scrollIntoView?.({ block: 'end' }); }, [data?.messages?.length, sending]);

  const send = async ({ message = text, action = 'reply', missionId = null, attachments = null } = {}) => {
    const m = String(message || '').trim();
    const sentFiles = attachments ?? (action === 'reply' ? files : []);
    if (inFlight.current || (!m && !sentFiles.length && action === 'reply')) return; // a ref, so a double click cannot slip through before the screen updates
    inFlight.current = true;
    setSending(true); setError(''); setPendingText(action === 'revise_brief' ? 'Plan eka wenas karanna' : [m, ...sentFiles.map((f) => `📎 ${f.name}`)].filter(Boolean).join('\n')); setText(''); if (action === 'reply') setFiles([]);
    try { setData(await api('POST', `/teams/${teamId}/chat`, { message: m, action, chatId: data?.chatId, missionId, attachments: sentFiles.map((f) => ({ name: f.name, text: f.text })) })); } catch (e) { setError(e.message); if (action === 'reply') { setText(m); setFiles(sentFiles); } } finally { inFlight.current = false; setSending(false); setPendingText(''); }
  };
  const startOver = async () => {
    setSending(true); setError('');
    try { setData(await api('POST', `/teams/${teamId}/chat/reset`, { chatId: data?.chatId })); } catch (e) { setError(e.message); } finally { setSending(false); }
  };

  if (!data) return <div className="flex items-center gap-2 text-sm text-[var(--rx-muted)] p-4">{error ? <><AlertTriangle className="w-4 h-4" /> {error}</> : <><Loader2 className="w-4 h-4 animate-spin" /> Loading the chat…</>}</div>;

  const { leader, messages, draft } = data;
  const chips = sending ? null : chipsFor(messages);
  const avatar = getAgentAvatar ? getAgentAvatar(leader.slug) : null;
  const waiting = messages.length === 0;

  return (
    <div className="h-full min-h-0 flex gap-4" style={{ color: 'var(--rx-ink)' }}>
      {projects.length ? (
        <aside className="w-56 shrink-0 hidden md:flex flex-col gap-2 overflow-y-auto" aria-label="This team's projects">
          <div className="text-xs font-bold text-[var(--rx-muted)] px-1">Projects</div>
          <ul className="space-y-1.5">
            {projects.map((p) => {
              const info = statusInfo(p.status);
              return (
                <li key={p.id}>
                  <button type="button" onClick={() => focusProject(p.id)} title={`${p.goal} (${info.label})`}
                    className="w-full text-left rounded-xl border border-[var(--rx-line)] bg-[var(--rx-soft)] hover:border-[var(--rx-ink)] px-3 py-2 cursor-pointer">
                    <div className="text-sm font-semibold line-clamp-2 break-words">{p.goal}</div>
                    <div className="mt-1 flex items-center gap-1.5 text-[11px] text-[var(--rx-muted)]">
                      <span className={`w-2 h-2 rounded-full shrink-0 ${info.tone === 'ok' ? 'bg-emerald-500' : info.tone === 'busy' ? 'bg-sky-500 animate-pulse' : info.tone === 'you' ? 'bg-amber-500' : info.tone === 'bad' ? 'bg-red-500' : 'bg-slate-400'}`} aria-hidden="true" />
                      {info.label}
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        </aside>
      ) : null}
    <div className="flex-1 min-w-0 h-full min-h-0 flex flex-col gap-3 max-w-4xl mx-auto">
      <div className="flex-1 min-h-0 overflow-y-auto space-y-3 pr-1" aria-live="polite" aria-label={`Chat with ${leader.name}`}>
        {waiting ? (
          <div className="flex gap-2.5 items-start">
            {avatar ? <img src={avatar} alt="" className="w-8 h-8 rounded-full object-cover shrink-0" /> : null}
            <div className="space-y-2">
              <div className="rounded-2xl bg-[var(--rx-soft)] px-3.5 py-2.5 text-sm max-w-xl">Hi, mama {leader.name}. Oya hadanna oni project eka mata kiyanna. Mama prashna tikak ahala idea eka hondin therum aragena, passe team eka patan gannam.</div>
              <div className="flex flex-wrap gap-2">{STARTERS.map((s) => <button key={s} type="button" className="px-3.5 min-h-[36px] rounded-full text-sm font-medium border border-[var(--rx-line)] bg-[var(--rx-soft)] hover:border-[var(--rx-ink)] cursor-pointer" onClick={() => send({ message: s })}>{s}</button>)}</div>
            </div>
          </div>
        ) : null}

        {messages.map((m) => {
          if (m.role === 'card' && m.card?.type === 'mission') return <MissionInline key={m.id} missionId={m.card.missionId} onFocus={focusProject} onFollowUp={followUp} getAgentAvatar={getAgentAvatar} />;
          if (m.role === 'system') return <div key={m.id} className="text-center text-xs text-[var(--rx-muted)]">{m.content}</div>;
          const mine = m.role === 'user';
          const who = m.role === 'agent' ? (data.members || []).find((x) => x.slug === m.agent) : null;
          const face = who && getAgentAvatar ? getAgentAvatar(who.slug) : avatar;
          return (
            <div key={m.id} className={`flex gap-2.5 items-start ${mine ? 'justify-end' : ''}`}>
              {!mine && face ? <img src={face} alt="" className="w-8 h-8 rounded-full object-cover shrink-0" /> : null}
              <div className="min-w-0 max-w-[85%]">
                {who ? <div className="text-[11px] font-bold text-[var(--rx-muted)] mb-0.5">{who.name} <span className="font-normal">· {who.role}</span></div> : null}
                <div className={`rounded-2xl px-3.5 py-2.5 text-sm whitespace-pre-wrap break-words ${mine ? 'bg-[var(--rx-green)] text-white' : 'bg-[var(--rx-soft)]'}`}>{m.content}</div>
              </div>
            </div>
          );
        })}
        {sending && pendingText ? <div className="flex justify-end"><div className="rounded-2xl px-3.5 py-2.5 text-sm bg-[var(--rx-green)] text-white max-w-[85%] break-words">{pendingText}</div></div> : null}
        {sending ? <div className="flex items-center gap-2 text-sm text-[var(--rx-muted)]"><Loader2 className="w-4 h-4 animate-spin" /> {pendingText.includes('@') ? 'Thinking…' : `${leader.name} is thinking…`}</div> : null}
        {pinned && !messages.some((m) => m.card?.missionId === pinned) ? <MissionInline key={`pin-${pinned}`} missionId={pinned} pinned onClose={() => setPinned(null)} onFocus={focusProject} onFollowUp={followUp} getAgentAvatar={getAgentAvatar} /> : null}
        <div ref={end} />
      </div>

      <div className="space-y-2 shrink-0">
        {draft ? <IdeaCard draft={draft} onStartOver={startOver} disabled={sending} /> : null}
        {error ? <div role="alert" className="flex items-start gap-2 rounded-xl border border-red-500/40 bg-red-500/10 text-red-600 dark:text-red-300 px-3 py-2 text-sm"><AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" /><span className="flex-1 break-words">{error}</span></div> : null}
        {chips ? <Chips chips={chips} disabled={sending} onPick={send} /> : null}
        <TeamComposer value={text} onChange={setText} files={files} onFilesChange={setFiles} members={data.members || []} getAgentAvatar={getAgentAvatar}
          disabled={sending} placeholder={`Tell ${leader.name} about your project, or type @ to talk to a teammate…`} onProblem={setError}
          onSend={() => send()} onSlash={(id) => { if (id === 'reset') startOver(); }} />
      </div>
    </div>
    </div>
  );
}

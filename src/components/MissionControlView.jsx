import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Rocket, Users, Plus, Play, ExternalLink, Pause, X, Check, Download, ChevronDown, ChevronRight, Send, Loader2,
  ShieldAlert, FileText, Trash2, AlertTriangle, ClipboardCheck, RefreshCw
} from 'lucide-react';
import {
  statusInfo, stepInfo, isLive, isTerminal, controlsFor, dependsLabel, progressOf, attentionOf,
  GATE_OPTIONS, buildReportMarkdown, timeLabel, workspaceUrl
} from '../lib/missionUi.js';
import { VersionBar, UpdateCard, TeamPanel } from './MissionTeamPanel.jsx';

// Mission Control: give a task to a team leader, approve the plan, watch the team work,
// decide at the gates, and review the finished work. All data comes from /api/teams-flow.

const BASE = '/api/teams-flow';
async function call(method, url, body) {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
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

function Alert({ children, onClose }) {
  if (!children) return null;
  return (
    <div role="alert" className="flex items-start gap-2 rounded-xl border border-red-500/40 bg-red-500/10 text-red-600 dark:text-red-300 px-3 py-2 text-sm">
      <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
      <span className="flex-1 break-words">{children}</span>
      {onClose ? <button type="button" onClick={onClose} aria-label="Dismiss" className="cursor-pointer"><X className="w-4 h-4" /></button> : null}
    </div>
  );
}

// ───────────────────────── team creation ─────────────────────────

function NewTeamForm({ agents, onCreated, onCancel }) {
  const candidates = useMemo(() => agents.filter((a) => a.slug && a.slug !== 'ruxt' && a.slug !== 'packages'), [agents]);
  const [name, setName] = useState('');
  const [supervisor, setSupervisor] = useState('');
  const [picked, setPicked] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const toggle = (slug) => setPicked((p) => (p.includes(slug) ? p.filter((x) => x !== slug) : [...p, slug]));

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      const { team } = await call('POST', '/teams', { name, leader: 'ruxt', supervisor: supervisor || null, members: picked });
      onCreated(team);
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  };

  return (
    <form onSubmit={submit} className={`${card} p-3 space-y-3`}>
      <input className={field} placeholder="Team name" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} aria-label="Team name" />
      <div>
        <div className="text-xs font-bold text-[var(--rx-muted)] mb-1.5">Members (RuXt leads the team)</div>
        <div className="max-h-44 overflow-y-auto space-y-1 pr-1">
          {candidates.length === 0 ? <div className="text-sm text-[var(--rx-muted)]">No specialists installed yet.</div> : null}
          {candidates.map((a) => (
            <label key={a.slug} className="flex items-center gap-2 text-sm cursor-pointer rounded-lg px-2 py-1.5 hover:bg-[var(--rx-soft)]">
              <input type="checkbox" checked={picked.includes(a.slug)} onChange={() => toggle(a.slug)} />
              <span className="font-semibold truncate">{a.name}</span>
              <span className="text-xs text-[var(--rx-muted)] truncate">{a.role}</span>
            </label>
          ))}
        </div>
      </div>
      <div>
        <label className="text-xs font-bold text-[var(--rx-muted)] block mb-1.5" htmlFor="mc-supervisor">Quality reviewer (checks every step)</label>
        <select id="mc-supervisor" className={field} value={supervisor} onChange={(e) => setSupervisor(e.target.value)}>
          <option value="">No reviewer: steps are not checked</option>
          {candidates.map((a) => <option key={a.slug} value={a.slug}>{a.name}</option>)}
        </select>
      </div>
      <Alert onClose={() => setError('')}>{error}</Alert>
      <div className="flex gap-2">
        <button type="submit" className={btnPrimary} disabled={busy || !name.trim() || picked.length === 0}>{busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />} Create team</button>
        <button type="button" className={btnPlain} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

// ───────────────────────── plan + gate 1 ─────────────────────────

function SamplePreview({ sample }) {
  if (!sample) return null;
  return (
    <div className="rounded-xl border border-[var(--rx-line)] overflow-hidden">
      <div className="px-3 py-1.5 text-xs font-bold bg-[var(--rx-soft)] text-[var(--rx-muted)] flex items-center gap-1.5"><FileText className="w-3.5 h-3.5" /> Sample: {sample.title}</div>
      {sample.format === 'html'
        // no scripts, no forms, no navigation: it is only a picture of the idea
        ? <iframe title={`Sample: ${sample.title}`} sandbox="" srcDoc={sample.content} className="w-full h-72 bg-white" />
        : <pre className="p-3 text-sm whitespace-pre-wrap break-words max-h-72 overflow-y-auto">{sample.content}</pre>}
    </div>
  );
}

function DecisionButtons({ gate, busy, note, onDecide }) {
  return (
    <div className="flex flex-wrap gap-2">
      {GATE_OPTIONS[gate].map((o) => (
        <button
          key={o.decision} type="button"
          className={o.primary ? btnPrimary : btnPlain}
          disabled={busy || (o.needsNote && !note.trim())}
          title={o.needsNote && !note.trim() ? 'Write what you want changed first' : undefined}
          onClick={() => onDecide(o.decision)}
        >{busy ? <Loader2 className="w-4 h-4 animate-spin" /> : null}{o.label}</button>
      ))}
    </div>
  );
}

export function PlanCard({ mission, approval, busy, onDecide }) {
  const p = approval.payload || {};
  const [note, setNote] = useState('');
  return (
    <section className={`${card} p-4 space-y-3 border-amber-500/50`} aria-label="Plan waiting for your approval">
      <div className="flex items-center gap-2 font-bold"><ClipboardCheck className="w-5 h-5 text-amber-500" /> The leader's plan (version {approval.revision})</div>
      {p.summary ? <p className="text-sm">{p.summary}</p> : null}
      <ol className="space-y-1.5">
        {(p.steps || []).map((s, i) => (
          <li key={i} className="text-sm rounded-xl bg-[var(--rx-soft)] px-3 py-2">
            <div className="font-semibold">{i + 1}. {s.title} <span className="font-normal text-[var(--rx-muted)]">· {s.assignee} · {dependsLabel(s)}</span>{s.requiresApproval ? <Chip tone="you">asks you first</Chip> : null}</div>
            {s.acceptance ? <div className="text-xs text-[var(--rx-muted)] mt-0.5">Done when: {s.acceptance}</div> : null}
          </li>
        ))}
      </ol>
      {(p.risks || []).length ? <div className="text-sm"><b>Risks:</b> {p.risks.join('; ')}</div> : null}
      {(p.approvalsNeeded || []).length ? <div className="text-sm"><b>Will ask your permission for:</b> {p.approvalsNeeded.join('; ')}</div> : null}
      {p.estimateMinutes ? <div className="text-sm text-[var(--rx-muted)]">Estimated time: about {p.estimateMinutes} min</div> : null}
      <SamplePreview sample={p.sample} />
      {mission.error ? <Alert>{mission.error}</Alert> : null}
      <textarea className={field} rows={2} placeholder="Want something different? Tell the leader what to change…" value={note} onChange={(e) => setNote(e.target.value)} aria-label="What to change" />
      <DecisionButtons gate="plan" busy={busy} note={note} onDecide={(d) => onDecide({ kind: 'plan', decision: d, feedback: note })} />
    </section>
  );
}

export function QuestionsCard({ mission, busy, onAnswer }) {
  const [answers, setAnswers] = useState(() => (mission.questions || []).map(() => ''));
  return (
    <section className={`${card} p-4 space-y-3 border-amber-500/50`} aria-label="The leader has questions">
      <div className="font-bold">The leader needs a bit more information</div>
      {(mission.questions || []).map((q, i) => (
        <div key={i}>
          <label className="text-sm font-semibold block mb-1" htmlFor={`mc-q-${i}`}>{q}</label>
          <input id={`mc-q-${i}`} className={field} value={answers[i] || ''} onChange={(e) => setAnswers((a) => a.map((x, j) => (j === i ? e.target.value : x)))} />
        </div>
      ))}
      <button type="button" className={btnPrimary} disabled={busy || answers.every((a) => !a.trim())} onClick={() => onAnswer(answers)}>
        {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />} Send answers
      </button>
    </section>
  );
}

// ───────────────────────── gates 2, review, 3 ─────────────────────────

export function ApprovalCard({ mission, approval, busy, onDecide }) {
  const p = approval.payload || {};
  const [note, setNote] = useState('');
  const [redo, setRedo] = useState([]);
  const gate = approval.gate;

  if (gate === 'action') {
    return (
      <section className={`${card} p-4 space-y-2 border-amber-500/50`} aria-label="Permission needed">
        <div className="flex items-center gap-2 font-bold"><ShieldAlert className="w-5 h-5 text-amber-500" /> Permission needed: {p.title}</div>
        <div className="text-sm"><b>{p.assignee}</b> wants to do this step. Why it needs your OK: {p.reason}</div>
        {p.description ? <div className="text-sm text-[var(--rx-muted)]">{p.description}</div> : null}
        {(p.uses || []).length ? <div className="text-xs text-[var(--rx-muted)]">Uses the work from: {p.uses.join(', ')}</div> : null}
        <textarea className={field} rows={1} placeholder="Optional note" value={note} onChange={(e) => setNote(e.target.value)} aria-label="Optional note" />
        <DecisionButtons gate="action" busy={busy} note={note} onDecide={(d) => onDecide({ approvalId: approval.id, decision: d, feedback: note })} />
      </section>
    );
  }
  if (gate === 'review') {
    return (
      <section className={`${card} p-4 space-y-2 border-amber-500/50`} aria-label="Quality check needs your decision">
        <div className="flex items-center gap-2 font-bold"><AlertTriangle className="w-5 h-5 text-amber-500" /> The reviewer is still not happy with: {p.title}</div>
        <div className="text-sm">Score <b>{p.score}/100</b> after {p.rounds} fix attempt(s). {p.critique}</div>
        <pre className="text-xs whitespace-pre-wrap break-words rounded-xl bg-[var(--rx-soft)] p-3 max-h-40 overflow-y-auto">{p.excerpt}</pre>
        <textarea className={field} rows={2} placeholder="If you try again, tell the specialist what to do differently (optional)" value={note} onChange={(e) => setNote(e.target.value)} aria-label="Note for the specialist" />
        <DecisionButtons gate="review" busy={busy} note={note} onDecide={(d) => onDecide({ approvalId: approval.id, decision: d, feedback: note })} />
      </section>
    );
  }
  // milestone
  const toggle = (idx) => setRedo((r) => (r.includes(idx) ? r.filter((x) => x !== idx) : [...r, idx]));
  return (
    <section className={`${card} p-4 space-y-3 border-emerald-500/50`} aria-label="Review the finished work">
      <div className="flex items-center gap-2 font-bold"><Check className="w-5 h-5 text-emerald-500" /> The team finished. Please review the work.</div>
      <ul className="space-y-1.5">
        {(p.steps || []).map((s) => (
          <li key={s.idx} className="text-sm rounded-xl bg-[var(--rx-soft)] px-3 py-2">
            <label className="flex items-start gap-2 cursor-pointer">
              <input type="checkbox" className="mt-1" checked={redo.includes(s.idx)} onChange={() => toggle(s.idx)} aria-label={`Send step ${s.idx + 1} back`} />
              <span className="flex-1 min-w-0">
                <span className="font-semibold">{s.idx + 1}. {s.title}</span> <span className="text-[var(--rx-muted)]">· {s.assignee}{s.score != null ? ` · review ${s.score}/100` : ''}</span>
                <span className="block text-xs text-[var(--rx-muted)] truncate">{s.excerpt}</span>
              </span>
            </label>
          </li>
        ))}
      </ul>
      <div className="text-xs text-[var(--rx-muted)]">Tick steps you want redone, or leave all unticked and let the leader decide.</div>
      <textarea className={field} rows={2} placeholder="What should change? (needed to send the work back)" value={note} onChange={(e) => setNote(e.target.value)} aria-label="What should change" />
      <DecisionButtons gate="milestone" busy={busy} note={note} onDecide={(d) => onDecide({ approvalId: approval.id, decision: d, feedback: note, ...(d === 'revise' && redo.length ? { stepIdxs: redo } : {}) })} />
      <button type="button" className={btnPlain} onClick={() => downloadReport(mission)}><Download className="w-4 h-4" /> Download report</button>
    </section>
  );
}

export function downloadReport(mission) {
  const blob = new Blob([buildReportMarkdown(mission)], { type: 'text/markdown' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = `${(mission.goal || 'mission').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40) || 'mission'}-report.md`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ───────────────────────── steps + activity ─────────────────────────

export function StepRow({ step }) {
  const [open, setOpen] = useState(false);
  const info = stepInfo(step.status);
  return (
    <li className="rounded-xl border border-[var(--rx-line)]">
      <button type="button" className="w-full flex items-center gap-2 px-3 py-2.5 text-left cursor-pointer" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        {open ? <ChevronDown className="w-4 h-4 shrink-0" /> : <ChevronRight className="w-4 h-4 shrink-0" />}
        <span className="flex-1 min-w-0">
          <span className="font-semibold text-sm">{step.idx + 1}. {step.title}</span>
          <span className="block text-xs text-[var(--rx-muted)]">{step.assignee_slug} · {dependsLabel(step)}{step.review_score != null ? ` · review ${step.review_score}/100` : ''}{step.review_verdict === 'UNREVIEWED' ? ' · not reviewed' : ''}{step.review_count ? ` · fixed ${step.review_count}×` : ''}{step.llm_provider ? <span title={step.llm_reason || ''}> · 🧠 {step.llm_provider}{step.llm_model ? ` (${step.llm_model})` : ''}</span> : null}</span>
        </span>
        {step.status === 'running' ? <Loader2 className="w-4 h-4 animate-spin text-sky-500" /> : null}
        <Chip tone={info.tone}>{info.label}</Chip>
      </button>
      {open ? (
        <div className="px-3 pb-3 space-y-2 text-sm">
          {step.description ? <div className="text-[var(--rx-muted)]">{step.description}</div> : null}
          {step.acceptance ? <div><b>Done when:</b> {step.acceptance}</div> : null}
          {step.review_critique ? <div><b>Review:</b> {step.review_critique}</div> : null}
          {step.error ? <Alert>{step.error}</Alert> : null}
          {step.output ? <pre className="text-xs whitespace-pre-wrap break-words rounded-xl bg-[var(--rx-soft)] p-3 max-h-72 overflow-y-auto">{step.output}</pre> : null}
          {step.artifact_path ? <div className="text-xs text-[var(--rx-muted)] break-all">File: {step.artifact_path}</div> : null}
        </div>
      ) : null}
    </li>
  );
}

// Which AI did how much work, from /llm-stats (steps from the database, fallback failures since the server started)
export function LlmStatsCard({ refreshKey }) {
  const [open, setOpen] = useState(false);
  const [stats, setStats] = useState(null);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    call('GET', '/llm-stats').then((r) => { if (alive) setStats(r); }).catch(() => { if (alive) setStats({ providers: [], totalSteps: 0 }); });
    return () => { alive = false; };
  }, [open, refreshKey]);
  return (
    <section className={`${card} p-3`}>
      <button type="button" className="w-full flex items-center gap-2 text-left cursor-pointer" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        {open ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
        <span className="font-semibold text-sm">AI usage</span>
        <span className="text-xs text-[var(--rx-muted)]">which AI did the work</span>
      </button>
      {open ? (
        <div className="mt-2 overflow-x-auto">
          {!stats ? <Loader2 className="w-4 h-4 animate-spin" /> : stats.providers.length === 0 ? (
            <p className="text-xs text-[var(--rx-muted)]">No steps recorded yet. Turn on "Use all connected AIs" in Settings and run a task.</p>
          ) : (
            <table className="w-full text-xs">
              <thead><tr className="text-left text-[var(--rx-muted)]"><th className="py-1 pr-3">AI</th><th className="pr-3">Steps</th><th className="pr-3">Done</th><th className="pr-3">Failed</th><th className="pr-3">Avg review</th><th>Switched away</th></tr></thead>
              <tbody>
                {stats.providers.map((p) => (
                  <tr key={p.id} className="border-t border-[var(--rx-line)]">
                    <td className="py-1 pr-3 font-semibold">{p.label}{p.coolingDown ? <span className="ml-1 text-amber-600"> (resting)</span> : null}</td>
                    <td className="pr-3">{p.steps}</td><td className="pr-3">{p.done}</td><td className="pr-3">{p.failedSteps}</td>
                    <td className="pr-3">{p.avgReview == null ? '-' : `${p.avgReview}/100`}</td>
                    <td title={p.lastError || ''}>{p.fallbackFailures}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      ) : null}
    </section>
  );
}

export function Activity({ events }) {
  const [open, setOpen] = useState(false);
  return (
    <section className={`${card} p-3`}>
      <button type="button" className="w-full flex items-center gap-2 text-sm font-bold cursor-pointer" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        {open ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />} Activity ({events.length})
      </button>
      {open ? (
        <ul className="mt-2 space-y-1 max-h-64 overflow-y-auto text-xs">
          {[...events].reverse().map((e) => (
            <li key={e.id} className="flex gap-2"><span className="text-[var(--rx-muted)] shrink-0 tabular-nums">{timeLabel(e.created_at)}</span><span className="break-words">{e.message}</span></li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

// ───────────────────────── files and the website ─────────────────────────

export function FilesCard({ mission }) {
  const ws = mission.workspace || { files: [], entry: null, dir: '' };
  const [preview, setPreview] = useState(false);
  if (!ws.files.length) return null;
  const entryUrl = ws.entry ? workspaceUrl(mission.id, ws.entry) : null;
  return (
    <section className={`${card} p-4 space-y-3`} aria-label="Files the team made">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-bold flex-1 min-w-[160px] flex items-center gap-2"><FileText className="w-5 h-5 text-[var(--rx-green)]" /> What the team made ({ws.files.length} files)</h3>
        {entryUrl ? <a className={btnPrimary} href={entryUrl} target="_blank" rel="noopener noreferrer"><ExternalLink className="w-4 h-4" /> Open the website</a> : null}
        {entryUrl ? <button type="button" className={btnPlain} onClick={() => setPreview((p) => !p)}>{preview ? 'Hide preview' : 'Preview here'}</button> : null}
      </div>
      {!entryUrl ? <div className="text-sm text-[var(--rx-muted)]">No web page (index.html) yet, only documents and code files.</div> : null}
      {preview && entryUrl ? <iframe title="Website preview" src={entryUrl} sandbox="allow-scripts allow-forms" className="w-full h-96 rounded-xl border border-[var(--rx-line)] bg-white" /> : null}
      <ul className="grid sm:grid-cols-2 gap-x-4 gap-y-1 text-sm">
        {ws.files.map((f) => (
          <li key={f.path} className="flex items-center gap-2 min-w-0">
            <a className="truncate text-[var(--rx-green)] hover:underline" href={workspaceUrl(mission.id, f.path)} target="_blank" rel="noopener noreferrer">{f.path}</a>
            <span className="text-xs text-[var(--rx-muted)] shrink-0">{f.bytes < 1024 ? `${f.bytes} B` : `${Math.round(f.bytes / 1024)} KB`}</span>
          </li>
        ))}
      </ul>
      <div className="text-xs text-[var(--rx-muted)] break-all">Saved on this computer in: <span className="select-all">{ws.dir}</span></div>
    </section>
  );
}

// ───────────────────────── one mission ─────────────────────────

function MissionPanel({ mission, busy, error, setError, actions, onOpenMission }) {
  const info = statusInfo(mission.status);
  const ctl = controlsFor(mission);
  const prog = progressOf(mission.steps);
  const planApproval = mission.pendingApprovals?.find((a) => a.gate === 'plan') || (mission.status === 'awaiting_plan_approval' ? mission.pendingApproval : null);
  const gates = (mission.pendingApprovals || []).filter((a) => a.gate !== 'plan');
  const showSteps = mission.steps.length > 0 && !(mission.status === 'awaiting_plan_approval');

  return (
    <div className="space-y-4 max-w-4xl">
      <header className={`${card} p-4 space-y-2`}>
        <div className="flex flex-wrap items-start gap-2">
          <h2 className="flex-1 min-w-[200px] text-lg font-extrabold break-words">{mission.goal}</h2>
          <Chip tone={info.tone}>{isLive(mission.status) ? <Loader2 className="w-3 h-3 animate-spin" /> : null}{info.label}</Chip>
        </div>
        <VersionBar mission={mission} onOpen={onOpenMission} />
        {mission.steps.length > 0 && mission.status !== 'awaiting_plan_approval' ? (
          <div>
            <div className="h-2 rounded-full bg-[var(--rx-soft)] overflow-hidden" role="progressbar" aria-valuenow={prog.percent} aria-valuemin={0} aria-valuemax={100} aria-label="Progress">
              <div className="h-full bg-[var(--rx-green)] transition-all" style={{ width: `${prog.percent}%` }} />
            </div>
            <div className="text-xs text-[var(--rx-muted)] mt-1">{prog.done} of {prog.total} steps done</div>
          </div>
        ) : null}
        <div className="flex flex-wrap gap-2">
          {ctl.canStart ? <button type="button" className={btnPrimary} disabled={busy} onClick={actions.start}><Play className="w-4 h-4" /> Start the team</button> : null}
          {ctl.canPause ? <button type="button" className={btnPlain} disabled={busy} onClick={actions.pause}><Pause className="w-4 h-4" /> Pause</button> : null}
          {ctl.canResume ? <button type="button" className={btnPrimary} disabled={busy} onClick={actions.resume}><Play className="w-4 h-4" /> Resume</button> : null}
          {ctl.canRetry ? <button type="button" className={btnPrimary} disabled={busy} onClick={actions.retry}><RefreshCw className="w-4 h-4" /> Try the stuck steps again</button> : null}
          {ctl.canCancel ? <button type="button" className={btnPlain} disabled={busy} onClick={actions.cancel}><X className="w-4 h-4" /> Cancel</button> : null}
          {ctl.canDelete ? <button type="button" className={btnPlain} disabled={busy} onClick={actions.remove}><Trash2 className="w-4 h-4" /> Delete</button> : null}
          {mission.steps.some((s) => s.output) ? <button type="button" className={btnPlain} onClick={() => downloadReport(mission)}><Download className="w-4 h-4" /> Report</button> : null}
        </div>
        {mission.status === 'plan_failed' || mission.status === 'needs_attention' ? <Alert>{mission.error}</Alert> : null}
      </header>

      <Alert onClose={() => setError('')}>{error}</Alert>

      {mission.status === 'planning' ? <div className={`${card} p-4 flex items-center gap-2 text-sm`}><Loader2 className="w-4 h-4 animate-spin" /> The leader is working out a plan…</div> : null}
      {mission.status === 'clarifying' ? <QuestionsCard key={mission.updated_at} mission={mission} busy={busy} onAnswer={actions.answer} /> : null}
      {planApproval ? <PlanCard key={planApproval.id} mission={mission} approval={planApproval} busy={busy} onDecide={actions.decide} /> : null}
      {gates.map((a) => <ApprovalCard key={a.id} mission={mission} approval={a} busy={busy} onDecide={actions.decide} />)}

      <FilesCard mission={mission} />
      <UpdateCard mission={mission} busy={busy} onSubmit={actions.followUp} />

      {showSteps ? (
        <section aria-label="Steps">
          <h3 className="text-sm font-bold mb-2">Steps</h3>
          <ul className="space-y-2">{mission.steps.map((s) => <StepRow key={s.id} step={s} />)}</ul>
        </section>
      ) : null}
      {showSteps && mission.status !== 'planning' ? <TeamPanel mission={mission} /> : null}
      <LlmStatsCard refreshKey={`${mission.id}:${mission.status}`} />
      <Activity events={mission.events || []} />
    </div>
  );
}

// ───────────────────────── the screen ─────────────────────────

// `fixedTeamId`: shown inside one team's page (the team picker and "+ Team" are hidden).
export default function MissionControlView({ agents = [], initialTeamId = null, fixedTeamId = null, initialMissionId = null, teamsVersion = 0, onCreateTeam = null, onTeamsChanged = null }) {
  const [teams, setTeams] = useState([]);
  const [teamId, setTeamId] = useState(fixedTeamId);
  const [missions, setMissions] = useState([]);
  const [missionId, setMissionId] = useState(initialMissionId);
  const [mission, setMission] = useState(null);
  const [goal, setGoal] = useState('');
  const [creatingTeam, setCreatingTeam] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const inflight = useRef(false);

  const team = teams.find((t) => t.id === teamId) || null;

  const loadTeams = useCallback(async () => {
    try {
      const { teams: list } = await call('GET', '/teams');
      setTeams(list);
      if (fixedTeamId) { setTeamId(fixedTeamId); return; }
      setTeamId((cur) => (cur && list.some((t) => t.id === cur) ? cur
        : initialTeamId && list.some((t) => t.id === initialTeamId) ? initialTeamId : list[0]?.id || null));
    } catch (err) { setError(err.message); } finally { setLoaded(true); }
  }, [initialTeamId, fixedTeamId]);
  const loadMissions = useCallback(async (id) => {
    if (!id) { setMissions([]); return; }
    try { setMissions((await call('GET', `/missions?teamId=${encodeURIComponent(id)}`)).missions); } catch (_) { /* keep the old list */ }
  }, []);
  const loadMission = useCallback(async (id) => {
    if (!id || inflight.current) return;
    inflight.current = true;
    try { setMission((await call('GET', `/missions/${id}`)).mission); } catch (err) { if (/not found/i.test(err.message)) { setMission(null); setMissionId(null); } } finally { inflight.current = false; }
  }, []);

  useEffect(() => { loadTeams(); }, [loadTeams, teamsVersion]);
  useEffect(() => { if (initialTeamId) setTeamId(initialTeamId); }, [initialTeamId]);
  const firstLoad = useRef(true);
  useEffect(() => {
    loadMissions(teamId);
    // keep a mission opened by a link on the very first load; any later team change starts clean
    if (firstLoad.current && initialMissionId) { firstLoad.current = false; return; }
    firstLoad.current = false;
    setMissionId(null); setMission(null);
  }, [teamId, loadMissions]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setMission((cur) => (cur && cur.id === missionId ? cur : null)); if (missionId) loadMission(missionId); }, [missionId, loadMission]);

  // keep the open mission fresh while anything can still change
  const settled = !!mission && isTerminal(mission.status) && !attentionOf(mission);
  useEffect(() => {
    if (!missionId || settled) return undefined;
    const t = setInterval(() => { loadMission(missionId); }, 2000);
    return () => clearInterval(t);
  }, [missionId, settled, loadMission]);
  useEffect(() => { if (mission) loadMissions(teamId); }, [mission?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (fn) => {
    setBusy(true); setError('');
    try { return await fn(); } catch (err) { setError(err.message); return null; } finally { setBusy(false); }
  };

  const sendGoal = (e) => {
    e.preventDefault();
    if (!team || !goal.trim()) return;
    run(async () => {
      const text = goal;
      setGoal('');
      const { mission: m } = await call('POST', '/missions', { teamId: team.id, goal: text });
      setMission(m); setMissionId(m.id); loadMissions(team.id);
    });
  };

  const actions = useMemo(() => {
    const id = missionId;
    const apply = (fn) => run(async () => { const r = await fn(); if (r?.mission) setMission(r.mission); loadMissions(teamId); });
    return {
      start: () => apply(() => call('POST', `/missions/${id}/start`)),
      pause: () => apply(() => call('POST', `/missions/${id}/pause`)),
      resume: () => apply(() => call('POST', `/missions/${id}/resume`)),
      cancel: () => apply(() => call('POST', `/missions/${id}/cancel`)),
      retry: () => apply(() => call('POST', `/missions/${id}/retry`)),
      remove: () => run(async () => { await call('DELETE', `/missions/${id}`); setMission(null); setMissionId(null); loadMissions(teamId); }),
      // an update is a NEW mission (it shares the files), so open it
      followUp: (change) => run(async () => { const r = await call('POST', `/missions/${id}/follow-up`, { change }); setMission(r.mission); setMissionId(r.mission.id); loadMissions(teamId); }),
      answer: (answers) => apply(() => call('POST', `/missions/${id}/answers`, { answers })),
      decide: (d) => apply(() => (d.kind === 'plan'
        ? call('POST', `/missions/${id}/plan-approval`, { decision: d.decision, feedback: d.feedback })
        : call('POST', `/missions/${id}/approvals/${d.approvalId}`, { decision: d.decision, feedback: d.feedback, stepIdxs: d.stepIdxs })))
    };
  }, [missionId, teamId]); // eslint-disable-line react-hooks/exhaustive-deps

  const attention = (m) => (m.status === 'clarifying' || m.status === 'awaiting_plan_approval' || m.status === 'awaiting_action_approval' || m.status === 'awaiting_milestone');

  return (
    <div className="h-full min-h-0 flex gap-4" style={{ color: 'var(--rx-ink)' }}>
      {/* left: teams and their missions */}
      <aside className="w-72 shrink-0 flex flex-col gap-3 overflow-y-auto" aria-label="Teams and missions">
        {fixedTeamId ? null : (
          <div className="flex items-center gap-2">
            <Rocket className="w-5 h-5 text-[var(--rx-green)]" />
            <h1 className="text-lg font-extrabold flex-1">Missions</h1>
            <button type="button" className={btnPlain} onClick={() => (onCreateTeam ? onCreateTeam() : setCreatingTeam(true))} aria-label="New team"><Plus className="w-4 h-4" /> Team</button>
          </div>
        )}

        {creatingTeam ? (
          <NewTeamForm agents={agents} onCancel={() => setCreatingTeam(false)} onCreated={async (t) => { setCreatingTeam(false); await loadTeams(); setTeamId(t.id); }} />
        ) : null}

        {loaded && teams.length === 0 && !creatingTeam ? (
          <div className={`${card} p-4 text-sm space-y-2`}>
            <Users className="w-6 h-6 text-[var(--rx-muted)]" />
            <div className="font-bold">Build your first team</div>
            <div className="text-[var(--rx-muted)]">Pick a few specialists. Then give the leader a task and the team does the work, asking you at the important moments.</div>
            <button type="button" className={btnPrimary} onClick={() => (onCreateTeam ? onCreateTeam() : setCreatingTeam(true))}><Plus className="w-4 h-4" /> Create a team</button>
          </div>
        ) : null}

        {teams.length > 0 && !fixedTeamId ? (
          <select className={field} value={teamId || ''} onChange={(e) => setTeamId(e.target.value)} aria-label="Active team">
            {teams.map((t) => <option key={t.id} value={t.id}>{t.name} ({t.members.length})</option>)}
          </select>
        ) : null}
        {team ? (
          <div className="text-xs text-[var(--rx-muted)] px-1 space-y-1.5">
            <div>Leader: {team.leader_slug} · {team.members.map((m) => m.name || m.slug).join(', ')}</div>
            <label className="flex items-center gap-2">
              <span className="shrink-0 font-semibold">Reviewer</span>
              <select
                className={`${field} !py-1 text-xs`}
                aria-label="Quality reviewer"
                value={team.supervisor_slug || ''}
                onChange={(e) => run(async () => { await call('PUT', `/teams/${team.id}`, { supervisor: e.target.value || null }); await loadTeams(); onTeamsChanged?.(); })}
              >
                <option value="">None: steps are not checked</option>
                {agents.filter((a) => a.slug && a.slug !== 'ruxt' && a.slug !== 'packages').map((a) => <option key={a.slug} value={a.slug}>{a.name}</option>)}
              </select>
            </label>
          </div>
        ) : null}

        {team ? (
          <>
            <button type="button" className={btnPrimary} onClick={() => { setMissionId(null); setMission(null); }}><Plus className="w-4 h-4" /> New task</button>
            <ul className="space-y-1.5">
              {missions.map((m) => {
                const info = statusInfo(m.status);
                return (
                  <li key={m.id}>
                    <button type="button" onClick={() => setMissionId(m.id)} className={`w-full text-left rounded-xl border px-3 py-2 cursor-pointer transition ${m.id === missionId ? 'border-[var(--rx-green)] bg-[var(--rx-soft)]' : 'border-[var(--rx-line)] hover:bg-[var(--rx-soft)]'}`}>
                      <div className="text-sm font-semibold line-clamp-2 break-words">{m.goal}</div>
                      <div className="mt-1 flex items-center gap-1.5"><Chip tone={info.tone}>{info.label}</Chip>{attention(m) ? <span className="w-2 h-2 rounded-full bg-amber-500" aria-label="Needs you" /> : null}</div>
                    </button>
                  </li>
                );
              })}
              {missions.length === 0 ? <li className="text-sm text-[var(--rx-muted)] px-1">No tasks yet for this team.</li> : null}
            </ul>
          </>
        ) : null}
      </aside>

      {/* main */}
      <main className="flex-1 min-w-0 overflow-y-auto pr-1">
        {!team ? (
          <div className="h-full flex items-center justify-center text-[var(--rx-muted)] text-sm">Create a team to get started.</div>
        ) : mission ? (
          <MissionPanel mission={mission} busy={busy} error={error} setError={setError} actions={actions} onOpenMission={setMissionId} />
        ) : missionId ? (
          <div className="flex items-center gap-2 text-sm text-[var(--rx-muted)]"><RefreshCw className="w-4 h-4 animate-spin" /> Loading…</div>
        ) : (
          <form onSubmit={sendGoal} className="max-w-3xl space-y-3">
            <h2 className="text-2xl font-extrabold">What should {team.name} do?</h2>
            <p className="text-sm text-[var(--rx-muted)]">Tell the leader your goal in plain words. The leader asks questions if needed, plans the work with the team, and shows you the plan before anything starts.</p>
            <textarea className={`${field} text-base`} rows={5} value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="Example: Build a landing page for my car rental business, with a booking form." aria-label="Task for the team leader" disabled={busy} />
            <Alert onClose={() => setError('')}>{error}</Alert>
            <button type="submit" className={btnPrimary} disabled={busy || goal.trim().length < 3}>
              {busy ? <><Loader2 className="w-4 h-4 animate-spin" /> The leader is planning…</> : <><Send className="w-4 h-4" /> Give it to the leader</>}
            </button>
          </form>
        )}
      </main>
    </div>
  );
}

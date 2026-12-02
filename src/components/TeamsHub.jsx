import React, { useCallback, useEffect, useState } from 'react';
import { ArrowLeft, LayoutGrid, FolderOpen, Users, ExternalLink, AlertTriangle, RefreshCw, FileText, MessageCircle } from 'lucide-react';
import { LlmStatsCard } from './MissionControlView.jsx';
import TeamChat from './TeamChat.jsx';
import { BOARD_COLUMNS, groupBoard, stepInfo, statusInfo, workspaceUrl } from '../lib/missionUi.js';

// One team's page: its missions, board, files and members, all in one place.

const BASE = '/api/teams-flow';
async function get(url) {
  const res = await fetch(`${BASE}${url}`);
  let json = null;
  try { json = await res.json(); } catch (_) { /* not json */ }
  if (!res.ok || json?.success === false) throw new Error(json?.error || `Request failed (${res.status})`);
  return json;
}

const card = 'rounded-2xl border border-[var(--rx-line)] bg-[var(--rx-card)]';
const TONE = {
  ok: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-300',
  busy: 'bg-sky-500/15 text-sky-600 dark:text-sky-300',
  you: 'bg-amber-500/20 text-amber-700 dark:text-amber-300',
  bad: 'bg-red-500/15 text-red-600 dark:text-red-300',
  idle: 'bg-[var(--rx-soft)] text-[var(--rx-muted)]'
};

export const TABS = [
  { key: 'chat', label: 'Chat', icon: MessageCircle },
  { key: 'board', label: 'Board', icon: LayoutGrid },
  { key: 'files', label: 'Files', icon: FolderOpen },
  { key: 'members', label: 'Members', icon: Users }
];

/** Loads a read-only list for a tab and refreshes it every few seconds while the tab is open. */
function useLive(path, every = 4000) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try { setData(await get(path)); setError(''); } catch (err) { setError(err.message); }
  }, [path]);
  useEffect(() => {
    setData(null);
    load();
    const t = setInterval(load, every);
    return () => clearInterval(t);
  }, [load, every]);
  return { data, error, reload: load };
}

function Problem({ children }) {
  return children ? (
    <div role="alert" className="flex items-center gap-2 rounded-xl border border-red-500/40 bg-red-500/10 text-red-600 dark:text-red-300 px-3 py-2 text-sm">
      <AlertTriangle className="w-4 h-4 shrink-0" /> {children}
    </div>
  ) : null;
}

function BoardTab({ teamId, onOpenMission }) {
  const { data, error } = useLive(`/teams/${encodeURIComponent(teamId)}/board`);
  if (!data) return error ? <Problem>{error}</Problem> : <div className="flex items-center gap-2 text-sm text-[var(--rx-muted)]"><RefreshCw className="w-4 h-4 animate-spin" /> Loading…</div>;
  if (!data.cards.length) return <div className={`${card} p-6 text-sm text-[var(--rx-muted)]`}>Nothing on the board yet. Give the team a task in the Missions tab and its steps will show up here.</div>;
  const cols = groupBoard(data.cards);
  return (
    <div className="space-y-2">
      <p className="text-xs text-[var(--rx-muted)]">The team moves these cards by itself. Click a card to open its mission.</p>
      <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
        {BOARD_COLUMNS.map((c) => (
          <section key={c.key} className="rounded-2xl bg-[var(--rx-soft)] p-2.5 space-y-2 min-h-[120px]" aria-label={c.label}>
            <h3 className="text-xs font-extrabold uppercase tracking-wide text-[var(--rx-muted)] px-1">{c.label} <span className="font-mono">{cols[c.key].length}</span></h3>
            {cols[c.key].map((s) => {
              const info = stepInfo(s.status);
              return (
                <button key={s.id} type="button" onClick={() => onOpenMission(s.mission_id)} className={`${card} w-full text-left p-2.5 hover:border-[var(--rx-green)] transition cursor-pointer`}>
                  <div className="text-sm font-semibold break-words">{s.title}</div>
                  <div className="text-[11px] text-[var(--rx-muted)] mt-0.5 line-clamp-1">{s.mission_goal}</div>
                  <div className="mt-1.5 flex items-center gap-1.5 flex-wrap">
                    <span className="text-[11px] text-[var(--rx-muted)]">{s.assignee_slug}</span>
                    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold ${TONE[info.tone]}`}>
                      {s.status === 'running' ? <span className="w-1.5 h-1.5 rounded-full bg-sky-500 animate-pulse" aria-hidden="true" /> : null}
                      {info.label}
                    </span>
                  </div>
                </button>
              );
            })}
          </section>
        ))}
      </div>
    </div>
  );
}

function FilesTab({ teamId, onOpenMission }) {
  const { data, error } = useLive(`/teams/${encodeURIComponent(teamId)}/files`, 8000);
  if (!data) return error ? <Problem>{error}</Problem> : <div className="flex items-center gap-2 text-sm text-[var(--rx-muted)]"><RefreshCw className="w-4 h-4 animate-spin" /> Loading…</div>;
  if (!data.missions.length) return <div className={`${card} p-6 text-sm text-[var(--rx-muted)]`}>The team has not made any files yet. Websites and documents it builds will be listed here.</div>;
  return (
    <div className="space-y-3">
      {data.missions.map((m) => (
        <section key={m.missionId} className={`${card} p-4 space-y-2`}>
          <div className="flex items-start gap-2 flex-wrap">
            <div className="flex-1 min-w-0">
              <div className="font-bold text-sm break-words">{m.goal}</div>
              <div className="text-[11px] text-[var(--rx-muted)]">{statusInfo(m.status).label} · {m.files.length} file{m.files.length === 1 ? '' : 's'}</div>
            </div>
            {m.entry ? (
              <a href={workspaceUrl(m.missionId, m.entry)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 px-3 min-h-[34px] rounded-xl bg-[var(--rx-green)] text-white text-sm font-semibold hover:opacity-90">
                <ExternalLink className="w-4 h-4" /> Open the website
              </a>
            ) : null}
            <button type="button" onClick={() => onOpenMission(m.missionId)} className="px-3 min-h-[34px] rounded-xl border border-[var(--rx-line)] text-sm font-semibold hover:bg-[var(--rx-soft)] cursor-pointer">Open mission</button>
          </div>
          <ul className="grid grid-cols-1 sm:grid-cols-2 gap-1">
            {m.files.map((f) => (
              <li key={f.path}>
                <a href={workspaceUrl(m.missionId, f.path)} target="_blank" rel="noreferrer" className="flex items-center gap-1.5 text-sm px-2 py-1 rounded-lg hover:bg-[var(--rx-soft)] break-all">
                  <FileText className="w-3.5 h-3.5 shrink-0 text-[var(--rx-muted)]" /> <span className="flex-1">{f.path}</span>
                  <span className="text-[10px] text-[var(--rx-muted)] font-mono">{f.bytes} B</span>
                </a>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function MembersTab({ team, agents, getAgentAvatar, onTeamsChanged }) {
  const [reviewerError, setReviewerError] = useState('');
  const setReviewer = async (slug) => {
    setReviewerError('');
    try {
      const res = await fetch(`${BASE}/teams/${encodeURIComponent(team.id)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ supervisor: slug || null }) });
      const json = await res.json().catch(() => null);
      if (!res.ok || json?.success === false) throw new Error(json?.error || `Request failed (${res.status})`);
      onTeamsChanged?.();
    } catch (e) { setReviewerError(e.message); }
  };
  const slugs = (team.agentSlugs || []).filter((s) => s !== 'ruxt');
  const find = (slug) => agents.find((a) => a.slug === slug) || { slug, name: slug, role: 'Specialist' };
  const reviewer = team.supervisor ? find(team.supervisor) : null;
  return (
    <div className="space-y-3 max-w-3xl">
      {team.description ? <p className="text-sm text-[var(--rx-muted)]">{team.description}</p> : null}
      <ul className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <li className={`${card} p-3 flex items-center gap-2.5`}>
          <img src={getAgentAvatar('ruxt')} alt="" className="w-9 h-9 rounded-full object-cover" />
          <div><div className="font-bold text-sm">RuXt</div><div className="text-xs text-[var(--rx-muted)]">Team leader: plans and manages the work</div></div>
        </li>
        {slugs.map((slug) => {
          const a = find(slug);
          return (
            <li key={slug} className={`${card} p-3 flex items-center gap-2.5`}>
              <img src={a.avatar || getAgentAvatar(slug)} alt="" className="w-9 h-9 rounded-full object-cover" onError={(e) => { e.target.src = getAgentAvatar(slug); }} />
              <div className="min-w-0"><div className="font-bold text-sm truncate">{a.name}</div><div className="text-xs text-[var(--rx-muted)] truncate">{a.role || 'Specialist'}</div></div>
            </li>
          );
        })}
      </ul>
      <label className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-semibold">Quality reviewer (checks every step)</span>
        <select className="rounded-xl border border-[var(--rx-line)] bg-[var(--rx-bg)] text-[var(--rx-ink)] px-3 py-2 text-sm" aria-label="Quality reviewer" value={team.supervisor || ''} onChange={(e) => setReviewer(e.target.value)}>
          <option value="">None: steps are not checked</option>
          {agents.filter((a) => a.slug && a.slug !== 'ruxt' && a.slug !== 'packages').map((a) => <option key={a.slug} value={a.slug}>{a.name}</option>)}
        </select>
      </label>
      <Problem>{reviewerError}</Problem>
      <LlmStatsCard refreshKey={team.id} />
    </div>
  );
}

export default function TeamsHub({ team, agents = [], initialTab = 'chat', initialMissionId = null, teamsVersion = 0, attention = null, onBack, onTeamsChanged, onDelete, getAgentAvatar }) {
  const [tab, setTab] = useState(TABS.some((t) => t.key === initialTab) ? initialTab : 'chat');
  const [focus, setFocus] = useState(initialMissionId ? { id: initialMissionId, n: 0 } : null); // a project to show in the chat
  const need = attention?.perTeam?.[team.id] || 0;

  const openMission = (id) => { setFocus((f) => ({ id, n: (f?.n || 0) + 1 })); setTab('chat'); };

  return (
    <div className="h-full min-h-0 flex flex-col gap-3" style={{ color: 'var(--rx-ink)' }}>
      <header className="flex items-center gap-3 flex-wrap">
        <button type="button" onClick={onBack} className="inline-flex items-center gap-1.5 px-3 min-h-[38px] rounded-xl border border-[var(--rx-line)] text-sm font-semibold hover:bg-[var(--rx-soft)] cursor-pointer" aria-label="Back to all teams">
          <ArrowLeft className="w-4 h-4" /> Teams
        </button>
        <div className="min-w-0 flex-1">
          <h1 className="text-xl font-extrabold truncate">{team.title}</h1>
          <div className="text-xs text-[var(--rx-muted)]">{(team.agentSlugs || []).filter((s) => s !== 'ruxt').length} specialists, led by RuXt{need ? ` · ${need} need${need === 1 ? 's' : ''} you` : ''}</div>
        </div>
        {onDelete ? <button type="button" onClick={onDelete} className="px-3 min-h-[38px] rounded-xl text-sm font-semibold text-red-600 hover:bg-red-500/10 cursor-pointer">Remove team</button> : null}
      </header>

      <div className="flex items-center gap-1 border-b border-[var(--rx-line)]">
      <nav className="flex gap-1 flex-1 min-w-0" role="tablist" aria-label="Team sections">
        {TABS.map((t) => {
          const Icon = t.icon;
          const on = tab === t.key;
          return (
            <button key={t.key} type="button" role="tab" aria-selected={on} onClick={() => setTab(t.key)}
              className={`inline-flex items-center gap-1.5 px-3.5 min-h-[40px] text-sm font-semibold border-b-2 -mb-px cursor-pointer transition ${on ? 'border-[var(--rx-green)] text-[var(--rx-ink)]' : 'border-transparent text-[var(--rx-muted)] hover:text-[var(--rx-ink)]'}`}>
              <Icon className="w-4 h-4" /> {t.label}
              {t.key === 'chat' && need ? <span className="ml-1 px-1.5 rounded-full bg-amber-500 text-white text-[10px] font-bold">{need}</span> : null}
            </button>
          );
        })}
      </nav>
      </div>

      <div className={`flex-1 min-h-0 ${tab === 'chat' ? 'overflow-hidden' : 'overflow-y-auto'}`}>
        {tab === 'chat' ? (
          <TeamChat team={team} getAgentAvatar={getAgentAvatar} focusMission={focus} />
        ) : tab === 'board' ? <BoardTab teamId={team.id} onOpenMission={openMission} />
          : tab === 'files' ? <FilesTab teamId={team.id} onOpenMission={openMission} />
            : <MembersTab team={team} agents={agents} getAgentAvatar={getAgentAvatar} onTeamsChanged={onTeamsChanged} />}
      </div>
    </div>
  );
}

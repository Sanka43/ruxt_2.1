// Pure helpers for the Mission Control screen (no React, so they can be unit-tested).

/** Plain-language status, with a tone the UI turns into a colour. */
const STATUS = {
  planning:                { label: 'Leader is planning', tone: 'busy' },
  clarifying:              { label: 'Leader has questions', tone: 'you' },
  awaiting_plan_approval:  { label: 'Plan needs your OK', tone: 'you' },
  approved:                { label: 'Ready to start', tone: 'ok' },
  running:                 { label: 'Team is working', tone: 'busy' },
  awaiting_action_approval:{ label: 'Waiting for your decision', tone: 'you' },
  awaiting_milestone:      { label: 'Finished: review the work', tone: 'you' },
  paused:                  { label: 'Paused', tone: 'idle' },
  done:                    { label: 'Done', tone: 'ok' },
  needs_attention:         { label: 'Needs attention', tone: 'bad' },
  plan_failed:             { label: 'Could not plan', tone: 'bad' },
  rejected:                { label: 'Rejected', tone: 'idle' },
  cancelled:               { label: 'Cancelled', tone: 'idle' }
};
export const statusInfo = (status) => STATUS[status] || { label: String(status || 'unknown'), tone: 'idle' };

const STEP = {
  pending:           { label: 'Waiting', tone: 'idle' },
  ready:             { label: 'Ready', tone: 'idle' },
  running:           { label: 'Working', tone: 'busy' },
  awaiting_approval: { label: 'Needs your OK', tone: 'you' },
  done:              { label: 'Done', tone: 'ok' },
  failed:            { label: 'Failed', tone: 'bad' },
  blocked:           { label: 'Blocked', tone: 'bad' },
  rejected:          { label: 'Rejected', tone: 'bad' },
  skipped:           { label: 'Skipped', tone: 'idle' },
  cancelled:         { label: 'Cancelled', tone: 'idle' }
};
export const stepInfo = (status) => STEP[status] || { label: String(status || ''), tone: 'idle' };

/** Statuses that change by themselves, so the screen keeps asking the server. */
const LIVE = new Set(['planning', 'running']);
export const isLive = (status) => LIVE.has(status);
/** Finished for good: nothing more to do except read it. */
export const isTerminal = (status) => ['done', 'rejected', 'cancelled', 'plan_failed', 'needs_attention'].includes(status);

/** Which controls make sense for this mission right now. */
export function controlsFor(mission) {
  const s = mission?.status;
  return {
    canStart: s === 'approved',
    canPause: s === 'running' || s === 'awaiting_action_approval',
    canResume: s === 'paused',
    canCancel: !!s && !['done', 'cancelled', 'rejected', 'needs_attention', 'plan_failed'].includes(s),
    canDelete: ['done', 'rejected', 'cancelled', 'plan_failed', 'needs_attention'].includes(s),
    canRetry: s === 'needs_attention' && (mission.steps || []).some((x) => ['failed', 'blocked', 'rejected'].includes(x.status))
  };
}

/** Where a file the team made can be opened in the browser (served in a sandbox by the server). */
export function workspaceUrl(missionId, relPath) {
  return `/api/teams-flow/missions/${encodeURIComponent(missionId)}/workspace/${String(relPath).split('/').map(encodeURIComponent).join('/')}`;
}

/** "after 1, 2" for a step, using 1-based numbers like people count. */
export function dependsLabel(step) {
  const deps = Array.isArray(step?.depends_on) ? step.depends_on : Array.isArray(step?.dependsOn) ? step.dependsOn : [];
  return deps.length ? `after ${deps.map((d) => d + 1).join(', ')}` : 'can start now';
}

export function progressOf(steps = []) {
  const total = steps.length;
  const done = steps.filter((s) => s.status === 'done').length;
  return { done, total, percent: total ? Math.round((done / total) * 100) : 0 };
}

/** What the leader needs the user to look at first. */
export function attentionOf(mission) {
  if (!mission) return null;
  const list = mission.pendingApprovals?.length ? mission.pendingApprovals : (mission.pendingApproval ? [mission.pendingApproval] : []);
  if (mission.status === 'clarifying') return { kind: 'questions', count: mission.questions?.length || 0 };
  if (list.length) return { kind: list[0].gate, count: list.length };
  return null;
}

/** The decisions each gate offers, with the words shown on the buttons. */
export const GATE_OPTIONS = {
  plan:      [{ decision: 'approve', label: 'Approve plan', primary: true }, { decision: 'revise', label: 'Ask for changes', needsNote: true }, { decision: 'reject', label: 'Reject' }],
  action:    [{ decision: 'approve', label: 'Allow it', primary: true }, { decision: 'reject', label: 'Do not do this' }],
  review:    [{ decision: 'accept', label: 'Accept as it is', primary: true }, { decision: 'retry', label: 'Try again', needsNote: false }, { decision: 'skip', label: 'Skip this step' }],
  milestone: [{ decision: 'approve', label: 'Approve the work', primary: true }, { decision: 'revise', label: 'Send back for changes', needsNote: true }, { decision: 'reject', label: 'Reject' }]
};

const AGENT_STATE = {
  working:   { label: 'Working', tone: 'busy' },
  needs_you: { label: 'Needs you', tone: 'you' },
  stuck:     { label: 'Stuck', tone: 'bad' },
  waiting:   { label: 'Waiting', tone: 'idle' },
  done:      { label: 'Done', tone: 'ok' }
};
export const agentStateInfo = (state) => AGENT_STATE[state] || { label: String(state || ''), tone: 'idle' };

/** Questions a person can ask a teammate with one click. */
export const QUICK_QUESTIONS = ['Where are you right now?', 'What did you finish?', 'Did you hit any problems?'];

/** v1, v2 ... of a project, with which one is open and which one is still being worked on. */
export function versionsInfo(mission) {
  return (mission?.versions || []).map((v) => ({ ...v, current: v.id === mission.id, active: !isTerminal(v.status) }));
}

// ── the team chat ──

export const COVERAGE_LABELS = {
  goal: 'Goal', deliverables: 'What to deliver', features: 'Key features', audience: 'Who it is for',
  tech: 'Technology', style: 'Look and feel', success: 'Done when'
};
export const COVERAGE_ORDER = Object.keys(COVERAGE_LABELS);

/** One line per area for the project idea card: a tick, a guess, or still open. */
export function coverageRows(coverage) {
  return COVERAGE_ORDER.map((key) => {
    const c = coverage?.[key] || { state: 'unknown', value: '' };
    return { key, label: COVERAGE_LABELS[key], state: c.state, value: c.value || '', mark: c.state === 'known' ? '✓' : c.state === 'assumed' ? '~' : c.state === 'na' ? '–' : '○' };
  });
}

/** The answer chips are only offered on the leader's LAST message, and only while nobody has replied yet. */
export function chipsFor(messages) {
  // a talk with one teammate (@mention) does not take the leader's answer chips away
  const own = (messages || []).filter((m) => !m.agent);
  const last = own[own.length - 1];
  return last && last.role === 'leader' && Array.isArray(last.options) && last.options.length ? { id: last.id, options: last.options, multi: !!last.multi } : null;
}

/** Chat text for a multi-pick: the chosen labels in the order they were offered. */
export function joinChoices(options, chosen) {
  return options.map((o) => o.label).filter((l) => chosen.includes(l)).join(', ');
}

/** The few events worth a line in the chat while the team works. */
const FEED_TYPES = new Set(['step_started', 'step_done', 'step_blocked', 'step_failed', 'review_revise', 'files_saved', 'waiting_for_you', 'milestone_ready', 'finished', 'needs_attention', 'started', 'plan_ready']);
export function feedEvents(events, limit = 5) {
  return (events || []).filter((e) => FEED_TYPES.has(e.type)).slice(-limit);
}

/** Board columns on the team's Board tab, in order. */
export const BOARD_COLUMNS = [
  { key: 'waiting', label: 'Waiting' },
  { key: 'working', label: 'Working' },
  { key: 'you', label: 'Needs you' },
  { key: 'done', label: 'Done' }
];

/** Which column a step card sits in. Problems stay visible in Done, shown red, so they are not lost. */
export function boardColumnOf(card) {
  const s = card?.status;
  if (s === 'awaiting_approval') return 'you';
  if (s === 'running') return 'working';
  if (['done', 'failed', 'blocked', 'rejected', 'skipped'].includes(s)) return 'done';
  // a step that is waiting while its mission is asking the user something: the mission needs them, not the step
  return 'waiting';
}

export function groupBoard(cards = []) {
  const out = Object.fromEntries(BOARD_COLUMNS.map((c) => [c.key, []]));
  for (const c of cards) out[boardColumnOf(c)].push(c);
  return out;
}

/** "2 need you" style line for a team card on the My teams list. */
export function teamActivityLabel(teamId, att) {
  const need = att?.perTeam?.[teamId] || 0;
  const busy = att?.working?.[teamId] || 0;
  if (need) return { tone: 'you', text: `${need} need${need === 1 ? 's' : ''} you` };
  if (busy) return { tone: 'busy', text: `${busy} working` };
  return null;
}

/** The finished work as one Markdown file the user can save. */
export function buildReportMarkdown(mission) {
  if (!mission) return '';
  const steps = mission.steps || [];
  const { done, total } = progressOf(steps);
  const lines = [`# ${mission.goal}`, ''];
  if (mission.summary) lines.push(mission.summary, '');
  lines.push(`**Result:** ${done} of ${total} steps finished`, '');
  for (const s of steps) {
    lines.push(`## ${s.idx + 1}. ${s.title} (${s.assignee_slug}) - ${stepInfo(s.status).label}${s.review_score != null ? ` - review ${s.review_score}/100` : ''}`);
    if (s.error) lines.push(`_${s.error}_`);
    if (s.review_critique) lines.push(`Review: ${s.review_critique}`);
    if (s.output) lines.push('', s.output);
    if (s.artifact_path) lines.push('', `File: ${s.artifact_path}`);
    lines.push('');
  }
  return lines.join('\n');
}

/** Short timestamp for the activity list. */
export function timeLabel(value) {
  if (!value) return '';
  const d = new Date(String(value).includes('T') ? value : `${String(value).replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

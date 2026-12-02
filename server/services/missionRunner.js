import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import db from '../db.js';
import { runRealStep, missionDir } from './stepRunner.js';
import { MissionError, getMission, getTeam, logEvent } from './missionService.js';
import { reviewStepOutput, routeFeedback } from './missionReview.js';
import { extractFiles, writeFiles, stripFileBlocks, parseStatus, workspaceSnapshot } from './missionFiles.js';
import { recordExperience, addMemory } from './agentMemory.js';

/**
 * Team Action Flow, part 2: the team does the approved plan.
 *
 *  - Steps whose dependencies are done run in parallel (up to MAX_PARALLEL), each by its real agent
 *    (persona + tools + approvals), and get the REAL output of the steps they depend on.
 *  - Gate 2: a step the leader marked requiresApproval waits for the user's yes before it runs.
 *  - A failing step is retried once; after that it fails and the steps that depend on it are skipped.
 *  - pause / resume / cancel; a restart puts running missions on "paused" so nothing runs by surprise.
 * Quality review (supervisor) and the milestone gate are the next phase.
 */

const MAX_PARALLEL = 3;
const MAX_ATTEMPTS = 2;
const MAX_REVIEW_ROUNDS = 2;   // the supervisor may send a step back this many times
const MAX_MILESTONE_ROUNDS = 3; // the user may send finished work back this many times
const ACTIVE = new Set(['running']);

const driving = new Map(); // missionId -> Promise of the running drive loop
const wakers = new Map();  // missionId -> fn that wakes the loop (an approval arrived)

const parseJson = (s, f) => { try { return s ? JSON.parse(s) : f; } catch (_) { return f; } };
const setMissionStatus = (id, status, error = null) =>
  db.prepare('UPDATE missions SET status = ?, error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(status, error, id);
const missionRow = (id) => db.prepare('SELECT * FROM missions WHERE id = ?').get(id);
const stepRows = (id) => db.prepare('SELECT * FROM mission_steps WHERE mission_id = ? ORDER BY idx ASC').all(id);
const setStep = (id, fields) => {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE mission_steps SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => fields[k]), id);
};
const depsOf = (s) => parseJson(s.depends_on, []);

function need(id, ...statuses) {
  const m = missionRow(id);
  if (!m) throw new MissionError('Mission not found', 404);
  if (!statuses.includes(m.status)) throw new MissionError(`Mission is "${m.status}"; this needs ${statuses.join(' or ')}.`, 409);
  return m;
}

// ───────────────────────── public controls ─────────────────────────

/** Approved plan -> the team starts working. Returns at once unless `wait` (tests). */
export async function startMission(missionId, { wait = false, generate = null, settings = {} } = {}) {
  need(missionId, 'approved');
  setMissionStatus(missionId, 'running');
  logEvent(missionId, 'started', 'user', 'The team started working');
  return kick(missionId, { wait, generate, settings });
}

export function pauseMission(missionId) {
  need(missionId, 'running', 'awaiting_action_approval');
  setMissionStatus(missionId, 'paused');
  logEvent(missionId, 'paused', 'user', 'Paused. Steps already running will finish; nothing new starts.');
  return getMission(missionId);
}

export async function resumeMission(missionId, { wait = false, generate = null, settings = {} } = {}) {
  need(missionId, 'paused');
  setMissionStatus(missionId, 'running');
  logEvent(missionId, 'resumed', 'user', 'Resumed');
  return kick(missionId, { wait, generate, settings });
}

/** Gate 2: the user decides on a step that wanted permission before acting in the real world. */
export async function resolveActionApproval(missionId, approvalId, { decision, feedback = '' } = {}, { wait = false, generate = null, settings = {} } = {}) {
  const m = need(missionId, 'running', 'awaiting_action_approval', 'paused');
  const ap = db.prepare("SELECT * FROM mission_approvals WHERE id = ? AND mission_id = ? AND gate = 'action'").get(approvalId, missionId);
  if (!ap) throw new MissionError('Approval not found', 404);
  if (ap.status !== 'pending') throw new MissionError(`This approval is already ${ap.status}.`, 409);
  if (decision !== 'approve' && decision !== 'reject') throw new MissionError('decision must be approve or reject');
  const note = String(feedback || '').slice(0, 1000).trim();
  const { stepId, title } = parseJson(ap.payload, {});
  const step = db.prepare('SELECT * FROM mission_steps WHERE id = ?').get(stepId);
  db.transaction(() => {
    db.prepare('UPDATE mission_approvals SET status = ?, feedback = ?, resolved_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(decision === 'approve' ? 'approved' : 'rejected', note || null, approvalId);
    if (step) setStep(stepId, decision === 'approve' ? { status: 'ready' } : { status: 'rejected', error: note || 'Rejected by you' });
  })();
  logEvent(missionId, decision === 'approve' ? 'action_approved' : 'action_rejected', 'user', `${decision === 'approve' ? 'Approved' : 'Rejected'}: ${title || 'a step'}${note ? ` (${note})` : ''}`);
  if (m.status === 'awaiting_action_approval') {
    setMissionStatus(missionId, 'running');
    return kick(missionId, { wait, generate, settings });
  }
  wakers.get(missionId)?.();
  return wait && driving.has(missionId) ? (await driving.get(missionId), getMission(missionId)) : getMission(missionId);
}

/** Server restart: nothing runs by surprise. Interrupted steps become ready again; running missions are paused. */
export function recoverMissions() {
  const steps = db.prepare("UPDATE mission_steps SET status = 'ready' WHERE status = 'running'").run().changes;
  const missions = db.prepare("SELECT id FROM missions WHERE status = 'running'").all();
  for (const m of missions) {
    setMissionStatus(m.id, 'paused');
    logEvent(m.id, 'recovered', 'system', 'The app restarted. Resume the mission when you are ready.');
  }
  return { steps, missions: missions.length };
}

// ───────────────────────── the loop ─────────────────────────

function kick(missionId, opts) {
  let p = driving.get(missionId);
  if (!p) {
    p = drive(missionId, opts).catch((err) => {
      setMissionStatus(missionId, 'needs_attention', `Runner error: ${err.message}`);
      logEvent(missionId, 'runner_error', 'system', err.message);
    }).finally(() => {
      driving.delete(missionId);
      wakers.delete(missionId);
      // it was resumed while the loop was winding down
      if (missionRow(missionId)?.status === 'running') kick(missionId, opts);
    });
    driving.set(missionId, p);
  }
  return opts.wait ? p.then(() => getMission(missionId)) : Promise.resolve(getMission(missionId));
}

async function drive(missionId, opts) {
  const running = new Map(); // stepId -> promise
  for (;;) {
    const m = missionRow(missionId);
    const active = ACTIVE.has(m.status);
    let steps = stepRows(missionId);

    if (active) {
      skipBlocked(missionId, steps);
      steps = stepRows(missionId);
      const byIdx = new Map(steps.map((s) => [s.idx, s]));
      const ready = steps.filter((s) => ['pending', 'ready'].includes(s.status) && depsOf(s).every((d) => byIdx.get(d)?.status === 'done'));

      for (const s of ready) {
        if (s.status === 'pending' && s.requires_approval) { askActionApproval(m, s, byIdx); continue; }
        if (running.size >= MAX_PARALLEL) break;
        running.set(s.id, runStep(m, s, steps, opts).finally(() => running.delete(s.id)));
      }
    }

    if (running.size === 0) {
      if (!active) return; // paused or cancelled and nothing left in flight
      const after = stepRows(missionId);
      const waiting = after.some((s) => s.status === 'awaiting_approval');
      const runnable = after.some((s) => ['pending', 'ready'].includes(s.status) && depsOf(s).every((d) => after.find((x) => x.idx === d)?.status === 'done'));
      if (runnable) continue;
      if (waiting) { setMissionStatus(missionId, 'awaiting_action_approval'); logEvent(missionId, 'waiting_for_you', 'system', 'Waiting for your approval before continuing'); return; }
      finish(missionId, after);
      return;
    }
    const wake = new Promise((r) => wakers.set(missionId, r));
    await Promise.race([...running.values(), wake]);
  }
}

/** A step is skipped when something it needs failed, was rejected or was itself skipped. */
function skipBlocked(missionId, steps) {
  let changed = true;
  const state = new Map(steps.map((s) => [s.idx, s.status]));
  while (changed) {
    changed = false;
    for (const s of steps) {
      if (!['pending', 'ready', 'awaiting_approval'].includes(state.get(s.idx))) continue;
      const bad = depsOf(s).find((d) => ['failed', 'blocked', 'rejected', 'skipped', 'cancelled'].includes(state.get(d)));
      if (bad !== undefined) {
        state.set(s.idx, 'skipped');
        setStep(s.id, { status: 'skipped', error: `Skipped because step ${bad + 1} did not finish.` });
        db.prepare("UPDATE mission_approvals SET status = 'cancelled', resolved_at = CURRENT_TIMESTAMP WHERE mission_id = ? AND status = 'pending' AND payload LIKE ?").run(missionId, `%"stepId":"${s.id}"%`);
        logEvent(missionId, 'step_skipped', 'system', `Skipped: ${s.title}`);
        changed = true;
      }
    }
  }
}

function askActionApproval(mission, step, byIdx) {
  const id = randomUUID();
  const payload = {
    stepId: step.id, idx: step.idx, title: step.title, assignee: step.assignee_slug,
    reason: step.approval_reason || 'This step acts in the real world.',
    description: step.description, acceptance: step.acceptance,
    uses: depsOf(step).map((d) => byIdx.get(d)?.title).filter(Boolean)
  };
  db.transaction(() => {
    setStep(step.id, { status: 'awaiting_approval' });
    db.prepare('INSERT INTO mission_approvals (id, mission_id, gate, status, revision, payload) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, mission.id, 'action', 'pending', mission.revision || 0, JSON.stringify(payload));
  })();
  logEvent(mission.id, 'action_approval_needed', step.assignee_slug, `Needs your approval: ${step.title}`, { approvalId: id, reason: payload.reason });
}

async function runStep(mission, step, allSteps, opts) {
  const team = getTeam(mission.team_id);
  let attempts = (step.attempts || 0) + 1;
  let round = step.review_count || 0;
  let directive = step.directive || '';
  setStep(step.id, { status: 'running', attempts, started_at: new Date().toISOString(), error: null });
  logEvent(mission.id, 'step_started', step.assignee_slug, `${step.assignee_slug} started: ${step.title}`, { attempt: attempts, revision: round });

  const agent = db.prepare('SELECT name, role FROM agents WHERE slug = ?').get(step.assignee_slug) || { name: step.assignee_slug, role: 'Specialist' };
  const prior = depsOf(step).map((d) => allSteps.find((x) => x.idx === d)).filter((x) => x && x.output)
    .map((x) => ({ title: x.title, agent_id: x.assignee_slug, deliverable_output: x.output, provider: x.llm_provider }));
  const tag = String(step.idx + 1).padStart(2, '0');

  for (;;) {
    const description = [
      step.description,
      step.acceptance ? `Done when: ${step.acceptance}` : '',
      `Overall goal of the mission: ${mission.goal}`,
      directive ? `# Revision request\nYour earlier result was not accepted yet. Deliver the corrected, complete result.\n${directive}` : ''
    ].filter(Boolean).join('\n\n');

    let out;
    let saved = { written: [], rejected: [] };
    try {
      out = await runRealStep({
        task: { id: step.id, title: step.title, description, agent_id: step.assignee_slug, boardroom_id: mission.id, file_tag: round ? `${tag}-r${round}` : tag, file_delivery: true, workspace: workspaceSnapshot(mission.id) },
        agent, prior, settings: opts.settings || {}, generate: opts.generate || null,
        // the agent answers in text; files it writes are saved into the shared workspace and the answer keeps only a note
        shapeAnswer: (a) => { saved = writeFiles(mission.id, extractFiles(a)); return stripFileBlocks(a, saved); }
      });
    } catch (err) {
      const retry = attempts < MAX_ATTEMPTS && missionRow(mission.id)?.status !== 'cancelled';
      setStep(step.id, { status: retry ? 'ready' : 'failed', error: String(err.message).slice(0, 500), finished_at: retry ? null : new Date().toISOString() });
      logEvent(mission.id, retry ? 'step_retry' : 'step_failed', step.assignee_slug, `${retry ? 'Retrying' : 'Failed'}: ${step.title}. ${err.message}`.slice(0, 600));
      return;
    }
    if (missionRow(mission.id)?.status === 'cancelled') {
      setStep(step.id, { status: 'cancelled', output: out.deliverable, artifact_path: out.artifactPath, finished_at: new Date().toISOString() });
      return;
    }
    setStep(step.id, { output: out.deliverable, artifact_path: out.artifactPath, files: JSON.stringify(saved), llm_provider: out.provider || null, llm_model: out.model || null, llm_reason: out.routeReason || null });
    if (saved.written.length) logEvent(mission.id, 'files_saved', step.assignee_slug, `${step.assignee_slug} saved ${saved.written.length} file(s): ${saved.written.slice(0, 6).map((f) => f.path).join(', ')}${saved.written.length > 6 ? ', ...' : ''}`, { files: saved.written });
    if (saved.rejected.length) logEvent(mission.id, 'files_rejected', step.assignee_slug, `${saved.rejected.length} file(s) were not saved: ${saved.rejected.slice(0, 3).map((f) => `${f.path} (${f.reason})`).join('; ')}`);

    // an honest "I could not do this" is never a finished step
    const said = parseStatus(out.rawAnswer);
    if (said?.state === 'BLOCKED') {
      setStep(step.id, { status: 'blocked', directive: null, error: said.reason || 'The specialist reported it was blocked.', finished_at: new Date().toISOString() });
      logEvent(mission.id, 'step_blocked', step.assignee_slug, `Blocked: ${step.title}. ${said.reason || ''}`.slice(0, 600));
      return;
    }

    // independent quality review against the step's acceptance criteria
    let review = null;
    if (team?.supervisor_slug) {
      logEvent(mission.id, 'review_started', team.supervisor_slug, `Reviewing: ${step.title}`);
      review = await reviewStepOutput({ supervisorSlug: team.supervisor_slug, goal: mission.goal, step, output: out.rawAnswer || out.deliverable, settings: opts.settings || {}, generate: opts.generate || null });
      setStep(step.id, { review_score: review.score, review_verdict: review.verdict, review_critique: review.critique });
      if (missionRow(mission.id)?.status === 'cancelled') { setStep(step.id, { status: 'cancelled', finished_at: new Date().toISOString() }); return; }
      remember(step.assignee_slug, step, review, out);
    }

    if (review?.verdict === 'REVISE') {
      if (round < MAX_REVIEW_ROUNDS) {
        round += 1;
        directive = `${review.fixDirective}\n\nYour previous result:\n${String(out.deliverable).slice(0, 2500)}`;
        setStep(step.id, { review_count: round, directive });
        logEvent(mission.id, 'review_revise', team.supervisor_slug, `Score ${review.score}: ${step.title} goes back to ${step.assignee_slug} (revision ${round}/${MAX_REVIEW_ROUNDS})`, { critique: review.critique });
        continue;
      }
      askReviewApproval(mission, step, review, out.deliverable, round);
      return;
    }

    setStep(step.id, { status: 'done', directive: null, finished_at: new Date().toISOString() });
    logEvent(mission.id, 'step_done', step.assignee_slug,
      `Done: ${step.title}${review?.verdict === 'PASS' ? ` (reviewed ${review.score}/100)` : review ? ' (could not be reviewed)' : ''}`,
      { artifact: out.artifactPath, sources: out.sources, score: review?.score ?? null });
    return;
  }
}

/** What the worker learns from the review is kept in its memory (never into the repo during tests). */
let memoryRecorder = (slug, step, review, out) => {
  recordExperience(slug, { taskTitle: step.title.slice(0, 80), summary: String(out.deliverable).slice(0, 200), score: review.score ?? 0, verdict: review.verdict, artifact: out.artifactPath ? path.basename(out.artifactPath) : null, metadata: { source: 'mission-review', critique: review.critique.slice(0, 300) } });
  if (review.verdict === 'PASS') for (const lesson of review.lessons) addMemory(slug, { type: 'lesson', content: lesson, importance: Math.min(1, (review.score || 60) / 100), tags: ['supervisor-approved', 'mission'] });
};
export function setMemoryRecorder(fn) { memoryRecorder = fn; }
function remember(slug, step, review, out) { try { memoryRecorder(slug, step, review, out); } catch (_) { /* memory is a bonus, never a failure */ } }

/** The reviewer still is not satisfied after the allowed revisions: the user decides. */
function askReviewApproval(mission, step, review, output, rounds) {
  const id = randomUUID();
  const payload = {
    stepId: step.id, idx: step.idx, title: step.title, assignee: step.assignee_slug,
    score: review.score, critique: review.critique, fixDirective: review.fixDirective,
    excerpt: String(output).slice(0, 1500), rounds, options: ['accept', 'retry', 'skip']
  };
  db.transaction(() => {
    setStep(step.id, { status: 'awaiting_approval' });
    db.prepare('INSERT INTO mission_approvals (id, mission_id, gate, status, revision, payload) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, mission.id, 'review', 'pending', mission.revision || 0, JSON.stringify(payload));
  })();
  logEvent(mission.id, 'review_escalated', 'system', `${step.title} still scored ${review.score}/100 after ${rounds} revision(s). Your decision is needed.`, { approvalId: id });
}

function milestonePayload(m, steps) {
  return {
    summary: m.summary, report: m.report_path, round: m.milestone_round || 0,
    steps: steps.map((s) => ({ idx: s.idx, title: s.title, assignee: s.assignee_slug, status: s.status, score: s.review_score, verdict: s.review_verdict, excerpt: String(s.output || '').slice(0, 600), artifact: s.artifact_path }))
  };
}

function finish(missionId, steps) {
  const m = missionRow(missionId);
  const done = steps.filter((s) => s.status === 'done');
  const allDone = done.length === steps.length;
  let reportPath = null;
  try {
    const dir = missionDir(missionId);
    fs.mkdirSync(dir, { recursive: true });
    reportPath = path.join(dir, 'REPORT.md');
    const lines = [`# ${m.goal}`, '', m.summary || '', '', `**Result:** ${allDone ? 'all steps finished' : `${done.length} of ${steps.length} steps finished`}`, ''];
    for (const s of steps) {
      lines.push(`## ${s.idx + 1}. ${s.title} (${s.assignee_slug}) - ${s.status}${s.review_score != null ? ` - review ${s.review_score}/100` : ''}`);
      if (s.error) lines.push(`_${s.error}_`);
      if (s.review_critique) lines.push(`Review: ${s.review_critique}`);
      if (s.output) lines.push('', s.output);
      if (s.artifact_path) lines.push('', `File: ${s.artifact_path}`);
      lines.push('');
    }
    fs.writeFileSync(reportPath, lines.join('\n'), 'utf8');
  } catch (_) { reportPath = null; }
  db.prepare('UPDATE missions SET report_path = ? WHERE id = ?').run(reportPath, missionId);
  if (allDone) {
    // Gate 3: the user looks at the finished work before the mission counts as done
    const fresh = missionRow(missionId);
    db.transaction(() => {
      db.prepare("UPDATE mission_approvals SET status = 'superseded', resolved_at = CURRENT_TIMESTAMP WHERE mission_id = ? AND gate = 'milestone' AND status = 'pending'").run(missionId);
      db.prepare('INSERT INTO mission_approvals (id, mission_id, gate, status, revision, payload) VALUES (?, ?, ?, ?, ?, ?)')
        .run(randomUUID(), missionId, 'milestone', 'pending', fresh.milestone_round || 0, JSON.stringify(milestonePayload(fresh, steps)));
      setMissionStatus(missionId, 'awaiting_milestone');
    })();
    logEvent(missionId, 'milestone_ready', 'system', 'The work is finished. Review it and approve, or ask for changes.', { report: reportPath });
  } else {
    const bad = steps.filter((s) => s.status !== 'done').map((s) => `${s.idx + 1} ${s.status}`).join(', ');
    setMissionStatus(missionId, 'needs_attention', `Not everything finished (steps: ${bad}).`);
    logEvent(missionId, 'needs_attention', 'system', `The team could not finish everything (steps: ${bad})`, { report: reportPath });
  }
}

// ───────────────────────── review + milestone decisions ─────────────────────────

function lookupApproval(missionId, approvalId, gate) {
  const ap = db.prepare('SELECT * FROM mission_approvals WHERE id = ? AND mission_id = ? AND gate = ?').get(approvalId, missionId, gate);
  if (!ap) throw new MissionError('Approval not found', 404);
  if (ap.status !== 'pending') throw new MissionError(`This approval is already ${ap.status}.`, 409);
  return ap;
}

/** The reviewer was not satisfied after the allowed revisions. decision: accept | retry | skip */
export async function resolveReviewApproval(missionId, approvalId, { decision, feedback = '' } = {}, opts = {}) {
  const m = need(missionId, 'running', 'awaiting_action_approval', 'paused');
  const ap = lookupApproval(missionId, approvalId, 'review');
  if (!['accept', 'retry', 'skip'].includes(decision)) throw new MissionError('decision must be accept, retry or skip');
  const note = String(feedback || '').slice(0, 1500).trim();
  const p = parseJson(ap.payload, {});
  const step = db.prepare('SELECT * FROM mission_steps WHERE id = ?').get(p.stepId);
  db.transaction(() => {
    db.prepare('UPDATE mission_approvals SET status = ?, feedback = ?, resolved_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(decision === 'accept' ? 'approved' : decision === 'retry' ? 'revised' : 'rejected', note || null, approvalId);
    if (!step) return;
    if (decision === 'accept') setStep(step.id, { status: 'done', review_verdict: 'ACCEPTED_BY_USER', directive: null, finished_at: new Date().toISOString() });
    else if (decision === 'skip') setStep(step.id, { status: 'rejected', error: 'Skipped by you after review' });
    else setStep(step.id, { status: 'ready', review_count: 0, directive: `${note || p.fixDirective || p.critique}\n\nYour previous result:\n${String(step.output || '').slice(0, 2500)}` });
  })();
  logEvent(missionId, `review_${decision}`, 'user', `${p.title}: ${decision}${note ? ` (${note})` : ''}`);
  return resumeAfterDecision(m, opts);
}

/** Gate 3. decision: approve | revise | reject. revise: feedback (+ optional stepIdxs, 1-based numbers are NOT used here: 0-based idx). */
export async function resolveMilestone(missionId, approvalId, { decision, feedback = '', stepIdxs = null } = {}, opts = {}) {
  const m = need(missionId, 'awaiting_milestone');
  const ap = lookupApproval(missionId, approvalId, 'milestone');
  const note = String(feedback || '').slice(0, 2000).trim();

  if (decision === 'approve') {
    db.transaction(() => {
      db.prepare("UPDATE mission_approvals SET status = 'approved', feedback = ?, resolved_at = CURRENT_TIMESTAMP WHERE id = ?").run(note || null, approvalId);
      setMissionStatus(missionId, 'done');
    })();
    logEvent(missionId, 'finished', 'user', `Work approved${note ? `: ${note}` : ''}`, { report: m.report_path });
    return getMission(missionId);
  }
  if (decision === 'reject') {
    db.transaction(() => {
      db.prepare("UPDATE mission_approvals SET status = 'rejected', feedback = ?, resolved_at = CURRENT_TIMESTAMP WHERE id = ?").run(note || null, approvalId);
      setMissionStatus(missionId, 'rejected');
    })();
    logEvent(missionId, 'work_rejected', 'user', note || 'Work rejected');
    return getMission(missionId);
  }
  if (decision !== 'revise') throw new MissionError('decision must be approve, revise or reject');
  if (!note) throw new MissionError('Tell the team what to change (feedback is empty).');
  if ((m.milestone_round || 0) >= MAX_MILESTONE_ROUNDS) throw new MissionError(`The work was sent back ${MAX_MILESTONE_ROUNDS} times already. Approve it or start a new mission.`, 409);

  const steps = stepRows(missionId);
  const team = getTeam(m.team_id);
  let picks;
  if (Array.isArray(stepIdxs) && stepIdxs.length) {
    const valid = new Set(steps.map((s) => s.idx));
    if (!stepIdxs.every((i) => Number.isInteger(i) && valid.has(i))) throw new MissionError('stepIdxs must be step indexes of this mission.');
    picks = [...new Set(stepIdxs)].map((idx) => ({ idx, directive: note }));
  } else {
    picks = await routeFeedback({ leaderSlug: team.leader_slug, goal: m.goal, steps, feedback: note, settings: opts.settings || {}, generate: opts.generate || null });
  }

  // redo the chosen steps and everything built on top of them
  const redo = new Map(picks.map((p) => [p.idx, p.directive]));
  let grew = true;
  while (grew) {
    grew = false;
    for (const s of steps) if (!redo.has(s.idx) && depsOf(s).some((d) => redo.has(d))) { redo.set(s.idx, `A step you build on was redone because: ${note}. Update your work to match.`); grew = true; }
  }
  db.transaction(() => {
    db.prepare("UPDATE mission_approvals SET status = 'revised', feedback = ?, resolved_at = CURRENT_TIMESTAMP WHERE id = ?").run(note, approvalId);
    for (const s of steps) if (redo.has(s.idx)) {
      setStep(s.id, { status: 'ready', review_count: 0, finished_at: null, error: null, directive: `${redo.get(s.idx)}\n\nYour previous result:\n${String(s.output || '').slice(0, 2500)}` });
    }
    db.prepare("UPDATE missions SET milestone_round = COALESCE(milestone_round, 0) + 1, status = 'running', error = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(missionId);
  })();
  logEvent(missionId, 'changes_requested', 'user', note, { redo: [...redo.keys()] });
  return kick(missionId, { wait: !!opts.wait, generate: opts.generate || null, settings: opts.settings || {} });
}

/** After "needs attention": run the failed, blocked or rejected steps again (and let the skipped ones follow). */
export async function retryFailedSteps(missionId, { note = '', wait = false, generate = null, settings = {} } = {}) {
  need(missionId, 'needs_attention');
  const steps = stepRows(missionId);
  const redo = steps.filter((s) => ['failed', 'blocked', 'rejected'].includes(s.status));
  if (!redo.length) throw new MissionError('There is nothing to retry: no step failed or was blocked.', 409);
  const text = String(note || '').slice(0, 1500).trim();
  db.transaction(() => {
    for (const s of steps) {
      if (redo.includes(s)) {
        const why = s.error ? `It stopped before because: ${s.error}` : '';
        setStep(s.id, { status: 'ready', attempts: 0, review_count: 0, finished_at: null, error: null,
          directive: [text, why, 'The shared workspace and the earlier steps are now available. Deliver the step completely.', s.output ? `Your previous result:\n${String(s.output).slice(0, 2000)}` : ''].filter(Boolean).join('\n\n') });
      } else if (s.status === 'skipped') {
        setStep(s.id, { status: 'pending', error: null });
      }
    }
    db.prepare("UPDATE missions SET status = 'running', error = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(missionId);
  })();
  logEvent(missionId, 'retry', 'user', `Trying again: ${redo.map((s) => s.title).join(', ')}${text ? ` (${text})` : ''}`);
  return kick(missionId, { wait, generate, settings });
}

function resumeAfterDecision(m, opts) {
  if (m.status === 'awaiting_action_approval') {
    setMissionStatus(m.id, 'running');
    return kick(m.id, { wait: !!opts.wait, generate: opts.generate || null, settings: opts.settings || {} });
  }
  wakers.get(m.id)?.();
  return opts.wait && driving.has(m.id) ? driving.get(m.id).then(() => getMission(m.id)) : Promise.resolve(getMission(m.id));
}

/** One entry point for every gate that needs the user while the team works. */
export async function resolveApproval(missionId, approvalId, body = {}, opts = {}) {
  const ap = db.prepare('SELECT gate FROM mission_approvals WHERE id = ? AND mission_id = ?').get(approvalId, missionId);
  if (!ap) throw new MissionError('Approval not found', 404);
  if (ap.gate === 'action') return resolveActionApproval(missionId, approvalId, body, opts);
  if (ap.gate === 'review') return resolveReviewApproval(missionId, approvalId, body, opts);
  if (ap.gate === 'milestone') return resolveMilestone(missionId, approvalId, body, opts);
  throw new MissionError('Plan approvals use /plan-approval.', 400);
}

export default { startMission, pauseMission, resumeMission, resolveActionApproval, resolveReviewApproval, resolveMilestone, resolveApproval, retryFailedSteps, recoverMissions };

import db from '../db.js';
import { resolveSettings } from './stepRunner.js';
import { extractJson, MissionError } from './missionService.js';

/**
 * Team Action Flow, part 3: quality review.
 *  - reviewStepOutput: the supervisor checks a step's REAL output against the step's acceptance criteria.
 *  - routeFeedback:    the leader turns the user's milestone feedback into "redo these steps, like this".
 * Unlike a lazy reviewer, an unusable verdict is reported as UNREVIEWED; it is never turned into a pass.
 */

export const PASS_SCORE = 60;
const OUTPUT_LIMIT = 12_000;
const clip = (s, n) => String(s ?? '').slice(0, n);

let reviewOverride = null;
/** Tests only: replace the model call for reviews and routing. */
export function setReviewGenerator(fn) { reviewOverride = fn; }

const agentRow = (slug) => db.prepare('SELECT name, role FROM agents WHERE slug = ?').get(slug);

async function askJson({ slug, system, user, title, settings, generate }) {
  const cfg = await resolveSettings(settings);
  const provider = cfg.active_provider || 'antigravity';
  const model = cfg[`${provider}_model`] || (provider === 'antigravity' ? 'flash' : '');
  const a = agentRow(slug);
  const fn = generate || reviewOverride || (await import('./aiProvider.js')).generateAIResponse;
  const res = await fn({
    provider, model, systemPrompt: system, userMessage: user, history: [],
    settings: { ...cfg, temperature: 0.2 }, conversationTitle: title.slice(0, 80),
    agentSlug: slug, agentName: a?.name || slug, agentRole: a?.role || 'Reviewer'
  });
  return extractJson(typeof res === 'string' ? res : res?.content);
}

/** @returns {{verdict:'PASS'|'REVISE'|'UNREVIEWED', score:number|null, critique:string, fixDirective:string, lessons:string[]}} */
export async function reviewStepOutput({ supervisorSlug, goal, step, output, settings = {}, generate = null }) {
  const system = [
    'You are an independent quality supervisor for a team of AI specialists. Judge ONE step of a larger task.',
    'Judge only what is in the output. Do not trust claims that come without evidence (a source, a file, a result). An empty, vague or off-topic answer fails.',
    `Score 0-100 against the acceptance criteria. ${PASS_SCORE} or more means it can be handed to the next teammate.`,
    'Reply with ONE JSON object only: {"score":0,"verdict":"PASS|REVISE","critique":"what is good and what is missing","fixDirective":"exact instructions to fix it (empty when PASS)","lessons":["durable lessons for this specialist"]}'
  ].join('\n');
  const user = [
    `OVERALL GOAL:\n${goal}`,
    `STEP: ${step.title}\n${step.description || ''}`,
    `ACCEPTANCE CRITERIA:\n${step.acceptance || '(none given: judge whether the step was done properly)'}`,
    `OUTPUT SUBMITTED:\n${clip(output, OUTPUT_LIMIT) || '(empty)'}`
  ].join('\n\n');

  for (let attempt = 1; attempt <= 2; attempt++) {
    let j = null;
    try { j = await askJson({ slug: supervisorSlug, system, user, title: `Review: ${step.title}`, settings, generate }); } catch (_) { j = null; }
    if (j && Number.isFinite(Number(j.score))) {
      const score = Math.max(0, Math.min(100, Math.round(Number(j.score))));
      const verdict = score >= PASS_SCORE && String(j.verdict).toUpperCase() !== 'REVISE' ? 'PASS' : 'REVISE';
      return {
        verdict, score,
        critique: clip(j.critique, 1500).trim(),
        fixDirective: verdict === 'REVISE' ? (clip(j.fixDirective, 1500).trim() || clip(j.critique, 1500).trim() || 'Improve the result so it meets the acceptance criteria.') : '',
        lessons: (Array.isArray(j.lessons) ? j.lessons : []).map((l) => clip(l, 300).trim()).filter((l) => l.length > 10).slice(0, 5)
      };
    }
  }
  return { verdict: 'UNREVIEWED', score: null, critique: 'The reviewer did not return a usable verdict.', fixDirective: '', lessons: [] };
}

/**
 * The user's feedback on the finished work -> which steps to redo and what to tell each member.
 * @returns {Array<{idx:number, directive:string}>}
 */
export async function routeFeedback({ leaderSlug, goal, steps, feedback, settings = {}, generate = null }) {
  const list = steps.map((s) => `${s.idx}: ${s.title} (${s.assignee_slug})`).join('\n');
  const system = [
    'You are the team leader. The user reviewed the finished work and gave feedback. Decide which steps must be redone.',
    'Pick the fewest steps that fix the feedback. Give each chosen member a precise instruction.',
    'Reply with ONE JSON object only: {"steps":[{"idx":0,"directive":"what this member must change"}]}'
  ].join('\n');
  const user = `GOAL:\n${goal}\n\nSTEPS:\n${list}\n\nUSER FEEDBACK:\n${feedback}`;
  const valid = new Set(steps.map((s) => s.idx));
  for (let attempt = 1; attempt <= 2; attempt++) {
    let j = null;
    try { j = await askJson({ slug: leaderSlug, system, user, title: 'Route feedback', settings, generate }); } catch (_) { j = null; }
    const picked = (Array.isArray(j?.steps) ? j.steps : [])
      .filter((p) => Number.isInteger(p?.idx) && valid.has(p.idx))
      .map((p) => ({ idx: p.idx, directive: clip(p.directive, 1500).trim() || clip(feedback, 1500) }));
    const unique = [...new Map(picked.map((p) => [p.idx, p])).values()];
    if (unique.length) return unique;
  }
  throw new MissionError('The leader could not tell which steps to redo. Name the step numbers (stepIdxs) and try again.', 422);
}

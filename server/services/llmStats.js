// How the connected LLMs are being used: steps per provider from the database, failures from the router.
import db from '../db.js';
import { PROFILES } from './modelRegistry.js';
import { failureStats } from './modelRouter.js';

export function llmStats() {
  const rows = db.prepare(`
    SELECT llm_provider AS provider,
           COUNT(*) AS steps,
           SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done,
           SUM(CASE WHEN status IN ('failed', 'blocked') THEN 1 ELSE 0 END) AS failed,
           AVG(review_score) AS avg_review
    FROM mission_steps WHERE llm_provider IS NOT NULL AND llm_provider != ''
    GROUP BY llm_provider ORDER BY steps DESC`).all();
  const fails = failureStats();
  const ids = new Set([...rows.map((r) => r.provider), ...Object.keys(fails)]);
  const providers = [...ids].map((id) => {
    const r = rows.find((x) => x.provider === id) || {};
    const f = fails[id] || {};
    return {
      id, label: PROFILES[id]?.label || id,
      steps: r.steps || 0, done: r.done || 0, failedSteps: r.failed || 0,
      avgReview: r.avg_review == null ? null : Math.round(r.avg_review),
      fallbackFailures: f.count || 0, lastError: f.last || '', coolingDown: !!f.coolingDown
    };
  }).sort((a, b) => b.steps - a.steps);
  return { providers, totalSteps: providers.reduce((n, p) => n + p.steps, 0) };
}

// Picks the best connected LLM for one step, and remembers which ones are failing right now.
import { listConnected, isOn, PROFILES } from './modelRegistry.js';

/** What kind of work a step is, from its words. Cheap keyword rules; the first match wins. */
export function classifyTask({ title = '', description = '', role = '' } = {}) {
  const t = `${title} ${description} ${role}`.toLowerCase();
  if (/\b(review|audit|test|qa|verify|critique|proofread)\b/.test(t)) return 'review';
  if (/\b(image|screenshot|photo|logo|design|visual|ui mockup)\b/.test(t)) return 'vision';
  if (/\b(code|build|implement|website|html|css|javascript|script|app|api|bug|refactor|backend|frontend)\b/.test(t)) return 'code';
  if (/\b(plan|strategy|architecture|analy[sz]e|decide|roadmap|compare)\b/.test(t)) return 'reasoning';
  if (/\b(summar\w*|list|rename|format|translate|extract|collect|simple)\b/.test(t)) return 'simple';
  return 'general';
}

const COST_RANK = { local: 0, free: 0, sub: 1, cheap: 1, premium: 3 };

// cooldowns: provider id -> time (ms) it may be used again
const cooling = new Map();
const failures = new Map(); // provider id -> { count, last, at } since the server started
export function markFailed(id, ms = 60_000, error = '') {
  cooling.set(id, Date.now() + ms);
  const f = failures.get(id) || { count: 0 };
  failures.set(id, { count: f.count + 1, last: String(error?.message || error || '').slice(0, 200), at: new Date().toISOString() });
}
export function clearCooldowns() { cooling.clear(); failures.clear(); }
/** Failures since the server started and who is cooling down right now. */
export function failureStats() {
  const out = {};
  for (const [id, f] of failures) out[id] = { ...f, coolingDown: (cooling.get(id) || 0) > Date.now() };
  return out;
}
const isCooling = (id) => (cooling.get(id) || 0) > Date.now();

function score(c, kind, bias) {
  const q = kind === 'code' ? c.code * 1.2 + c.reasoning * 0.5
    : kind === 'reasoning' || kind === 'review' ? c.reasoning * 1.2 + c.code * 0.3
    : kind === 'vision' ? c.vision * 1.5 + c.reasoning * 0.3
    : kind === 'simple' ? c.speed * 1.0 + 1
    : c.reasoning * 0.7 + c.code * 0.7;
  const cost = COST_RANK[c.cost] ?? 1;
  // quality: ignore price; cheap: price matters a lot; balanced (default): a little
  const costWeight = bias === 'quality' ? 0 : bias === 'cheap' ? 2 : kind === 'simple' ? 1.5 : 0.4;
  return q - cost * costWeight;
}

/**
 * @param {object} p
 * @param {object} p.task { title, description, role, agent_id }
 * @param {object} p.settings
 * @param {boolean} [p.needsTools]  the agent has MCP tools, so the model must support them
 * @param {boolean} [p.needsVision]
 * @param {string[]} [p.avoid]      providers to avoid when another works (a reviewer should not mark its own work)
 * @param {object} [p.load]         provider id -> steps already given to it (spreads parallel work)
 * @returns {{provider:string, model:string, reason:string, kind:string, fallbacks:string[]}|null} null = router is off or nothing is connected
 */
export function pickProvider({ task = {}, settings = {}, needsTools = false, needsVision = false, avoid = [], load = {} } = {}) {
  if (settings.router_mode !== 'auto') return null;
  let pool = listConnected(settings).filter((c) => !isCooling(c.id));
  if (!pool.length) return null;

  const localOnly = String(settings.router_local_only_agents || '').split(',').map((s) => s.trim()).filter(Boolean);
  const mustStayLocal = localOnly.includes(task.agent_id);
  if (mustStayLocal) pool = pool.filter((c) => c.local);
  if (needsTools) pool = pool.filter((c) => c.tools);
  if (needsVision) pool = pool.filter((c) => c.vision > 0);
  if (!pool.length) return null;

  const kind = needsVision ? 'vision' : classifyTask({ title: task.title, description: task.description, role: task.role });
  const bias = settings.router_cost || 'balanced';
  // premium models only when the user allowed them
  const noPremium = settings.router_allow_premium === 'false' || settings.router_allow_premium === false;
  let usable = noPremium ? pool.filter((c) => c.cost !== 'premium') : pool;
  if (!usable.length) usable = pool;

  const ranked = usable
    .map((c) => ({
      c,
      s: score(c, kind, bias)
        - (avoid.includes(c.id) && usable.length > 1 ? 3 : 0)
        - (load[c.id] || 0) * 0.5
    }))
    .sort((a, b) => b.s - a.s);

  const best = ranked[0].c;
  const why = [`${kind} step`, `${PROFILES[best.id].label}`];
  if (needsTools) why.push('needs tools');
  if (mustStayLocal) why.push('kept local');
  if (avoid.includes(best.id)) why.push('only option left');
  return { provider: best.id, model: best.model, kind, reason: why.join(' · '), fallbacks: ranked.slice(1).map((r) => r.c.id) };
}

export { isOn };

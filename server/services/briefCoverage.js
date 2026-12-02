// Pure rules for "is the project idea complete?" (no database, so they are easy to test).
// The leader fills in what it learned; the SERVER decides when the idea is complete enough to offer a start.

export const AREAS = ['goal', 'deliverables', 'features', 'audience', 'tech', 'style', 'success'];
// style is only counted when it applies; the rest are needed before a plan can be good
export const REQUIRED = ['goal', 'deliverables', 'features', 'audience', 'tech', 'success'];
export const STATES = ['known', 'assumed', 'unknown', 'na'];
/** After this many leader turns the leader stops asking and offers to plan with what it has (the goal must be known). */
export const MAX_TURNS = 8;
export const VALUE_LIMIT = 400;
export const OPTION_LIMIT = 60;
export const MAX_OPTIONS = 5;

const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

export function emptyCoverage() {
  return Object.fromEntries(AREAS.map((a) => [a, { state: 'unknown', value: '' }]));
}

/** Takes what the leader reported and merges it over what we had. Bad entries are ignored; nothing is ever lost by a bad answer. */
export function mergeCoverage(previous, incoming) {
  const out = { ...emptyCoverage(), ...(previous || {}) };
  if (!incoming || typeof incoming !== 'object') return out;
  for (const area of AREAS) {
    const e = incoming[area];
    if (!e || typeof e !== 'object') continue;
    const state = String(e.state || '').toLowerCase();
    if (!STATES.includes(state)) continue;
    const value = clip(e.value, VALUE_LIMIT);
    if ((state === 'known' || state === 'assumed') && !value) continue; // "known" with nothing in it is not known
    out[area] = { state, value: state === 'unknown' ? '' : value };
  }
  return out;
}

const satisfied = (c) => c && (c.state === 'known' || c.state === 'assumed' || c.state === 'na');

export function coverageStatus(coverage, turns = 0) {
  const cov = { ...emptyCoverage(), ...(coverage || {}) };
  const missing = REQUIRED.filter((a) => !satisfied(cov[a]));
  const counted = AREAS.filter((a) => a !== 'style' || cov.style.state !== 'na');
  const done = counted.filter((a) => satisfied(cov[a])).length;
  const ready = missing.length === 0 || (turns >= MAX_TURNS && satisfied(cov.goal));
  return { percent: Math.round((done / counted.length) * 100), ready, missing, forced: ready && missing.length > 0 };
}

/** Keeps only safe, short, distinct answer chips. */
export function cleanOptions(list) {
  const seen = new Set();
  const out = [];
  for (const o of Array.isArray(list) ? list : []) {
    const label = clip(typeof o === 'object' && o ? o.label : o, OPTION_LIMIT);
    const key = label.toLowerCase();
    if (!label || seen.has(key)) continue;
    seen.add(key);
    out.push({ label, action: 'reply' }); // only the server may create buttons that do more than send a reply
    if (out.length >= MAX_OPTIONS) break;
  }
  return out;
}

export const DELEGATE_LABEL = 'Leader decide karanna';
export const READY_OPTIONS = [
  { label: 'Yes, patan gamu', action: 'start_plan' },
  { label: 'Plan eka wenas karanna', action: 'revise_brief' },
  { label: 'Thawa dewal danna', action: 'reply' }
];

/** The project idea as text for the planner. */
export function briefText(coverage) {
  const cov = { ...emptyCoverage(), ...(coverage || {}) };
  const names = { goal: 'Goal', deliverables: 'What to deliver', features: 'Key features', audience: 'Who it is for', tech: 'Technology and limits', style: 'Look and feel', success: 'Done when' };
  return AREAS.filter((a) => satisfied(cov[a]) && cov[a].state !== 'na' && cov[a].value)
    .map((a) => `- ${names[a]}: ${cov[a].value}${cov[a].state === 'assumed' ? ' (the leader assumed this)' : ''}`).join('\n');
}

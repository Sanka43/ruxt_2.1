import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AREAS, REQUIRED, MAX_TURNS, emptyCoverage, mergeCoverage, coverageStatus, cleanOptions, briefText, READY_OPTIONS
} from '../../services/briefCoverage.js';

const fill = (cov, areas, state = 'known') => mergeCoverage(cov, Object.fromEntries(areas.map((a) => [a, { state, value: `${a} value` }])));

test('a new idea is empty and not ready', () => {
  const s = coverageStatus(emptyCoverage(), 0);
  assert.equal(s.percent, 0);
  assert.equal(s.ready, false);
  assert.deepEqual(s.missing, REQUIRED);
});

test('the idea is complete when every required area is known or assumed', () => {
  let cov = fill(emptyCoverage(), ['goal', 'deliverables', 'features']);
  assert.equal(coverageStatus(cov, 3).ready, false);
  cov = fill(cov, ['audience', 'tech'], 'assumed');
  cov = fill(cov, ['success']);
  const s = coverageStatus(cov, 4);
  assert.equal(s.ready, true);
  assert.equal(s.forced, false);
  assert.ok(s.percent >= 85 && s.percent < 100, 'style is still open');
  cov = mergeCoverage(cov, { style: { state: 'na' } });
  assert.equal(coverageStatus(cov, 4).percent, 100);
});

test('after the turn cap the leader may offer a start if the goal is known', () => {
  const onlyGoal = fill(emptyCoverage(), ['goal']);
  assert.equal(coverageStatus(onlyGoal, MAX_TURNS - 1).ready, false);
  const s = coverageStatus(onlyGoal, MAX_TURNS);
  assert.equal(s.ready, true);
  assert.equal(s.forced, true);
  assert.equal(coverageStatus(emptyCoverage(), MAX_TURNS + 5).ready, false, 'never ready without a goal');
});

test('bad leader reports cannot damage what we know', () => {
  const base = fill(emptyCoverage(), ['goal']);
  const merged = mergeCoverage(base, {
    goal: { state: 'bogus', value: 'x' },          // unknown state: ignored
    features: { state: 'known', value: '   ' },    // known with nothing in it: ignored
    tech: 'plain html',                            // not an object: ignored
    nonsense: { state: 'known', value: 'y' },      // not an area: ignored
    audience: { state: 'assumed', value: 'a'.repeat(1000) }
  });
  assert.equal(merged.goal.value, 'goal value');
  assert.equal(merged.features.state, 'unknown');
  assert.equal(merged.tech.state, 'unknown');
  assert.equal('nonsense' in merged, false);
  assert.equal(merged.audience.value.length, 400);
  assert.deepEqual(Object.keys(mergeCoverage(null, null)), AREAS);
});

test('answer chips are short, distinct, limited, and can only send a reply', () => {
  const opts = cleanOptions(['Dark', 'dark', { label: 'Light', action: 'start_plan' }, '  ', 'x'.repeat(200), 'A', 'B', 'C', 'D']);
  assert.equal(opts.length, 5);
  assert.deepEqual(opts.map((o) => o.label).slice(0, 2), ['Dark', 'Light']);
  assert.ok(opts.every((o) => o.action === 'reply' && o.label.length <= 60));
  assert.deepEqual(cleanOptions('nope'), []);
  assert.deepEqual(READY_OPTIONS.map((o) => o.action), ['start_plan', 'revise_brief', 'reply']);
});

test('the planner gets the agreed idea, marking what the leader assumed', () => {
  let cov = fill(emptyCoverage(), ['goal', 'features']);
  cov = fill(cov, ['tech'], 'assumed');
  cov = mergeCoverage(cov, { style: { state: 'na' } });
  const text = briefText(cov);
  assert.match(text, /- Goal: goal value/);
  assert.match(text, /- Technology and limits: tech value \(the leader assumed this\)/);
  assert.doesNotMatch(text, /Look and feel/);
  assert.doesNotMatch(text, /Who it is for/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.RUXT_MISSIONS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ruxt-missions-'));
const { agentRunsForReal, buildStepBrief, collectSources, runRealStep, missionDir, setStepGenerator } = await import('../../services/stepRunner.js');

const agent = { name: 'Web Operator', role: 'Browser Task Agent' };
const baseTask = { id: 't1', title: '[Stage 1] Find the price', description: 'Look up the price of the red shoes.', agent_id: 'web-operator', boardroom_id: 'bd-1' };
const events = [
  { tool: 'browser_navigate', args: { url: 'https://example.com/shop' }, result: { text: 'Page: Shop\nURL: https://example.com/shop\n...' } },
  { tool: 'browser_click', args: { ref: 'e3' }, result: { text: 'Page: Red shoes\nURL: https://example.com/shoes/red\n...' } },
  { tool: 'browser_navigate', args: { url: 'https://evil.test' }, result: { error: 'Blocked: not allowed' } },
  { tool: 'browser_type', args: { ref: 'e9', text: 'x' }, result: { error: 'secret field' } }
];

test('only agents with tools of their own run for real', () => {
  assert.equal(agentRunsForReal('web-operator'), true);
  assert.equal(agentRunsForReal('julian-vance'), false);
  assert.equal(agentRunsForReal('ruxt'), false);
  assert.equal(agentRunsForReal('does-not-exist'), false);
});

test('sources are the pages really opened, without duplicates or blocked ones', () => {
  assert.deepEqual(collectSources(events), ['https://example.com/shop', 'https://example.com/shoes/red']);
  assert.deepEqual(collectSources([]), []);
});

test('the brief carries the real output of earlier steps, bounded', () => {
  const prior = [{ title: '[Stage 0] Research', agent_id: 'amara-okoye', deliverable_output: 'FINDING: shoes cost 49 EUR '.repeat(400) }];
  const brief = buildStepBrief({ task: baseTask, prior });
  assert.match(brief, /Find the price/);
  assert.match(brief, /From amara-okoye: Research/);
  assert.match(brief, /FINDING: shoes cost 49 EUR/);
  assert.match(brief, /shortened/);
  assert.ok(brief.length < 6000);
  assert.ok(!buildStepBrief({ task: baseTask, prior: [] }).includes('Work already done'));
});

test('a real step calls the agent with its persona and tools, writes a file and returns sources', async () => {
  let seen;
  const out = await runRealStep({
    task: baseTask, agent, prior: [], settings: { active_provider: 'gemini', gemini_model: 'g-test' },
    generate: async (args) => { seen = args; return { content: 'The red shoes cost 49 EUR.', mcpEvents: events }; }
  });
  assert.equal(seen.agentSlug, 'web-operator');
  assert.equal(seen.provider, 'gemini');
  assert.equal(seen.model, 'g-test');
  assert.match(seen.systemPrompt, /untrusted_page_content/); // Web Operator persona was loaded
  assert.match(out.deliverable, /49 EUR/);
  assert.match(out.deliverable, /https:\/\/example\.com\/shoes\/red/);
  assert.equal(out.toolSteps, 4);
  assert.equal(out.toolFailures, 2);
  assert.ok(out.artifactPath.startsWith(missionDir('bd-1')));
  const file = fs.readFileSync(out.artifactPath, 'utf8');
  assert.match(file, /The red shoes cost 49 EUR/);
  assert.match(file, /Pages used/);
});

test('no answer means an error, never an invented result', async () => {
  await assert.rejects(runRealStep({ task: baseTask, agent, settings: { active_provider: 'gemini' }, generate: async () => ({ content: '  ', mcpEvents: events }) }), /gave no result|failed/);
  await assert.rejects(runRealStep({ task: baseTask, agent, settings: { active_provider: 'gemini' }, generate: async () => { throw new Error('provider down'); } }), /provider down/);
});

test('a mission folder name cannot escape the missions root', () => {
  const dir = missionDir('../../etc/passwd');
  assert.ok(path.resolve(dir).startsWith(path.resolve(process.env.RUXT_MISSIONS_DIR)));
});

// ---------------------------------------------------------------- through the real pipeline (needs better-sqlite3 for this Node)

const Database = (await import('better-sqlite3')).default;
let sqliteOk = false;
try { new Database(':memory:').close(); sqliteOk = true; } catch (_) {}
const skip = !sqliteOk && 'better-sqlite3 built for a different Node ABI; run: npm run test:electron';

test('pipeline: a tool agent step really runs, hands its output on, and a failure invents nothing', { skip }, async () => {
  process.env.RUXT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ruxt-step-test-'));
  const { default: db } = await import('../../db.js');
  const { executeTaskStep, runAutonomousPipeline } = await import('../../services/orchestrator.js');
  db.prepare("INSERT INTO boardroom_sessions (id, topic, status) VALUES ('bd-t', 'T', 'executing')").run();
  const mk = (id, title, order) => db.prepare("INSERT INTO tasks (id, title, status, agent_id, order_index, boardroom_id) VALUES (?, ?, 'backlog', 'web-operator', ?, 'bd-t')").run(id, title, order);
  mk('s1', 'Find the price', 1); mk('s2', 'Compare with the second shop', 2);

  const briefs = [];
  setStepGenerator(async (args) => { briefs.push(args.userMessage); return { content: `answer for ${briefs.length}`, mcpEvents: events }; });
  const r1 = await executeTaskStep({ taskId: 's1', settings: { active_provider: 'gemini' } });
  assert.equal(r1.task.status, 'done');
  assert.match(r1.task.deliverable_output, /answer for 1/);
  assert.match(r1.task.deliverable_output, /Saved to/);
  assert.doesNotMatch(r1.task.deliverable_output, /Production-ready|Specialist execution verified/); // not the template

  const r2 = await executeTaskStep({ taskId: 's2', settings: { active_provider: 'gemini' } });
  assert.match(briefs[1], /answer for 1/); // step 2 was handed step 1's real output
  assert.equal(r2.progress.progressPercent, 100);

  // failure: provider down -> task goes back, error surfaces, nothing is made up
  mk('s3', 'Third thing', 3);
  setStepGenerator(async () => { throw new Error('provider down'); });
  await assert.rejects(executeTaskStep({ taskId: 's3', settings: { active_provider: 'gemini' } }), /could not finish this step: provider down/);
  const t3 = db.prepare("SELECT status, deliverable_output FROM tasks WHERE id = 's3'").get();
  assert.equal(t3.status, 'backlog');
  assert.ok(!t3.deliverable_output);
  setStepGenerator(null);
});

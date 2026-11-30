import { AsyncLocalStorage } from 'node:async_hooks';

// Live status of the chat turn that is running right now (per session): what the agent is doing
// (thinking / working with a tool) and how many tokens it has used so far. The chat route wraps the
// AI call in runLive(); anything deeper (tool loops, CLI bridge, tool executor) reports through the
// helpers below without needing the session id passed down.

const als = new AsyncLocalStorage();
const runs = new Map(); // sessionId -> state
const KEEP_AFTER_FINISH_MS = 15000;

export const estimateTokens = (text) => Math.ceil(String(text || '').length / 4);

export function runLive(sessionId, init, fn) {
  const state = {
    sessionId,
    phase: 'thinking', // thinking | working | writing | done
    label: 'Thinking',
    startedAt: Date.now(),
    updatedAt: Date.now(),
    provider: init?.provider || null,
    model: init?.model || null,
    tokensIn: init?.estimatedIn || 0,
    tokensOut: 0,
    estimated: true, // flips to false once a provider reports real usage
    steps: [] // { id, tool, status: running|ok|error, ms }
  };
  runs.set(sessionId, state);
  return als.run(state, fn);
}

const cur = () => als.getStore() || null;
const touch = (s) => { s.updatedAt = Date.now(); };

export function setPhase(phase, label) {
  const s = cur(); if (!s) return;
  s.phase = phase;
  s.label = label || (phase === 'thinking' ? 'Thinking' : phase === 'writing' ? 'Writing the answer' : 'Working');
  touch(s);
}

/** Add REAL usage reported by a provider. The first real report replaces the up-front estimate. */
export function addUsage(inTokens, outTokens) {
  const s = cur(); if (!s) return;
  if (s.estimated) { s.tokensIn = 0; s.tokensOut = 0; s.estimated = false; }
  s.tokensIn += Number(inTokens) || 0;
  s.tokensOut += Number(outTokens) || 0;
  touch(s);
}

/** Normalise the usage objects of the three API families. */
export function addProviderUsage(u) {
  if (!u) return;
  addUsage(
    u.input_tokens ?? u.prompt_tokens ?? u.promptTokenCount ?? 0,
    u.output_tokens ?? u.completion_tokens ?? u.candidatesTokenCount ?? 0
  );
}

let stepSeq = 0;
export function toolStart(tool) {
  const s = cur(); if (!s) return null;
  const step = { id: ++stepSeq, tool, status: 'running', startedAt: Date.now(), ms: null };
  s.steps.push(step);
  if (s.steps.length > 40) s.steps.shift();
  s.phase = 'working';
  s.label = `Working · ${tool}`;
  touch(s);
  return step;
}

export function toolEnd(step, ok = true) {
  const s = cur(); if (!s || !step) return;
  step.status = ok ? 'ok' : 'error';
  step.ms = Date.now() - step.startedAt;
  if (!s.steps.some((x) => x.status === 'running')) { s.phase = 'thinking'; s.label = 'Thinking'; }
  touch(s);
}

/** Close a run. Without real usage the output is estimated from the reply text. */
export function finishLive(sessionId, replyText) {
  const s = runs.get(sessionId);
  if (!s) return null;
  if (s.estimated) s.tokensOut = estimateTokens(replyText);
  s.phase = 'done';
  s.label = 'Done';
  s.elapsedMs = Date.now() - s.startedAt;
  touch(s);
  setTimeout(() => { if (runs.get(sessionId) === s) runs.delete(sessionId); }, KEEP_AFTER_FINISH_MS).unref?.();
  return { in: s.tokensIn, out: s.tokensOut, estimated: s.estimated, ms: s.elapsedMs, tools: s.steps.length };
}

export function getLive(sessionId) {
  const s = runs.get(sessionId);
  if (!s) return null;
  return { ...s, elapsedMs: s.phase === 'done' ? s.elapsedMs : Date.now() - s.startedAt };
}

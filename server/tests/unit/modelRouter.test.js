import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { listConnected } from '../../services/modelRegistry.js';
import { pickProvider, classifyTask, markFailed, clearCooldowns } from '../../services/modelRouter.js';

const base = { router_mode: 'auto', anthropic_api_key: 'sk-ant-12345678', gemini_api_key: 'AIza-0123456789abcdef', engine_status_ollama: 'connected', engine_status_antigravity: 'disconnected' };

describe('modelRegistry', () => {
  it('lists only connected providers', () => {
    const ids = listConnected(base).map((c) => c.id);
    assert.ok(ids.includes('claude'));
    assert.ok(ids.includes('gemini'));
    assert.ok(ids.includes('ollama'));
    assert.ok(!ids.includes('openai'));
  });
  it('skips paused engines', () => {
    assert.ok(!listConnected({ ...base, engine_status_claude: 'paused' }).map((c) => c.id).includes('claude'));
  });
});

describe('modelRouter', () => {
  beforeEach(() => clearCooldowns());

  it('is off unless router_mode is auto', () => {
    assert.equal(pickProvider({ task: { title: 'x' }, settings: { ...base, router_mode: undefined } }), null);
  });
  it('classifies steps', () => {
    assert.equal(classifyTask({ title: 'Review the site' }), 'review');
    assert.equal(classifyTask({ title: 'Build the website' }), 'code');
    assert.equal(classifyTask({ title: 'Summarize notes' }), 'simple');
  });
  it('sends code work to the strongest coder, simple work to a cheap/fast one', () => {
    assert.equal(pickProvider({ task: { title: 'Build the website' }, settings: { ...base, router_cost: 'quality' } }).provider, 'claude');
    assert.notEqual(pickProvider({ task: { title: 'Summarize notes' }, settings: base }).provider, 'claude');
  });
  it('never gives a tool step to a model without tools', () => {
    const r = pickProvider({ task: { title: 'Simple list' }, settings: { ...base, anthropic_api_key: '', gemini_api_key: '' }, needsTools: true });
    assert.equal(r, null); // only ollama is left and it has no tools
  });
  it('keeps private agents on local models', () => {
    const r = pickProvider({ task: { title: 'Plan', agent_id: 'secret' }, settings: { ...base, router_local_only_agents: 'secret' } });
    assert.equal(r.provider, 'ollama');
  });
  it('lets a reviewer avoid the provider that wrote the work', () => {
    const s = { ...base, router_cost: 'quality' };
    assert.notEqual(pickProvider({ task: { title: 'Review it' }, settings: s, avoid: ['claude'] }).provider, 'claude');
  });
  it('skips a provider that just failed', () => {
    const s = { ...base, router_cost: 'quality' };
    markFailed('claude');
    assert.notEqual(pickProvider({ task: { title: 'Build app' }, settings: s }).provider, 'claude');
  });
  it('honours router_allow_premium=false', () => {
    assert.equal(pickProvider({ task: { title: 'Build app' }, settings: { ...base, router_allow_premium: 'false' } }).provider, 'gemini');
  });
});

describe('failure stats', () => {
  it('counts failures and shows cooldown', async () => {
    const { failureStats } = await import('../../services/modelRouter.js');
    clearCooldowns();
    markFailed('gemini', 60000, new Error('429 rate limit'));
    markFailed('gemini', 60000, new Error('429 again'));
    const s = failureStats();
    assert.equal(s.gemini.count, 2);
    assert.equal(s.gemini.coolingDown, true);
    assert.match(s.gemini.last, /again/);
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
process.env.RUXT_DATA_DIR = path.join(os.tmpdir(), `ruxt-llmstats-${process.pid}`);
const { default: db } = await import('../../db.js');
const { llmStats } = await import('../../services/llmStats.js');

describe('llmStats', () => {
  it('groups steps by provider', () => {
    const cols = db.prepare('PRAGMA table_info(mission_steps)').all().map((c) => c.name);
    assert.ok(cols.includes('llm_provider'));
    const stats = llmStats();
    assert.ok(Array.isArray(stats.providers));
    assert.equal(typeof stats.totalSteps, 'number');
  });
});

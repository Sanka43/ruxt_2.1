import test from 'node:test';
import assert from 'node:assert/strict';
import { previousDesktopGoal, isRetryPhrase } from '../../services/retryGoal.js';

test('retry phrases are recognised, real goals are not', () => {
  for (const t of ['try again', 'Try again.', 'retry', 'continue', 'digatama karanna', 'aye try karanna']) assert.equal(isRetryPhrase(t), true, t);
  for (const t of ['try again with a red parrot', 'blender eke parrot kenek design karanna', '']) assert.equal(isRetryPhrase(t), false, t);
});

test('the earlier goal is found, newest first, ignoring retries, slash commands and attachments', () => {
  const rows = [ // newest first, as the chat route reads them
    { content: 'try again /pc-control' },
    { content: 'try again' },
    { content: 'blender eke parrot kenek design karanna /pc-control' },
    { content: 'blender install karala thiyenne\n\n[Attached file: screenshot.png (960.2 KB)]' }
  ];
  assert.equal(previousDesktopGoal(rows), 'blender eke parrot kenek design karanna');
});

test('an attachment-only message is not a goal, and no earlier goal gives an empty string', () => {
  assert.equal(previousDesktopGoal([{ content: '[Attached file: a.png (1 KB)]' }, { content: 'retry' }]), '');
  assert.equal(previousDesktopGoal([]), '');
});

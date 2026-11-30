import test from 'node:test';
import assert from 'node:assert/strict';
import { extractImages, claudeToolResult, openAIImageMessage, geminiImageParts, pruneOldImages, stripAllImages, hasImages } from '../../services/toolImages.js';

const png = (data = 'AAAA') => ({ type: 'image', data, mimeType: 'image/png' });

test('extractImages keeps valid image items and drops empty, oversized and non-image ones', () => {
  const raw = { content: [{ type: 'text', text: 'hi' }, png('QUJD'), { type: 'image', data: '', mimeType: 'image/png' },
    { type: 'image', data: 'x'.repeat(3_000_001), mimeType: 'image/png' }, { type: 'image', data: 'QQ==', mimeType: 'text/html' }] };
  assert.deepEqual(extractImages(raw), [{ mimeType: 'image/png', data: 'QUJD' }, { mimeType: 'image/png', data: 'QQ==' }]); // odd mime falls back to png
  assert.deepEqual(extractImages({ content: 'nope' }), []);
  assert.deepEqual(extractImages(null), []);
});

test('provider payload shapes', () => {
  const ims = [{ mimeType: 'image/png', data: 'QUJD' }];
  const c = claudeToolResult('u1', 'text', ims, false);
  assert.deepEqual(c.content[1], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } });
  assert.equal(claudeToolResult('u1', 'text', [], true).content, 'text');
  assert.equal(claudeToolResult('u1', 'text', [], true).is_error, true);
  assert.equal(openAIImageMessage([]), null);
  assert.equal(openAIImageMessage(ims).content[1].image_url.url, 'data:image/png;base64,QUJD');
  assert.deepEqual(geminiImageParts([]), []);
  assert.deepEqual(geminiImageParts(ims)[1], { inlineData: { mimeType: 'image/png', data: 'QUJD' } });
});

test('pruneOldImages keeps only the newest images across all three message shapes', () => {
  const messages = [
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: [{ type: 'text', text: 't' }, { type: 'image', source: {} }] }] },
    { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:1' } }] },
    { role: 'user', parts: [{ inlineData: { data: '1' } }] },
    { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:2' } }] }
  ];
  assert.equal(pruneOldImages(messages, 2), 2);
  assert.equal(messages[0].content[0].content[1].type, 'text');
  assert.match(messages[0].content[0].content[1].text, /omitted/);
  assert.equal(messages[1].content[0].type, 'text');
  assert.ok(messages[2].parts[0].inlineData && messages[3].content[0].type === 'image_url');
  assert.equal(hasImages(messages), true);
  assert.equal(stripAllImages(messages), 2);
  assert.equal(hasImages(messages), false);
});

test('plain text conversations are untouched', () => {
  const messages = [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }, { role: 'user', parts: [{ text: 'x' }] }];
  const copy = JSON.stringify(messages);
  assert.equal(pruneOldImages(messages, 0), 0);
  assert.equal(JSON.stringify(messages), copy);
  assert.equal(hasImages(messages), false);
});

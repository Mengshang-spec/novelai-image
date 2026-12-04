import test from 'node:test';
import assert from 'node:assert/strict';
import { createTools, renderResult } from '../lib/tools.mjs';

test('preview and generation share an immutable seed/config snapshot and enforce session ownership', async () => {
  const agent = { session: {} };
  const exec = { agent, signal: new AbortController().signal };
  const calls = [];
  const tools = createTools({ cwd: async () => process.cwd(), engine: async resolved => { calls.push(resolved); return { status: 'completed', images: [], request: resolved }; } });
  const preview = tools.find(t => t.name === 'novelai_preview');
  const generate = tools.find(t => t.name === 'novelai_generate');
  const value = await preview.execute({ prompt: 'cat' }, exec);
  const result = await generate.execute({ preview_id: value.preview_id }, exec);
  assert.equal(result.request.config.seed, value.config.seed);
  assert.equal(result.request.final_prompt, value.final_prompt);
  await assert.rejects(generate.execute({ preview_id: value.preview_id, prompt: 'changed' }, exec), /cannot be mixed/);
  await assert.rejects(generate.execute({ preview_id: value.preview_id }, { ...exec, agent: { session: {} } }), /not found/);
  assert.equal(calls.length, 1);
});

test('output uses durable DSH image blocks without embedding image metadata in text', () => {
  const attachment = { attachmentId: 'abc', mediaType: 'image/png', width: 1, height: 1, bytes: 70 };
  const result = renderResult({}, { status: 'completed', images: [{ file: 'x.png', seed: 1, attachment }] });
  assert.deepEqual(result[1], { type: 'image', attachment });
  assert.equal(result[0].text.includes('attachmentId'), false);
});

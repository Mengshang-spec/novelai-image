import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import { normalize } from '../../scripts/generate.mjs';
import { generate, getResult } from '../lib/engine.mjs';
import { resolveRequest } from '../lib/config.mjs';

const generator = fileURLToPath(new URL('./fixtures/generator.mjs', import.meta.url));
async function setup(t, input = {}) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'NovelAI 空格 '));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const resolved = await resolveRequest({ prompt: 'cat', seed: 0xffffffff, count: 2, ...input }, { cwd, normalize });
  return { cwd, resolved };
}

test('async worker preserves seeds, unicode paths and result recovery without network calls', async t => {
  const { cwd, resolved } = await setup(t);
  const result = await generate(resolved, { cwd, generator });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.images.map(i => i.seed), [0xffffffff, 0]);
  assert.equal(result.request.final_prompt, 'cat');
  const recovered = await getResult(result.run_dir);
  assert.deepEqual(recovered.images, result.images);
  assert.equal((await fs.readdir(resolved.config.output_dir)).length, 1);
});

test('partial failure keeps images and does not resubmit', async t => {
  const { cwd, resolved } = await setup(t, { prompt: 'partial', count: 3 });
  const result = await generate(resolved, { cwd, generator });
  assert.equal(result.status, 'partial');
  assert.equal(result.completed, 1);
  assert.equal(result.server_result_unknown, false);
  assert.match(result.error, /429/);
  assert.equal((await fs.readdir(resolved.config.output_dir)).length, 1);
});

test('cancelled worker terminates, persists an uncertain run and never restarts it', async t => {
  const { cwd, resolved } = await setup(t, { prompt: 'slow' });
  const controller = new AbortController();
  const running = generate(resolved, { cwd, generator, signal: controller.signal });
  let run;
  for (let i = 0; i < 100; i++) {
    run = (await fs.readdir(resolved.config.output_dir).catch(() => []))[0];
    if (run) {
      try { await fs.access(path.join(resolved.config.output_dir, run, 'images/fixture-run/started')); break; } catch {}
    }
    await setTimeout(25);
  }
  assert.ok(run);
  controller.abort();
  const result = await running;
  assert.equal(result.status, 'uncertain');
  assert.equal(result.server_result_unknown, true);
  assert.equal(result.completed, 0);
  assert.equal((await getResult(result.run_dir)).status, 'uncertain');
  assert.equal((await fs.readdir(resolved.config.output_dir)).length, 1);
});

test('spawn failure reports failure rather than generation success', async t => {
  const { cwd, resolved } = await setup(t);
  const result = await generate(resolved, { cwd, generator, nodePath: path.join(cwd, 'missing-node') });
  assert.equal(result.status, 'failed');
  assert.equal(result.completed, 0);
  assert.equal(result.server_result_unknown, false);
});

test('recovery treats missing or corrupted images as uncertain even after recorded success', async t => {
  const { cwd, resolved } = await setup(t);
  const result = await generate(resolved, { cwd, generator });
  await fs.unlink(result.images[0].file);
  let recovered = await getResult(result.run_dir);
  assert.equal(recovered.status, 'uncertain');
  assert.equal(recovered.completed, 1);
  assert.equal(recovered.server_result_unknown, true);
  await fs.writeFile(result.images[1].file, 'interrupted image');
  recovered = await getResult(result.run_dir);
  assert.equal(recovered.status, 'uncertain');
  assert.equal(recovered.completed, 0);
  assert.match(recovered.warnings.join(' '), /decoded/);
});

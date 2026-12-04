import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalize } from '../../scripts/generate.mjs';
import { resolveRequest, libraries, DEFAULT_NEGATIVE_PROMPT } from '../lib/config.mjs';

function project(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'novelai-plugin-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, '角色库'));
  fs.writeFileSync(path.join(cwd, '角色库/characters.json'), JSON.stringify({ 林晚: { appearance: '1girl, silver hair, amber eyes', aliases: ['晚晚'], outfit_default: 'school uniform' } }));
  return { cwd, normalize };
}

test('raw prompts are byte-for-byte preserved, including literal @names and empty negatives', async t => {
  const opts = project(t);
  const prompt = '  @not-a-profile, [test]\n中文、"quoted" $()  ';
  const out = await resolveRequest({ mode: 'raw', prompt, negative_prompt: '', scale: 0, seed: 0 }, opts);
  assert.equal(out.final_prompt, prompt);
  assert.equal(out.final_negative_prompt, '');
  assert.equal(out.config.scale, 0);
  assert.equal(out.config.seed, 0);
  await assert.rejects(resolveRequest({ mode: 'raw', prompt, artist: 'sample' }, opts), /Raw mode/);
});

test('characters expand aliases and optional outfit without treating emails as names', async t => {
  const opts = project(t);
  const base = { prompt: '@晚晚, red coat, a@b.com', config_dir: '角色库' };
  const out = await resolveRequest(base, opts);
  assert.equal(out.final_prompt, '1girl, silver hair, amber eyes, red coat, a@b.com');
  assert.equal(out.resolved_characters[0].default_outfit, false);
  const uniform = await resolveRequest({ ...base, prompt: '@林晚+常服, standing' }, opts);
  assert.match(uniform.final_prompt, /school uniform/);
  await assert.rejects(resolveRequest({ ...base, prompt: '@未知' }, opts), /Unknown character/);
});

test('a local preset inherits its artist and supports cancellation', async t => {
  const opts = project(t);
  const dir = path.join(opts.cwd, '角色库');
  fs.writeFileSync(path.join(dir, 'artists.json'), JSON.stringify({ sample: { artist_tags: 'sample' } }));
  fs.writeFileSync(path.join(dir, 'presets.json'), JSON.stringify({ tall: { artist: 'sample', orientation: 'portrait' } }));
  const req = { config_dir: '角色库', prompt: 'cat', preset: 'tall' };
  const result = await resolveRequest(req, opts);
  assert.equal(result.final_prompt, 'sample, cat');
  assert.equal(result.final_negative_prompt, DEFAULT_NEGATIVE_PROMPT);
  assert.deepEqual([result.config.width, result.config.height], [832, 1216]);
  assert.equal((await resolveRequest({ ...req, artist: null }, opts)).final_prompt, 'cat');
});

test('project entries replace entire global entries and unknown configuration fails before generation', async t => {
  const opts = project(t);
  fs.writeFileSync(path.join(opts.cwd, '角色库/artists.json'), JSON.stringify({ sample: { artist_tags: 'custom', negative_tags: 'bad' } }));
  const out = await resolveRequest({ prompt: 'cat', config_dir: '角色库', artist: 'sample' }, opts);
  assert.equal(out.final_prompt, 'custom, cat');
  assert.equal(out.final_negative_prompt, 'bad');
  await assert.rejects(resolveRequest({ prompt: 'cat', artist: 'missing' }, opts), /Unknown artist/);
  await assert.rejects(resolveRequest({ prompt: 'cat', steps: 30 }, opts), /28 steps/);
  fs.writeFileSync(path.join(opts.cwd, '角色库/presets.json'), JSON.stringify({ bad: { steps: 40 } }));
  await assert.rejects(resolveRequest({ prompt: 'cat', config_dir: '角色库', preset: 'bad' }, opts), /Unsupported preset field/);
});

test('img2img resolves relative references against the session, not the host launch directory', async t => {
  const opts = project(t);
  const out = await resolveRequest({ prompt: 'cat', image_path: '参考 图.png', strength: 0, noise: 0 }, opts);
  assert.equal(out.config.action, 'img2img');
  assert.equal(out.config.image_path, path.join(opts.cwd, '参考 图.png'));
  assert.equal(out.config.strength, 0);
});


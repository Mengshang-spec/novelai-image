import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { addArtist, readArtists, updateArtistNegative } from '../scripts/artists.mjs';
import { normalize, buildPayload } from '../scripts/generate.mjs';
import { createStudioServer } from '../studio/server.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const tags = 'sample one,\nsample two';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'novelai-artists-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'dsh-plugin', 'config', 'artists.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ '已有': { artist_tags: 'original' } }));
  return { dir, file };
}

test('artist additions persist exact tags and reject empty or duplicate entries without changing the library', t => {
  const { file } = fixture(t);
  const saved = addArtist({ name: ' 自定义 ', artist_tags: tags }, file);
  assert.equal(saved.name, '自定义');
  assert.equal(readArtists(file)['自定义'].artist_tags, tags);
  assert.equal(readArtists(file)['已有'].artist_tags, 'original');
  const before = fs.readFileSync(file, 'utf8');
  for (const input of [
    { name: '自定义', artist_tags: 'replacement' },
    { name: ' ', artist_tags: tags },
    { name: 'blank', artist_tags: '  ' },
    { name: 'invalid', artist_tags: [] },
  ]) assert.throws(() => addArtist(input, file));
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('generation expands named and inline artist tags once and preserves raw prompts and defaults', () => {
  const inline = normalize({ prompt: 'a cat', artist_tags: tags, seed: 42 });
  assert.equal(inline.prompt, `${tags}, a cat`);
  assert.equal(normalize(inline).prompt, inline.prompt);
  assert.equal(inline.steps, 28);
  assert.equal(normalize({ prompt: '  raw prompt  ', artist: null }).prompt, '  raw prompt  ');
  assert.throws(() => normalize({ prompt: 'cat', artist: 'missing' }), /未知画师串/);
  assert.throws(() => normalize({ prompt: 'cat', artist: 'sample', artist_tags: tags }), /不能同时/);
  assert.throws(() => normalize({ prompt: 'cat', artist_tags: {} }), /字符串/);
});

test('artist negatives persist independently, preserve other fields and can be cleared', t => {
  const { file } = fixture(t);
  const negative = '1.2::blurry, bad anatomy::,\nwatermark';
  addArtist({ name: '专属串', artist_tags: tags, negative_tags: negative }, file);
  assert.equal(readArtists(file)['专属串'].negative_tags, negative);
  const before = readArtists(file);
  updateArtistNegative('已有', { negative_tags: 'lowres' }, file);
  const after = readArtists(file);
  assert.deepEqual(after['专属串'], before['专属串']);
  assert.equal(after['已有'].artist_tags, 'original');
  assert.equal(after['已有'].negative_tags, 'lowres');
  updateArtistNegative('已有', { negative_tags: '' }, file);
  assert.equal(readArtists(file)['已有'].negative_tags, '');
  const unchanged = fs.readFileSync(file, 'utf8');
  assert.throws(() => updateArtistNegative('不存在', { negative_tags: 'x' }, file), /未知/);
  assert.throws(() => updateArtistNegative('已有', { negative_tags: [] }, file), /字符串/);
  assert.throws(() => addArtist({ name: '错误', artist_tags: tags, negative_tags: {} }, file), /字符串/);
  assert.equal(fs.readFileSync(file, 'utf8'), unchanged);
});

test('workbench additions and skill CLI use the same persistent library and dry-run prompt', async t => {
  const { dir, file } = fixture(t);
  fs.cpSync(path.join(root, 'scripts'), path.join(dir, 'scripts'), { recursive: true });
  const server = createStudioServer({ artistsPath: file });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = input => fetch(`${base}/api/artists`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  const response = await post({ name: '工作台新串', artist_tags: tags, negative_tags: 'lowres' });
  assert.equal(response.status, 201);
  assert.equal((await response.json()).artists['工作台新串'].artist_tags, tags);
  const put = input => fetch(`${base}/api/artists/${encodeURIComponent('工作台新串')}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  const updated = await put({ negative_tags: '1.2::blurry::,\nwatermark' });
  assert.equal(updated.status, 200);
  const saved = (await updated.json()).artist;
  assert.equal(saved.artist_tags, tags);
  assert.equal(saved.negative_tags, '1.2::blurry::,\nwatermark');
  assert.equal((await put({ negative_tags: null })).status, 400);
  const duplicate = await post({ name: '工作台新串', artist_tags: 'replace' });
  assert.equal(duplicate.status, 400);
  assert.match((await duplicate.json()).error, /已存在/);
  const blank = await post({ name: 'empty', artist_tags: ' ' });
  assert.equal(blank.status, 400);
  const malformed = await fetch(`${base}/api/artists`, { method: 'POST', body: '{' });
  assert.equal(malformed.status, 400);
  const request = path.join(dir, 'request.json');
  fs.writeFileSync(request, JSON.stringify({ prompt: 'a cat', artist: '工作台新串', steps: 28, seed: 42 }));
  const dryRun = spawnSync(process.execPath, [path.join(dir, 'scripts/generate.mjs'), '--request', request, '--dry-run'], { encoding: 'utf8' });
  assert.equal(dryRun.status, 0, dryRun.stderr);
  const preview = JSON.parse(dryRun.stdout);
  assert.equal(preview.payload.input, `${tags}, a cat`);
  assert.equal(preview.payload.parameters.steps, 28);
  assert.equal(fs.existsSync(path.join(dir, 'outputs')), false);
  const tagsFile = path.join(dir, 'tags.txt');
  fs.writeFileSync(tagsFile, tags);
  const cliAdd = spawnSync(process.execPath, [path.join(dir, 'scripts/artists.mjs'), '--add', '技能新串', '--tags-file', tagsFile], { encoding: 'utf8' });
  assert.equal(cliAdd.status, 0, cliAdd.stderr);
  const listed = await (await fetch(`${base}/api/configs`)).json();
  assert.equal(listed.artists['技能新串'].artist_tags, tags);
  assert.equal(listed.artists['工作台新串'].artist_tags, tags);
  assert.equal(listed.artists['工作台新串'].negative_tags, '1.2::blurry::,\nwatermark');
  assert.equal(listed.artists['已有'].artist_tags, 'original');
});

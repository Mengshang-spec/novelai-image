import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deleteHistoryImages } from '../studio/history.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nai-history-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const outputs = path.join(root, 'outputs');
  fs.mkdirSync(path.join(outputs, 'run'), { recursive: true });
  for (const name of ['image-01.png', 'image-02.webp', 'request.json']) {
    fs.writeFileSync(path.join(outputs, 'run', name), 'test');
  }
  return { root, outputs };
}

test('batch deletion removes only selected images, deduplicates and permits retry', t => {
  const { outputs } = fixture(t);
  const result = deleteHistoryImages(outputs, ['run/image-01.png', 'run/image-01.png']);
  assert.deepEqual(result, { deleted: ['run/image-01.png'], failed: [] });
  assert.equal(fs.existsSync(path.join(outputs, 'run/image-02.webp')), true);
  assert.equal(fs.existsSync(path.join(outputs, 'run/request.json')), true);
  assert.deepEqual(deleteHistoryImages(outputs, ['run/image-01.png', 'run/image-02.webp']).failed, []);
});

test('invalid targets reject the whole batch before touching valid images', t => {
  const { root, outputs } = fixture(t);
  fs.writeFileSync(path.join(root, 'image-03.png'), 'outside');
  for (const id of ['../image-03.png', 'run/request.json', outputs, '']) {
    assert.throws(() => deleteHistoryImages(outputs, ['run/image-01.png', id]));
    assert.equal(fs.existsSync(path.join(outputs, 'run/image-01.png')), true);
  }
  assert.equal(fs.readFileSync(path.join(root, 'image-03.png'), 'utf8'), 'outside');
  for (const ids of [null, [], [1], 'run/image-01.png']) {
    assert.throws(() => deleteHistoryImages(outputs, ids));
  }
});

test('directory failures are reported while other selected files are deleted', t => {
  const { outputs } = fixture(t);
  fs.mkdirSync(path.join(outputs, 'image-03.png'));
  const result = deleteHistoryImages(outputs, ['image-03.png', 'run/image-01.png']);
  assert.deepEqual(result.deleted, ['run/image-01.png']);
  assert.equal(result.failed[0].id, 'image-03.png');
  assert.equal(fs.existsSync(path.join(outputs, 'image-03.png')), true);
});

test('directory links cannot lead deletion outside outputs', t => {
  const { root, outputs } = fixture(t);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'image-04.png'), 'outside');
  fs.symlinkSync(outside, path.join(outputs, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => deleteHistoryImages(outputs, ['linked/image-04.png']));
  assert.equal(fs.readFileSync(path.join(outside, 'image-04.png'), 'utf8'), 'outside');
});

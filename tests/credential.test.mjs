import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('Windows credential round-trip works with an inherited PowerShell 7 module path', {
  skip: process.platform !== 'win32',
}, () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'novelai-credential-test-'));
  const script = fileURLToPath(new URL('../scripts/credential.mjs', import.meta.url));
  const env = { ...process.env, USERPROFILE: profile };
  delete env.NOVELAI_API_KEY;
  const dummy = 'test-token-for-isolated-round-trip';
  try {
    const save = spawnSync(process.execPath, [script, '--stdin'], {
      env, input: dummy, encoding: 'utf8', windowsHide: true,
    });
    assert.equal(save.status, 0, save.stderr);
    const stored = fs.readFileSync(path.join(profile, '.zcode', 'secrets', 'novelai-image.dpapi'), 'utf8');
    assert.ok(!stored.includes(dummy));
    const code = `import {readCredential} from ${JSON.stringify(new URL('../scripts/credential.mjs', import.meta.url).href)}; if(readCredential()!==${JSON.stringify(dummy)}) process.exit(2);`;
    const read = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      env, encoding: 'utf8', windowsHide: true,
    });
    assert.equal(read.status, 0, read.stderr);
    assert.ok(!`${save.stdout}${save.stderr}${read.stdout}${read.stderr}`.includes(dummy));
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

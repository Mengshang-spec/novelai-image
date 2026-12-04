import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { windowsPowerShellEnv } from './powershell.mjs';

const target = path.join(os.homedir(), '.zcode', 'secrets', 'novelai-image.dpapi');

function run(command, options = {}) {
  if (process.platform !== 'win32') throw new Error('Use NOVELAI_API_KEY on this platform.');
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    windowsHide: true, encoding: 'utf8', timeout: 15000,
    env: windowsPowerShellEnv({ NOVELAI_CREDENTIAL_PATH: target }), ...options,
  });
}

export function readCredential() {
  const result = run(
    '$ErrorActionPreference="Stop"; try {'
    + '$secure=ConvertTo-SecureString ([IO.File]::ReadAllText($env:NOVELAI_CREDENTIAL_PATH).Trim());'
    + '$ptr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure);'
    + 'try {[Console]::Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr))}'
    + 'finally {[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)}'
    + '} catch {exit 1}',
  );
  if (result.status !== 0) throw new Error('Cannot read the local Windows credential.');
  return result.stdout.trim();
}

function saveCredential(stdin) {
  const acquire = stdin
    ? '$token=[Console]::In.ReadToEnd().Trim(); if(!$token -or $token -match "\\s"){exit 1};'
      + '$secure=ConvertTo-SecureString $token -AsPlainText -Force; $token=$null;'
    : '$secure=Read-Host "NovelAI API token" -AsSecureString; if($secure.Length -eq 0){exit 1};';
  const command = '$ErrorActionPreference="Stop"; try {' + acquire
    + '[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($env:NOVELAI_CREDENTIAL_PATH))|Out-Null;'
    + '[IO.File]::WriteAllText($env:NOVELAI_CREDENTIAL_PATH,(ConvertFrom-SecureString $secure));'
    + '} catch {exit 1}';
  let result;
  if (stdin) {
    result = run(command, { input: fs.readFileSync(0, 'utf8') });
  } else {
    result = spawnSync('powershell.exe', ['-NoProfile', '-Command', command], {
      stdio: 'inherit', env: windowsPowerShellEnv({ NOVELAI_CREDENTIAL_PATH: target }),
    });
  }
  if (result.status !== 0) throw new Error('Credential save failed.');
  console.log('Credential saved with Windows DPAPI.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length && !(args.length === 1 && args[0] === '--stdin')) throw new Error('Usage: node credential.mjs [--stdin]');
    saveCredential(args[0] === '--stdin');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

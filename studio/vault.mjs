import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { windowsPowerShellEnv } from '../scripts/powershell.mjs';

const prefix = 'STUDIO_VAULT_';
export const isVaultReference = value => /^STUDIO_VAULT_[0-9a-f]{32}$/.test(value);

function runVault(ref, command, input) {
  const file = path.join(os.homedir(), '.zcode', 'secrets', ref + '.dpapi');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$ErrorActionPreference="Stop";' + command], {
    input, windowsHide: true, encoding: 'utf8', timeout: 15000,
    env: windowsPowerShellEnv({ STUDIO_VAULT_PATH: file }),
  });
  if (result.status !== 0) throw new Error('无法访问当前 Windows 用户的加密凭据。');
  return result.stdout.trim();
}

export function storeSecret(token) {
  if (process.platform !== 'win32') throw new Error('请通过密钥环境变量配置此渠道。');
  const ref = prefix + randomUUID().replaceAll('-', '');
  fs.mkdirSync(path.join(os.homedir(), '.zcode', 'secrets'), { recursive: true });
  runVault(ref, '$s=ConvertTo-SecureString ([Console]::In.ReadToEnd()) -AsPlainText -Force;' +
    '[IO.File]::WriteAllText($env:STUDIO_VAULT_PATH, (ConvertFrom-SecureString $s))', token);
  if (readSecret(ref) !== token) throw new Error('凭据回读校验失败。');
  return ref;
}

export function readSecret(ref) {
  if (!isVaultReference(ref) || process.platform !== 'win32') return '';
  const file = path.join(os.homedir(), '.zcode', 'secrets', ref + '.dpapi');
  if (!fs.existsSync(file)) return '';
  return runVault(ref, '$s=ConvertTo-SecureString ([IO.File]::ReadAllText($env:STUDIO_VAULT_PATH));' +
    '$p=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s);' +
    'try {[Console]::Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($p))}' +
    'finally {[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($p)}');
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const MAX_BYTES = 64 * 1024 * 1024;

function pythonExecutable() {
  if (process.env.NOVELAI_PYTHON) return process.env.NOVELAI_PYTHON;
  const bundled = path.join(os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'python', process.platform === 'win32' ? 'python.exe' : 'bin/python3');
  if (fs.existsSync(bundled)) return bundled;
  return process.platform === 'win32' ? 'python' : 'python3';
}

export function prepareImage(config) {
  if (config.action !== 'img2img') return null;
  const source = path.resolve(config.image_path);
  let stat;
  try { stat = fs.statSync(source); } catch { throw new Error(`Reference image does not exist: ${source}`); }
  if (!stat.isFile() || stat.size === 0 || stat.size > MAX_BYTES) {
    throw new Error('Reference image must be a non-empty file no larger than 64 MiB.');
  }
  const script = fileURLToPath(new URL('./prepare_image.py', import.meta.url));
  const result = spawnSync(pythonExecutable(), [script, '--input', source, '--width', String(config.width), '--height', String(config.height)], {
    windowsHide: true, timeout: 30000, maxBuffer: MAX_BYTES,
  });
  if (result.status !== 0) {
    const message = result.stderr?.toString('utf8').trim().slice(0, 800) || result.error?.message || 'Python image conversion failed.';
    throw new Error(`Reference image: ${message} Set NOVELAI_PYTHON to Python with Pillow installed.`);
  }
  const data = result.stdout;
  if (data.length < 24 || !data.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
      || data.readUInt32BE(16) !== config.width || data.readUInt32BE(20) !== config.height) {
    throw new Error('Reference image preparation returned an invalid PNG or dimensions.');
  }
  return { source, data, base64: data.toString('base64') };
}

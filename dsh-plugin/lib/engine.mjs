import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';

const packagedGenerator = fileURLToPath(new URL('../engine/generate.mjs', import.meta.url));
export const defaultGenerator = existsSync(packagedGenerator) ? packagedGenerator : fileURLToPath(new URL('../../scripts/generate.mjs', import.meta.url));
const workerFile = fileURLToPath(new URL('./worker.mjs', import.meta.url));
const active = new Set();
const marker = 'dsh-novelai-image/v1';
async function json(file) { return JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '')); }
async function write(file, data) {
  const temp = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(temp, JSON.stringify(data, null, 2));
  await fs.rename(temp, file);
}

export async function loadGenerator(generator = defaultGenerator) {
  return import(pathToFileURL(path.resolve(generator)));
}

export async function getResult(runDir) {
  runDir = path.resolve(runDir);
  const meta = await json(path.join(runDir, 'plugin-run.json'));
  if (meta.format !== marker || meta.run_id !== path.basename(runDir)) throw new Error('Not a NovelAI plugin run directory.');
  const images = [];
  const { decodeImages } = await loadGenerator();
  let base;
  const folders = await fs.readdir(path.join(runDir, 'images'), { withFileTypes: true }).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
  for (const folder of folders.filter(f => f.isDirectory())) {
    const dir = path.join(runDir, 'images', folder.name);
    try { base = await json(path.join(dir, 'result.json')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    for (const file of await fs.readdir(dir)) {
      const matched = file.match(/^image-\d+-seed-(\d+)\.(png|jpg|jpeg|webp)$/);
      if (!matched) continue;
      try {
        decodeImages(await fs.readFile(path.join(dir, file)));
        images.push({ file: path.join(dir, file), seed: Number(matched[1]) });
      } catch { /* Interrupted writes are not completed images. */ }
    }
  }
  let status = meta.status;
  let uncertain = meta.server_result_unknown ?? false;
  if (base) {
    status = base.status;
    uncertain = /Network request failed|truncat|ZIP|Expected|invalid image|PNG response/i.test(base.error ?? '');
  } else if (status === 'running' && !active.has(runDir)) {
    status = 'interrupted';
    uncertain = true;
  }
  const incomplete = status === 'completed' && images.length !== meta.request.config.count;
  if (incomplete) uncertain = true;
  if (uncertain) status = 'uncertain';
  return { run_id: meta.run_id, run_dir: runDir, status, requested: meta.request.config.count, completed: images.length, images, request: meta.request, server_result_unknown: uncertain, error: base?.error ?? meta.error ?? null, warnings: [...(uncertain ? ['The server may have processed this request. Check saved images before deciding to submit again.'] : []), ...(incomplete ? ['The run reports success but the expected saved images could not all be located or decoded.'] : [])] };
}

function stopTree(child) {
  if (!child.pid || child.exitCode !== null) return Promise.resolve();
  if (process.platform !== 'win32') { child.kill('SIGTERM'); return Promise.resolve(); }
  return new Promise(resolve => {
    const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.once('error', () => { child.kill(); resolve(); });
    killer.once('close', resolve);
  });
}

export async function generate(resolved, { cwd, generator = defaultGenerator, nodePath = process.execPath, signal, worker = workerFile } = {}) {
  signal?.throwIfAborted();
  const runId = `dsh-${randomUUID()}`;
  const runDir = path.join(resolved.config.output_dir, runId);
  await fs.mkdir(runDir, { recursive: true });
  const meta = { format: marker, run_id: runId, status: 'prepared', started_at: new Date().toISOString(), request: resolved };
  await write(path.join(runDir, 'plugin-run.json'), meta);
  const requestFile = path.join(runDir, 'generator-request.json');
  await write(requestFile, { ...resolved.config, output_dir: path.join(runDir, 'images') });
  signal?.throwIfAborted();
  meta.status = 'running';
  await write(path.join(runDir, 'plugin-run.json'), meta);
  active.add(runDir);
  let launchError, exitCode;
  try {
    await new Promise(resolve => {
      const child = spawn(nodePath, [worker, generator, requestFile, runDir], { cwd, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      let tail = '', stopPromise;
      child.stderr.on('data', data => { tail = (tail + data.toString()).slice(-4096); });
      const abort = () => { stopPromise ??= stopTree(child); };
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      child.once('error', e => { launchError = e.message; });
      child.once('close', async code => {
        signal?.removeEventListener('abort', abort);
        await stopPromise;
        exitCode = code;
        if (code !== 0 && !launchError) {
          try { launchError = (await json(path.join(runDir, 'worker-error.json'))).message; }
          catch { launchError = tail.trim() || `Generator exited with code ${code}`; }
        }
        resolve();
      });
    });
  } finally {
    active.delete(runDir);
    meta.status = exitCode === 0 ? 'completed' : signal?.aborted ? 'interrupted' : 'failed';
    meta.server_result_unknown = signal?.aborted === true;
    meta.error = launchError ?? null;
    meta.finished_at = new Date().toISOString();
    await write(path.join(runDir, 'plugin-run.json'), meta);
  }
  return getResult(runDir);
}

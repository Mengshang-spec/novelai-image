import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
const dist = path.join(root, 'dist');
await fs.mkdir(dist, { recursive: true });
const staging = await fs.mkdtemp(path.join(dist, 'pack-'));
try {
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const files = ['index.mjs', 'cordis.patch.yml', 'icon.svg', 'locale/en.json', 'locale/zh.json',
    'lib/config.mjs', 'lib/engine.mjs', 'lib/tools.mjs', 'lib/worker.mjs'];
  const engine = ['artists.mjs', 'credential.mjs', 'generate.mjs', 'image.mjs', 'powershell.mjs', 'prepare_image.py'];
  for (const file of [...files, ...engine.map(name => 'engine/' + name)]) {
    const dest = path.join(staging, file);
    const source = file.startsWith('engine/') ? path.resolve(root, '../scripts', path.basename(file)) : path.join(root, file);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(source, dest);
  }
  await fs.mkdir(path.join(staging, 'config'));
  for (const name of ['artists', 'characters', 'presets']) {
    await fs.writeFile(path.join(staging, 'config', name + '.json'), '{}\n');
  }
  const packed = { ...manifest, files: [...manifest.files, 'engine'], scripts: {} };
  await fs.writeFile(path.join(staging, 'package.json'), JSON.stringify(packed, null, 2));
  const npmCli = process.env.npm_execpath || path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  const result = spawnSync(process.execPath, [npmCli, 'pack', '--ignore-scripts', '--json', '--pack-destination', dist], { cwd: staging, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(result.stderr || result.error?.message || 'npm pack failed');
  const info = JSON.parse(result.stdout)[0];
  console.log(JSON.stringify({ file: path.join(dist, info.filename), files: info.files.map(f => f.path) }, null, 2));
} finally {
  await fs.rm(staging, { recursive: true, force: true });
}

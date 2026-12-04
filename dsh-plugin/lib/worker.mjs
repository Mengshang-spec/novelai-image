import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [generator, requestFile, runDir] = process.argv.slice(2);
try {
  const { main } = await import(pathToFileURL(generator));
  main(['--request', requestFile]);
} catch (error) {
  fs.writeFileSync(path.join(runDir, 'worker-error.json'), JSON.stringify({ message: error.message }));
  process.exitCode = 1;
}

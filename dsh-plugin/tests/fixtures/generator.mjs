import fs from 'node:fs';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
export { normalize } from '../../../scripts/generate.mjs';

function crc(buf) {
  let v = 0xffffffff;
  for (const byte of buf) { v ^= byte; for (let i = 0; i < 8; i++) v = (v >>> 1) ^ ((v & 1) ? 0xedb88320 : 0); }
  return (v ^ 0xffffffff) >>> 0;
}
function chunk(type, bytes) {
  const data = Buffer.concat([Buffer.from(type), bytes]);
  const size = Buffer.alloc(4), check = Buffer.alloc(4);
  size.writeUInt32BE(bytes.length); check.writeUInt32BE(crc(data));
  return Buffer.concat([size, data, check]);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(1); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 2;
export const png = Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.from([0,255,160,90]))), chunk('IEND', Buffer.alloc(0))]);

export function main(args) {
  const config = JSON.parse(fs.readFileSync(args[1], 'utf8'));
  const dir = path.join(config.output_dir, 'fixture-run');
  fs.mkdirSync(dir, { recursive: true });
  const images = [];
  if (config.prompt === 'slow') { fs.writeFileSync(path.join(dir, 'started'), 'ready'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000); }
  const limit = config.prompt === 'partial' ? 1 : config.count;
  for (let index = 0; index < limit; index++) {
    const seed = (config.seed + index) >>> 0;
    const file = path.join(dir, `image-${String(index + 1).padStart(2, '0')}-seed-${seed}.png`);
    fs.writeFileSync(file, png);
    images.push({ file, seed });
  }
  const result = { status: limit === config.count ? 'completed' : 'partial', requested: config.count, completed: limit, images };
  if (limit !== config.count) result.error = 'NovelAI HTTP 429. Too many requests.';
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result));
  if (result.error) throw new Error(result.error);
}

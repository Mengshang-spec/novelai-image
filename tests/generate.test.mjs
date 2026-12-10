import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { deflateRawSync } from 'node:zlib';
import { normalize, buildPayload, decodeImages, generate, main } from '../scripts/generate.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', 'base64');

test('new requests default to V5 Full and its guidance setting', () => {
  const config = normalize({prompt:'cat', seed:12345});
  const payload = buildPayload(config);
  assert.equal(payload.model, 'nai-diffusion-5-full');
  assert.equal(payload.parameters.scale, 7);
  assert.equal(payload.parameters.params_version, 4);
  assert.equal(payload.parameters.v4_prompt.caption.base_caption, 'cat');
  assert.equal(payload.parameters.uncond_scale, 1);
  assert.equal(payload.parameters.noise_schedule, undefined);
});

test('V5 Full preserves explicit prompt, seed and guidance', () => {
  const payload = buildPayload(normalize({prompt:'橘猫', negative_prompt:'text', model:'nai-diffusion-5-full', seed:0, scale:5}));
  assert.equal(payload.model, 'nai-diffusion-5-full');
  assert.equal(payload.parameters.seed, 0);
  assert.equal(payload.parameters.scale, 5);
  assert.equal(payload.parameters.v4_prompt.caption.base_caption, '橘猫');
  assert.equal(payload.parameters.v4_negative_prompt.caption.base_caption, 'text');
});

test('other models are rejected rather than substituting a different model', () => {
  for (const model of ['nai-diffusion-4-5-full', 'nai-diffusion-5-curated', 'nai-diffusion-3']) {
    assert.throws(() => normalize({prompt:'cat', model}), /Only V5 Full/);
  }
});

function zipImage(image, method = 8) {
  const name = Buffer.from('../../image.png');
  const packed = method === 8 ? deflateRawSync(image) : image;
  let crc = 0xffffffff;
  for (const byte of image) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(packed.length, 18);
  local.writeUInt32LE(image.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(packed.length, 20);
  central.writeUInt32LE(image.length, 24);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + packed.length, 16);
  return Buffer.concat([local, name, packed, central, name, end]);
}

test('fixed seed, empty negative prompt and explicit sampler are preserved', () => {
  const config = normalize({prompt:'橘猫', seed:0, negative_prompt:'', sampler:'k_dpmpp_2m', width:832, height:1216});
  const payload = buildPayload(config);
  assert.equal(payload.parameters.seed, 0);
  assert.equal(payload.parameters.uc, '');
  assert.equal(payload.parameters.sampler, 'k_dpmpp_2m');
  assert.equal(payload.parameters.v4_prompt.caption.base_caption, '橘猫');
  assert.equal(payload.parameters.height, 1216);
});

test('invalid dimensions, excess area, unknown fields and invalid seeds are rejected', () => {
  for (const extra of [{width:833}, {width:2048,height:2048}, {seed:-1}, {seed:0x100000000}, {count:9}, {api_key:'dummy'}]) {
    assert.throws(() => normalize({prompt:'cat', ...extra}));
  }
});

test('direct PNG and stored/deflated ZIP images decode to the original bytes', () => {
  for (const input of [png, zipImage(png, 0), zipImage(png, 8)]) {
    const images = decodeImages(input);
    assert.equal(images.length, 1);
    assert.equal(images[0].extension, '.png');
    assert.deepEqual(images[0].data, png);
  }
});

test('truncated and corrupt archives fail instead of becoming output images', () => {
  assert.throws(() => decodeImages(zipImage(png).subarray(0, 30)));
  const corrupt = zipImage(png, 0);
  corrupt[30 + Buffer.byteLength('../../image.png') + 20] ^= 1;
  assert.throws(() => decodeImages(corrupt), /integrity/);
  assert.throws(() => decodeImages(Buffer.from('{"error":"failed"}')));
});

test('dry-run reads BOM-prefixed JSON without starting any subprocess', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'novelai-dry-run-'));
  const log = t.mock.method(console, 'log', () => {});
  const spawn = t.mock.method(childProcess, 'spawnSync', () => { throw new Error('Unexpected subprocess'); });
  syncBuiltinESMExports();
  try {
    const file = path.join(temp, 'request.json');
    fs.writeFileSync(file, '\uFEFF' + JSON.stringify({prompt:'cat', seed:12345}));
    main(['--request', file, '--dry-run']);
    const output = JSON.parse(log.mock.calls[0].arguments[0]);
    assert.equal(output.payload.parameters.seed, 12345);
    assert.equal(spawn.mock.callCount(), 0);
    assert.deepEqual(fs.readdirSync(temp), ['request.json']);
  } finally {
    t.mock.restoreAll(); syncBuiltinESMExports();
    fs.rmSync(temp, {recursive:true,force:true});
  }
});

test('CLI executes through a skill directory junction', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'novelai-linked-cli-'));
  try {
    const target = path.resolve(import.meta.dirname, '..');
    const link = path.join(temp, 'skill-link');
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    const file = path.join(temp, 'request.json');
    fs.writeFileSync(file, JSON.stringify({prompt:'cat', seed:12345}));
    const result = childProcess.spawnSync(process.execPath, [path.join(link, 'scripts', 'generate.mjs'), '--request', file, '--dry-run'], {encoding:'utf8', windowsHide:true});
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.trim(), 'CLI must run rather than exit silently through a link');
    const output = JSON.parse(result.stdout);
    assert.equal(output.payload.model, 'nai-diffusion-5-full');
  } finally {
    fs.rmSync(temp, {recursive:true,force:true});
  }
});

test('connection check uses the image domain and never requests generation', t => {
  const savedKey = process.env.NOVELAI_API_KEY;
  const savedProxy = process.env.NOVELAI_PROXY;
  process.env.NOVELAI_API_KEY = 'dummy-token';
  process.env.NOVELAI_PROXY = 'direct';
  const urls = [];
  t.mock.method(console, 'log', () => {});
  t.mock.method(childProcess, 'spawnSync', (command, args) => {
    assert.equal(command, 'curl');
    urls.push(args.at(-1));
    fs.writeFileSync(args[args.indexOf('--output') + 1], JSON.stringify({tier:1}));
    return {status:0,stdout:'200',stderr:''};
  });
  syncBuiltinESMExports();
  try {
    main(['--check']);
    assert.deepEqual(urls, ['https://image.novelai.net/user/subscription']);
  } finally {
    if (savedKey === undefined) delete process.env.NOVELAI_API_KEY; else process.env.NOVELAI_API_KEY = savedKey;
    if (savedProxy === undefined) delete process.env.NOVELAI_PROXY; else process.env.NOVELAI_PROXY = savedProxy;
    t.mock.restoreAll(); syncBuiltinESMExports();
  }
});

test('batch failure records completed images, wraps seeds, and does not retry', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'novelai-batch-'));
  const seeds = [];
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    assert.equal(command, 'curl');
    assert.ok(!args.join(' ').includes('dummy-token'));
    assert.ok(options.input.includes('Authorization: Bearer dummy-token'));
    assert.ok(!args.includes('--location'));
    const payload = JSON.parse(fs.readFileSync(args[args.indexOf('--data-binary') + 1].slice(1), 'utf8'));
    seeds.push(payload.parameters.seed);
    fs.writeFileSync(args[args.indexOf('--output') + 1], seeds.length === 1 ? zipImage(png) : Buffer.from('rate limited'));
    return {status:0,stdout:seeds.length === 1 ? '200' : '429',stderr:''};
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => generate(normalize({prompt:'cat',seed:0xffffffff,count:3,output_dir:temp}), 'dummy-token', ''), /Completed 1\/3/);
    assert.deepEqual(seeds, [0xffffffff, 0]);
    const directory = path.join(temp, fs.readdirSync(temp)[0]);
    const result = JSON.parse(fs.readFileSync(path.join(directory, 'result.json'), 'utf8'));
    assert.equal(result.status, 'partial');
    assert.equal(result.completed, 1);
    assert.deepEqual(fs.readFileSync(result.images[0].file), png);
    for (const name of ['request.json','result.json']) assert.ok(!fs.readFileSync(path.join(directory,name),'utf8').includes('dummy-token'));
    assert.ok(fs.readdirSync(directory).every(name => !name.includes('..')));
  } finally {
    t.mock.restoreAll(); syncBuiltinESMExports();
    fs.rmSync(temp,{recursive:true,force:true});
  }
});

test('char_captions flow into v4_prompt and characterPrompts', () => {
  const config = normalize({
    prompt: 'base scene',
    seed: 1,
    char_captions: [
      {char_caption: '1girl, white pantyhose', centers: [{x: 0.5, y: 0.6}]},
      {char_caption: '1boy, muscular', centers: [{x: 0.85, y: 0.3}]},
    ],
  });
  const payload = buildPayload(config, 1, null);
  assert.equal(payload.parameters.v4_prompt.use_coords, true);
  assert.equal(payload.parameters.v4_prompt.caption.base_caption, 'base scene');
  assert.equal(payload.parameters.v4_prompt.caption.char_captions.length, 2);
  assert.deepEqual(payload.parameters.v4_prompt.caption.char_captions[1].centers[0], {x: 0.85, y: 0.3});
  assert.equal(payload.parameters.characterPrompts.length, 2);
  assert.equal(payload.parameters.characterPrompts[0].prompt, '1girl, white pantyhose');
  assert.deepEqual(payload.parameters.characterPrompts[1].center, {x: 0.85, y: 0.3});
});

test('char_captions default to disabled coords when absent', () => {
  const payload = buildPayload(normalize({prompt: 'cat', seed: 1}), 1, null);
  assert.equal(payload.parameters.v4_prompt.use_coords, false);
  assert.deepEqual(payload.parameters.v4_prompt.caption.char_captions, []);
  assert.deepEqual(payload.parameters.characterPrompts, []);
});

test('char_captions reject bad shapes and over six characters', () => {
  assert.throws(() => normalize({prompt: 'cat', char_captions: 'nope'}), /must be an array/);
  assert.throws(() => normalize({prompt: 'cat', char_captions: [{char_caption: ''}]}), /char_caption is required/);
  assert.throws(() => normalize({prompt: 'cat', char_captions: [{char_caption: '1girl', centers: [{x: 2, y: 0.5}]}]}), /centers\.x/);
  assert.throws(() => normalize({prompt: 'cat', char_captions: Array.from({length: 7}, () => ({char_caption: '1girl'}))}), /at most 6/);
});

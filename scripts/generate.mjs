import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { readCredential } from './credential.mjs';
import { windowsPowerShellEnv } from './powershell.mjs';
import { prepareImage } from './image.mjs';
import { resolveArtistPrompt } from './artists.mjs';
export { prepareImage } from './image.mjs';

const MAX_BYTES = 64 * 1024 * 1024;
const allowedKeys = new Set([
  'prompt', 'negative_prompt', 'model', 'width', 'height', 'steps', 'scale',
  'seed', 'count', 'output_dir', 'sampler', 'cfg_rescale',
  'action', 'image_path', 'strength', 'noise', 'extra_noise_seed',
  'artist', 'artist_tags', 'char_captions',
]);

function numberIn(value, name, min, max, integer = false) {
  if (typeof value !== 'number' || !Number.isFinite(value)
      || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new Error(`${name} must be ${integer ? 'an integer' : 'a number'} in ${min}..${max}.`);
  }
  return value;
}

export function normalize(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Request must be a JSON object.');
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) throw new Error(`Unknown request field: ${key}`);
  }
  if (typeof input.prompt !== 'string' || !input.prompt.trim()) throw new Error('prompt is required.');
  const config = {
    action: input.action ?? (input.image_path !== undefined ? 'img2img' : 'generate'),
    prompt: resolveArtistPrompt(input),
    negative_prompt: input.negative_prompt ?? '',
    model: input.model ?? 'nai-diffusion-5-full',
    width: input.width ?? 1024,
    height: input.height ?? 1024,
    steps: input.steps ?? 28,
    scale: input.scale ?? 7,
    seed: input.seed ?? randomInt(0, 0x100000000),
    count: input.count ?? 1,
    output_dir: input.output_dir ?? 'outputs/novelai',
    sampler: input.sampler ?? 'k_euler_ancestral',
    cfg_rescale: input.cfg_rescale ?? 0,
  };
  if (!['generate', 'img2img'].includes(config.action)) throw new Error('action must be generate or img2img.');
  if (config.action === 'img2img') {
    if (typeof input.image_path !== 'string' || !input.image_path.trim()) throw new Error('img2img requires a local image_path.');
    config.image_path = path.resolve(input.image_path);
    config.strength = numberIn(input.strength ?? 0.7, 'strength', 0, 1);
    config.noise = numberIn(input.noise ?? 0, 'noise', 0, 1);
    if (input.extra_noise_seed !== undefined) config.extra_noise_seed = numberIn(input.extra_noise_seed, 'extra_noise_seed', 0, 0xffffffff, true);
  } else {
    for (const key of ['image_path', 'strength', 'noise', 'extra_noise_seed']) {
      if (input[key] !== undefined) throw new Error(`${key} requires img2img.`);
    }
  }
  if (input.char_captions !== undefined) {
    if (!Array.isArray(input.char_captions)) throw new Error('char_captions must be an array.');
    if (input.char_captions.length > 6) throw new Error('char_captions supports at most 6 characters.');
    config.char_captions = input.char_captions.map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`char_captions[${index}] must be an object.`);
      if (typeof entry.char_caption !== 'string' || !entry.char_caption.trim()) throw new Error(`char_captions[${index}].char_caption is required.`);
      const centers = entry.centers ?? [{ x: 0.5, y: 0.5 }];
      if (!Array.isArray(centers) || !centers.length) throw new Error(`char_captions[${index}].centers must be a non-empty array.`);
      return {
        char_caption: entry.char_caption.trim(),
        centers: centers.map(point => ({
          x: numberIn(point?.x, `char_captions[${index}].centers.x`, 0, 1),
          y: numberIn(point?.y, `char_captions[${index}].centers.y`, 0, 1),
        })),
      };
    });
  }
  if (config.model !== 'nai-diffusion-5-full') throw new Error('Only V5 Full (nai-diffusion-5-full) is supported.');
  for (const key of ['negative_prompt', 'sampler', 'output_dir']) {
    if (typeof config[key] !== 'string') throw new Error(`${key} must be a string.`);
  }
  if (!config.output_dir.trim()) throw new Error('output_dir must not be empty.');
  for (const key of ['width', 'height']) {
    numberIn(config[key], key, 64, 2048, true);
    if (config[key] % 64) throw new Error(`${key} must be a multiple of 64.`);
  }
  if (config.width * config.height > 3145728) throw new Error('Image area exceeds 3,145,728 pixels.');
  numberIn(config.steps, 'steps', 1, 50, true);
  numberIn(config.scale, 'scale', 0, 10);
  numberIn(config.cfg_rescale, 'cfg_rescale', 0, 1);
  numberIn(config.seed, 'seed', 0, 0xffffffff, true);
  numberIn(config.count, 'count', 1, 8, true);
  return config;
}

export function buildPayload(config, seed = config.seed, image = null) {
  const parameters = {
    params_version: 4,
    width: config.width, height: config.height,
    scale: config.scale, sampler: config.sampler,
    steps: config.steps, seed, n_samples: 1,
    uc: config.negative_prompt,
    negative_prompt: config.negative_prompt,
    uncond_scale: 1,
    cfg_rescale: config.cfg_rescale,
    qualityToggle: false, ucPreset: 3,
    sm: false, sm_dyn: false, dynamic_thresholding: false,
    legacy: false, legacy_v3_extend: false,
    reference_image_multiple: [],
    reference_information_extracted_multiple: [],
    reference_strength_multiple: [],
  };
  if (config.action === 'img2img') {
    if (typeof image !== 'string' || !image) throw new Error('img2img requires a prepared reference image.');
    Object.assign(parameters, {
      image, strength: config.strength, noise: config.noise,
      extra_noise_seed: config.extra_noise_seed ?? seed,
    });
  }
  Object.assign(parameters, {
      autoSmea: false, legacy_uc: false,
      deliberate_euler_ancestral_bug: false, prefer_brownian: true,
      normalize_reference_strength_multiple: true,
      characterPrompts: (config.char_captions ?? []).map(entry => ({
        prompt: entry.char_caption, uc: '', center: entry.centers[0], enabled: true,
      })),
      v4_prompt: {
        caption: { base_caption: config.prompt, char_captions: config.char_captions ?? [] },
        use_coords: Boolean(config.char_captions?.length), use_order: true,
      },
      v4_negative_prompt: {
        caption: { base_caption: config.negative_prompt, char_captions: [] },
        legacy_uc: false,
      },
  });
  return { input: config.prompt, model: config.model, action: config.action ?? 'generate', parameters };
}

function powershell(command) {
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8', windowsHide: true, timeout: 15000,
    env: windowsPowerShellEnv(),
  });
}

function getToken() {
  let token = process.env.NOVELAI_API_KEY?.trim();
  if (!token && process.platform === 'win32') {
    try { token = readCredential(); } catch { /* Fall through to setup guidance. */ }
  }
  if (!token) throw new Error('No credential. Set NOVELAI_API_KEY or run node credential.mjs.');
  if (/\s/.test(token)) throw new Error('Invalid API key format.');
  return token;
}

function getProxy() {
  const explicit = process.env.NOVELAI_PROXY;
  if (explicit === 'direct') return '';
  let proxy = explicit ?? process.env.HTTPS_PROXY ?? process.env.https_proxy;
  if (!proxy && process.platform === 'win32') {
    const result = powershell(
      '$p=Get-ItemProperty "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"; '
      + 'if($p.ProxyEnable -eq 1){[Console]::Write($p.ProxyServer)}',
    );
    if (result.status === 0) {
      const setting = result.stdout.trim();
      proxy = setting.includes('=')
        ? setting.split(';').find(value => value.trim().startsWith('https='))?.split('=').slice(1).join('=')
        : setting;
    }
  }
  if (!proxy) return '';
  if (!proxy.includes('://')) proxy = `http://${proxy}`;
  let parsed;
  try { parsed = new URL(proxy); } catch { throw new Error('Invalid proxy URL.'); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Only HTTP/HTTPS proxies are supported.');
  return proxy;
}

function quoteCurl(value) {
  if (/[\r\n\0]/.test(value)) throw new Error('Invalid curl configuration value.');
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function request(url, token, proxy, outputFile, requestFile) {
  const args = [
    '--disable', '--silent', '--show-error', '--connect-timeout', '20',
    '--max-time', '180', '--max-filesize', String(MAX_BYTES), '--proto', '=https',
    '--config', '-', '--output', outputFile, '--write-out', '%{http_code}',
  ];
  let curlConfig = `header = ${quoteCurl(`Authorization: Bearer ${token}`)}\n`;
  curlConfig += `proxy = ${quoteCurl(proxy)}\n`;
  curlConfig += 'noproxy = ""\n';
  if (requestFile) {
    args.push('--request', 'POST', '--header', 'Content-Type: application/json', '--data-binary', `@${requestFile}`);
  }
  args.push(url);
  const result = spawnSync('curl', args, {
    input: curlConfig, encoding: 'utf8', windowsHide: true,
    timeout: 190000, maxBuffer: 1024 * 1024,
  });
  if (result.status !== 0) {
    const diagnostic = (result.stderr || result.error?.message || 'curl failed')
      .split(token).join('[redacted]').replace(/pst-[A-Za-z0-9_-]+/g, '[redacted]').slice(0, 500).trim();
    throw new Error(`Network request failed: ${diagnostic}. Check output before retrying.`);
  }
  const status = Number(result.stdout.trim());
  if (!Number.isInteger(status) || status < 200 || status >= 300) {
    const hints = {
      400: 'Check model and generation parameters.', 401: 'Check the API key.',
      402: 'Check account credits.', 403: 'Check key and account permissions.',
      422: 'Check generation parameters.', 429: 'Rate limited; wait before retrying.',
    };
    // Keep account response bodies out of logs and output directories.
    throw new Error(`NovelAI HTTP ${status || 'unknown'}. ${hints[status] ?? 'Service request failed.'}`);
  }
}

function imageExtension(data) {
  if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return '.png';
  if (data[0] === 255 && data[1] === 216 && data[2] === 255) return '.jpg';
  if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  return null;
}

function crc32(data) {
  let value = 0xffffffff;
  for (const byte of data) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  }
  return (value ^ 0xffffffff) >>> 0;
}

export function decodeImages(data) {
  const direct = imageExtension(data);
  if (direct) return [{ extension: direct, data }];
  if (data.length < 22 || data.readUInt32LE(0) !== 0x04034b50) throw new Error('Expected a ZIP archive or image.');
  let end = -1;
  for (let offset = data.length - 22; offset >= Math.max(0, data.length - 65557); offset--) {
    if (data.readUInt32LE(offset) === 0x06054b50 && offset + 22 + data.readUInt16LE(offset + 20) === data.length) {
      end = offset;
      break;
    }
  }
  if (end < 0) throw new Error('ZIP end record is missing.');
  if (data.readUInt16LE(end + 4) || data.readUInt16LE(end + 6)) throw new Error('Multipart ZIP is unsupported.');
  const count = data.readUInt16LE(end + 10);
  let offset = data.readUInt32LE(end + 16);
  if (count > 32) throw new Error('Too many ZIP entries.');
  const images = [];
  let totalBytes = 0;
  for (let index = 0; index < count; index++) {
    if (offset + 46 > end || data.readUInt32LE(offset) !== 0x02014b50) throw new Error('Invalid ZIP directory.');
    const flags = data.readUInt16LE(offset + 8);
    const method = data.readUInt16LE(offset + 10);
    const checksum = data.readUInt32LE(offset + 16);
    const packed = data.readUInt32LE(offset + 20);
    const unpacked = data.readUInt32LE(offset + 24);
    const nameLength = data.readUInt16LE(offset + 28);
    const extraLength = data.readUInt16LE(offset + 30);
    const commentLength = data.readUInt16LE(offset + 32);
    const local = data.readUInt32LE(offset + 42);
    if (offset + 46 + nameLength + extraLength + commentLength > end) throw new Error('Invalid ZIP entry size.');
    const name = data.toString('utf8', offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + extraLength + commentLength;
    if (!/\.(png|jpe?g|webp)$/i.test(name)) continue;
    if ((flags & 1) || ![0, 8].includes(method)) throw new Error('Unsupported ZIP compression or encryption.');
    totalBytes += unpacked;
    if (totalBytes > MAX_BYTES) throw new Error('ZIP images exceed the size limit.');
    if (local + 30 > data.length || data.readUInt32LE(local) !== 0x04034b50) throw new Error('Invalid ZIP local header.');
    const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
    if (start + packed > data.length) throw new Error('Truncated ZIP entry.');
    const compressed = data.subarray(start, start + packed);
    const image = method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: MAX_BYTES });
    if (image.length !== unpacked || crc32(image) !== checksum) throw new Error('ZIP integrity check failed.');
    const extension = imageExtension(image);
    if (!extension) throw new Error('ZIP entry has an invalid image signature.');
    // Generate local filenames instead of trusting archive paths.
    images.push({ extension, data: image });
  }
  if (!images.length) throw new Error('ZIP contains no supported images.');
  return images;
}

function writeJson(target, data) {
  fs.writeFileSync(target, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx' });
}

export function generate(config, token, proxy, preparedImage = prepareImage(config)) {
  const outputRoot = path.resolve(config.output_dir);
  fs.mkdirSync(outputRoot, { recursive: true });
  const directory = fs.mkdtempSync(path.join(outputRoot, `${new Date().toISOString().replace(/[:.]/g, '-')}-`));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'novelai-request-'));
  const results = [];
  writeJson(path.join(directory, 'request.json'), config);
  const referenceFile = preparedImage ? path.join(directory, 'reference.png') : null;
  if (referenceFile) fs.writeFileSync(referenceFile, preparedImage.data, { flag: 'wx' });
  let failure;
  try {
    for (let index = 0; index < config.count; index++) {
      const seed = (config.seed + index) >>> 0;
      const requestFile = path.join(temp, 'request.json');
      const responseFile = path.join(temp, 'response.bin');
      fs.writeFileSync(requestFile, JSON.stringify(buildPayload(config, seed, preparedImage?.base64)));
      request('https://image.novelai.net/ai/generate-image', token, proxy, responseFile, requestFile);
      const images = decodeImages(fs.readFileSync(responseFile));
      if (images.length !== 1) throw new Error(`Expected one image, received ${images.length}.`);
      const file = path.join(directory, `image-${String(index + 1).padStart(2, '0')}-seed-${seed}${images[0].extension}`);
      fs.writeFileSync(file, images[0].data, { flag: 'wx' });
      results.push({ file, seed });
      console.error(`Saved image ${index + 1}/${config.count}: ${file}`);
    }
  } catch (error) {
    failure = error;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
  const result = {
    status: failure ? (results.length ? 'partial' : 'failed') : 'completed',
    directory, action: config.action, model: config.model, width: config.width, height: config.height,
    requested: config.count, completed: results.length, images: results,
  };
  if (referenceFile) result.reference_image = referenceFile;
  if (failure) result.error = failure.message;
  writeJson(path.join(directory, 'result.json'), result);
  console.log(JSON.stringify(result, null, 2));
  if (failure) throw new Error(`${failure.message} Completed ${results.length}/${config.count}. Output: ${directory}`);
  return result;
}

function check(token, proxy) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'novelai-check-'));
  try {
    const output = path.join(temp, 'subscription.json');
    request('https://image.novelai.net/user/subscription', token, proxy, output);
    const subscription = JSON.parse(fs.readFileSync(output, 'utf8'));
    if (!subscription || typeof subscription !== 'object' || !('tier' in subscription)) {
      throw new Error('Unexpected subscription response.');
    }
    console.log(JSON.stringify({ authenticated: true, proxy: Boolean(proxy), generated_images: 0 }));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

export function main(args = process.argv.slice(2)) {
  if (args.length === 1 && args[0] === '--help') {
    console.log('Usage: node generate.mjs --request file.json [--dry-run]\n       node generate.mjs --check');
    return;
  }
  if (args.length === 1 && args[0] === '--check') {
    check(getToken(), getProxy());
    return;
  }
  const dryRun = args.includes('--dry-run');
  const remaining = args.filter(value => value !== '--dry-run');
  if (remaining.length !== 2 || remaining[0] !== '--request') throw new Error('Use --request file.json [--dry-run] or --check.');
  const input = JSON.parse(fs.readFileSync(path.resolve(remaining[1]), 'utf8').replace(/^\uFEFF/, ''));
  const config = normalize(input);
  const preparedImage = prepareImage(config);
  if (dryRun) {
    const payload = buildPayload(config, config.seed, preparedImage?.base64);
    if (preparedImage) payload.parameters.image = `[base64 PNG omitted; ${preparedImage.data.length} bytes]`;
    console.log(JSON.stringify({ config, payload }, null, 2));
    return;
  }
  generate(config, getToken(), getProxy(), preparedImage);
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try { main(); } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  }
}

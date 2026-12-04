import { isVaultReference, readSecret } from './vault.mjs';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { decodeImages } from '../scripts/generate.mjs';
import { ARTISTS_PATH, readArtists, addArtist, updateArtistNegative } from '../scripts/artists.mjs';
import { readCredential } from '../scripts/credential.mjs';
import { windowsPowerShellEnv } from '../scripts/powershell.mjs';
import { deleteHistoryImages } from './history.mjs';
import { createProfileStore } from './profiles.mjs';
import {
  stripDataUrl,
  quoteCurl,
  generateWithOpenAICompatible,
  probeOpenAIProfile,
} from './providers.mjs';
import { createVideoTaskManager } from './video.mjs';
import { libraries, DEFAULT_NEGATIVE_PROMPT } from '../dsh-plugin/lib/config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(__dirname, 'public');
const OUTPUTS_ROOT = path.join(ROOT, 'outputs');
const STUDIO_OUTPUT = path.join(OUTPUTS_ROOT, 'studio');
const DEFAULT_PROFILES_PATH = process.env.STUDIO_PROFILES_PATH
  ? path.resolve(process.env.STUDIO_PROFILES_PATH)
  : path.join(__dirname, 'profiles.json');
const DEFAULT_VIDEO_TASKS_PATH = process.env.STUDIO_VIDEO_TASKS_PATH
  ? path.resolve(process.env.STUDIO_VIDEO_TASKS_PATH)
  : path.join(__dirname, 'video-tasks.json');
const PORT = Number(process.env.STUDIO_PORT || 3721);
const HOST = process.env.STUDIO_HOST || '127.0.0.1';
const MAX_BYTES = 64 * 1024 * 1024;

const profileStore = createProfileStore(DEFAULT_PROFILES_PATH);
const videoManager = createVideoTaskManager({
  outputsRoot: OUTPUTS_ROOT,
  studioOutput: STUDIO_OUTPUT,
  tasksStorePath: DEFAULT_VIDEO_TASKS_PATH,
});

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
};

function powershell(command) {
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    env: windowsPowerShellEnv(),
  });
}

function readEnvSecret(envName) {
  const clean = String(envName || '').trim();
  if (!clean || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(clean)) return '';
  if (isVaultReference(clean)) return readSecret(clean);
  const direct = String(process.env[clean] || '').trim();
  if (direct) return direct;
  if (process.platform === 'win32') {
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '$v=[Environment]::GetEnvironmentVariable($env:STUDIO_LOOKUP_ENV_NAME,"User"); if(-not $v){$v=[Environment]::GetEnvironmentVariable($env:STUDIO_LOOKUP_ENV_NAME,"Machine")}; if($v){[Console]::Write($v.Trim())}',
      ],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10000,
        env: windowsPowerShellEnv({ STUDIO_LOOKUP_ENV_NAME: clean }),
      },
    );
    if (result.status === 0 && result.stdout.trim()) {
      return result.stdout.trim();
    }
  }
  return '';
}

function buildEnvKeyStatusMap(profiles) {
  const map = {};
  for (const p of profiles || []) {
    if (p?.apiKeyEnv) {
      map[p.id] = Boolean(readEnvSecret(p.apiKeyEnv));
    }
  }
  return map;
}

function getLocalNovelAIToken() {
  let token = process.env.NOVELAI_API_KEY?.trim();
  if (!token && process.platform === 'win32') {
    try {
      token = readCredential();
    } catch {
      token = '';
    }
  }
  return token || '';
}

function resolveProfileToken(profile, req) {
  const headerKey = typeof req.headers['x-novelai-key'] === 'string'
    ? req.headers['x-novelai-key'].trim()
    : '';
  const profileKey = String(profile?.apiKey || '').trim();
  const envKey = profile?.apiKeyEnv ? readEnvSecret(profile.apiKeyEnv) : '';
  if (profile?.type === 'novelai') {
    const token = headerKey || profileKey || envKey || getLocalNovelAIToken();
    if (!token) {
      throw new Error('未检测到 NovelAI API 密钥。请在右上角「密钥库」中填入，或配置本机 NOVELAI_API_KEY / DPAPI 凭据。');
    }
    if (/\s/.test(token)) throw new Error('API 密钥格式无效（包含空白字符）。');
    return token;
  }
  const token = profileKey || envKey || headerKey;
  if (!token) {
    if (profile?.apiKeyEnv) {
      throw new Error(`配置「${profile?.name || '当前渠道'}」依赖环境变量 ${profile.apiKeyEnv}，当前未读取到密钥，请先配置该环境变量。`);
    }
    throw new Error(`配置「${profile?.name || '当前渠道'}」尚未填写 API 密钥，请在右上角「密钥库」中填写或指定环境变量名后保存。`);
  }
  if (/\s/.test(token)) throw new Error('API 密钥格式无效（包含空白字符）。');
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
        ? setting.split(';').find(v => v.trim().startsWith('https='))?.split('=').slice(1).join('=')
        : setting;
    }
  }
  if (!proxy) return '';
  if (!proxy.includes('://')) proxy = `http://${proxy}`;
  try {
    const parsed = new URL(proxy);
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    return proxy;
  } catch {
    return '';
  }
}

function novelAICurlRequest(url, token, proxy, outputFile, requestFile = null) {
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
    input: curlConfig,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 190000,
    maxBuffer: 1024 * 1024,
  });
  if (result.status !== 0) {
    const diagnostic = (result.stderr || result.error?.message || 'curl failed')
      .split(token).join('[redacted]')
      .replace(/pst-[A-Za-z0-9_-]+/g, '[redacted]')
      .slice(0, 400).trim();
    throw new Error(`网络请求失败: ${diagnostic}`);
  }
  const status = Number(result.stdout.trim());
  if (!Number.isInteger(status) || status < 200 || status >= 300) {
    let detail = '';
    try {
      const body = fs.readFileSync(outputFile, 'utf8').slice(0, 300);
      const parsed = JSON.parse(body);
      if (parsed?.message) detail = ` (${parsed.message})`;
    } catch { /* ignore */ }
    const hints = {
      400: '参数错误，请检查模型或参数设置',
      401: 'API 密钥无效或已过期',
      402: '账户 Anlas 余额不足',
      403: '无权访问该模型或接口',
      422: '请求参数不被接受',
      429: '请求过于频繁，请稍后重试',
    };
    throw new Error(`NovelAI HTTP ${status || 'unknown'}: ${hints[status] || '服务请求失败'}${detail}`);
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req, limit = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function buildNovelAIPayload(body, seed) {
  const model = body.model || 'nai-diffusion-5-full';
  const width = Math.max(64, Math.min(2048, Math.round((Number(body.width) || 832) / 64) * 64));
  const height = Math.max(64, Math.min(2048, Math.round((Number(body.height) || 1216) / 64) * 64));
  const steps = Math.max(1, Math.min(50, Math.round(Number(body.steps) || 28)));
  const scale = Math.max(0, Math.min(10, Number(body.scale ?? 7)));
  const cfgRescale = Math.max(0, Math.min(1, Number(body.cfg_rescale ?? 0)));
  const sampler = body.sampler || 'k_euler_ancestral';
  const noiseSchedule = body.noise_schedule || 'karras';
  const prompt = String(body.prompt || '').trim();
  const negativePrompt = String(body.negative_prompt ?? '');

  const chars = Array.isArray(body.characterPrompts)
    ? body.characterPrompts.filter(c => c && String(c.prompt || '').trim())
    : [];
  const useCoords = Boolean(body.use_coords);

  const charCaptionsPos = chars.map(c => ({
    char_caption: String(c.prompt || '').trim(),
    centers: [c.center && typeof c.center.x === 'number' ? c.center : { x: 0.5, y: 0.5 }],
  }));
  const charCaptionsNeg = chars.map(c => ({
    char_caption: String(c.uc || '').trim(),
    centers: [c.center && typeof c.center.x === 'number' ? c.center : { x: 0.5, y: 0.5 }],
  }));

  const parameters = {
    params_version: 4,
    width,
    height,
    scale,
    sampler,
    steps,
    seed,
    n_samples: 1,
    uc: negativePrompt,
    negative_prompt: negativePrompt,
    uncond_scale: 1,
    cfg_rescale: cfgRescale,
    noise_schedule: noiseSchedule,
    qualityToggle: false,
    ucPreset: 3,
    sm: false,
    sm_dyn: false,
    dynamic_thresholding: false,
    legacy: false,
    legacy_v3_extend: false,
    autoSmea: false,
    legacy_uc: false,
    deliberate_euler_ancestral_bug: false,
    prefer_brownian: true,
    normalize_reference_strength_multiple: true,
    reference_image_multiple: [],
    reference_information_extracted_multiple: [],
    reference_strength_multiple: [],
    characterPrompts: chars.map(c => ({
      prompt: String(c.prompt || '').trim(),
      uc: String(c.uc || '').trim(),
      center: c.center && typeof c.center.x === 'number' ? c.center : { x: 0.5, y: 0.5 },
    })),
    v4_prompt: {
      caption: { base_caption: prompt, char_captions: charCaptionsPos },
      use_coords: useCoords,
      use_order: true,
    },
    v4_negative_prompt: {
      caption: { base_caption: negativePrompt, char_captions: charCaptionsNeg },
      legacy_uc: false,
    },
  };

  if (body.variety) {
    parameters.skip_cfg_above_sigma = 19;
  }

  let action = 'generate';
  const imgB64 = stripDataUrl(body.image_base64);
  const maskB64 = stripDataUrl(body.mask_base64);
  if (imgB64) {
    action = maskB64 ? 'infill' : 'img2img';
    parameters.image = imgB64;
    parameters.strength = Math.max(0.01, Math.min(1, Number(body.strength ?? 0.7)));
    parameters.noise = Math.max(0, Math.min(1, Number(body.noise ?? 0)));
    parameters.extra_noise_seed = seed;
    if (maskB64) {
      parameters.mask = maskB64;
      parameters.add_original_image = true;
    }
  }

  return {
    action,
    width,
    height,
    steps,
    scale,
    cfg_rescale: cfgRescale,
    sampler,
    noise_schedule: noiseSchedule,
    model,
    payload: { input: prompt, model, action, parameters },
  };
}

const ZH_GLOSSARY = [
  ['崩坏星穹铁道', 'honkai: star rail'],
  ['星穹铁道', 'honkai: star rail'],
  ['原神', 'genshin impact'],
  ['绝区零', 'zenless zone zero'],
  ['鸣潮', 'wuthering waves'],
  ['碧蓝档案', 'blue archive'],
  ['流萤', 'firefly (honkai: star rail)'],
  ['风瑾', 'hyacine (honkai: star rail)'],
  ['遐蝶', 'castorice (honkai: star rail)'],
  ['白连裤袜', 'white pantyhose'],
  ['白色连裤袜', 'white pantyhose'],
  ['白色裤袜', 'white pantyhose'],
  ['黑连裤袜', 'black pantyhose'],
  ['黑色连裤袜', 'black pantyhose'],
  ['黑色裤袜', 'black pantyhose'],
  ['连裤袜', 'pantyhose'],
  ['裤袜', 'pantyhose'],
  ['白丝', 'white thighhighs'],
  ['黑丝', 'black thighhighs'],
  ['红色上衣', 'red shirt'],
  ['白色上衣', 'white shirt'],
  ['黑色上衣', 'black shirt'],
  ['校服', 'school uniform'],
  ['双马尾', 'twintails'],
  ['单马尾', 'ponytail'],
  ['趴在床上', 'lying on bed, on stomach'],
  ['躺在床上', 'lying on bed'],
  ['床上', 'on bed'],
  ['拉住', 'grabbing'],
  ['后入', 'from behind'],
  ['脸红', 'blushing'],
  ['特写', 'close-up'],
  ['nfsw', 'nsfw'],
];

function applyGlossary(text) {
  let out = String(text || '');
  for (const [zh, en] of ZH_GLOSSARY) {
    if (out.includes(zh)) {
      out = out.split(zh).join(`, ${en}, `);
    }
  }
  return out.replace(/\s*,\s*,+/g, ', ').replace(/^[\s,]+|[\s,]+$/g, '');
}

async function translateWithLLM(text, transCfg) {
  const baseUrl = String(transCfg?.baseUrl || '').replace(/\/+$/, '');
  const apiKey = String(transCfg?.apiKey || '').trim();
  const model = String(transCfg?.model || 'deepseek-chat').trim();
  if (!baseUrl || !apiKey) return '';

  const proxy = getProxy();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nai-llm-'));
  try {
    const reqFile = path.join(temp, 'req.json');
    const outFile = path.join(temp, 'res.json');
    const payload = {
      model,
      temperature: 0.2,
      messages: [
        {
          role: 'system',
          content: 'You are a NovelAI Danbooru tag translator. Convert the user prompt (which may mix Chinese and English) into accurate, comma-separated English Danbooru tags suitable for NovelAI V5. Preserve existing English tags. Output ONLY the final tags, no explanation.',
        },
        { role: 'user', content: text },
      ],
    };
    fs.writeFileSync(reqFile, JSON.stringify(payload));
    const args = [
      '--disable', '--silent', '--show-error', '--connect-timeout', '10', '--max-time', '25',
      '--request', 'POST', '--header', 'Content-Type: application/json',
      '--header', `Authorization: Bearer ${apiKey}`,
      '--data-binary', `@${reqFile}`, '--output', outFile,
    ];
    if (proxy) args.push('--proxy', proxy);
    args.push(`${baseUrl}/chat/completions`);
    const res = spawnSync('curl', args, { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    if (res.status === 0 && fs.existsSync(outFile)) {
      const data = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      const content = data?.choices?.[0]?.message?.content?.trim();
      if (content) return content;
    }
  } catch {
    // 回退到默认翻译
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
  return '';
}

async function translateChineseToTags(text, transCfg = null) {
  const raw = String(text || '').trim();
  if (!raw || !/[\u4e00-\u9fff]/.test(raw)) {
    return applyGlossary(raw);
  }
  if (transCfg?.apiKey && transCfg?.baseUrl) {
    const llmOut = await translateWithLLM(raw, transCfg);
    if (llmOut) return llmOut;
  }
  const pre = applyGlossary(raw);
  if (!/[\u4e00-\u9fff]/.test(pre)) return pre;

  const proxy = getProxy();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nai-trans-'));
  try {
    const outFile = path.join(temp, 'trans.json');
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=zh-CN&tl=en&dt=t&q=${encodeURIComponent(pre)}`;
    const args = ['--disable', '--silent', '--show-error', '--connect-timeout', '8', '--max-time', '12', '--output', outFile];
    if (proxy) args.push('--proxy', proxy);
    args.push(url);
    const res = spawnSync('curl', args, { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    if (res.status === 0 && fs.existsSync(outFile)) {
      const data = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      const translated = Array.isArray(data?.[0]) ? data[0].map(seg => seg?.[0] || '').join(' ').trim() : '';
      if (translated) {
        return translated.replace(/\s*,\s*,+/g, ', ').replace(/^[\s,]+|[\s,]+$/g, '');
      }
    }
  } catch {
    // 翻译失败时回退到词典替换结果
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
  return pre;
}

function collectHistory(limit = Infinity) {
  const items = [];
  if (!fs.existsSync(OUTPUTS_ROOT)) return items;

  function scanDir(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const reqPath = path.join(dir, 'request.json');
    let meta = null;
    if (fs.existsSync(reqPath)) {
      try {
        meta = JSON.parse(fs.readFileSync(reqPath, 'utf8'));
      } catch { /* ignore */ }
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        scanDir(full);
      } else if (/^(?:image-\d+.*\.(png|jpe?g|webp|gif)|video-\d+.*\.(mp4|webm|mov))$/i.test(entry.name)) {
        try {
          const stat = fs.statSync(full);
          const rel = path.relative(OUTPUTS_ROOT, full).replaceAll('\\', '/');
          const isVideo = /^video-/i.test(entry.name) || /\.(mp4|webm|mov)$/i.test(entry.name);
          const seedMatch = entry.name.match(/seed-(\d+)/);
          const seed = seedMatch ? Number(seedMatch[1]) : meta?.seed ?? null;
          items.push({
            id: rel,
            url: `/outputs/${rel.split('/').map(encodeURIComponent).join('/')}`,
            filename: entry.name,
            mediaType: isVideo ? 'video' : 'image',
            mtime: stat.mtimeMs,
            seed,
            meta: meta ? {
              profileId: meta.profileId || '',
              profileName: meta.profileName || '',
              providerType: meta.providerType || (isVideo ? 'openai-video' : 'novelai'),
              mediaType: isVideo ? 'video' : 'image',
              protocol: meta.protocol || '',
              prompt: meta.prompt || '',
              negative_prompt: meta.negative_prompt || '',
              model: meta.model || 'nai-diffusion-5-full',
              width: meta.width,
              height: meta.height,
              size: meta.size || '',
              aspect_ratio: meta.aspect_ratio || '',
              duration: meta.duration ?? null,
              resolution: meta.resolution || '',
              quality: meta.quality || '',
              complexity: meta.complexity || '',
              background: meta.background || '',
              steps: meta.steps,
              scale: meta.scale,
              cfg_rescale: meta.cfg_rescale ?? 0,
              sampler: meta.sampler || 'k_euler_ancestral',
              noise_schedule: meta.noise_schedule || 'karras',
              variety: Boolean(meta.variety),
              characterPrompts: meta.characterPrompts || [],
              use_coords: Boolean(meta.use_coords),
              action: meta.action || 'generate',
            } : null,
          });
        } catch { /* ignore */ }
      }
    }
  }

  scanDir(OUTPUTS_ROOT);
  items.sort((a, b) => b.mtime - a.mtime);
  return items.slice(0, limit);
}

async function checkProfileStatus(profile, req) {
  const proxy = getProxy();
  const hasLocalNovelAIKey = Boolean(getLocalNovelAIToken());
  const hasEnvKey = Boolean(profile?.apiKeyEnv && readEnvSecret(profile.apiKeyEnv));
  const baseInfo = {
    profileId: profile.id,
    profileName: profile.name,
    providerType: profile.type,
    proxy: Boolean(proxy),
    hasLocalKey: profile.type === 'novelai' ? hasLocalNovelAIKey : Boolean(profile.apiKey || hasEnvKey),
    hasEnvKey,
  };

  let token;
  try {
    token = resolveProfileToken(profile, req);
  } catch (err) {
    return { ok: false, ...baseInfo, error: err.message };
  }

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nai-studio-status-'));
  try {
    if (profile.type === 'novelai') {
      const out = path.join(temp, 'sub.json');
      novelAICurlRequest('https://api.novelai.net/user/subscription', token, proxy, out);
      const sub = JSON.parse(fs.readFileSync(out, 'utf8'));
      const fixed = sub?.trainingStepsLeft?.fixedTrainingStepsLeft ?? 0;
      const purchased = sub?.trainingStepsLeft?.purchasedTrainingSteps ?? 0;
      return {
        ok: true,
        ...baseInfo,
        tier: sub?.tier ?? 0,
        anlas: fixed + purchased,
        opus: (sub?.tier ?? 0) >= 3,
        label: (sub?.tier ?? 0) >= 3 ? 'Opus 已连接' : 'NovelAI 已连接',
      };
    }

    const probe = await probeOpenAIProfile({ profile, token, proxy, tempDir: temp });
    return {
      ...baseInfo,
      ...probe,
    };
  } catch (err) {
    return { ok: false, ...baseInfo, error: err.message };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

async function handleApi(req, res, urlObj, artistsPath) {
  const pathname = urlObj.pathname;

  if (req.method === 'GET' && pathname === '/api/configs') {
    const lib = libraries(ROOT);
    return sendJson(res, 200, {
      presets: lib.presets,
      artists: readArtists(artistsPath),
      characters: lib.characters,
      defaultNegativePrompt: DEFAULT_NEGATIVE_PROMPT,
    });
  }

  if (req.method === 'POST' && pathname === '/api/artists') {
    try {
      const input = JSON.parse(await readBody(req, 1024 * 1024));
      const saved = addArtist(input, artistsPath);
      return sendJson(res, 201, saved);
    } catch (err) {
      return sendJson(res, 400, { error: err.message || '画师串保存失败' });
    }
  }

  if (req.method === 'PUT' && pathname.startsWith('/api/artists/')) {
    try {
      const name = decodeURIComponent(pathname.slice('/api/artists/'.length));
      const input = JSON.parse(await readBody(req, 1024 * 1024));
      return sendJson(res, 200, updateArtistNegative(name, input, artistsPath));
    } catch (err) {
      return sendJson(res, 400, { error: err.message || '画师负面词保存失败' });
    }
  }

  /* ─── 密钥档案库 CRUD ─── */
  if (req.method === 'GET' && pathname === '/api/profiles') {
    const store = profileStore.list();
    return sendJson(res, 200, {
      ...store,
      hasLocalNovelAIKey: Boolean(getLocalNovelAIToken()),
      envKeyStatus: buildEnvKeyStatusMap(store.profiles),
    });
  }

  if (req.method === 'POST' && pathname === '/api/profiles') {
    let body;
    try {
      body = JSON.parse(await readBody(req, 2 * 1024 * 1024));
    } catch {
      return sendJson(res, 400, { error: '无效的 JSON 请求' });
    }
    try {
      const saved = profileStore.saveProfile(body);
      if (body.activate) {
        profileStore.setActive(saved.profile.id);
      }
      const store = profileStore.list();
      return sendJson(res, 200, {
        profile: saved.profile,
        ...store,
        hasLocalNovelAIKey: Boolean(getLocalNovelAIToken()),
        envKeyStatus: buildEnvKeyStatusMap(store.profiles),
      });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || '保存配置失败' });
    }
  }

  if (req.method === 'POST' && pathname === '/api/profiles/active') {
    let body;
    try {
      body = JSON.parse(await readBody(req, 512 * 1024));
    } catch {
      return sendJson(res, 400, { error: '无效的 JSON 请求' });
    }
    try {
      const result = profileStore.setActive(String(body?.id || ''), String(body?.mode || ''));
      return sendJson(res, 200, {
        profile: result.profile,
        ...result.store,
        hasLocalNovelAIKey: Boolean(getLocalNovelAIToken()),
        envKeyStatus: buildEnvKeyStatusMap(result.store.profiles),
      });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || '切换配置失败' });
    }
  }

  if (req.method === 'POST' && pathname === '/api/profiles/import') {
    let body;
    try {
      body = JSON.parse(await readBody(req, 4 * 1024 * 1024));
    } catch {
      return sendJson(res, 400, { error: '导入文件不是合法 JSON' });
    }
    try {
      const mode = body?.mode === 'replace' ? 'replace' : 'merge';
      const data = body?.data ?? body;
      const store = profileStore.importProfiles(data, mode);
      return sendJson(res, 200, {
        ...store,
        hasLocalNovelAIKey: Boolean(getLocalNovelAIToken()),
        envKeyStatus: buildEnvKeyStatusMap(store.profiles),
      });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || '导入失败' });
    }
  }

  if (req.method === 'POST' && pathname === '/api/profiles/test') {
    let body;
    try {
      body = JSON.parse(await readBody(req, 512 * 1024));
    } catch {
      return sendJson(res, 400, { error: '无效的 JSON 请求' });
    }
    try {
      let target;
      if (body?.id && !body?.draft) {
        target = profileStore.getById(body.id) || profileStore.getActive();
      } else {
        target = {
          id: body?.id || 'draft',
          name: body?.name || '测试配置',
          type: body?.type || 'openai-image',
          baseUrl: String(body?.baseUrl || '').trim().replace(/\/+$/, ''),
          apiKey: String(body?.apiKey || '').trim(),
          apiKeyEnv: String(body?.apiKeyEnv || '').trim(),
          model: String(body?.model || '').trim(),
        };
      }
      const statusResult = await checkProfileStatus(target, req);
      return sendJson(res, 200, statusResult);
    } catch (err) {
      return sendJson(res, 200, { ok: false, error: err.message });
    }
  }

  if (req.method === 'DELETE' && pathname.startsWith('/api/profiles/')) {
    const id = decodeURIComponent(pathname.slice('/api/profiles/'.length));
    try {
      const store = profileStore.deleteProfile(id);
      return sendJson(res, 200, {
        ...store,
        hasLocalNovelAIKey: Boolean(getLocalNovelAIToken()),
        envKeyStatus: buildEnvKeyStatusMap(store.profiles),
      });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || '删除配置失败' });
    }
  }

  /* ─── 当前配置连接状态 ─── */
  if (req.method === 'GET' && pathname === '/api/status') {
    const requestedId = urlObj.searchParams.get('profileId') || String(req.headers['x-profile-id'] || '');
    const mode = urlObj.searchParams.get('mode') === 'video' ? 'video' : 'image';
    const profile = profileStore.getActive(requestedId, mode);
    return sendJson(res, 200, await checkProfileStatus(profile, req));
  }

  /* ─── 视频生成异步任务 API ─── */
  if (req.method === 'GET' && pathname === '/api/video/tasks') {
    return sendJson(res, 200, { tasks: videoManager.listTasks() });
  }

  if (req.method === 'POST' && pathname === '/api/video/tasks/attach') {
    let body;
    try {
      body = JSON.parse(await readBody(req, 512 * 1024));
    } catch {
      return sendJson(res, 400, { error: '无效的 JSON 请求' });
    }
    const requestedProfileId = String(body?.profileId || req.headers['x-profile-id'] || '').trim();
    const profile = profileStore.getActive(requestedProfileId, 'video');
    let token;
    try {
      token = resolveProfileToken(profile, req);
    } catch (err) {
      return sendJson(res, 401, { error: err.message });
    }
    try {
      const task = await videoManager.attachRemoteTask({
        remoteTaskId: body?.remoteTaskId || body?.request_id,
        localTaskId: body?.localTaskId || '',
        prompt: body?.prompt || '',
        profile,
        token,
        proxy: getProxy(),
      });
      return sendJson(res, 200, { task });
    } catch (err) {
      return sendJson(res, err.statusCode || 500, { error: err.message || '接管查询视频任务失败' });
    }
  }

  if (req.method === 'POST' && /^\/api\/video\/tasks\/[^/]+\/poll$/.test(pathname)) {
    const id = decodeURIComponent(pathname.slice('/api/video/tasks/'.length, -'/poll'.length));
    const existing = videoManager.getTask(id);
    if (!existing) return sendJson(res, 404, { error: '任务不存在' });
    const profile = profileStore.getById(existing.profileId) || profileStore.getActive('', 'video');
    let token;
    try {
      token = resolveProfileToken(profile, req);
    } catch (err) {
      return sendJson(res, 401, { error: err.message });
    }
    try {
      const task = await videoManager.queryTask({
        id,
        profile,
        token,
        proxy: getProxy(),
        resumePolling: true,
      });
      return sendJson(res, 200, { task });
    } catch (err) {
      return sendJson(res, err.statusCode || 500, { error: err.message || '查询视频任务状态失败' });
    }
  }

  if (req.method === 'POST' && /^\/api\/video\/tasks\/[^/]+\/dismiss$/.test(pathname)) {
    const id = decodeURIComponent(pathname.slice('/api/video/tasks/'.length, -'/dismiss'.length));
    const task = videoManager.dismissUnverifiedTimeout(id);
    if (!task) return sendJson(res, 404, { error: '未找到待核对的超时任务' });
    return sendJson(res, 200, { task });
  }

  if (req.method === 'GET' && pathname.startsWith('/api/video/tasks/')) {
    const id = decodeURIComponent(pathname.slice('/api/video/tasks/'.length));
    const task = videoManager.getTask(id);
    if (!task) return sendJson(res, 404, { error: '任务不存在' });
    return sendJson(res, 200, { task });
  }

  if (req.method === 'POST' && pathname === '/api/video/generate') {
    let body;
    try {
      body = JSON.parse(await readBody(req, 64 * 1024 * 1024));
    } catch {
      return sendJson(res, 400, { error: '无效的 JSON 请求' });
    }
    if (!body?.prompt || !String(body.prompt).trim()) {
      return sendJson(res, 400, { error: '请输入视频提示词' });
    }
    const requestedProfileId = String(body.profileId || req.headers['x-profile-id'] || '').trim();
    const profile = profileStore.getActive(requestedProfileId, 'video');

    const shouldTranslate = body.translatePrompt !== undefined
      ? Boolean(body.translatePrompt)
      : Boolean(profile.translatePrompt);
    if (shouldTranslate) {
      const transCfg = {
        baseUrl: req.headers['x-trans-url'] || '',
        apiKey: req.headers['x-trans-key'] || '',
        model: req.headers['x-trans-model'] || 'deepseek-chat',
      };
      body.prompt = await translateChineseToTags(body.prompt, transCfg);
    }

    let token;
    try {
      token = resolveProfileToken(profile, req);
    } catch (err) {
      return sendJson(res, 401, { error: err.message });
    }

    try {
      const task = await videoManager.submit({
        body,
        profile,
        token,
        proxy: getProxy(),
      });
      return sendJson(res, 200, { task });
    } catch (err) {
      return sendJson(res, err.statusCode || 500, {
        error: err.message || '提交视频任务失败',
        task: err.task || null,
      });
    }
  }

  if (req.method === 'GET' && pathname === '/api/history') {
    return sendJson(res, 200, { items: collectHistory() });
  }

  if (req.method === 'DELETE' && pathname === '/api/history') {
    const id = urlObj.searchParams.get('id');
    let ids;
    try {
      ids = id ? [id] : JSON.parse(await readBody(req, 2 * 1024 * 1024)).ids;
      const result = deleteHistoryImages(OUTPUTS_ROOT, ids);
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 400, { error: err.message || '删除请求无效' });
    }
  }

  if (req.method === 'POST' && pathname === '/api/save-composite') {
    let body;
    try {
      body = JSON.parse(await readBody(req, 48 * 1024 * 1024));
    } catch {
      return sendJson(res, 400, { error: '无效的 JSON 请求' });
    }
    const b64 = stripDataUrl(body?.image_base64);
    if (!b64) return sendJson(res, 400, { error: '缺少图片数据' });
    fs.mkdirSync(STUDIO_OUTPUT, { recursive: true });
    const runDir = fs.mkdtempSync(path.join(STUDIO_OUTPUT, `comic-${new Date().toISOString().replace(/[:.]/g, '-')}-`));
    const seed = Number(body.seed) || randomInt(0, 0x100000000);
    const filename = `image-01-seed-${seed}.png`;
    const outPath = path.join(runDir, filename);
    fs.writeFileSync(outPath, Buffer.from(b64, 'base64'));
    if (body.meta) {
      fs.writeFileSync(path.join(runDir, 'request.json'), JSON.stringify(body.meta, null, 2));
    }
    const rel = path.relative(OUTPUTS_ROOT, outPath).replaceAll('\\', '/');
    return sendJson(res, 200, {
      id: rel,
      url: `/outputs/${rel.split('/').map(encodeURIComponent).join('/')}`,
      filename,
      seed,
      meta: body.meta || null,
    });
  }

  if (req.method === 'POST' && pathname === '/api/generate') {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { error: '无效的 JSON 请求' });
    }
    if (!body?.prompt || !String(body.prompt).trim()) {
      return sendJson(res, 400, { error: '请输入提示词' });
    }

    const requestedProfileId = String(body.profileId || req.headers['x-profile-id'] || '').trim();
    const profile = profileStore.getActive(requestedProfileId);

    const shouldTranslate = body.translatePrompt !== undefined
      ? Boolean(body.translatePrompt)
      : Boolean(profile.translatePrompt);

    if (shouldTranslate) {
      const transCfg = {
        baseUrl: req.headers['x-trans-url'] || '',
        apiKey: req.headers['x-trans-key'] || '',
        model: req.headers['x-trans-model'] || 'deepseek-chat',
      };
      body.prompt = await translateChineseToTags(body.prompt, transCfg);
      if (Array.isArray(body.characterPrompts)) {
        body.characterPrompts = await Promise.all(
          body.characterPrompts.map(async c => ({
            ...c,
            prompt: await translateChineseToTags(c.prompt, transCfg),
            uc: await translateChineseToTags(c.uc, transCfg),
          })),
        );
      }
    }

    let token;
    try {
      token = resolveProfileToken(profile, req);
    } catch (err) {
      return sendJson(res, 401, { error: err.message });
    }

    const count = Math.max(1, Math.min(4, Math.round(Number(body.count) || 1)));
    const baseSeed = body.seed !== undefined && body.seed !== '' && body.seed !== null
      ? (Number(body.seed) >>> 0)
      : randomInt(0, 0x100000000);

    fs.mkdirSync(STUDIO_OUTPUT, { recursive: true });
    const runDir = fs.mkdtempSync(path.join(STUDIO_OUTPUT, `${new Date().toISOString().replace(/[:.]/g, '-')}-`));
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nai-studio-gen-'));

    /* ─── 分支 1：OpenAI 兼容接口（兼容图像 API / Grok / 中转站） ─── */
    if (profile.type === 'openai-image') {
      const effectiveModel = String(body.model || profile.model || '').trim();
      const direct = process.env.STUDIO_IMAGE_DIRECT === '1';
      const savedMeta = {
        profileId: profile.id,
        profileName: profile.name,
        providerType: profile.type,
        prompt: String(body.prompt || '').trim(),
        negative_prompt: String(body.negative_prompt ?? ''),
        model: effectiveModel,
        width: Number(body.width) || 1024,
        height: Number(body.height) || 1024,
        size: String(body.size || ''),
        aspect_ratio: String(body.aspect_ratio || ''),
        resolution: String(body.resolution || ''),
        quality: String(body.quality || ''),
        complexity: String(body.complexity || ''),
        background: String(body.background || ''),
        count,
        action: body.image_base64 ? 'edit' : 'generate',
      };
      fs.writeFileSync(path.join(runDir, 'request.json'), JSON.stringify(savedMeta, null, 2));

      try {
        const out = await generateWithOpenAICompatible({
          body: { ...body, model: effectiveModel, count },
          profile,
          token,
          proxy: direct ? '' : getProxy(),
          direct,
          tempDir,
        });
        const results = [];
        for (let i = 0; i < out.images.length; i++) {
          const img = out.images[i];
          const filename = `image-${String(i + 1).padStart(2, '0')}${img.extension}`;
          const outPath = path.join(runDir, filename);
          fs.writeFileSync(outPath, img.data);
          const rel = path.relative(OUTPUTS_ROOT, outPath).replaceAll('\\', '/');
          results.push({
            id: rel,
            url: `/outputs/${rel.split('/').map(encodeURIComponent).join('/')}`,
            filename,
            seed: null,
            revisedPrompt: img.revisedPrompt || '',
            meta: { ...savedMeta, revisedPrompt: img.revisedPrompt || '' },
          });
        }
        return sendJson(res, 200, { images: results });
      } catch (err) {
        return sendJson(res, 500, { error: err.message, images: [] });
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }

    /* ─── 分支 2：NovelAI 原生接口 ─── */
    const effectiveModel = body.model || profile.model || 'nai-diffusion-5-full';
    const naiBaseUrl = String(profile.baseUrl || 'https://image.novelai.net').replace(/\/+$/, '');
    const naiEndpoint = naiBaseUrl.endsWith('/ai/generate-image')
      ? naiBaseUrl
      : `${naiBaseUrl}/ai/generate-image`;

    const savedMeta = {
      profileId: profile.id,
      profileName: profile.name,
      providerType: 'novelai',
      prompt: String(body.prompt || '').trim(),
      negative_prompt: String(body.negative_prompt ?? ''),
      model: effectiveModel,
      width: Number(body.width) || 832,
      height: Number(body.height) || 1216,
      steps: Number(body.steps) || 28,
      scale: Number(body.scale ?? 7),
      cfg_rescale: Number(body.cfg_rescale ?? 0),
      sampler: body.sampler || 'k_euler_ancestral',
      noise_schedule: body.noise_schedule || 'karras',
      variety: Boolean(body.variety),
      characterPrompts: body.characterPrompts || [],
      use_coords: Boolean(body.use_coords),
      seed: baseSeed,
      count,
      action: body.image_base64 ? (body.mask_base64 ? 'infill' : 'img2img') : 'generate',
    };
    fs.writeFileSync(path.join(runDir, 'request.json'), JSON.stringify(savedMeta, null, 2));

    const proxy = getProxy();
    const results = [];
    try {
      for (let i = 0; i < count; i++) {
        const seed = (baseSeed + i) >>> 0;
        const built = buildNovelAIPayload({ ...body, model: effectiveModel }, seed);
        const reqFile = path.join(tempDir, `req-${i}.json`);
        const resFile = path.join(tempDir, `res-${i}.bin`);
        fs.writeFileSync(reqFile, JSON.stringify(built.payload));
        novelAICurlRequest(naiEndpoint, token, proxy, resFile, reqFile);
        const images = decodeImages(fs.readFileSync(resFile));
        const img = images[0];
        const filename = `image-${String(i + 1).padStart(2, '0')}-seed-${seed}${img.extension}`;
        const outPath = path.join(runDir, filename);
        fs.writeFileSync(outPath, img.data);
        const rel = path.relative(OUTPUTS_ROOT, outPath).replaceAll('\\', '/');
        results.push({
          id: rel,
          url: `/outputs/${rel.split('/').map(encodeURIComponent).join('/')}`,
          filename,
          seed,
          meta: { ...savedMeta, seed },
        });
      }
      return sendJson(res, 200, { images: results });
    } catch (err) {
      return sendJson(res, 500, { error: err.message, images: results });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  return sendJson(res, 404, { error: 'Not Found' });
}

function serveStatic(req, res, filePath) {
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }
  const stat = fs.statSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME[ext] || 'application/octet-stream';
  const range = req.headers.range;

  if (range && stat.size > 0) {
    const match = range.match(/^bytes=(\d*)-(\d*)$/);
    if (match) {
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
      if (start <= end && start < stat.size) {
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': end - start + 1,
          'Content-Type': contentType,
        });
        fs.createReadStream(filePath, { start, end }).pipe(res);
        return;
      }
    }
  }

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': stat.size,
    'Accept-Ranges': 'bytes',
  });
  fs.createReadStream(filePath).pipe(res);
}

export function createStudioServer({ artistsPath = ARTISTS_PATH } = {}) {
  return http.createServer(async (req, res) => {
    const urlObj = new URL(req.url, `http://${HOST}:${PORT}`);
    const pathname = decodeURIComponent(urlObj.pathname);

    if (pathname.startsWith('/api/')) {
      try {
        await handleApi(req, res, urlObj, artistsPath);
      } catch (err) {
        sendJson(res, 500, { error: err.message || 'Internal Server Error' });
      }
      return;
    }

    if (pathname.startsWith('/outputs/')) {
      const rel = pathname.slice('/outputs/'.length);
      const target = path.resolve(OUTPUTS_ROOT, rel);
      if (!target.startsWith(OUTPUTS_ROOT + path.sep)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      return serveStatic(req, res, target);
    }

    const target = path.resolve(PUBLIC_DIR, pathname === '/' ? 'index.html' : pathname.slice(1));
    if (!target.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    serveStatic(req, res, target);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const server = createStudioServer();
  server.listen(PORT, HOST, () => {
    console.log(`\n  AI Image Studio (Local) 已启动`);
    console.log(`  访问地址: http://${HOST}:${PORT}`);
    console.log(`  密钥配置: ${profileStore.storePath}`);
    console.log(`  输出目录: ${STUDIO_OUTPUT}\n`);
  });
}

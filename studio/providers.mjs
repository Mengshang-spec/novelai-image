import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MAX_BYTES = 64 * 1024 * 1024;

export function stripDataUrl(str) {
  if (!str || typeof str !== 'string') return '';
  const idx = str.indexOf(',');
  return idx >= 0 && str.slice(0, idx).includes('base64') ? str.slice(idx + 1) : str;
}

export function extractMimeFromDataUrl(str, fallback = 'image/png') {
  if (!str || typeof str !== 'string') return fallback;
  const match = str.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,/i);
  return match ? match[1].toLowerCase() : fallback;
}

export function toDataUrl(str, fallbackMime = 'image/png') {
  if (!str || typeof str !== 'string') return '';
  if (str.startsWith('data:')) return str;
  return `data:${fallbackMime};base64,${str}`;
}

export function detectImageExtension(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return '.png';
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return '.png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return '.jpg';
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  if (buffer.length >= 6 && (buffer.toString('ascii', 0, 6) === 'GIF87a' || buffer.toString('ascii', 0, 6) === 'GIF89a')) return '.gif';
  return '.png';
}

export function quoteCurl(value) {
  if (/[\r\n\0]/.test(value)) throw new Error('Invalid curl config value.');
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function redactSecret(text, secret) {
  let out = String(text || '');
  if (secret) out = out.split(secret).join('[redacted]');
  return out
    .replace(/pst-[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/xai-[A-Za-z0-9_-]+/g, '[redacted]')
    .slice(0, 500)
    .trim();
}

export function resolveRequestStyle(profile, model) {
  const explicit = String(profile?.requestStyle || 'auto').toLowerCase();
  if (explicit === 'grok' || explicit === 'openai') return explicit;
  const m = String(model || profile?.model || '').toLowerCase();
  if (m.includes('grok')) return 'grok';
  return 'openai';
}

export function inferAspectRatio(width, height) {
  const w = Number(width) || 1024;
  const h = Number(height) || 1024;
  const ratio = w / h;
  const candidates = [
    ['1:1', 1],
    ['4:3', 4 / 3],
    ['3:4', 3 / 4],
    ['3:2', 3 / 2],
    ['2:3', 2 / 3],
    ['16:9', 16 / 9],
    ['9:16', 9 / 16],
    ['2:1', 2],
    ['1:2', 0.5],
  ];
  let best = '1:1';
  let bestDiff = Infinity;
  for (const [label, val] of candidates) {
    const diff = Math.abs(ratio - val);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = label;
    }
  }
  return best;
}

export function buildOpenAIEndpoint(baseUrl, suffix) {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!clean) throw new Error('请先为当前渠道填写接口地址（Base URL）');
  if (clean.endsWith(suffix)) return clean;
  if (suffix.startsWith('/v1/') && clean.endsWith('/v1')) {
    return `${clean}${suffix.slice(3)}`;
  }
  if (suffix.startsWith('/v1/') && /\/v\d+(?:beta\d*)?$/i.test(clean)) {
    return `${clean}${suffix.slice(3)}`;
  }
  if (suffix.startsWith('/v1beta/') && /\/v1beta$/i.test(clean)) {
    return `${clean}${suffix.slice(7)}`;
  }
  return `${clean}${suffix}`;
}

export function isSameSiteOrigin(targetUrl, baseUrl) {
  try {
    const target = new URL(targetUrl);
    const base = new URL(baseUrl);
    return target.origin.toLowerCase() === base.origin.toLowerCase();
  } catch {
    return false;
  }
}

export function resolveDownloadTarget(rawUrl, baseUrl) {
  const value = String(rawUrl || '').trim();
  if (!value) {
    throw new Error('缺少下载地址');
  }
  if (value.startsWith('/')) {
    const base = new URL(String(baseUrl || '').trim());
    const resolved = new URL(value, base.origin).toString();
    return {
      url: resolved,
      sendAuth: isSameSiteOrigin(resolved, base.origin),
      isRelative: true,
    };
  }
  const parsed = new URL(value);
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('返回的地址协议不受支持');
  }
  const sameSite = isSameSiteOrigin(parsed.toString(), baseUrl);
  return {
    url: parsed.toString(),
    sendAuth: sameSite,
    isRelative: false,
  };
}

function isLocalUrl(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function curlRequest({
  url,
  method = 'GET',
  token = '',
  proxy = '',
  outputFile,
  jsonFile = null,
  binaryFile = null,
  headers = [],
  timeoutSec = 180,
  maxBytes = MAX_BYTES,
}) {
  return new Promise((resolve, reject) => {
    const args = [
      '--disable', '--silent', '--show-error', '--location', '--connect-timeout', '20',
      '--max-time', String(timeoutSec), '--max-filesize', String(maxBytes),
      '--config', '-', '--output', binaryFile ? path.relative(path.dirname(binaryFile), outputFile) : outputFile, '--write-out', '%{http_code}',
    ];
    let curlConfig = '';
    if (token) {
      curlConfig += `header = ${quoteCurl(`Authorization: Bearer ${token}`)}\n`;
    }
    for (const h of headers) {
      curlConfig += `header = ${quoteCurl(h)}\n`;
    }
    if (proxy && !isLocalUrl(url)) {
      curlConfig += `proxy = ${quoteCurl(proxy)}\n`;
      curlConfig += 'noproxy = ""\n';
    } else if (isLocalUrl(url)) {
      curlConfig += 'noproxy = "*"\n';
    }
    if (binaryFile) {
      args.push('--request', method, '--data-binary', '@' + path.basename(binaryFile));
    } else if (jsonFile) {
      args.push('--request', method === 'GET' ? 'POST' : method, '--header', 'Content-Type: application/json', '--data-binary', `@${jsonFile}`);
    } else if (method !== 'GET') {
      args.push('--request', method);
    }
    args.push(url);

    const child = spawn('curl', args, {
      cwd: binaryFile ? path.dirname(binaryFile) : undefined,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* ignore */ }
      const err = new Error(`网络请求超时（>${timeoutSec}s）`);
      err.isTimeout = true;
      reject(err);
    }, (timeoutSec + 10) * 1000);

    child.stdout.on('data', d => { stdout += d.toString('utf8'); });
    child.stderr.on('data', d => { stderr += d.toString('utf8'); });
    child.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`网络请求失败: ${redactSecret(err.message, token)}`));
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        const diagnostic = redactSecret(stderr || `curl exit ${code}`, token);
        const err = new Error(code === 28 ? `网络请求超时: ${diagnostic}` : `网络请求失败: ${diagnostic}`);
        if (code === 28) err.isTimeout = true;
        reject(err);
        return;
      }
      const status = Number(stdout.trim());
      resolve({ status });
    });

    child.stdin.on('error', () => { /* ignore EPIPE */ });
    child.stdin.end(curlConfig);
  });
}

function parseErrorMessage(filePath, status, providerLabel) {
  let detail = '';
  try {
    const raw = fs.readFileSync(filePath, 'utf8').slice(0, 600).trim();
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        detail = parsed?.error?.message || parsed?.message || parsed?.detail || '';
        if (parsed?.error?.type === 'upstream_error' && detail) {
          return `${providerLabel} HTTP ${status}: 上游服务返回错误：${detail}`;
        }
      } catch {
        detail = raw.slice(0, 200);
      }
    }
  } catch { /* ignore */ }
  const hints = {
    400: '参数错误，请检查模型名、尺寸或渠道参数',
    401: 'API 密钥无效或已过期',
    402: '账户余额不足',
    403: '无权访问该模型或接口',
    404: '接口地址不存在，请检查 Base URL 是否包含 /v1',
    422: '请求参数不被该模型接受',
    429: '请求过于频繁或额度超限，请稍后重试',
  };
  const suffix = detail ? ` (${detail})` : '';
  return `${providerLabel} HTTP ${status || 'unknown'}: ${hints[status] || '服务请求失败'}${suffix}`;
}

export function buildOpenAIImagePayload(body, profile) {
  const model = String(body.model || profile.model || '').trim();
  if (!model) throw new Error('请填写或选择要使用的模型 ID');
  const style = resolveRequestStyle(profile, model);
  const count = Math.max(1, Math.min(4, Math.round(Number(body.count) || 1)));
  const positive = String(body.prompt || '').trim();
  const negative = String(body.negative_prompt || '').trim();
  const prompt = negative ? `${positive}\n\n请避免以下内容（与前文要求冲突时，以前文要求为准）：\n${negative}` : positive;
  const hasImage = Boolean(stripDataUrl(body.image_base64));
  const hasMask = Boolean(stripDataUrl(body.mask_base64));

  const quality = String(body.quality || '').trim();
  const complexity = String(body.complexity || '').trim();
  const background = String(body.background || '').trim();
  const aspectRatio = String(body.aspect_ratio || '').trim();
  const resolution = String(body.resolution || '').trim();
  const outputFormat = String(body.output_format || '').trim();

  if (style === 'grok') {
    const payload = {
      model,
      prompt,
      n: count,
      response_format: 'b64_json',
    };
    const ratio = aspectRatio && aspectRatio !== 'auto'
      ? aspectRatio
      : inferAspectRatio(body.width, body.height);
    if (ratio) payload.aspect_ratio = ratio;
    if (resolution && resolution !== 'auto') payload.resolution = resolution;
    if (quality && quality !== 'auto') payload.quality = quality;
    if (hasImage) {
      const dataUrl = toDataUrl(body.image_base64, extractMimeFromDataUrl(body.image_base64));
      payload.image = { url: dataUrl, type: 'image_url' };
    }
    return {
      style,
      model,
      count,
      endpoint: buildOpenAIEndpoint(profile.baseUrl, hasImage ? '/v1/images/edits' : '/v1/images/generations'),
      transport: 'json',
      payload,
    };
  }

  // OpenAI / 兼容图像 API / 通用中转站
  const size = String(body.size || '').trim()
    || (body.width && body.height ? `${Number(body.width)}x${Number(body.height)}` : '1024x1024');
  const isGptImage = /gpt-image/i.test(model);

  if (hasImage) {
    const fields = [
      ['model', model],
      ['prompt', prompt],
      ['n', String(count)],
    ];
    if (size && size !== 'auto') fields.push(['size', size]);
    if (quality && quality !== 'auto') fields.push(['quality', quality]);
    if (complexity && complexity !== 'auto') fields.push(['complexity', complexity]);
    if (background && background !== 'auto') fields.push(['background', background]);
    if (outputFormat) fields.push(['output_format', outputFormat]);
    if (!isGptImage) fields.push(['response_format', 'b64_json']);
    return {
      style,
      model,
      count,
      endpoint: buildOpenAIEndpoint(profile.baseUrl, '/v1/images/edits'),
      transport: 'multipart',
      fields,
      hasMask,
    };
  }

  const payload = {
    model,
    prompt,
    n: count,
  };
  if (size && size !== 'auto') payload.size = size;
  if (quality && quality !== 'auto') payload.quality = quality;
  if (complexity && complexity !== 'auto') payload.complexity = complexity;
  if (background && background !== 'auto') payload.background = background;
  if (outputFormat) payload.output_format = outputFormat;
  if (!isGptImage) {
    payload.response_format = 'b64_json';
  }
  return {
    style,
    model,
    count,
    endpoint: buildOpenAIEndpoint(profile.baseUrl, '/v1/images/generations'),
    transport: 'json',
    payload,
  };
}

export function extractImagesFromOpenAIResponse(parsed) {
  const list = Array.isArray(parsed?.data)
    ? parsed.data
    : Array.isArray(parsed?.images)
      ? parsed.images
      : Array.isArray(parsed?.result?.images)
        ? parsed.result.images
        : [];
  const out = [];
  for (const item of list) {
    if (!item) continue;
    if (typeof item === 'string') {
      if (/^https?:\/\//i.test(item)) out.push({ url: item });
      else out.push({ b64: stripDataUrl(item) });
      continue;
    }
    if (typeof item.b64_json === 'string' && item.b64_json.trim()) {
      out.push({ b64: stripDataUrl(item.b64_json.trim()), revisedPrompt: item.revised_prompt || '' });
      continue;
    }
    if (typeof item.base64 === 'string' && item.base64.trim()) {
      out.push({ b64: stripDataUrl(item.base64.trim()), revisedPrompt: item.revised_prompt || '' });
      continue;
    }
    if (typeof item.url === 'string' && item.url.trim()) {
      out.push({ url: item.url.trim(), revisedPrompt: item.revised_prompt || '' });
      continue;
    }
    if (Array.isArray(item.url) && item.url[0]) {
      out.push({ url: String(item.url[0]).trim(), revisedPrompt: item.revised_prompt || '' });
    }
  }
  return out;
}

async function directRequest({ url, method = 'GET', token = '', outputFile, jsonFile, bytes, contentType = 'application/json', timeoutSec = 180 }) {
  const signal = AbortSignal.timeout(timeoutSec * 1000);
  let target = new URL(url);
  const authOrigin = target.origin;
  let body = bytes ?? (jsonFile ? fs.readFileSync(jsonFile) : null);

  try {
    for (let redirects = 0; redirects <= 5; redirects++) {
      if (!['http:', 'https:'].includes(target.protocol)) throw new Error('不支持该网络请求协议');
      const client = target.protocol === 'https:' ? https : http;
      const headers = {};
      if (token && target.origin === authOrigin) headers.Authorization = `Bearer ${token}`;
      if (body) {
        headers['Content-Type'] = contentType;
        headers['Content-Length'] = body.length;
      }
      const response = await new Promise((resolve, reject) => {
        const req = client.request(target, { method, headers, signal, agent: false }, resolve);
        req.on('error', reject);
        req.end(body);
      });
      const status = response.statusCode;
      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        response.destroy();
        if (redirects === 5) throw new Error('网络请求重定向次数过多');
        const next = new URL(response.headers.location, target);
        if (method === 'POST' && next.origin !== target.origin) throw new Error('生成接口重定向到了其他站点');
        if ([301, 302, 303].includes(status)) {
          method = 'GET';
          body = null;
        }
        target = next;
        continue;
      }
      let size = 0;
      const limit = new Transform({
        transform(chunk, _encoding, callback) {
          size += chunk.length;
          if (size > MAX_BYTES) return callback(new Error('网络响应超过大小限制'));
          callback(null, chunk);
        },
      });
      await pipeline(response, limit, fs.createWriteStream(outputFile), { signal });
      return { status };
    }
  } catch (err) {
    if (signal.aborted) throw new Error(`网络请求超时（>${timeoutSec}s）`);
    throw new Error(`网络请求失败: ${redactSecret(err.message, token)}`);
  }
}

async function downloadUrlToBuffer(rawUrl, baseUrl, token, { request, proxy }, tempDir, idx) {
  const target = resolveDownloadTarget(rawUrl, baseUrl);
  const dlFile = path.join(tempDir, `download-${idx}.bin`);
  const { status } = await request({
    url: target.url,
    method: 'GET',
    // 只向同站接口发送 Key，绝不向第三方下载地址发送
    token: target.sendAuth ? token : '',
    proxy,
    outputFile: dlFile,
    timeoutSec: 120,
  });
  if (!Number.isInteger(status) || status < 200 || status >= 300) {
    throw new Error(`下载返回图片失败 (HTTP ${status || 'unknown'})`);
  }
  return fs.readFileSync(dlFile);
}

export async function generateWithOpenAICompatible({ body, profile, token, proxy, direct = false, tempDir }) {
  if (!token) {
    throw new Error(`当前配置「${profile.name}」尚未填写 API Key，请在右上角「密钥库」中配置。`);
  }
  const built = buildOpenAIImagePayload(body, profile);
  const request = direct ? directRequest : curlRequest;
  const network = { request, proxy };
  const resFile = path.join(tempDir, 'openai-res.json');

  let status;
  if (built.transport === 'multipart') {
    const form = new FormData();
    for (const [name, value] of built.fields) form.append(name, value);
    for (const field of built.hasMask ? ['image', 'mask'] : ['image']) {
      const data = Buffer.from(stripDataUrl(body[field + '_base64']), 'base64');
      const ext = detectImageExtension(data);
      const mime = ext === '.jpg' ? 'image/jpeg' : 'image/' + ext.slice(1);
      form.append(field, new Blob([data], { type: mime }), field + ext);
    }
    const encoded = new Response(form);
    const contentType = encoded.headers.get('content-type');
    const bytes = Buffer.from(await encoded.arrayBuffer());
    const options = { url: built.endpoint, method: 'POST', token, proxy, outputFile: resFile, timeoutSec: 240 };
    if (direct) {
      ({ status } = await directRequest({ ...options, bytes, contentType }));
    } else {
      const binaryFile = path.join(tempDir, 'edit.multipart');
      fs.writeFileSync(binaryFile, bytes);
      ({ status } = await curlRequest({ ...options, binaryFile, headers: ['Content-Type: ' + contentType] }));
    }
  } else {
    const reqFile = path.join(tempDir, 'openai-req.json');
    fs.writeFileSync(reqFile, JSON.stringify(built.payload));
    ({ status } = await request({
      url: built.endpoint,
      method: 'POST',
      token,
      proxy,
      outputFile: resFile,
      jsonFile: reqFile,
      timeoutSec: 240,
    }));
  }

  if (!Number.isInteger(status) || status < 200 || status >= 300) {
    throw new Error(parseErrorMessage(resFile, status, profile.name || 'OpenAI 兼容接口'));
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(resFile, 'utf8'));
  } catch {
    throw new Error('接口返回的不是合法 JSON，请检查中转站 Base URL 是否正确（通常应以 /v1 结尾）。');
  }

  const extracted = extractImagesFromOpenAIResponse(parsed);
  if (!extracted.length) {
    const taskId = parsed?.data?.[0]?.task_id || parsed?.task_id;
    if (taskId) {
      throw new Error(`该中转站返回了异步任务 ID (${taskId})，当前同步接口未直接返回图片，请确认渠道是否支持同步 OpenAI Images 响应。`);
    }
    throw new Error('接口调用成功，但响应中未包含图片数据（data[].b64_json 或 data[].url）。');
  }

  const images = [];
  for (let i = 0; i < extracted.length; i++) {
    const item = extracted[i];
    const data = item.b64
      ? Buffer.from(item.b64, 'base64')
      : await downloadUrlToBuffer(item.url, profile.baseUrl, token, network, tempDir, i);
    const extension = detectImageExtension(data);
    images.push({
      data,
      extension,
      revisedPrompt: item.revisedPrompt || '',
    });
  }

  return {
    images,
    style: built.style,
    model: built.model,
    endpoint: built.endpoint,
  };
}

function extractModelIds(list) {
  const ids = list.map(item => typeof item === 'string' ? item : item?.id)
    .filter(id => typeof id === 'string')
    .map(id => id.trim())
    .filter(id => id && id.length <= 200 && !(/[\s,\u0000-\u001f\u007f]/.test(id)) && id !== '__custom__');
  return [...new Set(ids)];
}

function isImageModel(item) {
  const id = typeof item === 'string' ? item : item?.id;
  if (typeof id !== 'string') return false;
  if (Array.isArray(item?.supported_endpoint_types) && item.supported_endpoint_types.length) {
    return item.supported_endpoint_types.includes('image-generation');
  }
  if (Array.isArray(item?.output_modalities)) return item.output_modalities.includes('image');
  if (item?.type === 'image' || item?.type === 'image-generation') return true;
  if (/(?:^|[\W_])(?:video|t2v|i2v|v2v|vision|embedding|caption|upscale|ocr)(?:$|[\W_])/i.test(id)) return false;
  return /image|(?:^|[\W_])(?:img|mj|t2i|i2i)(?:$|[\W_])|flux|dall|midjourney|ideogram|seedream|kolors|recraft|imagen|stable[-_]?diffusion/i.test(id);
}

export async function probeOpenAIProfile({ profile, token, proxy, tempDir }) {
  if (!profile.baseUrl) {
    return { ok: false, error: '未配置接口地址（Base URL）' };
  }
  if (!token) {
    return { ok: false, error: '尚未填写 API Key' };
  }
  const modelsUrl = buildOpenAIEndpoint(profile.baseUrl, '/v1/models');
  const outFile = path.join(tempDir, 'models.json');
  const requestModels = async url => {
    const request = {
      url,
      method: 'GET',
      token,
      proxy,
      outputFile: outFile,
      timeoutSec: 20,
    };
    return profile.type === 'openai-image'
      ? await directRequest(request).catch(() => curlRequest(request))
      : await curlRequest(request);
  };

  try {
    const allModels = [];
    const seenCursors = new Set();
    let nextAfter = '';
    let status;
    do {
      const pageUrl = new URL(modelsUrl);
      if (nextAfter) pageUrl.searchParams.set('after', nextAfter);
      ({ status } = await requestModels(pageUrl.toString()));
      if (status === 404 || status === 405) {
        if (nextAfter) return { ok: false, status, error: parseErrorMessage(outFile, status, profile.name) };
        return {
          ok: true,
          status,
          label: '已配置（该站未开放 /models 检测）',
          note: '该中转站未开放 /v1/models 列表，生图时将直接调用 /v1/images/generations',
        };
      }
      if (!Number.isInteger(status) || status < 200 || status >= 300) {
        return { ok: false, status, error: parseErrorMessage(outFile, status, profile.name) };
      }

      const parsed = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      if (!Array.isArray(parsed?.data)) throw new Error('接口返回的模型列表格式无效');
      allModels.push(...parsed.data);
      if (profile.type !== 'openai-image' || parsed.has_more !== true) break;

      const cursor = typeof parsed.last_id === 'string' ? parsed.last_id.trim() : '';
      if (!cursor || seenCursors.has(cursor)) throw new Error('接口返回的模型列表分页游标无效');
      seenCursors.add(cursor);
      nextAfter = cursor;
    } while (true);

    const availableModels = extractModelIds(allModels);
    const availableImageModels = profile.type === 'openai-image'
      ? extractModelIds(allModels.filter(isImageModel))
      : [];
    return {
      ok: true,
      status,
      modelCount: availableModels.length,
      availableModels,
      availableImageModels,
      label: `已连接 (${availableModels.length} 模型)`,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

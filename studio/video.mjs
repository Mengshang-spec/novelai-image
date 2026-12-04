import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  buildOpenAIEndpoint,
  curlRequest,
  stripDataUrl,
  extractMimeFromDataUrl,
  toDataUrl,
  resolveDownloadTarget,
} from './providers.mjs';

const CUSTOM_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const CUSTOM_MAX_TOTAL_IMAGES = 4;
const CUSTOM_ALLOWED_RATIOS = new Set(['16:9', '9:16']);
const VIDEO_DOWNLOAD_MAX_BYTES = 256 * 1024 * 1024;

function validationError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

export function resolveVideoProtocol(profile, model) {
  const explicit = String(profile?.videoProtocol || 'auto').toLowerCase();
  if (
    explicit === 'custom-videos'
    || explicit === 'grok-videos'
    || explicit === 'openai-videos'
    || explicit === 'unified-video'
  ) {
    return explicit;
  }
  const m = String(model || profile?.model || '').toLowerCase();
  const url = String(profile?.baseUrl || '').toLowerCase();
  if (m.includes('custom')) return 'custom-videos';
  if (m.includes('grok') || url.includes('api.x.ai')) return 'grok-videos';
  if (m.includes('sora') || m.includes('veo')) return 'openai-videos';
  return 'openai-videos';
}

export function detectVideoExtension(buffer, fallbackUrl = '') {
  if (Buffer.isBuffer(buffer) && buffer.length >= 12) {
    if (buffer.toString('ascii', 4, 8) === 'ftyp') return '.mp4';
    if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) return '.webm';
    if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'AVI ') return '.avi';
  }
  const urlMatch = String(fallbackUrl || '').match(/\.(mp4|webm|mov|mkv)(?:[?#]|$)/i);
  if (urlMatch) return `.${urlMatch[1].toLowerCase()}`;
  return '.mp4';
}

function estimateBase64Bytes(b64) {
  const clean = String(b64 || '').replace(/\s+/g, '');
  if (!clean) return 0;
  let padding = 0;
  if (clean.endsWith('==')) padding = 2;
  else if (clean.endsWith('=')) padding = 1;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

function normalizeImageInput(raw, label, maxBytes = CUSTOM_MAX_IMAGE_BYTES) {
  if (!raw) return null;
  let value = '';
  if (typeof raw === 'string') {
    value = raw.trim();
  } else if (typeof raw === 'object' && typeof raw.url === 'string') {
    value = raw.url.trim();
  }
  if (!value) return null;

  if (/^https?:\/\//i.test(value)) {
    try {
      const parsed = new URL(value);
      if (!['http:', 'https:'].includes(parsed.protocol)) {
        throw new Error('bad protocol');
      }
      return { url: parsed.toString(), kind: 'url' };
    } catch {
      throw validationError(`${label}地址格式无效，仅支持 http(s) URL 或图片 data URL`);
    }
  }

  const dataUrl = value.startsWith('data:')
    ? value
    : toDataUrl(value, extractMimeFromDataUrl(value));
  const rawB64 = stripDataUrl(dataUrl);
  if (!rawB64) {
    throw validationError(`${label}内容为空`);
  }
  if (!/^data:image\/[a-zA-Z0-9.+-]+;base64,/i.test(dataUrl)) {
    throw validationError(`${label}仅支持图片 data URL（data:image/...;base64,...）或 http(s) 链接`);
  }
  const sizeBytes = estimateBase64Bytes(rawB64);
  if (sizeBytes > maxBytes) {
    const mib = (sizeBytes / (1024 * 1024)).toFixed(2);
    throw validationError(`${label}大小为 ${mib} MiB，超过单张 10 MiB 限制`);
  }
  return { url: dataUrl, kind: 'data-url', sizeBytes };
}

export function buildVideoCreateRequest(body, profile) {
  const model = String(body.model || profile.model || '').trim();
  if (!model) throw validationError('请填写或选择视频模型 ID');
  const prompt = String(body.prompt || '').trim();
  if (!prompt) throw validationError('prompt is required（请输入视频提示词）');

  const protocol = resolveVideoProtocol(profile, model);

  if (protocol === 'custom-videos') {
    const rawDuration = body.duration === undefined || body.duration === null || body.duration === ''
      ? 6
      : Number(body.duration);
    if (!Number.isInteger(rawDuration) || rawDuration < 1 || rawDuration > 60) {
      throw validationError('duration must be between 1 and 60 seconds（自定义视频时长必须为 1–60 的整数秒）');
    }

    const aspectRatio = String(body.aspect_ratio || '16:9').trim();
    if (!CUSTOM_ALLOWED_RATIOS.has(aspectRatio)) {
      throw validationError('aspect_ratio must be one of: 16:9, 9:16（此协议仅支持 16:9 横屏或 9:16 竖屏）');
    }

    const primaryImage = normalizeImageInput(body.image || body.image_base64, '首帧图片');
    const rawRefs = Array.isArray(body.reference_images) ? body.reference_images : [];
    const referenceImages = [];
    for (let i = 0; i < rawRefs.length; i++) {
      const normalized = normalizeImageInput(rawRefs[i], `参考图 #${i + 1}`);
      if (normalized) referenceImages.push(normalized);
    }

    const totalImages = (primaryImage ? 1 : 0) + referenceImages.length;
    if (totalImages > CUSTOM_MAX_TOTAL_IMAGES) {
      throw validationError(`首帧与参考图合计最多 ${CUSTOM_MAX_TOTAL_IMAGES} 张，当前提交了 ${totalImages} 张`);
    }

    const payload = {
      model,
      prompt,
      duration: rawDuration,
      aspect_ratio: aspectRatio,
    };
    if (primaryImage) {
      payload.image = { url: primaryImage.url };
    }
    if (referenceImages.length) {
      payload.reference_images = referenceImages.map(item => ({ url: item.url }));
    }

    return {
      protocol,
      model,
      duration: rawDuration,
      aspectRatio,
      resolution: aspectRatio === '9:16' ? '720x1280 (720p)' : '1280x720 (720p)',
      imageCount: totalImages,
      endpoint: buildOpenAIEndpoint(profile.baseUrl, '/v1/videos/generations'),
      pollUrlTemplate: id => buildOpenAIEndpoint(profile.baseUrl, `/v1/videos/${encodeURIComponent(id)}`),
      // Custom 完成后优先读取响应返回的实际下载链接（直链或相对路径），不按任务编号拼造文件地址
      contentUrlTemplate: null,
      payload,
    };
  }

  const aspectRatio = String(body.aspect_ratio || '16:9').trim();
  const duration = Number(body.duration) || 5;
  const resolution = String(body.resolution || '720p').trim();
  const hasImage = Boolean(stripDataUrl(body.image_base64));
  const imageDataUrl = hasImage
    ? toDataUrl(body.image_base64, extractMimeFromDataUrl(body.image_base64))
    : '';

  if (protocol === 'grok-videos') {
    const payload = {
      model,
      prompt,
      duration,
      aspect_ratio: aspectRatio,
      resolution,
    };
    if (hasImage) {
      payload.image = { url: imageDataUrl };
    }
    return {
      protocol,
      model,
      duration,
      aspectRatio,
      resolution,
      imageCount: hasImage ? 1 : 0,
      endpoint: buildOpenAIEndpoint(profile.baseUrl, '/v1/videos/generations'),
      pollUrlTemplate: id => buildOpenAIEndpoint(profile.baseUrl, `/v1/videos/${encodeURIComponent(id)}`),
      contentUrlTemplate: null,
      payload,
    };
  }

  if (protocol === 'unified-video') {
    const payload = {
      model,
      prompt,
      duration,
      aspect_ratio: aspectRatio,
      resolution,
    };
    if (hasImage) {
      payload.images = [imageDataUrl];
      payload.image_url = imageDataUrl;
    }
    return {
      protocol,
      model,
      duration,
      aspectRatio,
      resolution,
      imageCount: hasImage ? 1 : 0,
      endpoint: buildOpenAIEndpoint(profile.baseUrl, '/v1/video/generations'),
      pollUrlTemplate: id => buildOpenAIEndpoint(profile.baseUrl, `/v1/video/generations/${encodeURIComponent(id)}`),
      contentUrlTemplate: null,
      payload,
    };
  }

  // 默认 openai-videos（兼容 OpenAI /v1/videos 与 NewAPI / OneAPI 统一视频端点）
  const sizeMap = {
    '16:9': resolution === '1080p' ? '1920x1080' : '1280x720',
    '9:16': resolution === '1080p' ? '1080x1920' : '720x1280',
    '1:1': resolution === '1080p' ? '1024x1024' : '720x720',
    '4:3': '960x720',
    '3:4': '720x960',
    '3:2': '1080x720',
    '2:3': '720x1080',
  };
  const payload = {
    model,
    prompt,
    seconds: String(duration),
    duration,
    aspect_ratio: aspectRatio,
    size: String(body.size || sizeMap[aspectRatio] || '1280x720'),
  };
  if (resolution) payload.resolution = resolution;
  if (hasImage) {
    payload.input_reference = imageDataUrl;
    payload.image_url = imageDataUrl;
  }

  return {
    protocol,
    model,
    duration,
    aspectRatio,
    resolution,
    imageCount: hasImage ? 1 : 0,
    endpoint: buildOpenAIEndpoint(profile.baseUrl, '/v1/videos'),
    pollUrlTemplate: id => buildOpenAIEndpoint(profile.baseUrl, `/v1/videos/${encodeURIComponent(id)}`),
    contentUrlTemplate: id => buildOpenAIEndpoint(profile.baseUrl, `/v1/videos/${encodeURIComponent(id)}/content`),
    payload,
  };
}

export function buildPollUrlForProtocol(baseUrl, protocol, remoteTaskId) {
  const id = encodeURIComponent(String(remoteTaskId || '').trim());
  if (protocol === 'unified-video') {
    return buildOpenAIEndpoint(baseUrl, `/v1/video/generations/${id}`);
  }
  return buildOpenAIEndpoint(baseUrl, `/v1/videos/${id}`);
}

export function extractVideoTaskId(parsed) {
  return String(
    parsed?.request_id
    || parsed?.task_id
    || parsed?.id
    || parsed?.data?.request_id
    || parsed?.data?.task_id
    || parsed?.data?.id
    || parsed?.data?.[0]?.task_id
    || parsed?.data?.[0]?.id
    || '',
  ).trim();
}

export function extractVideoUrl(parsed) {
  const candidates = [
    parsed?.video?.url,
    parsed?.video_url,
    parsed?.url,
    parsed?.output?.video_url,
    parsed?.output?.url,
    parsed?.result?.video_url,
    parsed?.result?.url,
    parsed?.result?.videos?.[0]?.url,
    parsed?.data?.video?.url,
    parsed?.data?.video_url,
    parsed?.data?.url,
    parsed?.data?.output,
    parsed?.data?.result?.video_url,
    parsed?.data?.result?.videos?.[0]?.url,
    parsed?.data?.[0]?.url,
    parsed?.videos?.[0]?.url,
  ];
  for (const c of candidates) {
    if (typeof c === 'string') {
      const trimmed = c.trim();
      if (/^https?:\/\//i.test(trimmed) || (trimmed.startsWith('/') && !trimmed.startsWith('//'))) {
        return trimmed;
      }
    }
  }
  return '';
}

export function extractVideoBase64(parsed) {
  const candidates = [
    parsed?.video?.b64_json,
    parsed?.b64_json,
    parsed?.data?.b64_json,
    parsed?.data?.[0]?.b64_json,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return stripDataUrl(c.trim());
  }
  return '';
}

export function normalizeVideoStatus(parsed) {
  const raw = String(
    parsed?.status
    || parsed?.state
    || parsed?.data?.status
    || parsed?.data?.state
    || '',
  ).trim().toLowerCase();

  const progressRaw = parsed?.progress ?? parsed?.data?.progress ?? null;
  const progress = typeof progressRaw === 'number'
    ? Math.max(0, Math.min(100, Math.round(progressRaw <= 1 && progressRaw > 0 ? progressRaw * 100 : progressRaw)))
    : typeof progressRaw === 'string' && /^\d+(\.\d+)?%?$/.test(progressRaw.trim())
      ? Math.max(0, Math.min(100, Math.round(parseFloat(progressRaw))))
      : null;

  const videoUrl = extractVideoUrl(parsed);
  const videoB64 = extractVideoBase64(parsed);
  const errorMsg = parsed?.error?.message
    || (typeof parsed?.error === 'string' ? parsed.error : '')
    || parsed?.fail_reason
    || parsed?.data?.fail_reason
    || parsed?.data?.error?.message
    || parsed?.message
    || '';

  if (['completed', 'done', 'succeeded', 'success', 'finished'].includes(raw) || videoUrl || videoB64) {
    return { state: 'completed', rawStatus: raw || 'completed', progress: 100, videoUrl, videoB64, error: '' };
  }
  if (['failed', 'error', 'expired', 'canceled', 'cancelled', 'rejected'].includes(raw)) {
    return { state: 'failed', rawStatus: raw, progress: progress ?? 0, videoUrl: '', videoB64: '', error: errorMsg || `视频任务状态: ${raw}` };
  }
  return {
    state: raw === 'queued' || raw === 'pending' || raw === 'submitted' ? 'queued' : 'running',
    rawStatus: raw || 'in_progress',
    progress,
    videoUrl: '',
    videoB64: '',
    error: '',
  };
}

function computeRequestFingerprint(profile, built) {
  const hash = createHash('sha256');
  hash.update(JSON.stringify({
    profileId: profile.id || '',
    baseUrl: profile.baseUrl || '',
    protocol: built.protocol,
    payload: built.payload,
  }));
  return hash.digest('hex').slice(0, 20);
}

function parseHttpError(filePath, status, label) {
  let detail = '';
  try {
    const raw = fs.readFileSync(filePath, 'utf8').slice(0, 600).trim();
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        detail = parsed?.error?.message || parsed?.message || parsed?.detail || '';
      } catch {
        detail = raw.slice(0, 200);
      }
    }
  } catch { /* ignore */ }
  const hints = {
    400: '参数错误，请检查模型名、时长（1–60s）或比例参数',
    401: 'API 密钥无效、已过期，或本站相对路径下载未携带密钥',
    402: '账户余额不足',
    403: '无权访问该视频模型或接口',
    404: '视频接口路径或任务编号不存在',
    422: '请求参数不被该视频模型接受',
    429: '请求过于频繁，请按 10s / 20s / 40s 退避重试',
    503: '视频服务暂时繁忙，请稍后退避重试',
  };
  return `${label} HTTP ${status || 'unknown'}: ${hints[status] || '视频服务请求失败'}${detail ? ` (${detail})` : ''}`;
}

export function createVideoTaskManager({ outputsRoot, studioOutput, tasksStorePath = '' }) {
  const tasks = new Map();
  const activePollers = new Set();

  function persistTasks() {
    if (!tasksStorePath) return;
    try {
      const list = [...tasks.values()]
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 100);
      fs.mkdirSync(path.dirname(tasksStorePath), { recursive: true });
      const tmp = `${tasksStorePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, tasks: list }, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, tasksStorePath);
    } catch {
      // 忽略持久化瞬时错误，避免中断内存状态
    }
  }

  function loadPersistedTasks() {
    if (!tasksStorePath || !fs.existsSync(tasksStorePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(tasksStorePath, 'utf8').replace(/^\uFEFF/, ''));
      const list = Array.isArray(raw?.tasks) ? raw.tasks : [];
      for (const item of list) {
        if (item && typeof item.id === 'string') {
          tasks.set(item.id, item);
        }
      }
    } catch {
      // 损坏文件跳过，不阻塞服务启动
    }
  }

  loadPersistedTasks();

  function publicTask(t) {
    return {
      id: t.id,
      remoteTaskId: t.remoteTaskId || '',
      profileId: t.profileId || '',
      profileName: t.profileName || '',
      baseUrl: t.baseUrl || '',
      model: t.model || '',
      protocol: t.protocol || '',
      taskMode: t.taskMode || 'async',
      mediaSource: t.mediaSource || '',
      prompt: t.prompt || '',
      aspect_ratio: t.aspect_ratio || '',
      duration: t.duration ?? null,
      resolution: t.resolution || '',
      imageCount: t.imageCount || 0,
      status: t.status,
      rawStatus: t.rawStatus || '',
      progress: t.progress ?? null,
      videoUrl: t.videoUrl || '',
      error: t.error || '',
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      item: t.item || null,
    };
  }

  function listTasks() {
    return [...tasks.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 50)
      .map(publicTask);
  }

  function getTask(id) {
    const t = tasks.get(id);
    return t ? publicTask(t) : null;
  }

  function findTaskByRemoteId(remoteTaskId) {
    const clean = String(remoteTaskId || '').trim();
    if (!clean) return null;
    for (const t of tasks.values()) {
      if (t.remoteTaskId === clean) return t;
    }
    return null;
  }

  function dismissUnverifiedTimeout(id) {
    const t = tasks.get(id);
    if (!t || t.status !== 'timeout_unverified') return null;
    t.status = 'failed';
    t.rawStatus = 'timeout_dismissed';
    t.error = '已确认原提交超时记录，可重新发起提交。';
    t.updatedAt = Date.now();
    persistTasks();
    return publicTask(t);
  }

  async function saveVideoOutput({ task, buffer, sourceUrl, mediaSource, meta }) {
    fs.mkdirSync(studioOutput, { recursive: true });
    const runDir = fs.mkdtempSync(path.join(studioOutput, `video-${new Date().toISOString().replace(/[:.]/g, '-')}-`));
    const ext = detectVideoExtension(buffer, sourceUrl);
    const filename = `video-01${ext}`;
    const outPath = path.join(runDir, filename);
    fs.writeFileSync(outPath, buffer);
    const finalMeta = {
      ...meta,
      mediaSource,
    };
    fs.writeFileSync(path.join(runDir, 'request.json'), JSON.stringify(finalMeta, null, 2));
    const rel = path.relative(outputsRoot, outPath).replaceAll('\\', '/');
    task.item = {
      id: rel,
      url: `/outputs/${rel.split('/').map(encodeURIComponent).join('/')}`,
      filename,
      mediaType: 'video',
      mtime: Date.now(),
      seed: null,
      meta: finalMeta,
    };
    task.mediaSource = mediaSource;
    task.status = 'completed';
    task.rawStatus = 'completed';
    task.progress = 100;
    task.error = '';
    task.updatedAt = Date.now();
    persistTasks();
  }

  async function downloadVideoBinary({ rawUrl, baseUrl, token, proxy, tempDir }) {
    const target = resolveDownloadTarget(rawUrl, baseUrl);
    const dlFile = path.join(tempDir, 'video-download.bin');
    const { status } = await curlRequest({
      url: target.url,
      method: 'GET',
      // 仅向本站接口发送 Key，绝不向第三方 CDN / R2 公开直链发送 Key
      token: target.sendAuth ? token : '',
      proxy,
      outputFile: dlFile,
      timeoutSec: 300,
      maxBytes: VIDEO_DOWNLOAD_MAX_BYTES,
    });
    if (!Number.isInteger(status) || status < 200 || status >= 300) {
      throw new Error(`下载视频文件失败 (HTTP ${status || 'unknown'})`);
    }
    const buf = fs.readFileSync(dlFile);
    if (!buf.length) throw new Error('下载的视频文件为空');
    return {
      buffer: buf,
      resolvedUrl: target.url,
      mediaSource: target.isRelative ? 'site-relative-url' : (target.sendAuth ? 'site-url' : 'direct-url'),
    };
  }

  async function finalizeCompletedTask({ task, norm, baseUrl, contentUrlTemplate, token, proxy, meta, tempDir }) {
    task.status = 'downloading';
    task.progress = 95;
    if (norm.videoUrl) task.videoUrl = norm.videoUrl;
    task.updatedAt = Date.now();
    persistTasks();

    let buffer;
    let sourceUrl = norm.videoUrl || '';
    let mediaSource = '';

    if (norm.videoB64) {
      buffer = Buffer.from(norm.videoB64, 'base64');
      mediaSource = 'base64';
    } else if (norm.videoUrl) {
      const dl = await downloadVideoBinary({
        rawUrl: norm.videoUrl,
        baseUrl,
        token,
        proxy,
        tempDir,
      });
      buffer = dl.buffer;
      sourceUrl = dl.resolvedUrl;
      mediaSource = dl.mediaSource;
    } else if (contentUrlTemplate && task.remoteTaskId) {
      sourceUrl = contentUrlTemplate(task.remoteTaskId);
      const dl = await downloadVideoBinary({
        rawUrl: sourceUrl,
        baseUrl,
        token,
        proxy,
        tempDir,
      });
      buffer = dl.buffer;
      mediaSource = 'content-endpoint';
    } else {
      throw new Error('视频任务已完成，但响应中未提供实际下载链接（video.url / video_url / url）');
    }

    await saveVideoOutput({ task, buffer, sourceUrl, mediaSource, meta });
  }

  function getBackoffScheduleMs(protocol) {
    const envPoll = Number(process.env.STUDIO_VIDEO_POLL_MS);
    if (envPoll > 0 && envPoll < 1000) {
      return [envPoll, envPoll * 2, envPoll * 4];
    }
    if (protocol === 'custom-videos') {
      return [10000, 20000, 40000];
    }
    return [10000, 20000, 40000];
  }

  function getDefaultPollIntervalMs(protocol) {
    const envPoll = Number(process.env.STUDIO_VIDEO_POLL_MS);
    if (envPoll > 0) return envPoll;
    return protocol === 'custom-videos' ? 10000 : 3500;
  }

  async function pollOnce({ task, baseUrl, protocol, contentUrlTemplate, token, proxy, meta }) {
    if (!task.remoteTaskId) {
      throw new Error('该任务缺少上游任务编号（request_id），请先填入原任务编号核对。');
    }
    const pollUrl = buildPollUrlForProtocol(baseUrl, protocol, task.remoteTaskId);
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-video-poll-'));
    try {
      const resFile = path.join(tempDir, 'poll.json');
      const { status } = await curlRequest({
        url: pollUrl,
        method: 'GET',
        token,
        proxy,
        outputFile: resFile,
        timeoutSec: 30,
      });
      if (!Number.isInteger(status) || status < 200 || status >= 300) {
        if ([400, 401, 403, 404].includes(status)) {
          task.status = 'failed';
          task.error = parseHttpError(resFile, status, task.profileName || '视频接口');
          task.updatedAt = Date.now();
          persistTasks();
          return { done: true, transient: false, status };
        }
        return { done: false, transient: status === 429 || status === 503 || status >= 500, status };
      }

      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(resFile, 'utf8'));
      } catch {
        return { done: false, transient: true, status };
      }

      const norm = normalizeVideoStatus(parsed);
      task.rawStatus = norm.rawStatus;
      if (norm.progress != null) task.progress = norm.progress;
      if (norm.videoUrl) task.videoUrl = norm.videoUrl;
      task.updatedAt = Date.now();

      if (norm.state === 'failed') {
        task.status = 'failed';
        task.error = norm.error || '视频生成失败（不扣费，可修改提示词后重新提交）';
        persistTasks();
        return { done: true, transient: false, status };
      }

      if (norm.state === 'completed') {
        await finalizeCompletedTask({
          task,
          norm,
          baseUrl,
          contentUrlTemplate,
          token,
          proxy,
          meta,
          tempDir,
        });
        return { done: true, transient: false, status };
      }

      task.status = norm.state;
      task.error = '';
      persistTasks();
      return { done: false, transient: false, status };
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  function startBackgroundPoller({ task, baseUrl, protocol, contentUrlTemplate, token, proxy, meta }) {
    if (!task.remoteTaskId || activePollers.has(task.id)) return;
    activePollers.add(task.id);

    const pollIntervalMs = getDefaultPollIntervalMs(protocol);
    const backoffSchedule = getBackoffScheduleMs(protocol);
    const maxWaitMs = protocol === 'custom-videos' ? 30 * 60 * 1000 : 15 * 60 * 1000;

    (async () => {
      const startAt = Date.now();
      let backoffAttempt = 0;
      let nextDelayMs = pollIntervalMs;

      try {
        while (Date.now() - startAt < maxWaitMs) {
          await new Promise(r => setTimeout(r, nextDelayMs));
          let res;
          try {
            res = await pollOnce({ task, baseUrl, protocol, contentUrlTemplate, token, proxy, meta });
          } catch (err) {
            if (err.isTimeout) {
              nextDelayMs = backoffSchedule[Math.min(backoffAttempt, backoffSchedule.length - 1)];
              backoffAttempt += 1;
              continue;
            }
            task.status = 'failed';
            task.error = err.message;
            task.updatedAt = Date.now();
            persistTasks();
            return;
          }

          if (res.done) return;

          if (res.transient) {
            nextDelayMs = backoffSchedule[Math.min(backoffAttempt, backoffSchedule.length - 1)];
            backoffAttempt += 1;
          } else {
            backoffAttempt = 0;
            nextDelayMs = pollIntervalMs;
          }
        }

        task.status = 'failed';
        task.error = `视频生成等待超时（超过 ${Math.round(maxWaitMs / 60000)} 分钟），可使用任务编号 ${task.remoteTaskId} 继续手动查询`;
        task.updatedAt = Date.now();
        persistTasks();
      } finally {
        activePollers.delete(task.id);
      }
    })();
  }

  async function submit({ body, profile, token, proxy }) {
    if (!token) {
      const err = new Error(`视频配置「${profile.name}」尚未配置 API 密钥，请在环境变量或密钥库中配置。`);
      err.statusCode = 401;
      throw err;
    }

    const built = buildVideoCreateRequest(body, profile);
    const fingerprint = computeRequestFingerprint(profile, built);

    if (!body.forceResubmit) {
      for (const existing of tasks.values()) {
        if (existing.status === 'timeout_unverified' && existing.fingerprint === fingerprint) {
          const err = new Error(
            `相同参数的视频任务（${existing.id}）上次创建请求超时，上游可能已受理。请先核对原任务或填入 request_id 接管查询，确认未扣费后再清除记录重提。`,
          );
          err.statusCode = 409;
          err.task = publicTask(existing);
          throw err;
        }
      }
    }

    const localId = `vid-${randomUUID().slice(0, 10)}`;
    const meta = {
      profileId: profile.id,
      profileName: profile.name,
      providerType: 'openai-video',
      mediaType: 'video',
      protocol: built.protocol,
      prompt: String(body.prompt || '').trim(),
      model: built.model,
      aspect_ratio: built.aspectRatio,
      duration: built.duration,
      resolution: built.resolution,
      imageCount: built.imageCount,
      action: built.imageCount > 0 ? 'image2video' : 'text2video',
      remoteTaskId: '',
    };

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-video-submit-'));
    const createTimeoutSec = Number(process.env.STUDIO_VIDEO_CREATE_TIMEOUT_SEC) || 60;
    let parsed;

    try {
      const reqFile = path.join(tempDir, 'create-req.json');
      const resFile = path.join(tempDir, 'create-res.json');
      fs.writeFileSync(reqFile, JSON.stringify(built.payload));
      const { status } = await curlRequest({
        url: built.endpoint,
        method: 'POST',
        token,
        proxy,
        outputFile: resFile,
        jsonFile: reqFile,
        timeoutSec: createTimeoutSec,
      });
      if (!Number.isInteger(status) || status < 200 || status >= 300) {
        const err = new Error(parseHttpError(resFile, status, profile.name || '视频接口'));
        err.statusCode = status >= 400 && status < 600 ? status : 502;
        throw err;
      }
      try {
        parsed = JSON.parse(fs.readFileSync(resFile, 'utf8'));
      } catch {
        throw new Error('视频接口返回的不是合法 JSON，请检查 Base URL 或视频协议设置。');
      }
    } catch (err) {
      if (err.isTimeout) {
        const timeoutTask = {
          id: localId,
          remoteTaskId: '',
          profileId: profile.id,
          profileName: profile.name,
          baseUrl: profile.baseUrl,
          model: built.model,
          protocol: built.protocol,
          taskMode: 'async',
          mediaSource: '',
          prompt: meta.prompt,
          aspect_ratio: meta.aspect_ratio,
          duration: meta.duration,
          resolution: meta.resolution,
          imageCount: meta.imageCount,
          status: 'timeout_unverified',
          rawStatus: 'timeout',
          progress: 0,
          videoUrl: '',
          error: '创建请求超时，上游可能已生成任务。请先核对原任务（可在控制台查询 request_id 后填入接管），避免重复提交。',
          fingerprint,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          item: null,
        };
        tasks.set(localId, timeoutTask);
        persistTasks();
        const wrapped = new Error(timeoutTask.error);
        wrapped.statusCode = 504;
        wrapped.isTimeout = true;
        wrapped.task = publicTask(timeoutTask);
        throw wrapped;
      }
      throw err;
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }

    const remoteTaskId = extractVideoTaskId(parsed);
    const initialNorm = normalizeVideoStatus(parsed);
    meta.remoteTaskId = remoteTaskId;
    const isSyncDelivery = initialNorm.state === 'completed' && Boolean(initialNorm.videoUrl || initialNorm.videoB64);

    const task = {
      id: localId,
      remoteTaskId,
      profileId: profile.id,
      profileName: profile.name,
      baseUrl: profile.baseUrl,
      model: built.model,
      protocol: built.protocol,
      taskMode: isSyncDelivery ? 'native-sync' : 'async',
      mediaSource: '',
      prompt: meta.prompt,
      aspect_ratio: meta.aspect_ratio,
      duration: meta.duration,
      resolution: meta.resolution,
      imageCount: meta.imageCount,
      status: initialNorm.state,
      rawStatus: initialNorm.rawStatus,
      progress: initialNorm.progress ?? (initialNorm.state === 'completed' ? 100 : 0),
      videoUrl: initialNorm.videoUrl || '',
      error: initialNorm.error,
      fingerprint,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      item: null,
    };
    tasks.set(localId, task);
    persistTasks();

    // 若接口同步直接返回视频 URL / Base64
    if (isSyncDelivery) {
      const dlTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-video-dl-'));
      try {
        await finalizeCompletedTask({
          task,
          norm: initialNorm,
          baseUrl: profile.baseUrl,
          contentUrlTemplate: built.contentUrlTemplate,
          token,
          proxy,
          meta,
          tempDir: dlTemp,
        });
      } catch (err) {
        task.status = 'failed';
        task.error = err.message;
        task.updatedAt = Date.now();
        persistTasks();
      } finally {
        fs.rmSync(dlTemp, { recursive: true, force: true });
      }
      return publicTask(task);
    }

    if (initialNorm.state === 'failed') {
      return publicTask(task);
    }

    if (!remoteTaskId) {
      task.status = 'failed';
      task.error = '视频任务提交成功但响应中未找到 request_id / task_id / id';
      task.updatedAt = Date.now();
      persistTasks();
      return publicTask(task);
    }

    startBackgroundPoller({
      task,
      baseUrl: profile.baseUrl,
      protocol: built.protocol,
      contentUrlTemplate: built.contentUrlTemplate,
      token,
      proxy,
      meta,
    });

    return publicTask(task);
  }

  async function queryTask({ id, profile, token, proxy, resumePolling = true }) {
    const task = tasks.get(id);
    if (!task) {
      const err = new Error('任务不存在');
      err.statusCode = 404;
      throw err;
    }
    if (!task.remoteTaskId) {
      const err = new Error('该任务尚无上游 request_id，无法直接查询状态');
      err.statusCode = 400;
      throw err;
    }
    const baseUrl = profile?.baseUrl || task.baseUrl;
    const protocol = task.protocol || resolveVideoProtocol(profile, task.model);
    const contentUrlTemplate = protocol === 'openai-videos'
      ? rid => buildOpenAIEndpoint(baseUrl, `/v1/videos/${encodeURIComponent(rid)}/content`)
      : null;
    const meta = {
      profileId: task.profileId,
      profileName: task.profileName,
      providerType: 'openai-video',
      mediaType: 'video',
      protocol,
      prompt: task.prompt,
      model: task.model,
      aspect_ratio: task.aspect_ratio,
      duration: task.duration,
      resolution: task.resolution,
      imageCount: task.imageCount || 0,
      action: (task.imageCount || 0) > 0 ? 'image2video' : 'text2video',
      remoteTaskId: task.remoteTaskId,
    };

    const res = await pollOnce({ task, baseUrl, protocol, contentUrlTemplate, token, proxy, meta });
    if (!res.done && resumePolling) {
      startBackgroundPoller({ task, baseUrl, protocol, contentUrlTemplate, token, proxy, meta });
    }
    return publicTask(task);
  }

  async function attachRemoteTask({ remoteTaskId, localTaskId = '', profile, token, proxy, prompt = '' }) {
    const cleanRid = String(remoteTaskId || '').trim();
    if (!cleanRid) throw validationError('请提供上游任务编号（request_id）');
    if (!token) {
      const err = new Error(`视频配置「${profile.name}」尚未配置 API 密钥`);
      err.statusCode = 401;
      throw err;
    }

    let task = localTaskId ? tasks.get(localTaskId) : findTaskByRemoteId(cleanRid);
    const protocol = resolveVideoProtocol(profile, profile.model);
    if (task) {
      task.remoteTaskId = cleanRid;
      task.baseUrl = profile.baseUrl || task.baseUrl;
      task.protocol = task.protocol || protocol;
      if (task.status === 'timeout_unverified') {
        task.status = 'queued';
        task.error = '';
      }
      task.updatedAt = Date.now();
      persistTasks();
    } else {
      const id = `vid-${randomUUID().slice(0, 10)}`;
      task = {
        id,
        remoteTaskId: cleanRid,
        profileId: profile.id,
        profileName: profile.name,
        baseUrl: profile.baseUrl,
        model: profile.model || 'custom-video',
        protocol,
        taskMode: 'async',
        mediaSource: '',
        prompt: String(prompt || '').trim() || `[接管任务] ${cleanRid}`,
        aspect_ratio: '16:9',
        duration: null,
        resolution: protocol === 'custom-videos' ? '1280x720 (720p)' : '',
        imageCount: 0,
        status: 'queued',
        rawStatus: 'attached',
        progress: 0,
        videoUrl: '',
        error: '',
        fingerprint: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        item: null,
      };
      tasks.set(id, task);
      persistTasks();
    }

    return queryTask({ id: task.id, profile, token, proxy, resumePolling: true });
  }

  return {
    submit,
    queryTask,
    attachRemoteTask,
    dismissUnverifiedTimeout,
    listTasks,
    getTask,
  };
}

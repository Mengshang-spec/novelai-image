import { storeSecret } from './vault.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const PROFILE_TYPES = new Set(['novelai', 'openai-image', 'openai-video']);
export const REQUEST_STYLES = new Set(['openai', 'grok', 'auto']);
export const VIDEO_PROTOCOLS = new Set(['auto', 'custom-videos', 'openai-videos', 'grok-videos', 'unified-video']);

export const DEFAULT_PROFILES_DATA = {
  version: 1,
  activeProfileId: 'novelai-default',
  activeVideoProfileId: 'custom-video',
  profiles: [
    {
      id: 'novelai-default',
      name: 'NovelAI 默认',
      type: 'novelai',
      baseUrl: 'https://image.novelai.net',
      apiKey: '',
      apiKeyEnv: '',
      model: 'nai-diffusion-5-full',
      models: [
        'nai-diffusion-5-full',
        'nai-diffusion-4-5-full',
        'nai-diffusion-4-full',
      ],
      requestStyle: 'auto',
      videoProtocol: 'auto',
      translatePrompt: true,
      notes: '留空 API Key 时自动读取本机 NOVELAI_API_KEY 或 Windows DPAPI 凭据',
    },
    {
      id: 'image-compatible',
      name: '兼容图像 API（中转站）',
      type: 'openai-image',
      baseUrl: '',
      apiKey: '',
      apiKeyEnv: '',
      model: 'gpt-image-example',
      models: [
        'gpt-image-example',
        'gpt-image-example-alt',
      ],
      requestStyle: 'openai',
      videoProtocol: 'auto',
      translatePrompt: false,
      notes: '填写你的中转站 Base URL（通常以 /v1 结尾）与 API Key，即可在 自定义图像模型 等模型间切换',
    },
    {
      id: 'image-alternate',
      name: 'Grok Imagine（中转站）',
      type: 'openai-image',
      baseUrl: '',
      apiKey: '',
      apiKeyEnv: '',
      model: 'grok-imagine-image-2.0',
      models: [
        'grok-imagine-image-2.0',
        'grok-imagine-image',
      ],
      requestStyle: 'grok',
      videoProtocol: 'auto',
      translatePrompt: false,
      notes: '填写你的中转站或 xAI 官方 Base URL 与 API Key',
    },
    {
      id: 'custom-video',
      name: '自定义视频',
      type: 'openai-video',
      baseUrl: '',
      apiKey: '',
      apiKeyEnv: 'VIDEO_API_KEY',
      model: 'custom-video',
      models: [
        'custom-video',
      ],
      requestStyle: 'auto',
      videoProtocol: 'custom-videos',
      translatePrompt: false,
      notes: '通过环境变量 VIDEO_API_KEY 读取密钥，支持 1–60s、16:9 / 9:16、首帧与参考图（合计最多 4 张）',
    },
    {
      id: 'video-compatible',
      name: 'Grok / 通用视频（中转站）',
      type: 'openai-video',
      baseUrl: '',
      apiKey: '',
      apiKeyEnv: '',
      model: 'grok-imagine-video',
      models: [
        'grok-imagine-video',
        'grok-imagine-video-1.5',
        'veo-3.1',
        'kling-v2',
        'seedance-1-pro',
      ],
      requestStyle: 'auto',
      videoProtocol: 'auto',
      translatePrompt: false,
      notes: '填写中转站 Base URL 与 Key；可在密钥库切换视频协议（自动 / 自定义 / Grok / OpenAI Videos / Unified）',
    },
  ],
};

function normalizeModels(models, primaryModel) {
  const list = [];
  const raw = Array.isArray(models)
    ? models
    : typeof models === 'string'
      ? models.split(/[\r\n,]+/)
      : [];
  for (const entry of raw) {
    const m = String(entry || '').trim();
    if (m && !list.includes(m)) list.push(m);
  }
  const primary = String(primaryModel || '').trim();
  if (primary && !list.includes(primary)) {
    list.unshift(primary);
  }
  return list;
}

export function normalizeBaseUrl(url, type) {
  const raw = String(url || '').trim().replace(/\/+$/, '');
  if (!raw) {
    return type === 'novelai' ? 'https://image.novelai.net' : '';
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`接口地址格式无效: ${raw}`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('接口地址仅支持 http:// 或 https://');
  }
  return raw;
}

export function sanitizeProfile(input, existing = null) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('配置格式无效');
  }
  const type = String(input.type ?? existing?.type ?? 'openai-image').trim();
  if (!PROFILE_TYPES.has(type)) {
    throw new Error(`不支持的接口类型: ${type}`);
  }
  const name = String(input.name ?? existing?.name ?? '').trim();
  if (!name) {
    throw new Error('请填写密钥配置名称');
  }
  const id = String(input.id ?? existing?.id ?? '').trim() || `profile-${randomUUID().slice(0, 8)}`;
  const apiKey = String(input.apiKey ?? existing?.apiKey ?? '').trim();
  if (/\s/.test(apiKey)) {
    throw new Error('API 密钥不能包含空格或换行符');
  }
  const apiKeyEnv = String(input.apiKeyEnv ?? existing?.apiKeyEnv ?? '').trim();
  if (apiKeyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) {
    throw new Error('环境变量名格式无效（仅支持字母、数字与下划线，且不能以数字开头）');
  }
  const baseUrl = normalizeBaseUrl(input.baseUrl ?? existing?.baseUrl ?? '', type);
  const rawModel = String(input.model ?? existing?.model ?? '').trim();
  const models = normalizeModels(input.models ?? existing?.models ?? [], rawModel);
  const model = rawModel || models[0] || (type === 'novelai' ? 'nai-diffusion-5-full' : '');
  const requestStyleRaw = String(input.requestStyle ?? existing?.requestStyle ?? 'auto').trim();
  const requestStyle = REQUEST_STYLES.has(requestStyleRaw) ? requestStyleRaw : 'auto';
  const videoProtocolRaw = String(input.videoProtocol ?? existing?.videoProtocol ?? 'auto').trim();
  const videoProtocol = VIDEO_PROTOCOLS.has(videoProtocolRaw) ? videoProtocolRaw : 'auto';
  const translatePrompt = input.translatePrompt !== undefined
    ? Boolean(input.translatePrompt)
    : existing?.translatePrompt !== undefined
      ? Boolean(existing.translatePrompt)
      : type === 'novelai';
  const notes = String(input.notes ?? existing?.notes ?? '').trim();

  return {
    id,
    name,
    type,
    baseUrl,
    apiKey,
    apiKeyEnv,
    model,
    models: models.length ? models : (model ? [model] : []),
    requestStyle,
    videoProtocol,
    translatePrompt,
    notes,
  };
}

function cloneDefaultStore() {
  return JSON.parse(JSON.stringify(DEFAULT_PROFILES_DATA));
}

function pickActiveForKind(profiles, preferredId, kind) {
  const matcher = kind === 'video'
    ? p => p.type === 'openai-video'
    : p => p.type !== 'openai-video';
  const filtered = profiles.filter(matcher);
  if (preferredId && filtered.some(p => p.id === preferredId)) return preferredId;
  if (filtered.length) return filtered[0].id;
  if (preferredId && profiles.some(p => p.id === preferredId)) return preferredId;
  return profiles[0]?.id || '';
}

export function createProfileStore(filePath, protect = storeSecret) {
  const storePath = path.resolve(filePath);

  function ensureStore() {
    if (!fs.existsSync(storePath)) {
      const initial = cloneDefaultStore();
      writeStore(initial);
      return initial;
    }
    let migrating = false;
    try {
      const raw = JSON.parse(fs.readFileSync(storePath, 'utf8').replace(/^\uFEFF/, ''));
      const rawProfiles = Array.isArray(raw?.profiles) ? raw.profiles : [];
      const seen = new Set();
      const profiles = [];
      for (const item of rawProfiles) {
        try {
          const clean = sanitizeProfile(item);
          if (!seen.has(clean.id)) {
            seen.add(clean.id);
            profiles.push(clean);
          }
        } catch {
          // 跳过损坏的单条记录
        }
      }
      if (!profiles.length) {
        const initial = cloneDefaultStore();
        writeStore(initial);
        return initial;
      }
      migrating = profiles.some(profile => profile.apiKey);
      const activeProfileId = pickActiveForKind(profiles, raw?.activeProfileId, 'image');
      const activeVideoProfileId = pickActiveForKind(profiles, raw?.activeVideoProfileId, 'video');
      const data = { version: 1, activeProfileId, activeVideoProfileId, profiles };
      if (migrating) writeStore(data);
      return data;
    } catch (error) {
      if (migrating) throw error;
      const initial = cloneDefaultStore();
      writeStore(initial);
      return initial;
    }
  }

  function writeStore(data) {
    for (const profile of data.profiles) {
      if (!profile.apiKey) continue;
      profile.apiKeyEnv = protect(profile.apiKey);
      profile.apiKey = '';
    }
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    const tmp = `${storePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, storePath);
  }

  function list() {
    const data = ensureStore();
    return {
      ...data,
      storePath,
    };
  }

  function getById(id) {
    const data = ensureStore();
    return data.profiles.find(p => p.id === id) || null;
  }

  function getActive(requestedId = '', mode = 'image') {
    const data = ensureStore();
    if (requestedId) {
      const found = data.profiles.find(p => p.id === requestedId);
      if (found) return found;
    }
    const targetId = mode === 'video' ? data.activeVideoProfileId : data.activeProfileId;
    return data.profiles.find(p => p.id === targetId) || data.profiles[0];
  }

  function saveProfile(input) {
    const data = ensureStore();
    const existingIdx = input?.id ? data.profiles.findIndex(p => p.id === input.id) : -1;
    const existing = existingIdx >= 0 ? data.profiles[existingIdx] : null;
    const normalized = sanitizeProfile(input, existing);
    if (existingIdx >= 0) {
      data.profiles[existingIdx] = normalized;
    } else {
      let id = normalized.id;
      while (data.profiles.some(p => p.id === id)) {
        id = `profile-${randomUUID().slice(0, 8)}`;
      }
      normalized.id = id;
      data.profiles.push(normalized);
    }
    data.activeProfileId = pickActiveForKind(data.profiles, data.activeProfileId, 'image');
    data.activeVideoProfileId = pickActiveForKind(data.profiles, data.activeVideoProfileId, 'video');
    writeStore(data);
    return { profile: normalized, store: { ...data, storePath } };
  }

  function deleteProfile(id) {
    const data = ensureStore();
    if (data.profiles.length <= 1) {
      throw new Error('至少需要保留 1 个密钥配置');
    }
    const idx = data.profiles.findIndex(p => p.id === id);
    if (idx < 0) {
      throw new Error('未找到对应的密钥配置');
    }
    data.profiles.splice(idx, 1);
    data.activeProfileId = pickActiveForKind(data.profiles, data.activeProfileId === id ? '' : data.activeProfileId, 'image');
    data.activeVideoProfileId = pickActiveForKind(data.profiles, data.activeVideoProfileId === id ? '' : data.activeVideoProfileId, 'video');
    writeStore(data);
    return { ...data, storePath };
  }

  function setActive(id, mode = '') {
    const data = ensureStore();
    const target = data.profiles.find(p => p.id === id);
    if (!target) {
      throw new Error('未找到对应的密钥配置');
    }
    const effectiveMode = mode || (target.type === 'openai-video' ? 'video' : 'image');
    if (effectiveMode === 'video') {
      data.activeVideoProfileId = target.id;
    } else {
      data.activeProfileId = target.id;
    }
    writeStore(data);
    return { profile: target, store: { ...data, storePath } };
  }

  function importProfiles(payload, mode = 'merge') {
    const incoming = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.profiles)
        ? payload.profiles
        : null;
    if (!incoming || !incoming.length) {
      throw new Error('导入文件必须包含 profiles 数组');
    }
    const cleaned = incoming.map(item => sanitizeProfile(item));
    const current = ensureStore();
    let profiles;
    if (mode === 'replace') {
      const seen = new Set();
      profiles = [];
      for (const item of cleaned) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          profiles.push(item);
        }
      }
    } else {
      profiles = [...current.profiles];
      for (const item of cleaned) {
        const idx = profiles.findIndex(p => p.id === item.id);
        if (idx >= 0) profiles[idx] = item;
        else profiles.push(item);
      }
    }
    const activeProfileId = pickActiveForKind(profiles, payload?.activeProfileId || current.activeProfileId, 'image');
    const activeVideoProfileId = pickActiveForKind(profiles, payload?.activeVideoProfileId || current.activeVideoProfileId, 'video');
    const next = { version: 1, activeProfileId, activeVideoProfileId, profiles };
    writeStore(next);
    return { ...next, storePath };
  }

  return {
    storePath,
    list,
    getById,
    getActive,
    saveProfile,
    deleteProfile,
    setActive,
    importProfiles,
  };
}

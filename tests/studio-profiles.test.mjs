import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createProfileStore } from '../studio/profiles.mjs';
import {
  buildOpenAIEndpoint,
  buildOpenAIImagePayload,
  extractImagesFromOpenAIResponse,
  generateWithOpenAICompatible,
  probeOpenAIProfile,
  resolveDownloadTarget,
} from '../studio/providers.mjs';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64',
);

test('profile store persists profiles without secrets with CRUD, active switching and import', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-profiles-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'profiles.json');

  const store = createProfileStore(file, () => 'TEST_CREDENTIAL_REFERENCE');
  const initial = store.list();
  assert.equal(fs.existsSync(file), true);
  assert.equal(initial.profiles.length, 5);
  assert.equal(initial.activeProfileId, 'novelai-default');
  assert.equal(initial.activeVideoProfileId, 'custom-video');
  const customProfile = initial.profiles.find(p => p.id === 'custom-video');
  assert.equal(customProfile.baseUrl, '');
  assert.equal(customProfile.apiKey, '');
  assert.equal(customProfile.apiKeyEnv, 'VIDEO_API_KEY');
  assert.equal(customProfile.videoProtocol, 'custom-videos');

  // Create a custom relay profile
  const saved = store.saveProfile({
    name: '中转站 A',
    type: 'openai-image',
    baseUrl: 'https://relay.example.com/v1/',
    apiKey: 'sk-plain-test-key',
    models: ['gpt-image-example', 'grok-imagine-image-2.0'],
    requestStyle: 'auto',
    translatePrompt: false,
  });
  assert.equal(saved.profile.baseUrl, 'https://relay.example.com/v1');
  assert.equal(saved.profile.model, 'gpt-image-example');

  // Verify that saved profiles contain only credential references
  const rawDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  const diskItem = rawDisk.profiles.find(p => p.id === saved.profile.id);
  assert.equal(diskItem.apiKey, '');
  assert.equal(diskItem.apiKeyEnv, 'TEST_CREDENTIAL_REFERENCE');
  assert.ok(!JSON.stringify(saved).includes('sk-plain-test-key'));
  assert.ok(!JSON.stringify(rawDisk).includes('sk-plain-test-key'));

  // Switch active profile
  store.setActive(saved.profile.id);
  assert.equal(store.getActive().id, saved.profile.id);

  // Import merge
  const merged = store.importProfiles({
    profiles: [
      {
        id: 'imported-grok',
        name: '导入 Grok',
        type: 'openai-image',
        baseUrl: 'https://api.x.ai/v1',
        apiKey: 'xai-test-123',
        models: ['grok-imagine-image-2.0'],
        requestStyle: 'grok',
      },
    ],
  }, 'merge');
  assert.equal(merged.profiles.some(p => p.id === 'imported-grok'), true);

  // Delete profile and verify fallback
  store.deleteProfile(saved.profile.id);
  assert.equal(store.getById(saved.profile.id), null);
  assert.notEqual(store.getActive().id, saved.profile.id);
});

test('buildOpenAIEndpoint handles base URLs with or without /v1 or /v1beta', () => {
  assert.equal(buildOpenAIEndpoint('https://relay.example.com', '/v1/images/generations'), 'https://relay.example.com/v1/images/generations');
  assert.equal(buildOpenAIEndpoint('https://relay.example.com/v1', '/v1/images/generations'), 'https://relay.example.com/v1/images/generations');
  assert.equal(buildOpenAIEndpoint('https://relay.example.com/v1/', '/v1/models'), 'https://relay.example.com/v1/models');
  assert.equal(buildOpenAIEndpoint('https://relay.example.com/v1beta', '/v1/models'), 'https://relay.example.com/v1beta/models');
  assert.equal(buildOpenAIEndpoint('https://relay.example.com/v1beta', '/v1beta/models'), 'https://relay.example.com/v1beta/models');
  assert.equal(buildOpenAIEndpoint('https://relay.example.com/v1/images/generations', '/v1/images/generations'), 'https://relay.example.com/v1/images/generations');
});

test('resolveDownloadTarget sends auth only to same-site origins and never to third-party hosts', () => {
  const rel = resolveDownloadTarget('/v1/videos/task_123/content', 'https://video.example.invalid');
  assert.equal(rel.url, 'https://video.example.invalid/v1/videos/task_123/content');
  assert.equal(rel.sendAuth, true);
  assert.equal(rel.isRelative, true);

  const sameSite = resolveDownloadTarget('https://video.example.invalid/v1/videos/task_123/content', 'https://video.example.invalid/v1');
  assert.equal(sameSite.sendAuth, true);
  assert.equal(sameSite.isRelative, false);

  const thirdParty = resolveDownloadTarget('https://cdn.example.invalid/custom/video/example/clip.mp4', 'https://video.example.invalid');
  assert.equal(thirdParty.url, 'https://cdn.example.invalid/custom/video/example/clip.mp4');
  assert.equal(thirdParty.sendAuth, false);
  assert.equal(thirdParty.isRelative, false);

  const protocolRelative = resolveDownloadTarget('//cdn.example.invalid/image.png', 'https://video.example.invalid');
  assert.equal(protocolRelative.url, 'https://cdn.example.invalid/image.png');
  assert.equal(protocolRelative.sendAuth, false);
});

test('buildOpenAIImagePayload builds 兼容图像 API and Grok payloads accurately', () => {
  const gptProfile = {
    type: 'openai-image',
    baseUrl: 'https://relay.example.com/v1',
    model: 'gpt-image-example',
    requestStyle: 'auto',
  };

  // 兼容图像 API text-to-image
  const t2i = buildOpenAIImagePayload({
    prompt: 'a cat in neon city',
    model: 'gpt-image-example',
    size: '1024x1536',
    quality: 'high',
    complexity: 'high',
    background: 'transparent',
    count: 2,
  }, gptProfile);
  assert.equal(t2i.style, 'openai');
  assert.equal(t2i.transport, 'json');
  assert.equal(t2i.endpoint, 'https://relay.example.com/v1/images/generations');
  assert.deepEqual(t2i.payload, {
    model: 'gpt-image-example',
    prompt: 'a cat in neon city',
    n: 2,
    size: '1024x1536',
    quality: 'high',
    complexity: 'high',
    background: 'transparent',
  });

  // 兼容图像 API image edit (multipart)
  const edit = buildOpenAIImagePayload({
    prompt: 'change background to snow',
    model: 'gpt-image-example-alt',
    image_base64: `data:image/png;base64,${TINY_PNG.toString('base64')}`,
    size: '1024x1024',
    quality: 'medium',
  }, gptProfile);
  assert.equal(edit.transport, 'multipart');
  assert.equal(edit.endpoint, 'https://relay.example.com/v1/images/edits');

  // Grok text-to-image & image edit (JSON)
  const grokProfile = {
    type: 'openai-image',
    baseUrl: 'https://relay.example.com/v1',
    model: 'grok-imagine-image-2.0',
    requestStyle: 'auto',
  };
  const grokT2i = buildOpenAIImagePayload({
    prompt: 'cyberpunk street',
    model: 'grok-imagine-image-2.0',
    aspect_ratio: '16:9',
    resolution: '2k',
    quality: 'medium',
    count: 1,
  }, grokProfile);
  assert.equal(grokT2i.style, 'grok');
  assert.equal(grokT2i.transport, 'json');
  assert.equal(grokT2i.endpoint, 'https://relay.example.com/v1/images/generations');
  assert.equal(grokT2i.payload.aspect_ratio, '16:9');
  assert.equal(grokT2i.payload.resolution, '2k');
  assert.equal(grokT2i.payload.response_format, 'b64_json');

  const grokEdit = buildOpenAIImagePayload({
    prompt: 'make it sunset',
    model: 'grok-imagine-image-2.0',
    image_base64: `data:image/png;base64,${TINY_PNG.toString('base64')}`,
    aspect_ratio: '3:2',
  }, grokProfile);
  assert.equal(grokEdit.transport, 'json');
  assert.equal(grokEdit.endpoint, 'https://relay.example.com/v1/images/edits');
  assert.equal(grokEdit.payload.image.type, 'image_url');
  assert.ok(grokEdit.payload.image.url.startsWith('data:image/png;base64,'));
});

test('negative prompts reach generation and edit requests with positive instructions taking precedence', () => {
  for (const style of ['openai', 'grok']) {
    const profile = { baseUrl: 'https://relay.example.com/v1', model: 'image-model', requestStyle: style };
    for (const image_base64 of ['', TINY_PNG.toString('base64')]) {
      const built = buildOpenAIImagePayload({ prompt: 'a cat', negative_prompt: 'blurry, text', image_base64 }, profile);
      const prompt = built.transport === 'multipart' ? new Map(built.fields).get('prompt') : built.payload.prompt;
      assert.ok(prompt.startsWith('a cat\n\n'));
      assert.ok(prompt.endsWith('blurry, text'));
      assert.match(prompt, /以前文要求为准/);
    }
    const empty = buildOpenAIImagePayload({ prompt: 'a cat', negative_prompt: '' }, profile);
    assert.equal(empty.payload.prompt, 'a cat');
  }
});

test('extractImagesFromOpenAIResponse supports b64_json and url responses', () => {
  const fromB64 = extractImagesFromOpenAIResponse({
    data: [{ b64_json: TINY_PNG.toString('base64'), revised_prompt: 'refined' }],
  });
  assert.equal(fromB64.length, 1);
  assert.equal(fromB64[0].revisedPrompt, 'refined');

  const fromUrl = extractImagesFromOpenAIResponse({
    data: [{ url: 'https://cdn.example.com/1.png' }],
  });
  assert.equal(fromUrl.length, 1);
  assert.equal(fromUrl[0].url, 'https://cdn.example.com/1.png');
});

test('OpenAI-compatible probe and generation work end-to-end against local mock relay', async t => {
  const received = [];
  const mockServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      received.push({ method: req.method, url: req.url, auth: req.headers.authorization, bodyStr });
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'gpt-image-example' }, { id: 'grok-imagine-image-2.0' }] }));
        return;
      }
      if (req.url === '/v1/images/generations') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ b64_json: TINY_PNG.toString('base64') }] }));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
  });

  await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve));
  t.after(() => mockServer.close());
  const { port } = mockServer.address();
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-prov-e2e-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const profile = {
    id: 'mock-relay',
    name: '本地模拟中转站',
    type: 'openai-image',
    baseUrl,
    apiKey: 'sk-mock-secret',
    model: 'gpt-image-example',
    requestStyle: 'auto',
  };

  const probe = await probeOpenAIProfile({ profile, token: profile.apiKey, proxy: '', tempDir });
  assert.equal(probe.ok, true);
  assert.equal(probe.modelCount, 2);
  assert.deepEqual(probe.availableModels, ['gpt-image-example', 'grok-imagine-image-2.0']);

  const gen = await generateWithOpenAICompatible({
    body: { prompt: 'hello world', model: 'grok-imagine-image-2.0', aspect_ratio: '16:9', resolution: '2k', count: 1 },
    profile,
    token: profile.apiKey,
    proxy: '',
    tempDir,
  });
  assert.equal(gen.images.length, 1);
  assert.equal(gen.images[0].extension, '.png');
  assert.equal(gen.images[0].data.equals(TINY_PNG), true);

  const genReq = received.find(r => r.url === '/v1/images/generations');
  assert.equal(genReq.auth, 'Bearer sk-mock-secret');
  const parsedBody = JSON.parse(genReq.bodyStr);
  assert.equal(parsedBody.model, 'grok-imagine-image-2.0');
  assert.equal(parsedBody.aspect_ratio, '16:9');
  assert.equal(parsedBody.resolution, '2k');
});

test('image model refresh reads every page, filters IDs, replaces removed models and preserves empty results', async t => {
  const requests = [];
  let pages = [
    {
      data: [
        { id: 'gpt-image-current' },
        { id: 'retired-image-model' },
        { id: 'gpt-image-current' },
        { id: 'bad model image' },
        { id: '__custom__' },
        { id: 'gpt-video-model', output_modalities: ['video'] },
      ],
      has_more: true,
      last_id: 'retired-image-model',
    },
    {
      data: [
        { id: 'gpt-image-added', supported_endpoint_types: ['image-generation'] },
        { id: 'chat-image-preview', supported_endpoint_types: ['openai', 'gemini'] },
        { id: 'gpt-image-current' },
      ],
      has_more: false,
    },
  ];
  const mockServer = http.createServer((req, res) => {
    requests.push(req.url);
    const page = new URL(req.url, 'http://localhost').searchParams.get('after') ? pages[1] : pages[0];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(page));
  });
  await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve));
  t.after(() => mockServer.close());
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-model-refresh-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const { port } = mockServer.address();
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const profile = {
    id: 'mock-image-relay',
    name: '本地模型刷新中转站',
    type: 'openai-image',
    baseUrl,
    model: 'gpt-image-current',
  };

  const probe = await probeOpenAIProfile({ profile, token: 'sk-mock', proxy: '', tempDir });
  assert.equal(probe.ok, true);
  assert.deepEqual(requests, ['/v1/models', '/v1/models?after=retired-image-model']);
  assert.deepEqual(probe.availableImageModels, ['gpt-image-current', 'retired-image-model', 'gpt-image-added']);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-model-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createProfileStore(path.join(dir, 'profiles.json'));
  const saved = store.saveProfile({
    ...profile,
    model: 'gpt-image-current',
    models: probe.availableImageModels.includes('gpt-image-current')
      ? ['gpt-image-current', ...probe.availableImageModels.filter(model => model !== 'gpt-image-current')]
      : probe.availableImageModels,
  });
  assert.equal(saved.profile.model, 'gpt-image-current');
  assert.deepEqual(saved.profile.models, ['gpt-image-current', 'retired-image-model', 'gpt-image-added']);

  pages = [{ data: [], has_more: false }];
  const emptyProbe = await probeOpenAIProfile({ profile: { ...profile, model: saved.profile.model }, token: 'sk-mock', proxy: '', tempDir });
  assert.equal(emptyProbe.ok, true);
  assert.deepEqual(emptyProbe.availableImageModels, []);
  assert.deepEqual(store.getById(saved.profile.id).models, ['gpt-image-current', 'retired-image-model', 'gpt-image-added']);

  pages = [{
    data: [{ id: 'gpt-image-added', output_modalities: ['image'] }],
    has_more: false,
  }];
  const switchedProbe = await probeOpenAIProfile({ profile: { ...profile, model: saved.profile.model }, token: 'sk-mock', proxy: '', tempDir });
  const switched = store.saveProfile({
    ...saved.profile,
    model: switchedProbe.availableImageModels.includes(saved.profile.model)
      ? saved.profile.model
      : switchedProbe.availableImageModels[0],
    models: switchedProbe.availableImageModels,
  });
  assert.equal(switched.profile.model, 'gpt-image-added');
  assert.deepEqual(switched.profile.models, ['gpt-image-added']);
});

test('Studio sends custom image text-to-image requests and image downloads directly', async t => {
  const received = [];
  const relayHost = '127.0.0.2';
  const relay = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push([req.method, req.url]);
    if (req.url === '/v1/images/generations') {
      received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')).model);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [{ url: '/image.png' }] }));
    } else if (req.url === '/image.png') {
      res.end(TINY_PNG);
    } else {
      res.writeHead(502).end();
    }
  });
  await new Promise((resolve, reject) => relay.once('error', reject).listen(0, relayHost, resolve));
  t.after(() => relay.close());
  const relayOrigin = `http://${relayHost}:${relay.address().port}`;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-direct-test-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const profilesPath = path.join(tempDir, 'profiles.json');
  const store = createProfileStore(profilesPath, () => 'TEST_CREDENTIAL_REFERENCE');
  const { profile } = store.saveProfile({
    name: '本地模拟中转站',
    type: 'openai-image',
    baseUrl: `${relayOrigin}/v1`,
    apiKeyEnv: 'STUDIO_TEST_DIRECT_KEY',
    models: ['gpt-image-example-direct'],
    translatePrompt: false,
  });

  const env = {
    STUDIO_TEST_DIRECT_KEY: 'sk-test-direct',
    STUDIO_PROFILES_PATH: profilesPath,
    STUDIO_VIDEO_TASKS_PATH: path.join(tempDir, 'video-tasks.json'),
    NOVELAI_PROXY: relayOrigin,
    STUDIO_IMAGE_DIRECT: '1',
    http_proxy: relayOrigin,
    NO_PROXY: '127.0.0.1',
    no_proxy: '127.0.0.1',
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, env);

  const { createStudioServer } = await import('../studio/server.mjs');
  const studio = createStudioServer();
  await new Promise((resolve, reject) => studio.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => studio.close());
  const studioOrigin = `http://127.0.0.1:${studio.address().port}`;
  const response = await fetch(`${studioOrigin}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ profileId: profile.id, prompt: 'A lighthouse', count: 1 }),
  });
  const result = await response.json();
  assert.equal(response.status, 200, result.error);
  assert.equal(result.images.length, 1);
  const image = result.images[0];
  const match = /^studio\/([\w-]+)\/image-01\.png$/.exec(image.id);
  assert.ok(match);
  t.after(() => fs.rmSync(new URL(`../outputs/studio/${match[1]}/`, import.meta.url), { recursive: true, force: true }));
  const served = await fetch(`${studioOrigin}${image.url}`);
  assert.equal(served.status, 200);
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), TINY_PNG);
  assert.deepEqual(received, [
    ['POST', '/v1/images/generations'],
    'gpt-image-example-direct',
    ['GET', '/image.png'],
  ]);
});

test('imported image and mask arrive byte-for-byte from a non-ASCII temp directory', async t => {
  const received = [];
  const relay = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const form = await new Response(Buffer.concat(chunks), { headers: req.headers }).formData();
    const file = async key => {
      const part = form.get(key);
      return [part.type, Buffer.from(await part.arrayBuffer())];
    };
    received.push([req.url, form.get('prompt'), await file('image'), await file('mask')]);
    res.end(JSON.stringify({ data: [{ b64_json: TINY_PNG.toString('base64') }] }));
  });
  await new Promise(resolve => relay.listen(0, '127.0.0.1', resolve));
  t.after(() => relay.close());
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), '工作台 test,临时;'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const profile = { type: 'openai-image', model: 'gpt-image-example-edit', baseUrl: `http://127.0.0.1:${relay.address().port}/v1` };
  const src = Buffer.from([0xff,0xd8,0xff,0xe0,0x00,0x10]);
  const body = { prompt: '@画一片蓝天', image_base64: `data:image/jpeg;base64,${src.toString('base64')}`, mask_base64: `data:image/png;base64,${TINY_PNG.toString('base64')}` };
  for (const direct of [false, true]) {
    const out = await generateWithOpenAICompatible({ body, profile, direct, tempDir, token: 'test', proxy: '' });
    assert.deepEqual(out.images[0].data, TINY_PNG);
    assert.deepEqual(received.shift(), ['/v1/images/edits', body.prompt, ['image/jpeg', src], ['image/png', TINY_PNG]]);
  }
});

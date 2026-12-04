import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { deleteHistoryImages } from '../studio/history.mjs';
import {
  buildVideoCreateRequest,
  createVideoTaskManager,
  normalizeVideoStatus,
  resolveVideoProtocol,
} from '../studio/video.mjs';

const FAKE_MP4 = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
  0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00,
]);

test('video protocol resolution and request builders cover grok, openai-videos and unified-video', () => {
  const grokProfile = {
    baseUrl: 'https://relay.example.com/v1',
    model: 'grok-imagine-video',
    videoProtocol: 'auto',
  };
  assert.equal(resolveVideoProtocol(grokProfile, 'grok-imagine-video'), 'grok-videos');
  const grokReq = buildVideoCreateRequest({
    prompt: 'ocean waves at sunset',
    model: 'grok-imagine-video',
    aspect_ratio: '16:9',
    duration: 8,
    resolution: '720p',
    image_base64: 'data:image/png;base64,AAAA',
  }, grokProfile);
  assert.equal(grokReq.endpoint, 'https://relay.example.com/v1/videos/generations');
  assert.equal(grokReq.pollUrlTemplate('req-1'), 'https://relay.example.com/v1/videos/req-1');
  assert.equal(grokReq.payload.image.url, 'data:image/png;base64,AAAA');

  const openaiProfile = {
    baseUrl: 'https://relay.example.com/v1',
    model: 'veo-3.1',
    videoProtocol: 'openai-videos',
  };
  const openaiReq = buildVideoCreateRequest({
    prompt: 'a rocket launch',
    model: 'veo-3.1',
    aspect_ratio: '9:16',
    duration: 5,
    resolution: '1080p',
  }, openaiProfile);
  assert.equal(openaiReq.endpoint, 'https://relay.example.com/v1/videos');
  assert.equal(openaiReq.contentUrlTemplate('vid-9'), 'https://relay.example.com/v1/videos/vid-9/content');
  assert.equal(openaiReq.payload.size, '1080x1920');

  const unifiedProfile = {
    baseUrl: 'https://relay.example.com',
    model: 'kling-v2',
    videoProtocol: 'unified-video',
  };
  const unifiedReq = buildVideoCreateRequest({
    prompt: 'cat dancing',
    model: 'kling-v2',
    aspect_ratio: '1:1',
    duration: 5,
    image_base64: 'data:image/png;base64,BBBB',
  }, unifiedProfile);
  assert.equal(unifiedReq.endpoint, 'https://relay.example.com/v1/video/generations');
  assert.deepEqual(unifiedReq.payload.images, ['data:image/png;base64,BBBB']);
});

test('normalizeVideoStatus handles queued, running, done/completed and failed payloads', () => {
  assert.equal(normalizeVideoStatus({ status: 'queued', progress: 0 }).state, 'queued');
  const prog = normalizeVideoStatus({ status: 'in_progress', progress: 0.45 });
  assert.equal(prog.state, 'running');
  assert.equal(prog.progress, 45);

  const done = normalizeVideoStatus({ status: 'done', video: { url: 'https://cdn.example.com/a.mp4' } });
  assert.equal(done.state, 'completed');
  assert.equal(done.videoUrl, 'https://cdn.example.com/a.mp4');

  const failed = normalizeVideoStatus({ status: 'failed', error: { message: 'quota exceeded' } });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.error, 'quota exceeded');
});

test('video task manager submits, polls, downloads mp4 and allows gallery deletion', async t => {
  let pollCalls = 0;
  let baseUrl = '';
  const mockServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/v1/videos/generations') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ request_id: 'grok-req-42', status: 'queued' }));
        return;
      }
      if (req.method === 'GET' && req.url === '/v1/videos/grok-req-42') {
        pollCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (pollCalls === 1) {
          res.end(JSON.stringify({ status: 'in_progress', progress: 50 }));
        } else {
          res.end(JSON.stringify({
            status: 'done',
            video: { url: `${baseUrl}/files/output.mp4`, duration: 5 },
          }));
        }
        return;
      }
      if (req.method === 'GET' && req.url === '/files/output.mp4') {
        res.writeHead(200, { 'Content-Type': 'video/mp4' });
        res.end(FAKE_MP4);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
  });

  await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve));
  t.after(() => mockServer.close());
  const { port } = mockServer.address();
  baseUrl = `http://127.0.0.1:${port}`;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-video-e2e-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const outputsRoot = path.join(root, 'outputs');
  const studioOutput = path.join(outputsRoot, 'studio');

  const prevPollMs = process.env.STUDIO_VIDEO_POLL_MS;
  process.env.STUDIO_VIDEO_POLL_MS = '80';
  t.after(() => {
    if (prevPollMs === undefined) delete process.env.STUDIO_VIDEO_POLL_MS;
    else process.env.STUDIO_VIDEO_POLL_MS = prevPollMs;
  });

  const manager = createVideoTaskManager({ outputsRoot, studioOutput });
  const profile = {
    id: 'mock-grok-video',
    name: 'Mock Grok Video',
    type: 'openai-video',
    baseUrl: `${baseUrl}/v1`,
    apiKey: 'xai-test-key',
    model: 'grok-imagine-video',
    videoProtocol: 'grok-videos',
  };

  const submitted = await manager.submit({
    body: { prompt: 'blooming flower', model: 'grok-imagine-video', aspect_ratio: '16:9', duration: 5, resolution: '720p' },
    profile,
    token: profile.apiKey,
    proxy: '',
  });
  assert.equal(submitted.remoteTaskId, 'grok-req-42');

  let finalTask = submitted;
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 80));
    finalTask = manager.getTask(submitted.id);
    if (finalTask.status === 'completed' || finalTask.status === 'failed') break;
  }

  assert.equal(finalTask.status, 'completed', `Unexpected error: ${finalTask.error}`);
  assert.equal(finalTask.item.mediaType, 'video');
  assert.equal(finalTask.item.filename, 'video-01.mp4');
  const savedFile = path.join(outputsRoot, finalTask.item.id);
  assert.equal(fs.readFileSync(savedFile).equals(FAKE_MP4), true);

  // Verify gallery deletion supports video-01.mp4
  const del = deleteHistoryImages(outputsRoot, [finalTask.item.id]);
  assert.deepEqual(del, { deleted: [finalTask.item.id], failed: [] });
  assert.equal(fs.existsSync(savedFile), false);
});

test('custom-videos protocol validates duration, aspect_ratio, reference_images and omits resolution', () => {
  const customProfile = {
    baseUrl: 'https://video.example.invalid',
    model: 'custom-video',
    videoProtocol: 'auto',
  };
  assert.equal(resolveVideoProtocol(customProfile, 'custom-video'), 'custom-videos');

  // Text-to-video default duration=6, aspect_ratio=16:9, no resolution field
  const t2v = buildVideoCreateRequest({
    prompt: '镜头缓缓推进，海面泛起金色波光',
    model: 'custom-video',
    resolution: '1080p',
  }, customProfile);
  assert.equal(t2v.protocol, 'custom-videos');
  assert.equal(t2v.endpoint, 'https://video.example.invalid/v1/videos/generations');
  assert.equal(t2v.pollUrlTemplate('task_123'), 'https://video.example.invalid/v1/videos/task_123');
  assert.equal(t2v.contentUrlTemplate, null);
  assert.deepEqual(t2v.payload, {
    model: 'custom-video',
    prompt: '镜头缓缓推进，海面泛起金色波光',
    duration: 6,
    aspect_ratio: '16:9',
  });
  assert.equal('resolution' in t2v.payload, false);

  // Image-to-video with 1 first frame + 3 reference images (total 4, valid)
  const i2v = buildVideoCreateRequest({
    prompt: '人物转身走向远处',
    model: 'custom-video',
    duration: 10,
    aspect_ratio: '9:16',
    image: { url: 'https://example.com/first.png' },
    reference_images: [
      { url: 'https://example.com/ref1.png' },
      { url: 'data:image/png;base64,AAAA' },
      'https://example.com/ref3.png',
    ],
  }, customProfile);
  assert.equal(i2v.payload.duration, 10);
  assert.equal(i2v.payload.aspect_ratio, '9:16');
  assert.equal(i2v.payload.image.url, 'https://example.com/first.png');
  assert.equal(i2v.payload.reference_images.length, 3);

  // Invalid duration (0, 61, non-integer)
  assert.throws(() => buildVideoCreateRequest({ prompt: 'a', duration: 0 }, customProfile), /1 and 60/);
  assert.throws(() => buildVideoCreateRequest({ prompt: 'a', duration: 61 }, customProfile), /1 and 60/);
  assert.throws(() => buildVideoCreateRequest({ prompt: 'a', duration: 5.5 }, customProfile), /1 and 60/);

  // Invalid aspect_ratio
  assert.throws(() => buildVideoCreateRequest({ prompt: 'a', aspect_ratio: '1:1' }, customProfile), /16:9, 9:16/);

  // Too many images (> 4 total)
  assert.throws(() => buildVideoCreateRequest({
    prompt: 'a',
    image: { url: 'https://example.com/0.png' },
    reference_images: [
      { url: 'https://example.com/1.png' },
      { url: 'https://example.com/2.png' },
      { url: 'https://example.com/3.png' },
      { url: 'https://example.com/4.png' },
    ],
  }, customProfile), /最多 4 张/);

  // Oversized data URL (> 10 MiB)
  const oversized = `data:image/png;base64,${'A'.repeat(14 * 1024 * 1024)}`;
  assert.throws(() => buildVideoCreateRequest({
    prompt: 'a',
    image_base64: oversized,
  }, customProfile), /10 MiB/);
});

test('custom task handles direct third-party URL without sending key, 429/503 backoff, relative site URL with key, sync base64, and persistence', async t => {
  let thirdPartyAuthHeader = 'UNSET';
  let relativeAuthHeader = 'UNSET';
  let sitePollCalls = 0;

  // Separate third-party CDN mock server (different origin/port) to verify API Key is NEVER sent to 3rd party
  const cdnServer = http.createServer((req, res) => {
    thirdPartyAuthHeader = req.headers.authorization || '';
    if (req.url === '/custom/video/direct.mp4') {
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      res.end(FAKE_MP4);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise(resolve => cdnServer.listen(0, '127.0.0.1', resolve));
  t.after(() => cdnServer.close());
  const cdnBase = `http://127.0.0.1:${cdnServer.address().port}`;

  // Main Custom API mock server
  const apiServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'POST' && req.url === '/v1/videos/generations') {
        const parsed = JSON.parse(bodyStr);
        if (parsed.prompt === 'case-direct') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ request_id: 'task_direct_1' }));
          return;
        }
        if (parsed.prompt === 'case-relative') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ request_id: 'task_rel_2' }));
          return;
        }
        if (parsed.prompt === 'case-sync-b64') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            status: 'done',
            video: { b64_json: FAKE_MP4.toString('base64') },
          }));
          return;
        }
      }

      if (req.method === 'GET' && req.url === '/v1/videos/task_direct_1') {
        sitePollCalls += 1;
        if (sitePollCalls === 1) {
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'rate limited' } }));
          return;
        }
        if (sitePollCalls === 2) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'busy' } }));
          return;
        }
        if (sitePollCalls === 3) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'pending', progress: 40 }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: 'done',
          progress: 100,
          video: { url: `${cdnBase}/custom/video/direct.mp4` },
        }));
        return;
      }

      if (req.method === 'GET' && req.url === '/v1/videos/task_rel_2') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: 'done',
          progress: 100,
          video: { url: '/v1/videos/task_rel_2/content' },
        }));
        return;
      }

      if (req.method === 'GET' && req.url === '/v1/videos/task_rel_2/content') {
        relativeAuthHeader = req.headers.authorization || '';
        if (relativeAuthHeader !== 'Bearer sk-custom-mock-secret') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'video/mp4' });
        res.end(FAKE_MP4);
        return;
      }

      res.writeHead(404);
      res.end('not found');
    });
  });
  await new Promise(resolve => apiServer.listen(0, '127.0.0.1', resolve));
  t.after(() => apiServer.close());
  const apiBase = `http://127.0.0.1:${apiServer.address().port}`;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-custom-e2e-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const outputsRoot = path.join(root, 'outputs');
  const studioOutput = path.join(outputsRoot, 'studio');
  const tasksStorePath = path.join(root, 'video-tasks.json');

  const prevPollMs = process.env.STUDIO_VIDEO_POLL_MS;
  process.env.STUDIO_VIDEO_POLL_MS = '60';
  t.after(() => {
    if (prevPollMs === undefined) delete process.env.STUDIO_VIDEO_POLL_MS;
    else process.env.STUDIO_VIDEO_POLL_MS = prevPollMs;
  });

  const manager = createVideoTaskManager({ outputsRoot, studioOutput, tasksStorePath });
  const profile = {
    id: 'custom-mock',
    name: 'Mock Custom',
    type: 'openai-video',
    baseUrl: apiBase,
    apiKey: '',
    model: 'custom-video',
    videoProtocol: 'custom-videos',
  };

  // 1) Direct third-party URL with 429 & 503 backoff
  const t1 = await manager.submit({
    body: { prompt: 'case-direct', model: 'custom-video', duration: 6, aspect_ratio: '16:9' },
    profile,
    token: 'sk-custom-mock-secret',
    proxy: '',
  });
  assert.equal(t1.taskMode, 'async');
  let done1 = t1;
  for (let i = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 60));
    done1 = manager.getTask(t1.id);
    if (done1.status === 'completed' || done1.status === 'failed') break;
  }
  assert.equal(done1.status, 'completed', `Unexpected error: ${done1.error}`);
  assert.equal(done1.mediaSource, 'direct-url');
  assert.equal(thirdPartyAuthHeader, '', 'API key must NEVER be sent to third-party download host');
  assert.equal(sitePollCalls, 4);

  // 2) Relative same-site URL must include Authorization header
  const t2 = await manager.submit({
    body: { prompt: 'case-relative', model: 'custom-video', duration: 5, aspect_ratio: '9:16' },
    profile,
    token: 'sk-custom-mock-secret',
    proxy: '',
  });
  let done2 = t2;
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 60));
    done2 = manager.getTask(t2.id);
    if (done2.status === 'completed' || done2.status === 'failed') break;
  }
  assert.equal(done2.status, 'completed', `Unexpected error: ${done2.error}`);
  assert.equal(done2.mediaSource, 'site-relative-url');
  assert.equal(relativeAuthHeader, 'Bearer sk-custom-mock-secret');

  // 3) Sync base64 delivery distinguished from async
  const t3 = await manager.submit({
    body: { prompt: 'case-sync-b64', model: 'custom-video', duration: 5, aspect_ratio: '16:9' },
    profile,
    token: 'sk-custom-mock-secret',
    proxy: '',
  });
  assert.equal(t3.status, 'completed');
  assert.equal(t3.taskMode, 'native-sync');
  assert.equal(t3.mediaSource, 'base64');

  // 4) Persistence reload across restarts
  assert.equal(fs.existsSync(tasksStorePath), true);
  const reloaded = createVideoTaskManager({ outputsRoot, studioOutput, tasksStorePath });
  const persisted = reloaded.listTasks();
  assert.equal(persisted.length, 3);
  assert.ok(persisted.some(t => t.remoteTaskId === 'task_direct_1'));
});

test('create timeout saves unverified record, blocks duplicate submit, and allows attachRemoteTask reconciliation', async t => {
  let postCount = 0;
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/videos/generations') {
      postCount += 1;
      // Intentionally delay longer than create timeout
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ request_id: 'task_delayed_99' }));
        }
      }, 2500);
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/videos/task_delayed_99') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'done',
        progress: 100,
        video_url: '/v1/videos/task_delayed_99/content',
      }));
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/videos/task_delayed_99/content') {
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      res.end(FAKE_MP4);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-custom-timeout-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const outputsRoot = path.join(root, 'outputs');
  const studioOutput = path.join(outputsRoot, 'studio');
  const tasksStorePath = path.join(root, 'video-tasks.json');

  const prevCreateTimeout = process.env.STUDIO_VIDEO_CREATE_TIMEOUT_SEC;
  process.env.STUDIO_VIDEO_CREATE_TIMEOUT_SEC = '1';
  t.after(() => {
    if (prevCreateTimeout === undefined) delete process.env.STUDIO_VIDEO_CREATE_TIMEOUT_SEC;
    else process.env.STUDIO_VIDEO_CREATE_TIMEOUT_SEC = prevCreateTimeout;
  });

  const manager = createVideoTaskManager({ outputsRoot, studioOutput, tasksStorePath });
  const profile = {
    id: 'custom-timeout',
    name: 'Mock Custom Timeout',
    type: 'openai-video',
    baseUrl,
    apiKey: '',
    model: 'custom-video',
    videoProtocol: 'custom-videos',
  };

  // First submission times out and records timeout_unverified
  let timedOutErr = null;
  try {
    await manager.submit({
      body: { prompt: 'slow create', model: 'custom-video', duration: 6, aspect_ratio: '16:9' },
      profile,
      token: 'sk-test-timeout',
      proxy: '',
    });
  } catch (err) {
    timedOutErr = err;
  }
  assert.ok(timedOutErr);
  assert.equal(timedOutErr.statusCode, 504);
  assert.equal(timedOutErr.task.status, 'timeout_unverified');
  assert.equal(postCount, 1);

  // Duplicate submission with identical params is blocked before hitting upstream
  let dupErr = null;
  try {
    await manager.submit({
      body: { prompt: 'slow create', model: 'custom-video', duration: 6, aspect_ratio: '16:9' },
      profile,
      token: 'sk-test-timeout',
      proxy: '',
    });
  } catch (err) {
    dupErr = err;
  }
  assert.ok(dupErr);
  assert.equal(dupErr.statusCode, 409);
  assert.equal(postCount, 1, 'Duplicate submission must be blocked without sending another POST');

  // Reconcile original task by attaching request_id (also verifies video_url fallback field)
  const reconciled = await manager.attachRemoteTask({
    remoteTaskId: 'task_delayed_99',
    localTaskId: timedOutErr.task.id,
    profile,
    token: 'sk-test-timeout',
    proxy: '',
  });
  assert.equal(reconciled.status, 'completed');
  assert.equal(reconciled.remoteTaskId, 'task_delayed_99');
  assert.equal(reconciled.mediaSource, 'site-relative-url');
});

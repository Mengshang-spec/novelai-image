import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const runtime = process.env.DSH_RUNTIME_ROOT;

test('installed DSH runtime loads, executes, persists attachments and unloads the plugin', { skip: !runtime }, async t => {
  const { registerHooks } = await import('node:module');
  const anchor = pathToFileURL(path.join(runtime, 'package.json')).href;
  const hooks = registerHooks({ resolve(specifier, context, next) {
    return next(specifier, specifier.startsWith('@deepseek-ai/') ? { ...context, parentURL: anchor } : context);
  } });
  t.after(() => hooks.deregister());
  const { Context } = await import('@deepseek-ai/cordis');
  const { ToolsService } = await import('@deepseek-ai/dsh-tools');
  const native = await import('@deepseek-ai/dsh-tool-executor-native');
  const { default: LocalAttachmentStore } = await import('@deepseek-ai/dsh-attachment-local');
  const plugin = await import(process.env.DSH_PLUGIN_ROOT
    ? pathToFileURL(path.join(process.env.DSH_PLUGIN_ROOT, 'index.mjs')).href
    : new URL('../index.mjs', import.meta.url).href);
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'NovelAI DSH 实测 '));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const ctx = new Context();
  t.after(async () => { await ctx.fiber.dispose(); });
  ctx.provide('systemPrompt', { tools: () => () => {} });
  ctx.provide('workingDirectory', { ensure: async () => cwd });
  ctx.provide('llm', { resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }) });
  ctx.provide('agents', { turnBoundaryOf: () => ({ openTurnStartSeq: 1, lastTurn: 1 }) });
  const toolsFiber = ctx.plugin(ToolsService);
  await toolsFiber.inertia;
  const nativeFiber = ctx.plugin(native);
  await nativeFiber.inertia;
  const attachmentFiber = ctx.plugin(LocalAttachmentStore, { dshHome: cwd });
  await attachmentFiber.inertia;
  const mounted = ctx.plugin(plugin, { generatorPath: fileURLToPath(new URL('./fixtures/generator.mjs', import.meta.url)) });
  await mounted.inertia;
  assert.equal(ctx.tools.schemas().length, 4);
  const events = [];
  const agent = { options: { provider: 'test', model: 'test' }, session: {
    requestHeader: () => ({}),
    append: (type, value) => { events.push({ type, value }); return { seq: events.length }; },
  } };
  let callIndex = 0;
  const call = async (name, args) => {
    const batch = await ctx.tools.execute({ agent, signal: new AbortController().signal, calls: [
      { id: `test-${++callIndex}`, name, arguments: JSON.stringify(args) },
    ] });
    const result = batch.results[0].result;
    assert.equal(result.isError, false, JSON.stringify(result));
    return { result, value: JSON.parse(result.content.find(b => b.type === 'text').text) };
  };
  const listed = await call('novelai_list_configs', {});
  assert.equal(Object.keys(listed.value.artists).length, 15);
  const preview = await call('novelai_preview', { mode: 'raw', prompt: 'cat', seed: 246810 });
  assert.equal(preview.value.config.seed, 246810);
  const generated = await call('novelai_generate', { preview_id: preview.value.preview_id });
  assert.equal(generated.value.status, 'completed');
  const image = generated.result.content.find(b => b.type === 'image');
  assert.ok(image?.attachment?.attachmentId, JSON.stringify(generated));
  const stored = await ctx.attachments.readImage(image.attachment);
  assert.ok(stored.data.byteLength > 0);
  assert.equal(events.filter(e => e.type === 'deliverables/presented').length, 1);
  const recovered = await call('novelai_get_result', { run_dir: generated.value.run_dir });
  assert.equal(recovered.value.completed, 1);
  // A text-only model keeps file deliverables without receiving unsupported image blocks.
  ctx.llm.resolveModelInfo = async () => ({ inputModalities: ['text'] });
  const textOnly = await call('novelai_get_result', { run_dir: generated.value.run_dir });
  assert.equal(textOnly.result.content.some(b => b.type === 'image'), false);
  await mounted.dispose();
  while (mounted.inertia) await mounted.inertia;
  assert.equal(ctx.tools.schemas().length, 0);
});

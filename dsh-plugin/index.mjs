import { defineTool } from '@deepseek-ai/dsh-tools';
import { createTools } from './lib/tools.mjs';

export const name = 'local-novelai-image';
export const inject = ['tools', 'workingDirectory'];

export function apply(ctx, config = {}) {
  const lifetime = new AbortController();
  ctx.effect(() => () => lifetime.abort(new Error('NovelAI plugin unloaded; check the saved run before retrying.')));
  const pending = new WeakMap();
  const tools = createTools({
    config,
    signal: lifetime.signal,
    cwd: async exec => {
      if (!exec.agent) throw new Error('NovelAI requires an agent session.');
      return ctx.workingDirectory.ensure(exec.agent, exec.signal);
    },
    deliver: async (value, exec) => {
      if (!value.images?.length) return value;
      const attachments = ctx.get('attachments');
      const llm = ctx.get('llm');
      const routed = exec.agent?.session.requestHeader()?.config;
      const provider = routed?.provider ?? exec.agent?.options.provider;
      const model = routed?.model ?? exec.agent?.options.model;
      let canInspect = false;
      try {
        if (attachments && llm && provider && model) {
          canInspect = (await llm.resolveModelInfo(provider, model, exec.signal)).inputModalities?.includes('image') === true;
        }
      } catch { /* A saved image remains deliverable when model routing fails. */ }
      const output = { ...value, images: value.images.map(i => ({ ...i })) };
      if (canInspect) {
        const { readFile } = await import('node:fs/promises');
        const { basename, extname } = await import('node:path');
        for (const image of output.images) {
          try {
            exec.signal.throwIfAborted();
            const mediaType = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }[extname(image.file).toLowerCase()];
            image.attachment = await attachments.saveImage({ data: await readFile(image.file), mediaType, name: basename(image.file) });
          } catch (error) {
            output.warnings = [...(output.warnings ?? []), `Image saved; attachment unavailable: ${error.message}`];
          }
        }
      }
      if (exec.agent) pending.set(exec, output.images.map(i => ({ path: i.file, description: `NovelAI · seed ${i.seed}` })));
      return output;
    },
  });
  for (const tool of tools) ctx.tools.register(defineTool(tool));
  // Publish deliverables only after the normal tool-result policies accepted the result.
  ctx.on('tools/result', (exec, result) => {
    const files = pending.get(exec);
    pending.delete(exec);
    if (!files || result.isError || !exec.agent) return;
    const boundary = ctx.get('agents')?.turnBoundaryOf(exec.agent.session);
    if (boundary?.openTurnStartSeq == null) return;
    exec.agent.session.append('deliverables/presented', { turn: boundary.lastTurn, callId: exec.callId, files });
  });
}

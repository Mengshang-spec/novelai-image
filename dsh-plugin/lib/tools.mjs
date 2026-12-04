import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { libraries, resolveRequest } from './config.mjs';
import { defaultGenerator, loadGenerator, generate, getResult } from './engine.mjs';

const S = description => ({ type: 'string', description });
const N = description => ({ type: 'number', description });
export const requestParameters = {
  prompt: S('English tags or natural-language image prompt. Existing fictional characters use their normal tags; @name refers to the local character library.'),
  negative_prompt: S('Undesired content. An explicit empty string disables negative prompting.'),
  mode: { type: 'string', enum: ['compose', 'raw'], description: 'compose (default) expands @characters and selected artist. raw preserves both prompt strings and excludes preset/artist/config_dir.' },
  artist: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Name from the local artist library. Omit to inherit the preset; null cancels even a preset artist.' },
  preset: S('Optional name from the local preset library.'),
  config_dir: S('Optional project configuration directory; explicit project entries replace same-name built-ins.'),
  orientation: { type: 'string', enum: ['portrait', 'landscape', 'square'] },
  width: N('64–2048, multiple of 64. Overrides the preset width.'),
  height: N('64–2048, multiple of 64. Overrides the preset height.'),
  scale: N('Prompt guidance, 0–10; default 7.'),
  cfg_rescale: N('0–1; default 0.'),
  sampler: S('Default k_euler_ancestral.'),
  seed: N('Unsigned 32-bit seed; omitted values are randomly selected and returned.'),
  count: N('1–8, default 1. Each image increments the seed. Use separate count=1 calls with the same seed for artist comparisons.'),
  output_dir: S('Output root, relative to the session working directory; default outputs/novelai.'),
  image_path: S('Optional local reference image for img2img. PNG/JPEG/WebP; requires Python + Pillow.'),
  strength: N('img2img only: 0–1, default 0.7.'),
  noise: N('img2img only: 0–1, default 0.'),
  extra_noise_seed: N('img2img only: optional unsigned 32-bit noise seed.'),
};

export function renderResult(_args, value) {
  const safe = { ...value, images: value.images?.map(({ attachment, ...i }) => i) };
  return [{ type: 'text', text: JSON.stringify(safe, null, 2) }, ...(value.images ?? []).filter(i => i.attachment).map(i => ({ type: 'image', attachment: i.attachment }))];
}

export function createTools({ config = {}, cwd, signal, deliver = async v => v, engine = generate, generatorLoader = loadGenerator } = {}) {
  const previews = new Map();
  const generator = path.resolve(config.generatorPath ?? defaultGenerator);
  const output = { schema: { type: 'json' }, render: renderResult };
  const scope = exec => exec.agent?.session;
  async function prepare(input, exec) {
    const workingDir = await cwd(exec);
    const { normalize } = await generatorLoader(generator);
    return { cwd: workingDir, resolved: await resolveRequest(input, { cwd: workingDir, normalize, builtinDir: config.configDir }) };
  }
  const definition = (name, description, parameters, execute, extra = {}) => ({ name, description, parameters, output, execute, ...extra });
  return [
    definition('novelai_list_configs', 'List NovelAI artists, presets and local character profiles. These are plugin settings, not a catalog of all fictional characters known by the model.', { config_dir: requestParameters.config_dir }, async (args, exec) => libraries(await cwd(exec), args.config_dir, config.configDir), { isConcurrencySafe: () => true }),
    definition('novelai_preview', 'Preview the exact NovelAI prompt and generation parameters without credentials or network access. Reuse preview_id to generate the same resolved settings.', requestParameters, async (args, exec) => {
      const prepared = await prepare(args, exec);
      const id = randomUUID();
      previews.set(id, { ...prepared, owner: scope(exec) });
      if (previews.size > 64) previews.delete(previews.keys().next().value);
      return { preview_id: id, ...prepared.resolved };
    }, { isConcurrencySafe: () => true }),
    definition('novelai_generate', 'Generate NovelAI images and return saved images and seeds. Use when the user requests image generation. Prompt drafting alone uses preview. On uncertain results, inspect run_dir with novelai_get_result before deciding to submit again. Generation uses V5 Full and 28 steps.', { ...requestParameters, preview_id: S('Generate a previous preview unchanged; supply no other request fields. Valid in this session while the plugin remains loaded.') }, async (args, exec) => {
      let prepared;
      if (args.preview_id !== undefined) {
        if (Object.keys(args).some(k => k !== 'preview_id')) throw new Error('preview_id cannot be mixed with request overrides; create a new preview instead.');
        prepared = previews.get(args.preview_id);
        if (!prepared || prepared.owner !== scope(exec)) throw new Error('Preview not found in this session. Preview the request again.');
        if (prepared.cwd !== await cwd(exec)) throw new Error('Session working directory changed; preview the request again.');
      } else prepared = await prepare(args, exec);
      const combined = signal ? AbortSignal.any([exec.signal, signal]) : exec.signal;
      const result = await engine(prepared.resolved, { cwd: prepared.cwd, generator, nodePath: config.nodePath ?? (process.versions.electron ? 'node' : process.execPath), signal: combined });
      return deliver(result, exec);
    }, { timeoutMs: 32 * 60 * 1000, isConcurrencySafe: () => false }),
    definition('novelai_get_result', 'Read an existing NovelAI plugin run after interruption or to retrieve saved images. Never submits a generation request.', { run_dir: { ...S('Absolute run_dir returned by novelai_generate.'), required: true } }, async (args, exec) => deliver(await getResult(args.run_dir), exec), { isConcurrencySafe: () => true }),
  ];
}

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomInt } from 'node:crypto';

export const root = fileURLToPath(new URL('../', import.meta.url));
const libraryNames = ['characters', 'artists', 'presets'];
const defaults = { portrait: [832, 1216], landscape: [1216, 832], square: [1024, 1024] };
export const DEFAULT_NEGATIVE_PROMPT = '';
const baseKeys = new Set(['prompt', 'negative_prompt', 'model', 'width', 'height', 'steps', 'scale', 'seed', 'count', 'output_dir', 'sampler', 'cfg_rescale', 'action', 'image_path', 'strength', 'noise', 'extra_noise_seed']);
export const requestKeys = [...baseKeys, 'preset', 'artist', 'orientation', 'config_dir', 'mode'];
const presetKeys = new Set(['artist', 'orientation', 'width', 'height', 'scale', 'cfg_rescale', 'sampler']);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => Object.hasOwn(value, key);
const join = (...parts) => parts.filter(s => s?.trim()).map(s => s.trim().replace(/^[,\s]+|[,\s]+$/g, '')).filter(Boolean).join(', ');

export function libraries(cwd, configDir, builtinDir = path.join(root, 'config')) {
  const sources = [builtinDir];
  if (configDir !== undefined) {
    if (typeof configDir !== 'string' || !configDir.trim()) throw new Error('config_dir must be a non-empty path.');
    const dir = path.resolve(cwd, configDir);
    if (!fs.statSync(dir).isDirectory()) throw new Error(`Not a configuration directory: ${dir}`);
    sources.push(dir);
  }
  const output = Object.fromEntries(libraryNames.map(n => [n, Object.create(null)]));
  for (const dir of sources) for (const name of libraryNames) {
    const file = path.join(dir, `${name}.json`);
    if (!fs.existsSync(file)) continue;
    const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!record(data)) throw new Error(`${file} must contain an object.`);
    for (const [key, value] of Object.entries(data)) {
      if (!record(value)) throw new Error(`${name}.${key} must be an object.`);
      output[name][key] = value;
    }
  }
  return output;
}

function entry(lib, name, kind) {
  if (typeof name !== 'string' || !own(lib, name)) throw new Error(`Unknown ${kind}: ${name}. Available: ${Object.keys(lib).join(', ') || '(none)'}`);
  return lib[name];
}

export function expand(prompt, characters) {
  const names = new Map(Object.keys(characters).map(n => [n, n]));
  for (const [name, c] of Object.entries(characters)) {
    if (c.aliases !== undefined && (!Array.isArray(c.aliases) || c.aliases.some(a => typeof a !== 'string' || !a))) throw new Error(`Invalid aliases: ${name}`);
    for (const alias of c.aliases ?? []) {
      if (names.has(alias) && names.get(alias) !== name) throw new Error(`Ambiguous character alias: ${alias}`);
      names.set(alias, name);
    }
  }
  const resolved = [];
  const text = prompt.replace(/(?<![\p{L}\p{N}_.@-])@([\p{L}\p{N}_-]+)(\+常服)?/gu, (_, alias, outfit) => {
    const name = names.get(alias);
    if (!name) throw new Error(`Unknown character: ${alias}. Add it to characters.json; put whitespace or punctuation after the name.`);
    const c = characters[name];
    if (typeof c.appearance !== 'string' || !c.appearance.trim()) throw new Error(`Missing appearance: ${name}`);
    if (c.outfit_default !== undefined && typeof c.outfit_default !== 'string') throw new Error(`Invalid outfit_default: ${name}`);
    const tags = join(c.appearance, outfit ? c.outfit_default : '');
    resolved.push({ name, tags, default_outfit: Boolean(outfit) });
    return tags;
  });
  return { text, resolved };
}

export async function resolveRequest(input, { cwd, normalize, builtinDir } = {}) {
  if (!record(input)) throw new Error('Request must be an object.');
  for (const key of Object.keys(input)) if (!requestKeys.includes(key)) throw new Error(`Unknown request field: ${key}`);
  if (typeof input.prompt !== 'string' || !input.prompt.trim()) throw new Error('prompt is required.');
  const mode = input.mode ?? 'compose';
  if (!['compose', 'raw'].includes(mode)) throw new Error('mode must be compose or raw.');
  if (mode === 'raw' && [input.preset, input.artist, input.config_dir].some(v => v != null)) throw new Error('Raw mode cannot combine preset, artist or config_dir; remove them or use compose mode.');
  const lib = mode === 'raw' ? { presets: {}, artists: {}, characters: {} } : libraries(cwd, input.config_dir, builtinDir);
  const preset = input.preset == null ? {} : entry(lib.presets, input.preset, 'preset');
  for (const key of Object.keys(preset)) if (!presetKeys.has(key)) throw new Error(`Unsupported preset field: ${key}. Model and steps cannot be set by a preset.`);
  const artistName = own(input, 'artist') ? input.artist : preset.artist ?? null;
  const artist = artistName === null ? {} : entry(lib.artists, artistName, 'artist');
  for (const key of ['artist_tags', 'quality_tags', 'negative_tags']) if (artist[key] !== undefined && typeof artist[key] !== 'string') throw new Error(`Invalid ${key}: ${artistName}`);
  const expanded = mode === 'raw' ? { text: input.prompt, resolved: [] } : expand(input.prompt, lib.characters);
  const finalPrompt = mode === 'raw' || (!artistName && !expanded.resolved.length) ? input.prompt : join(artist.artist_tags, artist.quality_tags, expanded.text);
  const config = Object.fromEntries(Object.entries({ ...preset, ...input }).filter(([k]) => baseKeys.has(k)));
  const orientation = input.orientation ?? preset.orientation;
  if (orientation !== undefined) {
    if (!own(defaults, orientation)) throw new Error('orientation must be portrait, landscape or square.');
    [config.width, config.height] = [input.width ?? preset.width ?? defaults[orientation][0], input.height ?? preset.height ?? defaults[orientation][1]];
  }
  if (input.steps !== undefined && input.steps !== 28) throw new Error('This plugin uses 28 steps. Presets and tool calls cannot override the step lock.');
  const normalized = normalize({ ...config, prompt: finalPrompt, negative_prompt: input.negative_prompt ?? (artist.negative_tags?.trim() || DEFAULT_NEGATIVE_PROMPT), steps: 28, seed: input.seed ?? randomInt(0, 0x100000000), output_dir: path.resolve(cwd, input.output_dir ?? 'outputs/novelai'), ...(input.image_path !== undefined ? { image_path: path.resolve(cwd, input.image_path) } : {}) });
  return { config: normalized, mode, preset: input.preset ?? null, artist: artistName, resolved_characters: expanded.resolved, final_prompt: normalized.prompt, final_negative_prompt: normalized.negative_prompt, warnings: [] };
}

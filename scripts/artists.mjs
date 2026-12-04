import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

const workspaceLibrary = fileURLToPath(new URL('../dsh-plugin/config/artists.json', import.meta.url));
export const ARTISTS_PATH = fs.existsSync(path.dirname(workspaceLibrary))
  ? workspaceLibrary
  : fileURLToPath(new URL('../config/artists.json', import.meta.url));

export function readArtists(file = ARTISTS_PATH) {
  if (!fs.existsSync(file)) return {};
  const artists = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (!artists || typeof artists !== 'object' || Array.isArray(artists)) {
    throw new Error('画师库必须是 JSON 对象。');
  }
  return artists;
}

export function addArtist(input, file = ARTISTS_PATH) {
  if (typeof input?.name !== 'string' || !input.name.trim()) throw new Error('请填写画师串名称。');
  if (typeof input.artist_tags !== 'string' || !input.artist_tags.trim()) throw new Error('请填写画师串内容。');
  const name = input.name.trim();
  const artists = readArtists(file);
  if (Object.hasOwn(artists, name)) throw new Error(`画师串「${name}」已存在，请使用其他名称。`);
  if (input.negative_tags !== undefined && typeof input.negative_tags !== 'string') throw new Error('负面提示词必须是字符串。');
  const artist = { artist_tags: input.artist_tags, quality_tags: '', negative_tags: input.negative_tags ?? '' };
  Object.defineProperty(artists, name, { value: artist, enumerable: true });
  writeArtists(artists, file);
  return { name, artist, artists };
}

function writeArtists(artists, file) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(artists, null, 2)}\n`, 'utf8');
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function updateArtistNegative(name, input, file = ARTISTS_PATH) {
  const artists = readArtists(file);
  if (!Object.hasOwn(artists, name)) throw new Error(`未知画师串：${name}`);
  if (typeof input?.negative_tags !== 'string') throw new Error('负面提示词必须是字符串。');
  const artist = { ...artists[name], negative_tags: input.negative_tags };
  artists[name] = artist;
  writeArtists(artists, file);
  return { name, artist, artists };
}

export function resolveArtistPrompt(input, file = ARTISTS_PATH) {
  if (input.artist != null && input.artist_tags !== undefined) {
    throw new Error('artist 和 artist_tags 不能同时使用。');
  }
  let tags = input.artist_tags;
  if (input.artist != null) {
    const artists = readArtists(file);
    if (typeof input.artist !== 'string' || !Object.hasOwn(artists, input.artist)) {
      throw new Error(`未知画师串：${input.artist}。可用名称：${Object.keys(artists).join(', ')}`);
    }
    tags = artists[input.artist].artist_tags;
  }
  if (tags === undefined) return input.prompt;
  if (typeof tags !== 'string') throw new Error('artist_tags 必须是字符串。');
  return tags.trim() ? `${tags.trim()}, ${input.prompt}` : input.prompt;
}

export function main(args = process.argv.slice(2)) {
  if (args.length === 1 && args[0] === '--list') {
    console.log(JSON.stringify(readArtists(), null, 2));
    return;
  }
  if (args.length === 4 && args[0] === '--add' && args[2] === '--tags-file') {
    const tags = fs.readFileSync(path.resolve(args[3]), 'utf8').replace(/^\uFEFF/, '');
    const { name } = addArtist({ name: args[1], artist_tags: tags });
    console.log(JSON.stringify({ name, storePath: ARTISTS_PATH }));
    return;
  }
  throw new Error('Usage: node artists.mjs --list | --add 名称 --tags-file 画师串.txt');
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try { main(); } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

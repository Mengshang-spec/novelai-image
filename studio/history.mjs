import fs from 'node:fs';
import path from 'node:path';

// Validate every target before deleting anything. Only gallery image files are eligible.
export function deleteHistoryImages(root, ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 10000 || ids.some(id => typeof id !== 'string' || !id)) {
    throw new Error('请选择 1 至 10000 张图片');
  }
  const base = fs.realpathSync(root);
  const targets = [...new Set(ids)].map(id => {
    const target = path.resolve(base, id);
    const relative = path.relative(base, target);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
      || !/^(?:image-\d+.*\.(png|jpe?g|webp|gif)|video-\d+.*\.(mp4|webm|mov))$/i.test(path.basename(target))) {
      throw new Error('只能删除历史列表中的图片或视频');
    }
    // Reject symlinks and directory junctions at every level.
    let current = base;
    for (const part of relative.split(path.sep)) {
      current = path.join(current, part);
      try {
        if (fs.lstatSync(current).isSymbolicLink()) throw new Error('不允许删除链接路径中的图片');
      } catch (err) {
        if (err.code === 'ENOENT') break;
        throw err;
      }
    }
    return { id, target };
  });
  const deleted = [];
  const failed = [];
  for (const { id, target } of targets) {
    try {
      fs.unlinkSync(target);
      deleted.push(id);
    } catch (err) {
      // Already removed images need no further action in the gallery.
      if (err.code === 'ENOENT') deleted.push(id);
      else failed.push({ id, error: err.code === 'EACCES' || err.code === 'EPERM' ? '文件被占用或无权限删除' : '图片删除失败' });
    }
  }
  return { deleted, failed };
}

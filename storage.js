'use strict';
function cachePath(name) {
  if (typeof name !== 'string' || !name || new TextEncoder().encode(name).length > 512 ||
      name.includes('\\') || /[\u0000-\u001f\u007f]/.test(name) ||
      name.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('文件路径无效。');
  return name;
}
class DirectoryCache {
  constructor(handle, label, privateStorage = false) {
    this.handle = handle; this.label = label; this.privateStorage = privateStorage; this.queue = Promise.resolve();
  }
  async parent(path, create = false) {
    const parts = cachePath(path).split('/'); const name = parts.pop(); let dir = this.handle;
    for (const part of parts) dir = await dir.getDirectoryHandle(part, {create});
    return {dir, name};
  }
  async read(path) {
    await this.queue;
    const {dir, name} = await this.parent(path);
    return (await dir.getFileHandle(name)).getFile();
  }
  async list() {
    await this.queue;
    const files = [];
    const walk = async (dir, prefix = '', depth = 0) => {
      if (depth > 20) throw new Error('缓存目录层级超过 20 层。');
      for await (const [name, handle] of dir.entries()) {
        const path = cachePath(prefix + name);
        if (handle.kind === 'directory') await walk(handle, path + '/', depth + 1);
        else {
          const file = await handle.getFile();
          files.push({path, size: file.size, modified: file.lastModified, available: file.size <= MAX_FILE});
          if (files.length > 10000) throw new Error('缓存目录超过 10000 个文件，请选择较小的缓存目录。');
        }
      }
    };
    await walk(this.handle);
    return files.sort((a,b) => a.path.localeCompare(b.path));
  }
  write(path, content) {
    const job = this.queue.catch(() => {}).then(() => this.writeFile(path, content));
    this.queue = job.catch(() => {});
    return job;
  }
  async writeFile(path, content) {
    cachePath(path);
    if (content.byteLength > MAX_FILE) throw new Error('单个文件不能超过 8 MiB。');
    const {dir, name} = await this.parent(path, true);
    // Never replace an existing cache file. Imports and uploads share this policy.
    const dot = name.lastIndexOf('.'), stem = dot > 0 ? name.slice(0,dot) : name, ext = dot > 0 ? name.slice(dot) : '';
    let chosen = name;
    for (let i=0; ; i++) {
      if (i > 10000) throw new Error('同名文件过多。');
      chosen = i ? `${stem} (${i})${ext}` : name;
      try { await dir.getFileHandle(chosen); }
      catch (error) { if (error.name === 'NotFoundError') break; throw error; }
    }
    const handle = await dir.getFileHandle(chosen, {create:true});
    let writer;
    try {
      writer = await handle.createWritable();
      await writer.write(content); await writer.close();
    } catch (error) {
      if (writer) await writer.abort().catch(() => {});
      await dir.removeEntry(chosen).catch(() => {});
      throw new Error('写入缓存失败：' + error.message);
    }
    const parts = path.split('/'); parts[parts.length-1] = chosen;
    return parts.join('/');
  }
}
async function openBrowserCache(name) {
  cachePath(name);
  if (name.includes('/') || name.length > 80) throw new Error('缓存区名称不能含斜线，长度不能超过 80 字。');
  if (!navigator.storage?.getDirectory) throw new Error('此浏览器不能创建持久缓存目录，请更新浏览器，或使用支持目录授权的浏览器。');
  const root = await navigator.storage.getDirectory();
  const app = await root.getDirectoryHandle('soundcat-cache', {create:true});
  const directory = await app.getDirectoryHandle(name, {create:true});
  const cache = new DirectoryCache(directory, name, true);
  cache.persistent = await navigator.storage.persisted?.().catch(() => false) || false;
  return cache;
}

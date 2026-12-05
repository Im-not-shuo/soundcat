'use strict';
function fileReference(value) {
  if (typeof value !== 'string' || !value || new TextEncoder().encode(value).length > 512 ||
      value.includes('\\') || /[\u0000-\u001f\u007f]/.test(value) ||
      value.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('文件路径或标识无效。');
  return value;
}
function selectedFileName(name) {
  fileReference(name);
  if (name.includes('/')) throw new Error('文件名不能包含目录。');
  return name;
}
// Holds File references from the file picker only. No persistent browser storage,
// directory handles, filesystem API or file contents are read when adding files.
class FileSelection {
  constructor() {
    this.selected = new Map(); this.received = new Map(); this.counter = 0;
    this.prefix = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  }
  add(files) {
    const batch = Array.from(files);
    if (this.selected.size + batch.length > 10000) throw new Error('最多共享 10000 个文件。');
    for (const file of batch) {
      selectedFileName(file.name);
      if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_FILE || typeof file.arrayBuffer !== 'function') {
        throw new Error(file.name + ' 不是有效文件或超过 8 MiB。');
      }
    }
    const added = [];
    for (const file of batch) {
      const id = this.prefix + '-' + ++this.counter;
      this.selected.set(id, file); added.push(id);
    }
    return added;
  }
  remove(id) { this.selected.delete(id); }
  clear() { this.selected.clear(); }
  async list() {
    return Array.from(this.selected, ([path,file]) => ({path,name:file.name,size:file.size,
      modified:file.lastModified || 0,available:true}));
  }
  async read(id) {
    fileReference(id);
    const file = this.selected.get(id);
    if (!file) throw new Error('该文件未被共享或已移除，请重新获取文件列表。');
    return file;
  }
  async receive(name, content) {
    selectedFileName(name);
    if (content.byteLength > MAX_FILE) throw new Error('单个文件不能超过 8 MiB。');
    const held = Array.from(this.received.values()).reduce((sum,item) => sum + item.blob.size, 0);
    if (held + content.byteLength > 64 * 1024 * 1024) throw new Error('待保存文件超过 64 MiB，请先保存并移除已接收文件后重试。');
    const id = this.prefix + '-received-' + ++this.counter;
    this.received.set(id, {name,blob:new Blob([content]),at:Date.now()});
    return {received:name,id,size:content.byteLength};
  }
  removeReceived(id) { this.received.delete(id); }
}

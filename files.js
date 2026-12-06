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
        throw new Error(file.name + ' 不是有效文件或超出协议范围（需小于 4 GiB）。');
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
    const size=content.size??content.byteLength;
    if (!Number.isSafeInteger(size)||size<0||size>MAX_FILE) throw new Error('文件长度超出协议范围（需小于 4 GiB）。');
    const id = this.prefix + '-received-' + ++this.counter;
    this.received.set(id, {name,blob:content instanceof Blob?content:new Blob([content]),at:Date.now()});
    return {received:name,id,size};
  }
  removeReceived(id) { this.received.delete(id); }
}

// File picker blobs are checksummed a piece at a time; playback reads one window
// at a time. This avoids loading and duplicating the entire source in JS memory.
async function prepareFile(file,name=file?.name,signal,onProgress=()=>{}) {
  if(!file||!Number.isSafeInteger(file.size)||file.size<0||file.size>MAX_FILE)throw new Error('请选择小于 4 GiB 的有效文件。');
  selectedFileName(name);aborted(signal);
  if(typeof file.slice!=='function') {
    const record=makeFileRecord(name,new Uint8Array(await file.arrayBuffer()));aborted(signal);
    if(record.length!==FILE_HEADER+new TextEncoder().encode(name).length+file.size)throw new Error('文件读取长度发生变化。');
    return record;
  }
  let checksum=0;
  for(let at=0;at<file.size;at+=1024*1024) {
    aborted(signal);const bytes=new Uint8Array(await file.slice(at,Math.min(file.size,at+1024*1024)).arrayBuffer());aborted(signal);
    if(bytes.length!==Math.min(1024*1024,file.size-at))throw new Error('文件读取长度发生变化。');
    checksum=crc32(bytes,checksum);
    onProgress(Math.min(file.size,at+bytes.length),file.size);
  }
  const encoded=new TextEncoder().encode(name),header=new Uint8Array(FILE_HEADER+encoded.length),fields=view(header);
  fields.setUint16(0,encoded.length,true);fields.setUint32(2,file.size,true);fields.setUint32(6,checksum,true);header.set(encoded,FILE_HEADER);
  const blob=new Blob([header,file]);let cache=null,cacheStart=-1;
  return {length:blob.size,id:transferId(header),checksum,async readBlock(index){
    aborted(signal);const start=index*PAYLOAD,windowStart=Math.floor(start/(256*PAYLOAD))*256*PAYLOAD;
    if(cacheStart!==windowStart){cache=new Uint8Array(await blob.slice(windowStart,windowStart+256*PAYLOAD).arrayBuffer());cacheStart=windowStart;}
    aborted(signal);return cache.subarray(start-cacheStart,start-cacheStart+PAYLOAD);
  }};
}
async function readRecordBlock(record,index) {
  return record.readBlock?record.readBlock(index):record.subarray(index*PAYLOAD,(index+1)*PAYLOAD);
}

function recordChecksum(record) { return record.checksum ?? view(record).getUint32(6,true); }
function resumeKey(info) {
  if(!Number.isInteger(info.checksum)||info.checksum<0||info.checksum>0xffffffff)
    throw new Error('断点续传需要文件校验值。请更新对端程序后从第 1 块重新传输。');
  return JSON.stringify([info.name,info.size,info.count,info.checksum]);
}
// Retain incomplete half-duplex receipts across node replacement on this page.
// A page reload clears these bounded, in-memory checkpoints.
class ResumeStore {
  constructor(){this.entries=new Map();}
  open(info,startBlock=1) {
    const offset=resumeOffset(startBlock,info.count),assembler=new FileAssembler();
    if(info.checksum===undefined&&offset===0)return assembler;
    const key=resumeKey(info),previous=this.entries.get(key);
    if(offset) {
      if(!previous)throw new Error('未找到匹配的未完成文件。请保持接收页面打开，或从第 1 块重新传输。');
      for(let i=0;i<offset;i++)if(previous.transfer.blocks.get(i)?.length!==PAYLOAD)
        throw new Error('起始块之前的数据缺失或不完整，请按提示选择更早的续传块。');
      const header=previous.transfer.blocks.get(0),fields=view(header),nameLength=fields.getUint16(0,true);
      if(fields.getUint32(2,true)!==info.size||fields.getUint32(6,true)!==info.checksum||
        new TextDecoder('utf-8',{fatal:true}).decode(header.subarray(FILE_HEADER,FILE_HEADER+nameLength))!==info.name)
        throw new Error('已保留的数据与当前文件不匹配，请从第 1 块重新传输。');
    }
    const transfer={blocks:new Map(),count:info.count,payload:PAYLOAD,
      chunkPackets:new Uint8Array(Math.ceil(info.count/PACKETS_PER_CHUNK)),completeChunks:offset/PACKETS_PER_CHUNK,prefixPackets:offset};
    for(let i=0;i<offset;i++)transfer.blocks.set(i,previous.transfer.blocks.get(i));
    transfer.chunkPackets.fill(PACKETS_PER_CHUNK,0,offset/PACKETS_PER_CHUNK);
    assembler.transfers.set(info.id,transfer);
    this.entries.delete(key);
    while(this.entries.size>=4)this.entries.delete(this.entries.keys().next().value);
    this.entries.set(key,{info:{...info},transfer});
    return assembler;
  }
  forget(info){if(info?.checksum!==undefined)this.entries.delete(resumeKey(info));}
  list() {
    return Array.from(this.entries.values(),({info,transfer})=>{
      const prefix=transfer.prefixPackets??0;
      return {name:info.name,received:transfer.blocks.size,total:info.count,completeChunks:transfer.completeChunks,
        nextBlock:Math.min(Math.ceil(info.count/PACKETS_PER_CHUNK),Math.floor(prefix/PACKETS_PER_CHUNK)+1)};
    });
  }
}

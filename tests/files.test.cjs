'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
function selection(){const context=vm.createContext({TextEncoder,Blob,MAX_FILE:0xffffffff});
 vm.runInContext(fs.readFileSync(path.join(__dirname,'..','files.js'),'utf8'),context);
 return vm.runInContext('new FileSelection()',context);}
function file(name,bytes){return {name,size:bytes.length,lastModified:1,arrayBuffer:async()=>Uint8Array.from(bytes).buffer};}
test('selected files are referenced without reading their contents or using browser storage',async()=>{
 const files=selection(),chosen=file('one.txt',[1,2]);chosen.arrayBuffer=()=>{throw new Error('must not read yet');};
 const [id]=files.add([chosen]);const list=await files.list();assert.equal(list.length,1);assert.equal(list[0].name,'one.txt');
 assert.equal(await files.read(id),chosen);await assert.rejects(files.read('one.txt'),/未被共享/);
});
test('same-name files get independent identifiers and stale selections cannot reach replacement files',async()=>{
 const files=selection(),a=file('same.txt',[1]),b=file('same.txt',[2]);const [first,second]=files.add([a,b]);
 assert.notEqual(first,second);assert.equal(await files.read(first),a);assert.equal(await files.read(second),b);
 files.remove(first);const [replacement]=files.add([a]);assert.notEqual(replacement,first);
 await assert.rejects(files.read(first),/已移除/);files.clear();assert.equal((await files.list()).length,0);
});
test('invalid selection batches do not partially change the shared list',()=>{
 const files=selection();assert.throws(()=>files.add([file('good.txt',[1]),{...file('large.bin',[1]),size:2**32}]));
 assert.equal(files.selected.size,0);assert.throws(()=>files.add([file('../secret',[1])]));
});
test('received uploads remain separate, can be saved, and never alter shared originals',async()=>{
 const files=selection(),original=file('same.txt',[9]);const [id]=files.add([original]);
 const result=await files.receive('same.txt',Uint8Array.of(1,2,3));
 assert.equal(result.received,'same.txt');assert.equal((await files.list()).length,1);assert.equal(await files.read(id),original);
 assert.deepEqual([...new Uint8Array(await files.received.get(result.id).blob.arrayBuffer())],[1,2,3]);
 await assert.rejects(files.read(result.id),/未被共享/);files.removeReceived(result.id);assert.equal(files.received.size,0);
});
test('a new page selection starts empty',async()=>{
 const first=selection();first.add([file('old.txt',[1])]);await first.receive('old-upload.txt',Uint8Array.of(1));
 const fresh=selection();assert.equal((await fresh.list()).length,0);assert.equal(fresh.received.size,0);
});

test('files above 8 MiB can be shared without reading their contents',async()=>{
 const files=selection(),large={name:'large.bin',size:100*1024*1024,arrayBuffer:()=>{throw new Error('must stay lazy');}};
 const [id]=files.add([large]);assert.equal((await files.list())[0].size,large.size);assert.equal(await files.read(id),large);
});
test('received blobs over the old 64-MiB quota are retained directly without recopying',async()=>{
 const files=selection(),part=new Blob([new Uint8Array(1024*1024)]),large=new Blob(Array(65).fill(part));
 const result=await files.receive('large.bin',large);
 assert.equal(result.size,65*1024*1024);assert.equal(files.received.get(result.id).blob,large);
 files.removeReceived(result.id);assert.equal(files.received.size,0);
});

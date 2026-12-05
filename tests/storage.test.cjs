'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const context=vm.createContext({TextEncoder,MAX_FILE:8*1024*1024});vm.runInContext(fs.readFileSync(path.join(__dirname,'..','storage.js'),'utf8'),context);
const {DirectoryCache,cachePath}=vm.runInContext('({DirectoryCache,cachePath})',context);
function missing(){const e=new Error('missing');e.name='NotFoundError';return e;}
class Directory{
 constructor(){this.kind='directory';this.items=new Map();this.failWrite=false;}
 async *entries(){yield* this.items;}
 async getDirectoryHandle(name,{create=false}={}){if(!this.items.has(name)){if(!create)throw missing();this.items.set(name,new Directory());}return this.items.get(name);}
 async getFileHandle(name,{create=false}={}){
  if(!this.items.has(name)){
   if(!create)throw missing();const dir=this;
   const entry={kind:'file',data:new Uint8Array(),getFile:async()=>({size:entry.data.length,lastModified:1,arrayBuffer:async()=>entry.data.buffer}),
    createWritable:async()=>{let pending;return {write:async bytes=>{if(dir.failWrite)throw new Error('full');pending=Uint8Array.from(bytes);},close:async()=>{entry.data=pending;},abort:async()=>{}};}};
   this.items.set(name,entry);
  }return this.items.get(name);
 }
 async removeEntry(name){this.items.delete(name);}
}
test('concurrent same-name cache writes serialize and preserve both files',async()=>{
 const root=new Directory(),cache=new DirectoryCache(root,'test');
 const names=await Promise.all([cache.write('a.bin',Uint8Array.of(1)),cache.write('a.bin',Uint8Array.of(2))]);
 assert.deepEqual(names,['a.bin','a (1).bin']);assert.deepEqual([...new Uint8Array(await(await cache.read('a.bin')).arrayBuffer())],[1]);
});
test('nested cache files are listed and readable only under the selected directory',async()=>{
 const root=new Directory(),cache=new DirectoryCache(root,'test');await cache.write('folder/a.txt',Uint8Array.of(42));
 assert.equal((await cache.list())[0].path,'folder/a.txt');
 for(const name of ['../x','/x','a/../../x','a\\x','a//x','a/./x'])assert.throws(()=>cachePath(name));
});
test('failed cache writes remove incomplete entries and do not poison the queue',async()=>{
 const root=new Directory(),cache=new DirectoryCache(root,'test');root.failWrite=true;
 await assert.rejects(cache.write('a.txt',Uint8Array.of(1)),/写入缓存失败/);assert.equal(root.items.size,0);
 root.failWrite=false;await cache.write('a.txt',Uint8Array.of(2));assert.equal((await cache.list()).length,1);
});

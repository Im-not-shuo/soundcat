'use strict';
const {test:nodeTest}=require('node:test');const test=(name,fn)=>nodeTest(name,{timeout:15000},fn);const assert=require('node:assert/strict');
const fs=require('node:fs');const path=require('node:path');const vm=require('node:vm');
function environment(){
 const context=vm.createContext({TextEncoder,TextDecoder,AbortController,console,setTimeout,clearTimeout,Blob});
 for(const file of ['modem.js','files.js','protocol.js'])vm.runInContext(fs.readFileSync(path.join(__dirname,'..',file),'utf8'),context);
 const api=vm.runInContext('({SoundNode,ReliableTransfer,FileSelection,fileReference,customProfile,CONTACT_SPEC,CONTACT_PROFILE,CONTACT_SHORT,rpcPackets,view,HEADER,modulateFrame,modulatePacket,controlPacket,demodulatePacket,MAX_FILE})',context);
 return {api,context};
}
class TestFiles{
 constructor(){this.files=new Map();this.uploads=new Map();this.writes=0;}
 async list(){return [...this.files].map(([path,content])=>({path,size:content.length,modified:0,available:true}));}
 async read(path){if(!this.files.has(path))throw new Error('文件不存在。');const data=this.files.get(path);return {size:data.length,arrayBuffer:async()=>Uint8Array.from(data).buffer};}
 async receive(name,content){this.uploads.set(name,Uint8Array.from(content));this.writes++;return {received:name,id:String(this.writes),size:content.length};}
}
class Transport{
 constructor(api,options={}){this.api=api;this.options=options;this.log=[];this.profiles=[];this.started=false;}
 setProfiles(p){this.profiles=p;}
 async start(receive){this.receive=receive;this.started=true;}
 cancel(){}
 async stop(){this.started=false;}
 deliver(packet){if(this.peer.started)this.peer.receive(packet);}
 async sendMessage(message,profile,signal){
  if(signal?.aborted)throw new Error('aborted');this.log.push({kind:'rpc',message,profile});
  if(this.options.dropMessage?.(message))return;
  for(const bytes of this.api.rpcPackets(message)){
   if(this.options.wave){this.deliver(this.api.demodulatePacket(this.api.modulateFrame(bytes,profile),0,profile));}
   else{const f=this.api.view(bytes);this.deliver({message:true,id:f.getUint32(4,true),index:f.getUint16(8,true),count:f.getUint16(10,true),block:bytes.slice(this.api.HEADER,this.api.HEADER+f.getUint16(12,true))});}
  }
 }
 async sendControl(frame,profile,signal){
  if(signal?.aborted)throw new Error('aborted');this.log.push({kind:frame.kind,frame,profile});
  if(this.options.dropControl?.(frame))return;
  this.deliver(this.options.wave?this.api.demodulatePacket(this.api.modulateFrame(this.api.controlPacket(frame),profile),0,profile):{...frame,control:true});
 }
 async sendData(record,info,indexes,profile,signal,onPlayed){
  for(const index of indexes){if(signal?.aborted)throw new Error('aborted');this.log.push({kind:'data',index,profile});
   if(!this.options.dropData?.(index)){
    const block=record.subarray(index*512,(index+1)*512);
    this.deliver(this.options.wave?this.api.demodulatePacket(this.api.modulatePacket(block,info.id,index,info.count,profile),0,profile):{id:info.id,index,count:info.count,block,profile});
   }onPlayed();await Promise.resolve();}
 }
}
const options={spec:{low:2500,high:6500,fft:1024,cp:3,mode:2,fec:0},window:4,adaptive:true};
async function pair(t,clientOptions={},serverOptions={}){
 const {api}=environment(),files=new TestFiles(),a=new Transport(api,clientOptions),b=new Transport(api,serverOptions);a.peer=b;b.peer=a;
 const client=new api.SoundNode({role:'client',transport:a,rpcTimeout:10});
 const server=new api.SoundNode({role:'server',transport:b,files,rpcTimeout:10});
 t.after(async()=>{await client.stop();await server.stop();});await server.start();
 return {api,files,client,server,a,b};
}
function file(name,bytes){return {name,size:bytes.length,arrayBuffer:async()=>Uint8Array.from(bytes).buffer};}

test('server remains silent until a client asks and returns complete files list',async t=>{
 const {files,client,server,b}=await pair(t);files.files.set('dir/a.txt',Uint8Array.of(1,2));files.files.set('b.txt',Uint8Array.of(3));
 assert.equal(b.log.length,0);
 const list=await client.transact('list',options);
 assert.deepEqual(Array.from(list,x=>x.path),['dir/a.txt','b.txt']);assert.equal(server.active,null);assert.equal(server.running,true);
 assert.ok(b.log.filter(x=>x.kind==='rpc').every(x=>x.profile.spec.low===2000&&x.profile.spec.high===4000));
});
test('client downloads selected files file with negotiated arbitrary frequency',async t=>{
 const {files,client,b}=await pair(t);const bytes=Uint8Array.from({length:40000},(_,i)=>i%251);files.files.set('folder/selected.bin',bytes);
 const result=await client.transact('get',options,'folder/selected.bin');
 assert.deepEqual(Uint8Array.from(result.content),bytes);assert.equal(result.name,'selected.bin');
 assert.ok(b.log.filter(x=>x.kind==='data').every(x=>x.profile.spec.low===2500&&x.profile.spec.high===6500));
});
test('upload is acknowledged only after a verified receipt and same-name shared files survive',async t=>{
 const {files,client,server}=await pair(t);files.files.set('a.txt',Uint8Array.of(9));
 const result=await client.transact('put',options,file('a.txt',Uint8Array.of(1,2,3)));
 assert.equal(result.received,'a.txt');assert.deepEqual(files.files.get('a.txt'),Uint8Array.of(9));
 assert.deepEqual(files.uploads.get('a.txt'),Uint8Array.of(1,2,3));assert.equal(files.writes,1);assert.equal(server.active,null);
});
test('failed file acceptance never reports upload success',async t=>{
 const {files,client}=await pair(t);files.receive=async()=>{throw new Error('quota exhausted');};
 await assert.rejects(client.transact('put',options,file('a.txt',Uint8Array.of(1))),/quota exhausted/);
 assert.equal(files.writes,0);
});
test('lost request response and packet report are retried without duplicate writes',async t=>{
 let lostResponse=false,lostComplete=false;
 const {files,client}=await pair(t,{}, {dropMessage:m=>{if(m.type==='response'&&!lostResponse){lostResponse=true;return true;}return false;},
 dropControl:f=>{if(['complete','report'].includes(f.kind)&&!lostComplete){lostComplete=true;return true;}return false;}});
 await client.transact('put',options,file('retry.bin',new Uint8Array(800)));
 assert.equal(files.writes,1);assert.equal(lostResponse,true);assert.equal(lostComplete,true);
});
test('repeated packet loss is selectively repaired with robust fallback parameters',async t=>{
 let losses=2;const {files,client,a}=await pair(t,{dropData:i=>i===5&&losses-->0});
 const bytes=Uint8Array.from({length:40000},(_,i)=>i&255);await client.transact('put',options,file('loss.bin',bytes));
 assert.deepEqual(files.uploads.get('loss.bin'),bytes);
 assert.equal(a.log.filter(x=>x.kind==='data'&&x.index===5).length,3);
 assert.ok(a.log.some(x=>x.kind==='data'&&x.profile.mode===0));
});
test('final repair pass revisits exhausted windows',async t=>{
 let losses=4;const {files,client,a}=await pair(t,{dropData:i=>i===5&&losses-->0});
 await client.transact('put',options,file('final.bin',new Uint8Array(40000)));
 assert.equal(files.writes,1);assert.equal(a.log.filter(x=>x.kind==='data'&&x.index===5).length,5);
});
test('missing files and traversal requests cannot escape the files',async t=>{
 const {client,files}=await pair(t);
 await assert.rejects(client.transact('get',options,'../secret'),/路径/);
 await assert.rejects(client.transact('get',options,'missing.txt'),/不存在/);
 assert.equal(files.writes,0);
});
test('server refuses concurrent sessions while preserving current transfer',async t=>{
 const {server}=await pair(t);const sid='1111111111111111';
 await server.handleRequest({method:'HELLO',sid,params:{op:'put',...options,file:{name:'a',size:1,count:1}}});
 await assert.rejects(server.handleRequest({method:'HELLO',sid:'2222222222222222',params:{op:'list',...options}}),/另一会话/);
 assert.equal(server.active.sid,sid);
});
test('entire client upload and download work through actual negotiated sound waveforms',async t=>{
 const {files,client}=await pair(t,{wave:true},{wave:true});const bytes=Uint8Array.from({length:1500},(_,i)=>i%239);
 await client.transact('put',options,file('wave.bin',bytes));
 files.files.set('wave.bin',files.uploads.get('wave.bin')); // Explicit selection by the service user.
 const result=await client.transact('get',options,'wave.bin');assert.deepEqual(Uint8Array.from(result.content),bytes);assert.equal(files.writes,1);
});
test('cancel while waiting for a report releases both sessions and never writes a partial upload',async t=>{
 const {client,server,files,a}=await pair(t,{dropData:()=>true});
 const original=a.sendControl.bind(a);let cancelled=false;
 a.sendControl=async(frame,profile,signal)=>{if(frame.kind==='poll'&&!cancelled){cancelled=true;queueMicrotask(()=>client.cancel());return;}return original(frame,profile,signal);};
 await assert.rejects(client.transact('put',options,file('cancel.bin',new Uint8Array(1000))),/取消/);
 assert.equal(client.active,null);assert.equal(files.writes,0);
 await new Promise(resolve=>setTimeout(resolve,20));assert.equal(server.active,null);
});
test('a stale response cannot satisfy the active packet query',async t=>{
 const {client,a,b}=await pair(t);const original=b.sendControl.bind(b);let stale=0;
 b.sendControl=async(frame,profile,signal)=>{
  if(frame.kind==='report'||frame.kind==='complete'){
   const wait=client.pollWait,resolve=wait.resolve;let wronglyResolved=false;
   wait.resolve=packet=>{wronglyResolved=true;resolve(packet);};
   b.deliver({...frame,control:true,kind:'complete',seq:(frame.seq+1)&65535});
   assert.equal(wronglyResolved,false);wait.resolve=resolve;stale++;
  }
  return original(frame,profile,signal);
 };
 await client.transact('put',options,file('match.bin',Uint8Array.of(1)));
 assert.ok(stale>0);
});
test('real file selection exposes only explicitly selected files and rejects removed identifiers',async t=>{
 const {api,client,server}=await pair(t);const selected=new api.FileSelection();server.files=selected;
 const [id]=selected.add([file('chosen.txt',Uint8Array.of(1,2,3))]);
 const list=await client.transact('list',options);assert.equal(list.length,1);assert.equal(list[0].name,'chosen.txt');assert.equal(list[0].path,id);
 const downloaded=await client.transact('get',options,id);assert.equal(downloaded.name,'chosen.txt');assert.deepEqual([...downloaded.content],[1,2,3]);
 await client.transact('put',options,file('private-upload.txt',Uint8Array.of(4)));
 assert.equal((await client.transact('list',options)).length,1);assert.equal(selected.received.size,1);
 selected.remove(id);await assert.rejects(client.transact('get',options,id),/已移除/);
});

'use strict';
const {test:nodeTest}=require('node:test');const test=(name,fn)=>nodeTest(name,{timeout:15000},fn);const assert=require('node:assert/strict');
const fs=require('node:fs');const path=require('node:path');const vm=require('node:vm');
function environment(){
 const context=vm.createContext({TextEncoder,TextDecoder,AbortController,performance,console,setTimeout,clearTimeout,Blob});
 for(const file of ['modem.js','files.js','estimates.js','tuning.js','protocol.js','simplex.js'])vm.runInContext(fs.readFileSync(path.join(__dirname,'..',file),'utf8'),context);
 const api=vm.runInContext('({SoundNode,SimplexNode,ReliableTransfer,FileSelection,fileReference,customProfile,CONTACT_SPEC,CONTACT_PROFILE,CONTACT_RPC,CONTACT_SHORT,TUNE_TIMING,TUNE_DATA_TIMING,tunePacket,parseTunePacket,createProbe,acceptProbe,AutoNegotiator,readRecordBlock,prepareFile,rpcPackets,view,HEADER,modulateFrame,modulatePacket,controlPacket,demodulatePacket,MAX_FILE,PAYLOAD})',context);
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
 async startPlayback(){this.playbackStarts=(this.playbackStarts||0)+1;}
 capabilities(){return {maxFrequency:this.options.maxFrequency??22000};}
 assertSpec(spec){if(spec.high>this.capabilities().maxFrequency)throw new Error('所选频率超过本机采样范围');}
 cancel(){}
 async stop(){this.started=false;}
 deliver(packet){if(this.peer.started)this.peer.receive(packet);}
 async sendMessage(message,profile,signal){
  if(signal?.aborted)throw new Error('aborted');this.log.push({kind:'rpc',message:{...message},profile});
  if(this.options.dropMessage?.(message))return;
 for(const bytes of profile.short?[this.api.tunePacket(message)]:this.api.rpcPackets(message,profile.packetBytes)){
   if(this.options.wave){this.deliver(this.api.demodulatePacket(this.api.modulateFrame(bytes,profile),0,profile));}
   else if(profile.short)this.deliver({rpc:this.api.parseTunePacket(bytes)});
   else{const f=this.api.view(bytes);this.deliver({message:true,id:f.getUint32(4,true),index:f.getUint16(8,true),count:f.getUint16(10,true),block:bytes.slice(this.api.HEADER,this.api.HEADER+f.getUint16(12,true))});}
  }
 }
 async sendControl(frame,profile,signal){
  if(signal?.aborted)throw new Error('aborted');this.log.push({kind:frame.kind,frame,profile});
  if(this.options.dropControl?.(frame))return;
  this.deliver(this.options.wave?this.api.demodulatePacket(this.api.modulateFrame(this.api.controlPacket(frame),profile),0,profile):{...frame,control:true});
 }
 async sendData(record,info,indexes,profile,signal,onPlayed,timing){
  for(const index of indexes){if(signal?.aborted)throw new Error('aborted');this.log.push({kind:'data',index,profile,timing});
   if(!this.options.dropData?.(index,profile)){
    const block=await this.api.readRecordBlock(record,index);
    this.deliver(this.options.wave?this.api.demodulatePacket(this.api.modulatePacket(block,info.id,index,info.count,profile),0,profile):{id:info.id,index,count:info.count,block,profile});
   }onPlayed();await Promise.resolve();}
 }
}
const options={spec:{low:2500,high:6500,fft:1024,cp:3,mode:2,fec:0},window:4,adaptive:true};
async function pair(t,clientOptions={},serverOptions={}){
 const {api,context}=environment(),files=new TestFiles(),a=new Transport(api,clientOptions),b=new Transport(api,serverOptions);a.peer=b;b.peer=a;
 const client=new api.SoundNode({role:'client',duplex:clientOptions.duplex??'half',transport:a,rpcTimeout:10,retryDelay:1});
 const server=new api.SoundNode({role:'server',duplex:serverOptions.duplex??'half',transport:b,files,rpcTimeout:10,retryDelay:1});
 t.after(async()=>{await client.stop();await server.stop();});await server.start();
 return {api,context,files,client,server,a,b};
}
function file(name,bytes){return {name,size:bytes.length,arrayBuffer:async()=>Uint8Array.from(bytes).buffer};}

for(const op of ['put','get'])test(op+' resumes a cancelled transfer at block 3, repairs loss, and validates the whole file',async t=>{
 const p=await pair(t),{client,server,files,a,b}=p;
 const bytes=Uint8Array.from({length:100000},(_,i)=>i%251),source=file('resume.bin',bytes);
 files.files.set('resume.bin',bytes);
 const receiver=op==='put'?server:client,sending=op==='put'?a:b;
 sending.options.dropData=index=>index>=32;
 let ready;const receivedPrefix=new Promise(resolve=>{ready=resolve;});
 receiver.onProgress=value=>{if(value.sent>=32)ready();};
 const cancelled=assert.rejects(client.transact(op,options,op==='put'?source:'resume.bin'),/取消|aborted/);
 await receivedPrefix;await client.cancel();await cancelled;
 assert.equal(receiver.resumeStore.list()[0].nextBlock,3);
 let lost=false;sending.options.dropData=index=>index===36&&!lost&&(lost=true);
 sending.log=[];
 const result=await client.transact(op,{...options,startBlock:3},op==='put'?source:'resume.bin');
 assert.deepEqual(op==='put'?files.uploads.get('resume.bin'):Uint8Array.from(result.content),bytes);
 const packets=sending.log.filter(item=>item.kind==='data').map(item=>item.index);
 assert.equal(packets[0],32);assert.ok(packets.every(index=>index>=32));
 assert.equal(packets.filter(index=>index===36).length,2);
 assert.equal(receiver.resumeStore.list().length,0);
});

for(const op of ['put','get'])test(op+' refuses resume without a complete matching prefix and rejects out-of-range blocks',async t=>{
 const {client,files,a,b}=await pair(t),bytes=new Uint8Array(70000),source=file('no-prefix.bin',bytes);
 files.files.set('no-prefix.bin',bytes);
 await assert.rejects(client.transact(op,{...options,startBlock:2},op==='put'?source:'no-prefix.bin'),/未找到匹配的未完成文件/);
 assert.equal([...a.log,...b.log].filter(item=>item.kind==='data').length,0);
 await assert.rejects(client.transact(op,{...options,startBlock:99},op==='put'?source:'no-prefix.bin'),/起始块超出文件范围/);
});

test('resume store survives node replacement, rejects gaps and changed content, and retains only the selected prefix',()=>{
 const {api,context}=environment();
 const result=vm.runInContext(`(()=>{
   const bytes=Uint8Array.from({length:90000},(_,i)=>i%251),record=makeFileRecord('prefix.bin',bytes);
   const info={id:7,name:'prefix.bin',size:bytes.length,count:Math.ceil(record.length/PAYLOAD),checksum:recordChecksum(record)};
   const store=new ResumeStore(),assembler=store.open(info);
   const feed=i=>assembler.accept({id:7,count:info.count,index:i,block:record.subarray(i*PAYLOAD,(i+1)*PAYLOAD)});
   for(let i=0;i<31;i++)feed(i);feed(32);
   let gap=false,changed=false;
   try{store.open({...info,id:8},3);}catch{gap=true;}
   feed(31);
   try{store.open({...info,id:8,checksum:info.checksum^1},3);}catch{changed=true;}
   const next=new SoundNode({role:'client',transport:{},resumeStore:store});
   const resumed=next.resumeStore.open({...info,id:8},3);
   return {gap,changed,count:resumed.transfers.get(8).blocks.size,next:store.list()[0].nextBlock};
 })()`,context);
 assert.deepEqual({...result},{gap:true,changed:true,count:32,next:3});
});

test('start-block validation is half-duplex only and file listings always request block 1',async t=>{
 const {client,files,context,a}=await pair(t);files.files.set('listed.bin',Uint8Array.of(1));
 const validate=vm.runInContext('validateTransferOptions',context);
 for(const startBlock of [0,-1,1.5,'2',true,262146])assert.throws(()=>validate({...options,startBlock}),/起始块/);
 assert.throws(()=>validate({...options,duplex:'full',startBlock:2}),/起始块/);
 assert.equal(validate({...options,startBlock:1}).startBlock,undefined);
 await client.transact('list',{...options,startBlock:3});
 assert.equal(a.log.find(item=>item.message?.method==='HELLO').message.params.startBlock,undefined);
});

test('sender block progress uses continuous acknowledgements and does not count repairs twice',()=>{
 const {api}=environment(),updates=[];
 const s={info:{count:35},options,estimate:{sample(){return {};}}};
 const sender=new api.ReliableTransfer({status(){},progress:value=>updates.push(value),estimate(){}},s);
 sender.sent=32;sender.known=31;sender.status.fill(1,0,32);sender.status[5]=2;
 sender.report();
 assert.equal(updates.at(-1).completeChunks,2);
 assert.equal(updates.at(-1).prefixPackets,5);
 sender.resent=3;sender.report();assert.equal(updates.at(-1).completeChunks,2);
 sender.status[5]=1;sender.known=32;sender.report();
 assert.equal(updates.at(-1).prefixPackets,32);
 sender.sent=35;sender.known=35;sender.status.fill(1);sender.report();
 assert.equal(updates.at(-1).completeChunks,3);
 assert.equal(updates.at(-1).prefixPackets,35);
});

for(const op of ['put','get'])test(op+' reports real receive blocks, initial state, and final short block',async t=>{
 const {client,server,files}=await pair(t),sent=[],received=[];
 const sender=op==='put'?client:server,receiver=op==='put'?server:client;
 sender.onProgress=value=>sent.push(value);receiver.onProgress=value=>received.push(value);
 const bytes=new Uint8Array(35000);files.files.set('blocks.bin',bytes);
 await client.transact(op,options,op==='put'?file('blocks.bin',bytes):'blocks.bin');
 assert.equal(sent[0].completeChunks,0);assert.equal(received[0].completeChunks,0);
 assert.equal(sent.at(-1).direction,'send');assert.equal(received.at(-1).direction,'receive');
 assert.equal(sent.at(-1).completeChunks,3);assert.equal(received.at(-1).completeChunks,3);
 assert.equal(sent.at(-1).prefixPackets,35);assert.equal(received.at(-1).prefixPackets,35);
 assert.equal(sent.at(-1).canResume,true);assert.equal(received.at(-1).canResume,true);
});

test('server remains silent until a client asks and returns complete files list',async t=>{
 const {files,client,server,b}=await pair(t);files.files.set('dir/a.txt',Uint8Array.of(1,2));files.files.set('b.txt',Uint8Array.of(3));
 assert.equal(b.log.length,0);
 const list=await client.transact('list',options);
 assert.deepEqual(Array.from(list,x=>x.path),['dir/a.txt','b.txt']);assert.equal(server.active,null);assert.equal(server.running,true);
 assert.ok(b.log.filter(x=>x.kind==='rpc').every(x=>x.profile.spec.low===2000&&x.profile.spec.high===8000));
});
test('client downloads selected files file with negotiated arbitrary frequency',async t=>{
 const {files,client,b}=await pair(t);const bytes=Uint8Array.from({length:80000},(_,i)=>i%251);files.files.set('folder/selected.bin',bytes);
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
 const bytes=Uint8Array.from({length:80000},(_,i)=>i&255);await client.transact('put',options,file('loss.bin',bytes));
 assert.deepEqual(files.uploads.get('loss.bin'),bytes);
 assert.equal(a.log.filter(x=>x.kind==='data'&&x.index===5).length,3);
 assert.ok(a.log.some(x=>x.kind==='data'&&x.profile.mode===0));
});
test('missing packets are repaired beyond the old limit before any next-window data is sent',async t=>{
 let losses=260;const {files,client,a}=await pair(t,{dropData:i=>i===5&&losses-->0});
 await client.transact('put',{...options,adaptive:false},file('repair.bin',new Uint8Array(80000)));
 assert.equal(files.writes,1);assert.equal(a.log.filter(x=>x.kind==='data'&&x.index===5).length,261);
 const next=a.log.findIndex(x=>x.kind==='data'&&x.index===64);
 assert.equal(a.log.slice(0,next).filter(x=>x.kind==='data'&&x.index===5).length,261);
 assert.ok(a.log.slice(next).filter(x=>x.kind==='poll').every(x=>x.frame.start>=64));
});
test('many repairs retain the strongest fallback instead of overflowing the retry counter',async t=>{
 let losses=260;const {client,a}=await pair(t,{dropData:i=>i===5&&losses-->0});
 await client.transact('put',options,file('fallback.bin',new Uint8Array(10000)));
 const repairs=a.log.filter(x=>x.kind==='data'&&x.index===5).slice(2);
 assert.equal(repairs.length,259);
 assert.ok(repairs.every(x=>JSON.stringify(x.profile.spec)===JSON.stringify(repairs[0].profile.spec)));
});
for(const op of ['put','get'])test(op+' pauses at the current window throughout lost feedback and resumes after recovery',async t=>{
 const {client,server,files,a,b,context}=await pair(t);
 const sender=op==='put'?a:b,receiver=op==='put'?b:a,messages=[];
 (op==='put'?client:server).onStatus=text=>messages.push(text);
 let dropped=0;
 receiver.options.dropControl=frame=>{
  if(!['report','complete'].includes(frame.kind)||frame.start!==0)return false;
  assert.equal(sender.log.some(x=>x.kind==='data'&&x.index>=64),false);
  assert.equal(server.lease,0,'active transfer must not have an idle-expiry timer');
  // Advance beyond the old overall download deadline while the link is silent.
  if(dropped===2)vm.runInContext('Date.now=()=>9000000000000',context);
  return dropped++<6;
 };
 const bytes=Uint8Array.from({length:80000},(_,i)=>i%251);files.files.set('outage.bin',bytes);
 const result=await client.transact(op,{...options,adaptive:false},op==='put'?file('outage.bin',bytes):'outage.bin');
 assert.deepEqual(op==='put'?files.uploads.get('outage.bin'):Uint8Array.from(result.content),bytes);
 assert.equal(dropped,7);
 const next=sender.log.findIndex(x=>x.kind==='data'&&x.index===64);
 assert.equal(sender.log.slice(0,next).filter(x=>x.kind==='poll').length,7);
 assert.ok(messages.some(text=>text.includes('等待')&&text.includes('持续重试')));
 assert.ok(messages.some(text=>text.includes('恢复应答')));
 assert.equal(client.active,null);assert.equal(server.active,null);
});
test('an outage remains cancellable during the pause between repeated queries',async t=>{
 const {client,server,files,a}=await pair(t,{}, {dropControl:()=>true});
 client.retryDelay=10000;
 let waiting;
 const notified=new Promise(resolve=>{waiting=resolve;});
 client.onStatus=text=>{if(text.includes('持续重试当前窗口'))waiting();};
 const result=assert.rejects(client.transact('put',options,file('cancel-outage.bin',new Uint8Array(80000))),/取消/);
 await notified;await client.cancel();await result;
 assert.equal(a.log.some(x=>x.kind==='data'&&x.index>=64),false);
 assert.equal(files.writes,0);assert.equal(client.active,null);assert.equal(server.active,null);
});
test('server cancellation stops repeated download queries without sending the next window',async t=>{
 const {client,server,files,a,b}=await pair(t,{dropControl:()=>true});
 files.files.set('cancel.bin',new Uint8Array(80000));server.retryDelay=10000;
 let waiting;const notified=new Promise(resolve=>{waiting=resolve;});
 server.onStatus=text=>{if(text.includes('持续重试当前窗口'))waiting();};
 const result=assert.rejects(client.transact('get',options,'cancel.bin'),/取消/);
 await notified;const task=server.active.task;
 await server.cancel();await task;
 assert.equal(server.active,null);assert.equal(server.pollWait,null);
 assert.equal(b.log.some(x=>x.kind==='data'&&x.index>=64),false);
 await result;assert.equal(client.active,null);
});
test('slow final acceptance waits for verified completion without duplicate uploads',async t=>{
 const {client,files,a}=await pair(t);const receive=files.receive.bind(files);
 files.receive=async(...args)=>{await new Promise(resolve=>setTimeout(resolve,80));return receive(...args);};
 const result=await client.transact('put',options,file('slow.bin',new Uint8Array(1000)));
 assert.equal(result.received,'slow.bin');assert.equal(files.writes,1);
 assert.ok(a.log.filter(x=>x.kind==='poll').length>2);
});
test('final status survives repeated loss and close FIN recovers a lost initial close response',async t=>{
 const {client,server,files,a,b}=await pair(t);const dropped={STATUS:0,CLOSE:0};
 b.options.dropMessage=message=>{
  const request=a.log.find(x=>x.kind==='rpc'&&x.message.rid===message.rid)?.message;
  if(message.type==='response'&&request?.method in dropped)return dropped[request.method]++<5;
  return false;
 };
 await client.transact('put',options,file('confirm.bin',Uint8Array.of(1)));
 assert.equal(dropped.STATUS,6);assert.equal(dropped.CLOSE,1);
 assert.equal(files.writes,1);assert.equal(server.active,null);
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
 const {files,client,a,b}=await pair(t,{wave:true},{wave:true});const bytes=Uint8Array.from({length:1500},(_,i)=>i%239);
 await client.transact('put',options,file('wave.bin',bytes));
 files.files.set('wave.bin',files.uploads.get('wave.bin')); // Explicit selection by the service user.
 const result=await client.transact('get',options,'wave.bin');assert.deepEqual(Uint8Array.from(result.content),bytes);assert.equal(files.writes,1);
 for(const entry of [...a.log,...b.log].filter(x=>x.kind!=='data')){
  assert.equal(entry.profile.spec.low,2000);assert.equal(entry.profile.spec.high,8000);
 }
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
test('detailed tuning selects a bidirectionally working profile within both device limits',async t=>{
 const {client,server,files,a,b}=await pair(t,{maxFrequency:21000},
   {maxFrequency:18000,dropData:(_i,p)=>p.spec.high>12000||![2,3].includes(p.spec.cp)||p.spec.fec>1});
 const result=await client.negotiate({thorough:true});
 assert.equal(result.maxFrequency,18000);assert.ok(result.download.options.spec.high<=12000);
 assert.ok([2,3].includes(result.download.options.spec.cp));assert.ok(result.download.options.spec.fec<=1);
 assert.equal(result.upload.received,8);assert.equal(result.download.received,8);assert.ok(result.tested>8);
 const probed=[...a.log,...b.log].filter(x=>x.kind==='data').map(x=>x.profile.mode);
 assert.ok(probed.length>0);assert.ok(probed.every(mode=>[0,2,4,5,6,7,8].includes(mode)));
 assert.equal(result.download.options.adaptive,true);assert.equal(files.writes,0);
 assert.equal(client.active,null);assert.equal(server.active,null);
 assert.ok([...a.log,...b.log].filter(x=>x.kind==='data').every(x=>x.profile.spec.high<=18000));
 const bytes=Uint8Array.from({length:2000},(_,i)=>i%241);
 await client.transact('put',result.upload.options,file('tuned.bin',bytes));
 assert.deepEqual(files.uploads.get('tuned.bin'),bytes);
});
test('no decodable reverse path fails tuning instead of claiming a fast connection',async t=>{
 const {client,server,files}=await pair(t,{}, {dropData:()=>true});
 await assert.rejects(client.negotiate(),/没有频段通过双向测试/);
 assert.equal(files.writes,0);assert.equal(client.active,null);assert.equal(server.active,null);
});
test('tuning cancellation releases the session and does not import probe packets as files',async t=>{
 const {client,server,files,a}=await pair(t);let notified;const began=new Promise(resolve=>{notified=resolve;});
 a.sendData=async(_record,_info,_indexes,_profile,signal)=>{
   notified();await new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(new Error('传输已取消。')),{once:true}));
 };
 const task=assert.rejects(client.negotiate(),/取消/);await began;await client.cancel();await task;
 assert.equal(client.active,null);assert.equal(server.active,null);assert.equal(files.writes,0);
});
test('bidirectional probe packets and contact reports survive real waveform encoding',async t=>{
 const {api,client,server,files}=await pair(t,{wave:true},{wave:true});
 const s=client.newSession('1234567812345678',{spec:api.CONTACT_SPEC,window:4,adaptive:false});s.op='tune';client.active=s;
 await client.start();await client.call('TUNE_BEGIN',{},s);
 const result=await client.probe({low:16000,high:22000,fft:1024,cp:3,mode:2,fec:1},3,s);
 assert.deepEqual({...result},{up:3,down:3,count:3});assert.equal(files.writes,0);
 await client.cancel();assert.equal(server.active,null);
});
test('lost tuning replies do not resend a probe train or inflate its score',async t=>{
 const {api,client,files,a,b}=await pair(t);let lost=false;
 b.options.dropMessage=m=>{
  const request=a.log.find(x=>x.kind==='rpc'&&x.message.rid===m.rid)?.message;
  if(request?.method==='TUNE_DOWN'&&!lost){lost=true;return true;}return false;
 };
 const s=client.newSession('1111222233334444',{spec:api.CONTACT_SPEC,window:4,adaptive:false});s.op='tune';client.active=s;
 await client.start();await client.call('TUNE_BEGIN',{},s);
 const result=await client.probe(api.CONTACT_SPEC,3,s);
 assert.equal(result.down,3);assert.equal(lost,true);assert.equal(b.log.filter(x=>x.kind==='data').length,3);
 assert.equal(files.writes,0);await client.cancel();
});
for(const [duplex,method] of [['half','TUNE_DOWN'],['full','TUNE_DOWN'],['full','TUNE_RESULT']])
test(duplex+' tuning waits for a lost final '+method+' result before starting four-way close',async t=>{
 const {client,server,a,b}=await pair(t,{duplex},{duplex});let lost=0;const statuses=[];
 client.onStatus=text=>statuses.push(text);
 b.options.dropMessage=m=>{
  const request=a.log.find(x=>x.kind==='rpc'&&x.message.rid===m.rid)?.message;
  if(m.type!=='response'||request?.method!==method)return false;
  assert.equal(a.log.some(x=>x.message?.method==='CLOSE'),false,'close started before result confirmation');
  return lost++<5;
 };
 const result=await client.negotiate();
 assert.equal(lost,6);assert.equal(result.upload.received,4);assert.equal(result.download.received,4);
 const requests=a.log.filter(x=>x.message?.method===method);
 assert.equal(new Set(requests.map(x=>x.message.rid)).size,1,'retries must reuse the cached result');
 assert.ok(requests.some(x=>!x.profile.short),'repeated short-frame failure needs regular RPC fallback');
 assert.equal(a.log.filter(x=>x.kind==='data').length,4);assert.equal(b.log.filter(x=>x.kind==='data').length,4);
 assert.ok(statuses.some(x=>x.includes(method)&&x.includes('持续重试')));
 assert.ok(statuses.some(x=>x.includes('四次挥手')));
 assert.equal(a.log.filter(x=>x.message?.method==='CLOSE').length,1);
 assert.equal(b.log.filter(x=>x.message?.method==='CLOSE_FIN').length,1);
 assert.equal(a.log.filter(x=>x.message?.method==='CLOSE_ACK').length,1);
 assert.equal(client.active,null);assert.equal(server.active,null);
});
test('a permanently lost tuning result remains cancellable without closing or accepting settings',async t=>{
 const {client,server,a,b}=await pair(t);let lost=0,notify;
 const retrying=new Promise(resolve=>{notify=resolve;});
 b.options.dropMessage=m=>{
  const request=a.log.find(x=>x.kind==='rpc'&&x.message.rid===m.rid)?.message;
  if(m.type!=='response'||request?.method!=='TUNE_DOWN')return false;
  if(++lost===5)notify();return true;
 };
 const task=assert.rejects(client.negotiate(),/取消/);
 await retrying;await client.cancel();await task;
 assert.equal(a.log.some(x=>x.message?.method==='CLOSE'),false);
 assert.equal(a.log.filter(x=>x.kind==='data').length,4);assert.equal(b.log.filter(x=>x.kind==='data').length,4);
 assert.equal(client.active,null);assert.equal(server.active,null);assert.equal(client.pending.size,0);
});
test('regular waveform RPC recovers an undecodable short tuning result without replaying probes',async t=>{
 const {client,server,a,b}=await pair(t,{wave:true},{wave:true});let lost=0;
 b.options.dropMessage=m=>{
  if(m.method==='TUNE_DOWN'&&m.type==='response'&&m.compact){lost++;return true;}return false;
 };
 const result=await client.negotiate();
 assert.equal(lost,2);assert.equal(result.upload.received,4);assert.equal(result.download.received,4);
 assert.equal(a.log.filter(x=>x.kind==='data').length,4);assert.equal(b.log.filter(x=>x.kind==='data').length,4);
 assert.ok(a.log.some(x=>x.message?.method==='TUNE_DOWN'&&!x.profile.short));
 assert.equal(client.active,null);assert.equal(server.active,null);
});
test('a tuning setup timeout identifies the failed stage instead of implying close failed',async t=>{
 const {client,server,a,b}=await pair(t);
 b.options.dropMessage=m=>m.type==='response'&&a.log.find(x=>x.message?.rid===m.rid)?.message.method==='TUNE_PREPARE';
 await assert.rejects(client.negotiate(),/TUNE_PREPARE.*服务端未应答/);
 assert.equal(a.log.some(x=>x.kind==='data'||x.message?.method==='CLOSE'),false);
 assert.equal(server.active,null);
});
test('tuning accepts only unique valid probe contents for the active profile and id',()=>{
 const {api}=environment(),p=api.createProbe({spec:api.CONTACT_SPEC,id:4,count:3});
 const packet={id:4,count:3,index:0,block:p.record.slice(0,api.PAYLOAD),profile:api.customProfile(api.CONTACT_SPEC)};
 api.acceptProbe(p,{...packet,id:5});api.acceptProbe(p,{...packet,index:-1});
 api.acceptProbe(p,{...packet,profile:api.customProfile({...api.CONTACT_SPEC,high:6000})});
 api.acceptProbe(p,{...packet,block:new Uint8Array(api.PAYLOAD)});assert.equal(p.seen.size,0);
 api.acceptProbe(p,packet);api.acceptProbe(p,packet);assert.equal(p.seen.size,1);
 assert.throws(()=>api.createProbe({spec:api.CONTACT_SPEC,id:4,count:1000}));
});
test('longer verification rejects a fast candidate that only passed the short trial',async()=>{
 const {api}=environment(),controller=new AbortController();
 const tuner=new api.AutoNegotiator(async(spec,count)=>({up:count,down:count===4&&spec.fec>0?0:count,count}),()=>{},controller.signal);
 const result=await tuner.run(22000);
 assert.equal(result.download.options.spec.fec,0);assert.equal(result.download.received,4);
});
for(const duplex of ['half','full'])test(duplex+' one-packet screens and four-packet verification work through actual waveforms',async t=>{
 const {client,a,b}=await pair(t,{duplex,wave:true},{duplex,wave:true,dropData:(_index,profile)=>profile.mode>6});
 const result=await client.negotiate();
 assert.equal(result.upload.options.spec.mode,8);assert.equal(result.download.options.spec.mode,6);
 assert.equal(result.upload.received,4);assert.equal(result.download.received,4);
 const counts=a.log.filter(x=>x.message?.method==='TUNE_PREPARE').map(x=>x.message.params.count);
 assert.ok(counts.includes(1));assert.ok(counts.every(count=>count===1||count===4));
 assert.equal(a.log.filter(x=>x.kind==='data').length,4);
 assert.ok(b.log.some(x=>x.kind==='data'&&x.profile.mode===6));
});
test('manual frequencies above a peer sampling limit are rejected before file data',async t=>{
 const {client,a}=await pair(t,{}, {maxFrequency:16000});
 await assert.rejects(client.transact('put',{...options,spec:{...options.spec,high:22000}},file('wide.bin',Uint8Array.of(1))),/采样范围/);
 assert.equal(a.log.some(x=>x.kind==='data'),false);
});
for(const mode of [4,5,6,7,8])test('QAM mode '+mode+' uploads and downloads through actual waveforms',async t=>{
 const {client,files}=await pair(t,{wave:true},{wave:true});
 const settings={...options,spec:{...options.spec,mode,fec:2}},bytes=Uint8Array.from({length:1500},(_,i)=>i%239);
 await client.transact('put',settings,file('qam.bin',bytes));
 assert.deepEqual(files.uploads.get('qam.bin'),bytes);files.files.set('qam.bin',bytes);
 const result=await client.transact('get',settings,'qam.bin');assert.deepEqual(Uint8Array.from(result.content),bytes);
});
for(const mode of [4,5,6,7,8])test('QAM mode '+mode+' progressively falls back to BPSK without skipping missing packets',async t=>{
 const {client,files,a}=await pair(t,{dropData:(index,profile)=>index===5&&profile.mode!==0});
 const bytes=Uint8Array.from({length:80000},(_,i)=>i%241);
 await client.transact('put',{...options,spec:{...options.spec,mode,fec:3}},file('fallback-qam.bin',bytes));
 assert.deepEqual(files.uploads.get('fallback-qam.bin'),bytes);
 const attempts=a.log.filter(x=>x.kind==='data'&&x.index===5);
 assert.deepEqual(attempts.map(x=>x.profile.mode),[8,7,6,5,4,2,0].filter(value=>value<=mode));
 assert.ok(attempts.slice(1).every(x=>x.profile.fec===0&&x.profile.spec.cp===3));
 const next=a.log.findIndex(x=>x.kind==='data'&&x.index===64);
 assert.equal(a.log.slice(0,next).filter(x=>x.kind==='data'&&x.index===5).length,attempts.length);
});
test('automatic tuning selects 4096-QAM and independently falls back through lower QAM orders',async t=>{
 const {client,b}=await pair(t);
 const clean=await client.negotiate();assert.equal(clean.download.options.spec.mode,8);
 for(const ceiling of [7,6,5,4]){
  b.options.dropData=(_index,profile)=>profile.mode>ceiling;
  const result=await client.negotiate();
  assert.equal(result.download.options.spec.mode,ceiling);assert.equal(result.upload.options.spec.mode,8);
  assert.equal(result.download.received,4);assert.equal(result.upload.received,4);
 }
});
test('detailed tuning retains working 16-QAM when higher QAM orders fail longer verification',async()=>{
 const {api}=environment(),controller=new AbortController();
 const tuner=new api.AutoNegotiator(async(spec,count)=>({up:count,down:count===8&&spec.mode>=5?0:count,count}),()=>{},controller.signal);
 const result=await tuner.run(22000,true);
 assert.equal(result.download.options.spec.mode,4);assert.equal(result.download.received,8);
});
test('quick negotiation preserves the compact probe budget and adds exactly two four-way close messages',async t=>{
 const {client,a,b,api}=await pair(t);const result=await client.negotiate();
 assert.equal(result.download.options.spec.mode,8);assert.equal(result.tested,1);
 assert.equal(result.download.count,4);assert.equal(result.upload.received,4);assert.equal(result.download.received,4);
 const requests=a.log.filter(x=>x.kind==='rpc').map(x=>x.message.method);
 assert.equal(requests.filter(x=>x==='TUNE_PREPARE').length,result.tested);
 assert.equal(requests.filter(x=>x==='TUNE_DOWN').length,result.tested);
 assert.equal(requests.includes('TUNE_UP_RESULT'),false);
 assert.equal(a.log.filter(x=>x.kind==='data').length,4);
 const logs=[...a.log,...b.log],dataSeconds=logs.filter(x=>x.kind==='data').reduce((n,x)=>n+x.profile.frame/48000,0);
 const rpcSeconds=logs.filter(x=>x.kind==='rpc').reduce((n,x)=>n+(x.profile.short?1:api.rpcPackets(x.message,x.profile.packetBytes).length)*x.profile.frame/48000+
   (x.profile.short&&x.message.fast?api.TUNE_TIMING.lead+api.TUNE_TIMING.tail:0.95),0);
 // Previous path: nine 192-byte frames, eight message turnarounds, two data trains.
 const oldSeconds=9*api.CONTACT_RPC.frame/48000+8*0.95+2*0.8+dataSeconds;
 const seconds=rpcSeconds+dataSeconds+2*api.TUNE_DATA_TIMING.lead;
 const closeExtra=2*(api.CONTACT_SHORT.frame/48000+api.TUNE_TIMING.lead+api.TUNE_TIMING.tail);
 assert.ok(seconds-closeExtra<oldSeconds/2);assert.ok(seconds<11);
 assert.equal(logs.filter(x=>x.kind==='rpc'&&['CLOSE_FIN','CLOSE_ACK'].includes(x.message.method)).length,2);
 assert.ok(logs.filter(x=>x.kind==='rpc').every(x=>x.profile.short&&x.message.fast));
});
test('quick tuning falls back to a verified robust candidate after fast profiles fail final verification',async()=>{
 const {api}=environment(),calls=[];
 const tuner=new api.AutoNegotiator(async(spec,count)=>{calls.push({spec,count});return {up:count,down:count===4&&spec.mode>=4?0:count,count};},()=>{},new AbortController().signal);
 const result=await tuner.run(22000);
 assert.ok(result.download.options.spec.mode<4);assert.equal(result.download.count,4);assert.equal(result.download.received,4);
 assert.ok(calls.length<=35);
});
test('quick tuning recovers using narrow BPSK when all initial bands fail',async()=>{
 const {api}=environment();
 const tuner=new api.AutoNegotiator(async(spec,count)=>({up:count,down:spec.mode===0&&spec.high<=4000&&spec.cp===3?count:0,count}),()=>{},new AbortController().signal);
 const result=await tuner.run(22000);
 assert.equal(result.download.options.spec.mode,0);assert.equal(result.download.options.spec.high,4000);assert.equal(result.download.received,4);
});
test('asymmetric tuning stops probing the confirmed direction and uses different file transfer profiles',async t=>{
 const {client,files,a,b}=await pair(t,{}, {dropData:(_i,p)=>p.mode!==0||p.spec.high>8000||p.spec.cp!==3});
 const result=await client.negotiate();
 assert.equal(result.upload.options.spec.mode,8);assert.equal(result.download.options.spec.mode,0);
 assert.equal(result.download.options.spec.high,8000);assert.equal(result.upload.received,4);assert.equal(result.download.received,4);
 assert.equal(a.log.filter(x=>x.kind==='data').length,4,'confirmed upload must not keep sending probes');
 assert.ok(a.log.some(x=>x.kind==='rpc'&&x.message.method==='TUNE_PREPARE'&&x.message.params.direction==='download'));
 const bytes=Uint8Array.from({length:1000},(_,i)=>i%251);a.log=[];b.log=[];
 await client.transact('put',result.upload.options,file('asymmetric.bin',bytes));
 files.files.set('asymmetric.bin',files.uploads.get('asymmetric.bin'));
 const downloaded=await client.transact('get',result.download.options,'asymmetric.bin');
 assert.deepEqual(Uint8Array.from(downloaded.content),bytes);
 assert.ok(a.log.filter(x=>x.kind==='data').every(x=>x.profile.mode===8));
 assert.ok(b.log.filter(x=>x.kind==='data').every(x=>x.profile.mode===0));
});

test('compact RPC carries long Unicode filenames through actual sound waveforms',async t=>{
 const {client,files}=await pair(t,{wave:true},{wave:true});
 const name='声'.repeat(160)+'.bin',bytes=Uint8Array.of(1,2,3);
 const uploaded=await client.transact('put',options,file(name,bytes));assert.equal(uploaded.received,name);
 files.files.set(name,bytes);const downloaded=await client.transact('get',options,name);
 assert.equal(downloaded.name,name);assert.deepEqual([...downloaded.content],[1,2,3]);
});
async function simplexPair(t,settings={}){
 const {api}=environment(),a=new Transport(api,settings),b=new Transport(api);a.peer=b;b.peer=a;
 const received=[],statuses=[];let feedback='';
 const sender=new api.SimplexNode({transport:a}),receiver=new api.SimplexNode({transport:b,
  onFile:r=>received.push(r),onFeedback:s=>{feedback=s;},onStatus:s=>statuses.push(s)});
 // Any request for the sender's microphone is a regression.
 a.start=async()=>{throw new Error('sender requested microphone');};
 t.after(async()=>{await sender.stop();await receiver.stop();});await receiver.listen(options.spec);
 return {api,a,b,sender,receiver,received,statuses,feedback:()=>feedback};
}
test('simplex transfers a verified file through waveforms without microphone or replies from sender',async t=>{
 const {a,b,sender,received}=await simplexPair(t,{wave:true});
 const bytes=Uint8Array.from({length:1500},(_,i)=>i%251);
 await sender.send(file('single.bin',bytes),options.spec);
 assert.equal(received.length,1);assert.deepEqual(Uint8Array.from(received[0].content),bytes);
 assert.equal(a.playbackStarts,1);assert.ok(a.log.every(x=>x.kind==='data'));assert.equal(b.log.length,0);
 assert.equal(sender.active,null);
});
test('simplex missing-block feedback repairs only requested blocks and rejects another file',async t=>{
 const {a,b,sender,received,feedback}=await simplexPair(t,{dropData:index=>index===18});
 const bytes=Uint8Array.from({length:40000},(_,i)=>i%251),source=file('repair.bin',bytes);
 await sender.send(source,options.spec);assert.equal(received.length,0);assert.match(feedback(),/^SC1-[0-9A-F]{8}:2$/);
 const code=feedback();a.log=[];a.options.dropData=()=>false;
 await assert.rejects(sender.send(file('wrong.bin',bytes),options.spec,code),/不匹配/);
 assert.equal(a.log.length,0);
 await sender.send(source,options.spec,code);
 assert.deepEqual(a.log.map(x=>x.index),Array.from({length:16},(_,i)=>i+16));
 assert.equal(received.length,1);assert.deepEqual(Uint8Array.from(received[0].content),bytes);
 assert.equal(feedback(),'');assert.equal(b.log.length,0);
});
test('simplex cancellation during file loading prevents playback',async t=>{
 const {a,sender,received}=await simplexPair(t);let loaded;
 const ready=new Promise(resolve=>{loaded=resolve;});let resume;
 const source={name:'delayed.bin',size:1,arrayBuffer:()=>{loaded();return new Promise(resolve=>{resume=resolve;});}};
 const sending=assert.rejects(sender.send(source,options.spec),/取消/);
 await ready;await sender.stop();resume(Uint8Array.of(1).buffer);await sending;
 assert.equal(a.log.length,0);assert.equal(received.length,0);assert.equal(sender.active,null);
});
test('simplex file CRC failure requires replay before exposing a download and sends no reply',async t=>{
 const {a,b,sender,received,statuses}=await simplexPair(t);
 const deliver=a.deliver.bind(a);a.deliver=packet=>{packet.block[packet.block.length-1]^=1;deliver(packet);};
 await sender.send(file('corrupt.bin',Uint8Array.of(1)),options.spec);
 assert.equal(received.length,0);assert.ok(statuses.some(s=>s.includes('校验失败')));assert.equal(b.log.length,0);
 a.deliver=deliver;await sender.send(file('corrupt.bin',Uint8Array.of(1)),options.spec);
 assert.equal(received.length,1);assert.deepEqual([...received[0].content],[1]);assert.equal(b.log.length,0);
});

test('transfer estimates cover both peers, pause through feedback loss and clear on completion',async t=>{
 let losses=2;const {client,server}=await pair(t,{}, {dropControl:()=>losses-->0});
 const clientEvents=[],serverEvents=[];client.onEstimate=e=>clientEvents.push(e);server.onEstimate=e=>serverEvents.push(e);
 await client.transact('put',options,file('eta.bin',new Uint8Array(2000)));
 for(const events of [clientEvents,serverEvents]){
  assert.ok(events.some(e=>e?.kind==='transfer'&&Number.isFinite(e.seconds)&&e.seconds>0));
  assert.ok(events.some(e=>e?.state?.includes('确认')));assert.equal(events.at(-1),null);
 }
 const paused=clientEvents.findIndex(e=>e?.state?.includes('等待对端应答'));
 assert.ok(paused>=0);assert.ok(clientEvents.slice(paused+1).some(e=>e?.state?.includes('数据已确认')));
});
test('cancelled negotiation clears its estimate without reporting completion',async t=>{
 const {client,a}=await pair(t),events=[];client.onEstimate=e=>events.push(e);
 const original=a.sendData.bind(a);let cancel=false;
 a.sendData=async(...args)=>{if(!cancel){cancel=true;await client.cancel();}return original(...args);};
 await assert.rejects(client.negotiate());assert.equal(events.at(-1),null);
 assert.ok(events.some(e=>e?.kind==='probe'&&Number.isFinite(e.seconds)));
});

test('quick 4096-QAM negotiation passes full verification through actual waveforms',async t=>{
 const {client}=await pair(t,{wave:true},{wave:true});const result=await client.negotiate();
 for(const direction of ['upload','download']){
  assert.equal(result[direction].options.spec.mode,8);assert.equal(result[direction].received,4);
 }
});
for(const mode of [6,7,8])test('simplex sends and receives QAM mode '+mode+' through actual waveforms',async t=>{
 const {sender,receiver,received,b}=await simplexPair(t,{wave:true});
 const spec={...options.spec,mode,fec:3};await receiver.stop();await receiver.listen(spec);
 const bytes=Uint8Array.from({length:1700},(_,i)=>i%251);
 await sender.send(file('qam.bin',bytes),spec);
 assert.equal(received.length,1);assert.deepEqual(Uint8Array.from(received[0].content),bytes);assert.equal(b.log.length,0);
});

test('both tuning modes retain initial 16-block windows at their verification thresholds',async()=>{
 const {api}=environment();
 for(const thorough of [false,true]){
  const tuner=new api.AutoNegotiator(async(_spec,count)=>({up:count,down:count===8?7:count,count}),()=>{},new AbortController().signal);
  const result=await tuner.run(22000,thorough);
  assert.equal(result.upload.options.window,16);assert.equal(result.download.options.window,16);
  assert.equal(result.download.received,thorough?7:4);assert.equal(result.download.options.adaptive,true);
 }
});
for(const op of ['put','get'])test(op+' keeps 16-block windows with 5–15% loss and missing feedback',async t=>{
 const lost=new Set();let lostReplies=3;
 const senderOptions={dropData:index=>{if(index%19===0&&!lost.has(index)){lost.add(index);return true;}return false;}};
 const receiverOptions={dropControl:frame=>['report','complete'].includes(frame.kind)&&lostReplies-->0};
 const {client,files,a,b}=await pair(t,op==='put'?senderOptions:receiverOptions,op==='put'?receiverOptions:senderOptions);
 const bytes=Uint8Array.from({length:600000},(_,i)=>i%251);files.files.set('large-window.bin',bytes);
 const result=await client.transact(op,{...options,window:16},op==='put'?file('large-window.bin',bytes):'large-window.bin');
 assert.deepEqual(op==='put'?files.uploads.get('large-window.bin'):Uint8Array.from(result.content),bytes);
 const log=(op==='put'?a:b).log,polls=log.filter(x=>x.kind==='poll');
 assert.deepEqual([...new Set(polls.map(x=>x.frame.start))],[0,256,512]);
 assert.ok(polls.filter(x=>x.frame.start<512).every(x=>x.frame.size===256));
 const sends=new Map();for(const item of log.filter(x=>x.kind==='data'))sends.set(item.index,(sends.get(item.index)||0)+1);
 for(const [index,count] of sends)assert.equal(count,lost.has(index)?2:1,'only missing packets should be repeated');
 const next=log.findIndex(x=>x.kind==='data'&&x.index===256);
 for(const index of [...lost].filter(i=>i<256))assert.equal(log.slice(0,next).filter(x=>x.kind==='data'&&x.index===index).length,2);
});
test('manual small windows grow only when adaptation is enabled',async t=>{
 const {client,a}=await pair(t);const source=file('window.bin',new Uint8Array(400000));
 for(const adaptive of [false,true]){
  a.log=[];await client.transact('put',{...options,window:4,adaptive},source);
  const sizes=a.log.filter(x=>x.kind==='poll').map(x=>x.frame.size);
  assert.deepEqual(sizes.slice(0,3),adaptive?[64,64,128]:[64,64,64]);
 }
});

test('lost tuning response switches to guarded timing without replaying verified probe trains',async t=>{
 let lost=false;const {client,server,a,b}=await pair(t,{}, {dropMessage:m=>{
  if(m.method==='TUNE_PREPARE'&&!lost){lost=true;return true;}return false;
 }});
 const result=await client.negotiate();assert.equal(result.upload.received,4);assert.equal(result.download.received,4);
 const prepare=a.log.filter(x=>x.kind==='rpc'&&x.message.method==='TUNE_PREPARE');
 assert.deepEqual(prepare.map(x=>x.message.fast),[true,false]);
 for(const transport of [a,b]){
  const data=transport.log.filter(x=>x.kind==='data');assert.equal(data.length,4);
  assert.ok(data.every(x=>x.timing===undefined));
 }
 assert.equal(server.active,null);
});
test('binary tuning errors retain their full text in regular RPC and cleanly release sessions',async t=>{
 const {client,server,b}=await pair(t);const original=server.handleRequest.bind(server);
 server.handleRequest=async m=>{if(m.method==='TUNE_PREPARE')throw new Error('测试设备错误：'+ '详细原因'.repeat(30));return original(m);};
 await assert.rejects(client.negotiate(),/测试设备错误：详细原因/);
 assert.ok(b.log.some(x=>x.kind==='rpc'&&x.message.error&&!x.profile.short));
 assert.equal(client.active,null);assert.equal(server.active,null);
});
test('fast tuning does not shorten file data or bitmap feedback timing',async t=>{
 const {client,a,b}=await pair(t);const result=await client.negotiate();
 assert.ok(a.log.some(x=>x.kind==='data'&&x.timing?.lead===0.25));
 a.log=[];b.log=[];await client.transact('put',result.upload.options,file('standard.bin',new Uint8Array(1000)));
 assert.ok(a.log.filter(x=>x.kind==='data').every(x=>x.timing===undefined));
 assert.ok([...a.log,...b.log].filter(x=>x.kind==='rpc'&&!['CLOSE','CLOSE_FIN','CLOSE_ACK'].includes(x.message.method)).every(x=>!x.profile.short));
});

function blobFile(name,bytes){const blob=new Blob([bytes]);Object.defineProperty(blob,'name',{value:name});return blob;}
test('native file preparation reads bounded slices and remains cancellable',async()=>{
 const {api}=environment(),bytes=new Uint8Array(9*1024*1024+137),source=blobFile('streamed.bin',bytes);
 source.arrayBuffer=()=>{throw new Error('whole-file reads are forbidden');};
 const slice=source.slice.bind(source),reads=[];source.slice=(start,end)=>{reads.push(end-start);return slice(start,end);};
 const record=await api.prepareFile(source,source.name,new AbortController().signal);
 assert.ok(reads.length>=9);assert.ok(reads.every(n=>n<=1024*1024));
 assert.equal(record.length,10+new TextEncoder().encode(source.name).length+bytes.length);
 assert.equal((await record.readBlock(0)).length,api.PAYLOAD);
 const abort=new AbortController();source.slice=(start,end)=>{abort.abort();return slice(start,end);};
 await assert.rejects(api.prepareFile(source,source.name,abort.signal),/取消/);
});
test('upload and download above 64 MiB repair high packet indexes and retain large receipts as blobs',async t=>{
 let lost=false;const {client,files,a,b}=await pair(t,{dropData:i=>i===65536&&!lost&&(lost=true)});
 const bytes=Uint8Array.from({length:65*1024*1024+7},(_,i)=>i%251),source=blobFile('large.bin',bytes);
 let saved;
 files.receive=async(name,content)=>{assert.ok(content instanceof Blob);saved=content;return {received:name,size:content.size};};
 source.arrayBuffer=()=>{throw new Error('whole-file reads are forbidden');};
 await client.transact('put',{...options,window:16},source);
 assert.equal(saved.size,bytes.length);assert.deepEqual(new Uint8Array(await saved.arrayBuffer()),bytes);
 assert.equal(a.log.filter(x=>x.kind==='data'&&x.index===65536).length,2);
 assert.ok(a.log.some(x=>x.kind==='poll'&&x.frame.start===65536&&x.frame.count>65535));
 files.read=async()=>source;const downloaded=await client.transact('get',{...options,window:16},'large.bin');
 assert.ok(downloaded.content instanceof Blob);assert.deepEqual(new Uint8Array(await downloaded.content.arrayBuffer()),bytes);
 assert.ok(b.log.some(x=>x.kind==='data'&&x.index>65535));
});
test('simplex can send a native file above 8 MiB and repair it using its stable feedback code',async t=>{
 const {sender,receiver,a,received,feedback}=await simplexPair(t,{dropData:i=>i===8500});
 const source=blobFile('large-single.bin',new Uint8Array(9*1024*1024+3));source.arrayBuffer=()=>{throw new Error('whole-file reads are forbidden');};
 await sender.send(source,options.spec);assert.equal(received.length,0);const code=feedback();assert.match(code,/^SC1-/);
 a.options.dropData=()=>false;await sender.send(source,options.spec,code);
 assert.equal(received.length,1);assert.ok(received[0].content instanceof Blob);assert.equal(received[0].content.size,source.size);
 await receiver.stop();
});

test('waiting for server file preparation retries without duplicate reads and remains cancellable',async t=>{
 const {client,server,files}=await pair(t);let release,notice,reads=0;
 const gate=new Promise(resolve=>{release=resolve;}),waiting=new Promise(resolve=>{notice=resolve;});
 files.read=async()=>{reads++;await gate;return file('slow.bin',Uint8Array.of(1));};
 client.onStatus=text=>{if(text.includes('持续重试'))notice();};
 const task=assert.rejects(client.transact('get',options,'slow.bin'),/取消/);
 await waiting;await client.cancel();release();await task;
 await new Promise(resolve=>setTimeout(resolve,20));
 assert.equal(reads,1);assert.equal(client.active,null);assert.equal(server.active,null);assert.equal(server.answeringRequests.size,0);
});

for(const op of ['put','get','list','tune'])test(op+' closes with exactly four ordered messages and releases only after final ACK',async t=>{
 const {client,server,files,a,b}=await pair(t),order=[];
 files.files.set('close.bin',Uint8Array.of(1));
 for(const [transport,role] of [[a,'client'],[b,'server']]){
  const original=transport.sendMessage.bind(transport);
  transport.sendMessage=async(m,...args)=>{
   if(['CLOSE','CLOSE_FIN','CLOSE_ACK'].includes(m.method)){
    order.push([role,m.method,m.type]);assert.ok(server.active,'server released before step four');
   }
   return original(m,...args);
  };
 }
 if(op==='tune')await client.negotiate();else await client.transact(op,options,op==='put'?file('close.bin',Uint8Array.of(1)):op==='get'?'close.bin':null);
 assert.deepEqual(order,[['client','CLOSE','request'],['server','CLOSE','response'],['server','CLOSE_FIN','request'],['client','CLOSE_ACK','request']]);
 assert.equal(server.active,null);assert.equal(client.active,null);assert.equal(client.clientClosing,null);
});
for(const step of [1,2,3,4])test('four-way close recovers loss of step '+step+' without repeating file acceptance',async t=>{
 const {client,server,files,a,b}=await pair(t);let lost=0;
 const transport=step===1||step===4?a:b;
 transport.options.dropMessage=m=>{
  const match=step===1?m.method==='CLOSE'&&m.type==='request':step===2?m.method==='CLOSE'&&m.type==='response':step===3?m.method==='CLOSE_FIN':m.method==='CLOSE_ACK';
  if(!match)return false;
  if(step>=2)assert.ok(server.active?.closing,'pending close was discarded');
  return lost++<(step===2?1:5);
 };
 await client.transact('put',options,file('close-loss.bin',Uint8Array.of(1)));
 assert.ok(lost>=1);assert.equal(files.writes,1);assert.equal(server.active,null);assert.equal(client.active,null);
 if(step>=3)assert.ok(b.log.filter(x=>x.kind==='rpc'&&x.message.method==='CLOSE_FIN').length>=6);
});
test('server rejects premature or mismatched final ACK and close waiting remains cancellable',async t=>{
 const {client,server,a,b}=await pair(t);let notify;const repeating=new Promise(resolve=>{notify=resolve;});let missed=0;
 const original=b.sendMessage.bind(b);
 b.sendMessage=async(m,...args)=>{
  if(m.method==='CLOSE'&&m.type==='response'){
   await server.message({...m,type:'request',method:'CLOSE_ACK'});assert.ok(server.active,'premature ACK released server');
  }
  return original(m,...args);
 };
 a.options.dropMessage=m=>{
  if(m.method!=='CLOSE_ACK')return false;
  server.message({...m,rid:(m.rid+1)>>>0});server.message({...m,sid:'1111111111111111'});
  assert.ok(server.active?.closing);if(++missed===4)notify();return true;
 };
 const task=assert.rejects(client.transact('put',options,file('close-cancel.bin',Uint8Array.of(1))),/取消/);
 await repeating;assert.ok(server.active?.closing);assert.ok(client.active);
 await client.cancel();await task;
 assert.equal(server.active,null);assert.equal(client.clientClosing,null);
 const count=b.log.length;await new Promise(resolve=>setTimeout(resolve,40));assert.equal(b.log.length,count,'close retry timer leaked');
});
test('a late FIN can be acknowledged by a replacement client node without affecting a new server session',async t=>{
 const {api,client,server,a,b}=await pair(t);await client.transact('list',options);
 const fin=b.log.find(x=>x.kind==='rpc'&&x.message.method==='CLOSE_FIN').message;
 await client.stop();const replacement=new api.SoundNode({role:'client',transport:a,rpcTimeout:10,retryDelay:1});t.after(()=>replacement.stop());
 await replacement.start();const current=server.newSession('1122334455667788',options);server.active=current;
 const before=a.log.filter(x=>x.kind==='rpc'&&x.message.method==='CLOSE_ACK').length;
 await replacement.message(fin);
 assert.equal(a.log.filter(x=>x.kind==='rpc'&&x.message.method==='CLOSE_ACK').length,before+1);
 assert.equal(server.active,current);
});
test('a lost tuning close ACK switches retries and final acknowledgements to guarded timing',async t=>{
 const {client,server,a,b}=await pair(t);let lost=false;
 a.options.dropMessage=m=>m.method==='CLOSE_ACK'&&!lost&&(lost=true);
 await client.negotiate();
 const fins=b.log.filter(x=>x.kind==='rpc'&&x.message.method==='CLOSE_FIN');
 const acks=a.log.filter(x=>x.kind==='rpc'&&x.message.method==='CLOSE_ACK');
 assert.equal(fins.length,2);assert.equal(acks.length,2);
 assert.equal(fins[0].message.fast,true);assert.equal(fins[1].message.fast,false);
 assert.equal(acks[1].message.fast,false);assert.equal(server.active,null);
});
test('verified download CLOSE stops a pending final query when COMPLETE was lost',async t=>{
 const {client,server,files,a,b}=await pair(t);let lost=0;
 files.files.set('final.bin',Uint8Array.of(4,5,6));
 a.options.dropControl=f=>{if(f.kind==='complete'){lost++;return true;}return false;};
 const result=await client.transact('get',options,'final.bin');
 assert.deepEqual(Uint8Array.from(result.content),Uint8Array.of(4,5,6));assert.ok(lost>0);
 assert.equal(server.active,null);assert.equal(server.pollWait,null);
 const count=b.log.length;await new Promise(resolve=>setTimeout(resolve,40));assert.equal(b.log.length,count);
});

async function fullPair(t,a={},b={}) {return pair(t,{duplex:'full',...a},{duplex:'full',...b});}
for(const op of ['put','get','list'])test('full duplex '+op+' acknowledges each packet without polling',async t=>{
 const {client,server,files,a,b}=await fullPair(t);
 const bytes=Uint8Array.from({length:6000},(_,i)=>i%251);files.files.set('duplex.bin',bytes);
 const result=await client.transact(op,{spec:options.spec,adaptive:true},op==='put'?file('duplex.bin',bytes):op==='get'?'duplex.bin':null);
 if(op==='put')assert.deepEqual(files.uploads.get('duplex.bin'),bytes);
 if(op==='get')assert.deepEqual(Uint8Array.from(result.content),bytes);
 if(op==='list')assert.equal(result[0].path,'duplex.bin');
 const tx=op==='put'?a:b,rx=op==='put'?b:a;
 assert.equal(tx.log.filter(x=>x.kind==='data').length,rx.log.filter(x=>['ack','complete'].includes(x.kind)).length);
 assert.ok(rx.log.some(x=>x.kind==='complete'));assert.ok(!a.log.concat(b.log).some(x=>['poll','report'].includes(x.kind)));
 const hello=a.log.find(x=>x.message?.method==='HELLO').message.params;
 assert.equal(hello.duplex,'full');assert.equal(hello.window,undefined);
 assert.equal(client.active,null);assert.equal(server.active,null);
});
test('full duplex data and per-packet ACK pass real waveform encoding in both directions',async t=>{
 const {client,files,a,b}=await fullPair(t,{wave:true},{wave:true});
 const bytes=Uint8Array.from({length:800},(_,i)=>i%251);files.files.set('wave.bin',bytes);
 await client.transact('put',options,file('wave.bin',bytes));
 assert.deepEqual(files.uploads.get('wave.bin'),bytes);
 const result=await client.transact('get',options,'wave.bin');assert.deepEqual(Uint8Array.from(result.content),bytes);
 for(const entry of [...a.log,...b.log].filter(x=>x.kind!=='data')){
  assert.equal(entry.profile.spec.low,2000);assert.equal(entry.profile.spec.high,8000);
 }
});
test('full duplex selectively retries lost data, ACK and final receipt without duplicate writes',async t=>{
 let dataLoss=2,ackLoss=2,completeLoss=1;
 const {client,files,a,b}=await fullPair(t,{dropData:i=>i===7&&dataLoss-->0},
  {dropControl:f=>f.kind==='ack'&&f.start===0&&ackLoss-->0||f.kind==='complete'&&completeLoss-->0});
 const bytes=new Uint8Array(18000);await client.transact('put',options,file('loss.bin',bytes));
 assert.deepEqual(files.uploads.get('loss.bin'),bytes);assert.equal(files.writes,1);
 assert.ok(a.log.filter(x=>x.kind==='data'&&x.index===7).length>=3);
 assert.ok(a.log.filter(x=>x.kind==='data'&&x.index===0).length>=3);
 assert.equal(a.log.filter(x=>x.kind==='data'&&x.index===1).length,1);
 assert.ok(b.log.filter(x=>x.kind==='complete').length>=2);
 assert.ok(a.log.some(x=>x.kind==='data'&&x.index===7&&x.profile.mode===0));
});
test('full duplex pipelines a bounded flight and accepts reordered ACKs only for matching packets',async t=>{
 const {client,files,a,b}=await fullPair(t);client.rpcTimeout=1000;
 let ready;const blocked=new Promise(resolve=>{ready=resolve;}),held=[];
 b.options.dropControl=f=>{if(f.kind==='ack'){held.push(f);if(held.length===8)ready();return true;}return false;};
 const task=client.transact('put',options,file('pipeline.bin',new Uint8Array(18000)));
 await blocked;assert.equal(a.log.filter(x=>x.kind==='data').length,8);
 const sender=client.active.sender,first=held[0];
 for(const bad of [{...first,id:first.id^1},{...first,count:first.count+1},{...first,seq:first.seq+1},{...first,start:9,seq:9},{...first,received:0}])b.deliver({...bad,control:true});
 assert.equal(sender.known,0);assert.equal(sender.inflight.size,8);
 b.options.dropControl=null;
 for(const frame of held.reverse()){b.deliver({...frame,control:true});b.deliver({...frame,control:true});}
 assert.equal(sender.known,8);await task;assert.equal(files.writes,1);
});
test('full duplex waits for file acceptance before final ACK and reports acceptance failure',async t=>{
 const {client,files,b}=await fullPair(t);let accept,entered;
 const gate=new Promise(resolve=>{accept=resolve;}),started=new Promise(resolve=>{entered=resolve;});
 const original=files.receive.bind(files);files.receive=async(...args)=>{entered();await gate;return original(...args);};
 const task=client.transact('put',options,file('save.bin',new Uint8Array(900)));
 await started;assert.equal(b.log.some(x=>x.kind==='complete'),false);accept();await task;
 files.receive=async()=>{throw new Error('quota exhausted');};
 await assert.rejects(client.transact('put',options,file('fail.bin',new Uint8Array(900))),/校验或保存失败/);
 assert.equal(files.writes,1);assert.ok(b.log.some(x=>x.kind==='reject'));
});
test('full duplex ACK outage remains cancellable with no outstanding waiter',async t=>{
 const {client,server,b}=await fullPair(t,{}, {dropControl:()=>true});
 let ready;const waiting=new Promise(resolve=>{ready=resolve;});client.onStatus=text=>{if(text.includes('逐包 ACK'))ready();};
 const task=client.transact('put',options,file('cancel.bin',new Uint8Array(20000)));
 const rejected=assert.rejects(task,/取消/);await waiting;const sender=client.active.sender;
 await client.cancel();await rejected;assert.equal(sender.wake,null);assert.equal(client.active,null);assert.equal(server.active,null);
 assert.ok(b.log.some(x=>x.kind==='ack'));
});
test('full duplex probes overlap in both directions and collect statistics after both trains',async t=>{
 const {client,server,a,b}=await fullPair(t);let release,arrivals=0,overlap=false;
 const gate=new Promise(resolve=>{release=resolve;});
 for(const transport of [a,b]) {
  const original=transport.sendData.bind(transport);
  transport.sendData=async(...args)=>{arrivals++;if(arrivals===2){overlap=true;release();}await gate;return original(...args);};
 }
 const result=await client.negotiate();
 assert.equal(overlap,true);assert.equal(result.upload.received,4);assert.equal(result.download.received,4);
 assert.equal(result.upload.options.duplex,'full');assert.equal(result.upload.options.window,undefined);
 assert.equal(a.log.filter(x=>x.kind==='data').length,4);assert.equal(b.log.filter(x=>x.kind==='data').length,4);
 assert.ok(a.log.some(x=>x.message?.method==='TUNE_RESULT'));assert.equal(server.active,null);
});
test('full duplex lost probe responses do not replay probe trains',async t=>{
 const lost=new Set();const {client,a,b}=await fullPair(t,{}, {dropMessage:m=>{
  if(m.type==='response'&&['TUNE_DOWN','TUNE_RESULT'].includes(m.method)&&!lost.has(m.method)){lost.add(m.method);return true;}return false;
 }});
 const result=await client.negotiate();assert.equal(result.upload.received,4);assert.equal(result.download.received,4);
 assert.equal(lost.size,2);assert.equal(a.log.filter(x=>x.kind==='data').length,4);assert.equal(b.log.filter(x=>x.kind==='data').length,4);
});
for(const [c,s] of [['full','half'],['half','full']])test('mismatched '+c+'/'+s+' modes reject transfer and tuning before sending data',async t=>{
 const {client,server,a,b}=await pair(t,{duplex:c},{duplex:s});
 await assert.rejects(client.transact('put',options,file('mode.bin',new Uint8Array(1))),/模式不一致/);
 await assert.rejects(client.negotiate(),/模式不一致/);
 assert.equal(server.active,null);assert.ok(!a.log.concat(b.log).some(x=>x.kind==='data'));
});

test('full duplex rejects an invalid whole-file CRC without acknowledging completion',async t=>{
 const {client,files,a,b}=await fullPair(t);const deliver=a.deliver.bind(a);
 a.deliver=p=>{if(p.block&&!p.message&&!p.control&&p.index===1){p={...p,block:Uint8Array.from(p.block)};p.block[0]^=1;}deliver(p);};
 await assert.rejects(client.transact('put',options,file('corrupt.bin',new Uint8Array(1600))),/校验或保存失败/);
 assert.equal(files.writes,0);assert.ok(b.log.some(x=>x.kind==='reject'));assert.equal(b.log.some(x=>x.kind==='complete'),false);
});
test('full duplex download CLOSE recovers a lost final ACK and stops the sender',async t=>{
 const {client,server,files,b}=await fullPair(t,{dropControl:f=>f.kind==='complete'});
 files.files.set('close.bin',new Uint8Array(800));await client.transact('get',options,'close.bin');
 assert.equal(server.active,null);const before=b.log.length;
 await new Promise(resolve=>setTimeout(resolve,40));assert.equal(b.log.length,before);
});
test('full duplex detailed tuning validates independent direction profiles without query windows',async t=>{
 const {client}=await fullPair(t,{dropData:(_i,p)=>p.mode>2},{dropData:(_i,p)=>p.mode>4});
 const result=await client.negotiate({thorough:true});
 for(const direction of ['upload','download']){assert.ok(result[direction].received>=7);assert.equal(result[direction].options.duplex,'full');assert.equal(result[direction].options.window,undefined);}
 assert.ok(result.upload.options.spec.mode<=2);assert.ok(result.download.options.spec.mode<=4);
});

for(const mode of [7,8])for(const adaptive of [false,true])test('full duplex QAM mode '+mode+' waveform transfer retries with '+(adaptive?'adaptive fallback':'fixed modulation'),async t=>{
 let lost=false;
 const {client,files,a,b}=await fullPair(t,{wave:true,dropData:(index,profile)=>{
  if(index!==1)return false;
  if(adaptive)return profile.mode!==0;
  if(!lost){lost=true;return true;}return false;
 }},{wave:true});
 const settings={...options,adaptive,spec:{...options.spec,mode,fec:3}},bytes=Uint8Array.from({length:1800},(_,i)=>i%251);
 await client.transact('put',settings,file('1024qam.bin',bytes));assert.deepEqual(files.uploads.get('1024qam.bin'),bytes);
 const modes=a.log.filter(x=>x.kind==='data'&&x.index===1).map(x=>x.profile.mode);
 assert.deepEqual(modes,adaptive?[8,7,6,5,4,2,0].filter(value=>value<=mode):[mode,mode]);
 files.files.set('1024qam.bin',bytes);
 const result=await client.transact('get',settings,'1024qam.bin');assert.deepEqual(Uint8Array.from(result.content),bytes);
 assert.ok(b.log.some(x=>x.kind==='data'&&x.profile.mode===mode));
 assert.equal(a.log.concat(b.log).some(x=>x.kind==='poll'),false);
});
test('full duplex automatic negotiation verifies 4096-QAM through actual waveforms',async t=>{
 const {client}=await fullPair(t,{wave:true},{wave:true});const result=await client.negotiate();
 for(const direction of ['upload','download']){assert.equal(result[direction].options.spec.mode,8);assert.equal(result[direction].received,4);}
});

for(const duplex of ['half','full'])for(const thorough of [false,true])test(duplex+' '+(thorough?'detailed':'quick')+' negotiation leaves local manual/off filter settings unchanged and sends no noise requests',async t=>{
 const {client,server,a,b}=await pair(t,{duplex},{duplex});
 const manual=Object.freeze({mode:'manual',frequency:450}),off=Object.freeze({mode:'off',frequency:300});
 a.highpass=manual;b.highpass=off;
 const result=await client.negotiate({thorough});
 assert.equal(a.highpass,manual);assert.equal(b.highpass,off);
 assert.equal(result.noise,undefined);
 for(const transport of [a,b]){
  assert.ok(transport.log.some(x=>x.kind==='data'));
  assert.equal(transport.log.some(x=>x.message?.method?.startsWith('NOISE_')),false);
  for(const entry of transport.log.filter(x=>x.message?.method==='TUNE_BEGIN')){
   assert.equal(entry.message.params?.noise,undefined);assert.equal(entry.message.data?.noise,undefined);
  }
 }
 assert.equal(result.upload.received,thorough?8:4);assert.equal(result.download.received,thorough?8:4);
 assert.equal(client.active,null);assert.equal(server.active,null);
});

for(const thorough of [false,true])for(const shortest of [5,4,0])test((thorough?'detailed':'quick')+' negotiation selects verified prefix '+shortest+' when shorter prefixes fail',async()=>{
 const {api}=environment(),seen=new Set(),ratios=[1/8,1/4,3/8,1/2,1/16,1/32];
 const tuner=new api.AutoNegotiator(async(spec,count)=>{
  seen.add(spec.cp);
  // Detailed search rejects short prefixes during screening; quick search also
  // exercises the case where screening passes but final verification fails.
  const received=(thorough||count===4)&&ratios[spec.cp]<ratios[shortest]?0:count;
  return {up:received,down:received,count};
 },()=>{},new AbortController().signal);
 const result=await tuner.run(22000,thorough);
 for(const direction of ['upload','download']) {
  assert.equal(result[direction].options.spec.cp,shortest);
  assert.equal(result[direction].received,thorough?8:4);
 }
 assert.ok(seen.has(5));if(shortest!==5)assert.ok(seen.has(4));
});
for(const duplex of ['half','full'])for(const cp of [4,5])test(duplex+' uploads and downloads using short prefix '+cp+' through waveforms',async t=>{
 const {client,files,a,b}=await pair(t,{duplex,wave:true},{duplex,wave:true});
 const settings={...options,duplex,adaptive:false,spec:{...options.spec,fft:512,mode:8,cp}},bytes=Uint8Array.from({length:1200},(_,i)=>i%251);
 await client.transact('put',settings,file('prefix.bin',bytes));assert.deepEqual(files.uploads.get('prefix.bin'),bytes);
 files.files.set('prefix.bin',bytes);
 const result=await client.transact('get',settings,'prefix.bin');assert.deepEqual(Uint8Array.from(result.content),bytes);
 for(const transport of [a,b])assert.ok(transport.log.filter(x=>x.kind==='data').every(x=>x.profile.spec.cp===cp));
});
for(const cp of [4,5])test('simplex sends short prefix '+cp+' through waveforms with no feedback',async t=>{
 const {sender,receiver,received,b}=await simplexPair(t,{wave:true});
 const spec={...options.spec,fft:512,mode:8,cp};await receiver.stop();await receiver.listen(spec);
 const bytes=Uint8Array.from({length:1200},(_,i)=>i%251);await sender.send(file('prefix.bin',bytes),spec);
 assert.equal(received.length,1);assert.deepEqual(Uint8Array.from(received[0].content),bytes);assert.equal(b.log.length,0);
});

async function cancellingTransfer(t,duplex='half',op='put',wave=false){
 const p=await pair(t,{duplex,wave},{duplex,wave});
 let ready;const started=new Promise(resolve=>{ready=resolve;});
 const transport=op==='get'?p.b:p.a;
 transport.sendData=async(_record,_info,_indexes,_profile,signal)=>{
  assert.equal(signal.aborted,false);ready();
  await new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(new Error('传输已取消。')),{once:true}));
 };
 p.files.files.set('cancel.bin',new Uint8Array(1200));
 const task=op==='tune'?p.client.negotiate():p.client.transact(op,options,op==='get'?'cancel.bin':file('cancel.bin',new Uint8Array(1200)));
 const rejected=assert.rejects(task,/取消/);await started;
 return {...p,rejected};
}
for(const duplex of ['half','full'])for(const side of ['client','server'])for(const op of ['put','get','tune'])test(duplex+' '+side+' cancels '+op+' with four ordered messages and no successful completion',async t=>{
 const {client,server,files,a,b,rejected}=await cancellingTransfer(t,duplex,op);
 const initiator=side==='client'?client:server,responder=side==='client'?server:client,order=[];
 const localSession=initiator.active,remoteSession=responder.active;
 for(const [transport,role] of [[a,'client'],[b,'server']]){
  const send=transport.sendMessage.bind(transport);
  transport.sendMessage=async(m,...args)=>{
   if(['ABORT','ABORT_FIN','ABORT_ACK'].includes(m.method)){
    order.push([role,m.method,m.type]);
    assert.ok(initiator.active);assert.ok(responder.active,'peer released before final cancellation ACK');
    if(m.method==='ABORT_ACK')assert.equal(remoteSession.abort.signal.aborted,true);
   }
   return send(m,...args);
  };
 }
 await initiator.cancel();await rejected;
 const peer=side==='client'?'server':'client';
 assert.deepEqual(order,[[side,'ABORT','request'],[peer,'ABORT','response'],[peer,'ABORT_FIN','request'],[side,'ABORT_ACK','request']]);
 assert.equal(localSession.status,'cancelled');assert.equal(remoteSession.status,'cancelled');
 assert.equal(client.active,null);assert.equal(server.active,null);assert.equal(files.writes,0);
 assert.equal(client.pending.size,0);assert.equal(server.pending.size,0);
});
for(const duplex of ['half','full'])for(const side of ['client','server'])for(const step of [1,2,3,4])test(duplex+' '+side+' cancellation recovers lost handshake step '+step,async t=>{
 const {client,server,a,b,rejected}=await cancellingTransfer(t,duplex);
 const initiator=side==='client'?client:server,origin=side==='client'?a:b,peer=side==='client'?b:a;
 let lost=0;
 (step===1||step===4?origin:peer).options.dropMessage=m=>{
  const match=step===1?m.method==='ABORT'&&m.type==='request':step===2?m.method==='ABORT'&&m.type==='response':step===3?m.method==='ABORT_FIN':m.method==='ABORT_ACK';
  if(!match)return false;
  return lost++<(step===2?1:5);
 };
 await initiator.cancel();await rejected;
 assert.ok(lost>0);assert.equal(client.active,null);assert.equal(server.active,null);
 const requests=origin.log.filter(x=>x.message?.method==='ABORT');
 assert.equal(new Set(requests.map(x=>x.message.rid)).size,1);
 const before=a.log.length+b.log.length;await new Promise(resolve=>setTimeout(resolve,45));
 assert.equal(a.log.length+b.log.length,before,'cancellation retry timers leaked');
});
for(const side of ['client','server'])test(side+' cancellation rejects premature and mismatched final acknowledgements',async t=>{
 const {client,server,a,b,rejected}=await cancellingTransfer(t);
 const initiator=side==='client'?client:server,responder=side==='client'?server:client,peer=side==='client'?b:a,origin=side==='client'?a:b;
 const send=peer.sendMessage.bind(peer);let premature=false,mismatch=false;
 peer.sendMessage=async(m,...args)=>{
  if(m.method==='ABORT'&&m.type==='response'){
   await responder.message({...m,type:'request',method:'ABORT_ACK'});premature=true;
   assert.equal(responder.active.cancellation.done,false);
  }
  return send(m,...args);
 };
 origin.options.dropMessage=m=>{
  if(m.method==='ABORT_ACK'&&!mismatch){
   mismatch=true;responder.message({...m,rid:(m.rid+1)>>>0});responder.message({...m,sid:'1111111111111111'});
   assert.equal(responder.active.cancellation.done,false);return true;
  }return false;
 };
 await initiator.cancel();await rejected;assert.ok(premature&&mismatch);assert.equal(responder.active,null);
});
for(const duplex of ['half','full'])test(duplex+' simultaneous cancellation completes both handshakes without deadlock',async t=>{
 const {client,server,a,b,rejected}=await cancellingTransfer(t,duplex);let sent=0,release;
 const barrier=new Promise(resolve=>{release=resolve;});
 for(const transport of [a,b]){
  const send=transport.sendMessage.bind(transport);
  transport.sendMessage=async(m,...args)=>{
   if(m.method==='ABORT'&&m.type==='request'){if(++sent===2)release();await barrier;}
   return send(m,...args);
  };
 }
 await Promise.all([client.cancel(),server.cancel()]);await rejected;
 for(const transport of [a,b])for(const method of ['ABORT_FIN','ABORT_ACK'])assert.ok(transport.log.some(x=>x.message?.method===method));
 assert.equal(client.active,null);assert.equal(server.active,null);
});
test('repeated cancel joins the same handshake and force stop clears an unresponsive peer wait',async t=>{
 const {client,server,a,b,rejected}=await cancellingTransfer(t);let ready;
 const waiting=new Promise(resolve=>{ready=resolve;});let missed=0;const statuses=[];
 client.onStatus=s=>statuses.push(s);b.options.dropMessage=m=>{
  if(m.method==='ABORT_FIN'){if(++missed===4)ready();return true;}return false;
 };
 const first=client.cancel(),second=client.cancel();await waiting;
 assert.equal(client.active.status,'cancelled');assert.equal(server.active.status,'cancelled');
 assert.equal(new Set(a.log.filter(x=>x.message?.method==='ABORT').map(x=>x.message.rid)).size,1);
 await client.stop();await server.stop();await Promise.all([first,second,rejected]);
 assert.equal(statuses.some(s=>s.includes('四次挥手完成')),false);
 const before=a.log.length+b.log.length;await new Promise(resolve=>setTimeout(resolve,45));assert.equal(a.log.length+b.log.length,before);
});
for(const duplex of ['half','full'])test(duplex+' server force cancellation preserves listening and accepts the next request',async t=>{
 const {client,server,files,a,b,rejected}=await cancellingTransfer(t,duplex);
 b.options.dropMessage=m=>m.method==='ABORT';
 const s=server.active,cancelling=server.cancel();
 server.forceCancel();await cancelling;
 assert.equal(server.running,true);assert.equal(b.started,true);assert.equal(server.active,null);
 assert.equal(s.abort.signal.aborted,true);assert.equal(s.cancellation.abort.signal.aborted,true);
 assert.equal(server.estimateValue,null);assert.equal(b.profiles.length,2);
 await client.stop();await rejected;
 const before=b.log.length;await new Promise(resolve=>setTimeout(resolve,45));
 assert.equal(b.log.length,before,'force cancellation left a retry timer running');
 // Delayed traffic from the old session must not acquire the server again.
 const hello=a.log.find(x=>x.message?.method==='HELLO').message;
 await server.message(hello);assert.equal(server.active,null);assert.equal(b.log.length,before);
 b.options.dropMessage=null;
 const received=await client.transact('get',options,'cancel.bin');
 assert.deepEqual(Uint8Array.from(received.content),files.files.get('cancel.bin'));
 assert.equal(server.running,true);assert.equal(b.started,true);assert.equal(server.active,null);
});
test('server force cancellation retains received prefix for a later resumed upload',async t=>{
 const {client,server,files,a,b}=await pair(t);
 const bytes=Uint8Array.from({length:100000},(_,i)=>i%251),source=file('forced-resume.bin',bytes);
 let ready;const prefix=new Promise(resolve=>{ready=resolve;});
 server.onProgress=p=>{if(p.sent>=32)ready();};a.options.dropData=i=>i>=32;
 const rejected=assert.rejects(client.transact('put',options,source),/取消|aborted/);
 await prefix;
 // The server is the responder, waiting for a final ACK which never arrives.
 a.options.dropMessage=m=>m.method==='ABORT_ACK';
 const cancellation=client.cancel();
 for(let i=0;i<100&&!server.active?.cancellation;i++)await new Promise(resolve=>setTimeout(resolve,1));
 assert.ok(server.active?.cancellation);
 server.forceCancel();await client.stop();await Promise.all([cancellation,rejected]);
 assert.equal(server.resumeStore.list()[0].nextBlock,3);
 assert.equal(server.running,true);assert.equal(b.started,true);
 a.options.dropData=null;a.options.dropMessage=null;a.log=[];
 await client.transact('put',{...options,startBlock:3},source);
 assert.equal(a.log.find(x=>x.kind==='data').index,32);
 assert.deepEqual(files.uploads.get(source.name),bytes);assert.equal(server.resumeStore.list().length,0);
});
for(const side of ['client','server'])test(side+' cancellation handshake survives actual waveform encoding',async t=>{
 const {client,server,rejected}=await cancellingTransfer(t,'full','put',true);
 await (side==='client'?client:server).cancel();await rejected;
 assert.equal(client.active,null);assert.equal(server.active,null);
});
for(const side of ['client','server'])test('late cancellation FIN is answered by a replacement '+side+' without disturbing its new session',async t=>{
 const {api,client,server,a,b,rejected}=await cancellingTransfer(t);
 const initiator=side==='client'?client:server,transport=side==='client'?a:b,peer=side==='client'?b:a;
 await initiator.cancel();await rejected;
 const fin=peer.log.find(x=>x.message?.method==='ABORT_FIN').message;await initiator.stop();
 const replacement=new api.SoundNode({role:side,transport,rpcTimeout:10,retryDelay:1});t.after(()=>replacement.stop());await replacement.start();
 const fresh=replacement.newSession('aaaabbbbccccdddd',options);replacement.active=fresh;
 const before=transport.log.filter(x=>x.message?.method==='ABORT_ACK').length;
 await replacement.message(fin);
 assert.equal(transport.log.filter(x=>x.message?.method==='ABORT_ACK').length,before+1);
 assert.equal(replacement.active,fresh);assert.equal(fresh.abort.signal.aborted,false);
});
test('late file acceptance cannot turn a cancelled session back into successful completion',async t=>{
 const {client,server,files}=await pair(t);let ready,release;
 const started=new Promise(resolve=>{ready=resolve;}),gate=new Promise(resolve=>{release=resolve;});
 files.receive=async()=>{ready();await gate;return {received:'slow.bin'};};
 const rejected=assert.rejects(client.transact('put',options,file('slow.bin',Uint8Array.of(1))),/取消/);
 await started;const s=server.active;await server.cancel();await rejected;release();await s.save;
 assert.equal(s.status,'cancelled');assert.equal(server.active,null);
});

for(const duplex of ['half','full'])for(const op of ['put','get'])test(duplex+' '+op+' lowers subsequent new packets under sustained loss and recovers after clean traffic',async t=>{
 const {client,server,files,a,b}=await pair(t,{duplex},{duplex}),sender=op==='put'?a:b,seen=new Map(),statuses=[];
 (op==='put'?client:server).onStatus=text=>statuses.push(text);
 sender.options.dropData=index=>{const n=seen.get(index)||0;seen.set(index,n+1);return n===0&&index<160;};
 const bytes=Uint8Array.from({length:600*1024},(_,i)=>i%251),settings={...options,spec:{...options.spec,mode:8,cp:5,fec:3}};
 files.files.set('changing.bin',bytes);
 const result=await client.transact(op,settings,op==='put'?file('changing.bin',bytes):'changing.bin');
 assert.deepEqual(op==='put'?files.uploads.get('changing.bin'):Uint8Array.from(result.content),bytes);
 const first=new Map();for(const entry of sender.log.filter(x=>x.kind==='data'))if(!first.has(entry.index))first.set(entry.index,entry.profile);
 assert.equal(first.get(0).mode,8);assert.ok([...first.values()].some(p=>p.mode===7));assert.ok([...first.values()].some(p=>p.mode<=6));
 assert.deepEqual({...first.get(599).spec},settings.spec,'recovery restores the original prefix and FEC as well as modulation');
 assert.ok(statuses.some(text=>text.includes('自动降档')));assert.ok(statuses.some(text=>text.includes('自动升档')));
 for(const p of first.values()){assert.equal(p.spec.low,settings.spec.low);assert.equal(p.spec.high,settings.spec.high);assert.equal(p.spec.fft,settings.spec.fft);}
 // Every repair is at least as robust as that packet's previous attempt,
 // even if new packets have since recovered to a higher rate.
 const previous=new Map(),rank=[8,7,6,5,4,2,0];
 for(const entry of sender.log.filter(x=>x.kind==='data')){
  if(previous.has(entry.index))assert.ok(rank.indexOf(entry.profile.mode)>=previous.get(entry.index));
  previous.set(entry.index,rank.indexOf(entry.profile.mode));
 }
});
for(const duplex of ['half','full'])test(duplex+' disabled adaptation holds new packets and repairs at the chosen rate despite sustained loss',async t=>{
 const {client,files,a}=await pair(t,{duplex},{duplex}),seen=new Set();
 a.options.dropData=index=>{if(index<80&&!seen.has(index)){seen.add(index);return true;}return false;};
 const bytes=new Uint8Array(200*1024),settings={...options,adaptive:false,spec:{...options.spec,mode:7,cp:4,fec:3}};
 await client.transact('put',settings,file('fixed.bin',bytes));assert.deepEqual(files.uploads.get('fixed.bin'),bytes);
 assert.ok(a.log.filter(x=>x.kind==='data').every(x=>JSON.stringify(x.profile.spec)===JSON.stringify(settings.spec)));
});
for(const duplex of ['half','full'])test(duplex+' many repairs of one packet do not masquerade as widespread packet loss',async t=>{
 let losses=40;const {client,files,a}=await pair(t,{duplex,dropData:index=>index===5&&losses-->0},{duplex});
 const bytes=new Uint8Array(100*1024),settings={...options,spec:{...options.spec,mode:8,cp:5,fec:3}};
 await client.transact('put',settings,file('isolated.bin',bytes));assert.deepEqual(files.uploads.get('isolated.bin'),bytes);
 const first=new Map();for(const entry of a.log.filter(x=>x.kind==='data'))if(!first.has(entry.index))first.set(entry.index,entry.profile.mode);
 assert.ok([...first.values()].every(mode=>mode===8));assert.ok(a.log.some(x=>x.kind==='data'&&x.index===5&&x.profile.mode===0));
});
for(const duplex of ['half','full'])test(duplex+' adaptive new-packet rate changes and recovery decode through actual waveforms',async t=>{
 const {client,files,a}=await pair(t,{duplex,wave:true},{duplex,wave:true}),seen=new Set();
 a.options.dropData=index=>{if(index<64&&!seen.has(index)){seen.add(index);return true;}return false;};
 const bytes=Uint8Array.from({length:240*1024},(_,i)=>i%251),settings={...options,spec:{low:2000,high:22000,fft:512,cp:5,mode:5,fec:3}};
 await client.transact('put',settings,file('rate-wave.bin',bytes));assert.deepEqual(files.uploads.get('rate-wave.bin'),bytes);
 const first=new Map();for(const entry of a.log.filter(x=>x.kind==='data'))if(!first.has(entry.index))first.set(entry.index,entry.profile.mode);
 assert.equal(first.get(0),5);assert.ok([...first.values()].includes(4));assert.equal(first.get(239),5);
});

test('full duplex lost ACKs count once per original packet and recovery can restore the new-packet rate',async t=>{
 const lost=new Set(),{client,files,a}=await pair(t,{duplex:'full'},{duplex:'full',dropControl:frame=>{
  if(frame.kind==='ack'&&frame.start<64&&!lost.has(frame.start)){lost.add(frame.start);return true;}return false;
 }});
 const bytes=new Uint8Array(240*1024),settings={...options,spec:{...options.spec,mode:8,cp:5,fec:3}};
 await client.transact('put',settings,file('ack-rate.bin',bytes));assert.deepEqual(files.uploads.get('ack-rate.bin'),bytes);
 const first=new Map();for(const entry of a.log.filter(x=>x.kind==='data'))if(!first.has(entry.index))first.set(entry.index,entry.profile.mode);
 assert.equal(lost.size,64);assert.ok([...first.values()].includes(7));assert.equal(first.get(239),8);
});
test('a new transfer starts at its original ceiling after an earlier session had downgraded',async t=>{
 const seen=new Set(),{client,a}=await pair(t,{dropData:index=>{if(!seen.has(index)){seen.add(index);return true;}return false;}});
 const settings={...options,spec:{...options.spec,mode:8,cp:5,fec:3}};
 await client.transact('put',settings,file('bad-link.bin',new Uint8Array(128*1024)));
 assert.ok(a.log.some(x=>x.kind==='data'&&x.index===64&&x.profile.mode===7));
 a.options.dropData=null;a.log=[];
 await client.transact('put',settings,file('fresh.bin',Uint8Array.of(1)));
 assert.deepEqual({...a.log.find(x=>x.kind==='data').profile.spec},settings.spec);
});

test('half-duplex windows accept only 4, 8, 16 and 32 blocks',()=>{
 const {context}=environment(),validate=vm.runInContext('validateTransferOptions',context);
 for(const window of [4,8,16,32])assert.equal(validate({...options,window}).window,window);
 for(const window of [0,1,2,3,5,17,33,4.5,'32'])assert.throws(()=>validate({...options,window}),/参数无效/);
 assert.equal(validate({...options,duplex:'full',window:undefined}).window,undefined);
});
test('window adaptation requires two consecutive strict threshold samples and resets after neutral windows',()=>{
 const {api}=environment(),messages=[];
 const sender=new api.ReliableTransfer({status:text=>messages.push(text)},{info:{count:1},options:{...options,window:16}});
 const observed=[];
 for(const missing of [4,5,4,15,16,10,16,16,4,4]){sender.adjustWindow(missing,100);observed.push(sender.window);}
 assert.deepEqual(observed,[16,16,16,16,16,16,16,8,8,16]);
 assert.equal(messages.length,2);assert.match(messages[0],/窗口降档/);assert.match(messages[1],/窗口升档/);
 for(const missing of [5,5,15,15])sender.adjustWindow(missing,100);
 assert.equal(sender.window,16,'exactly 5% and 15% must remain neutral');
});
test('window adaptation respects both limits, resets streaks after each step and can be disabled',()=>{
 const {api}=environment();
 for(const adaptive of [false,true]){
  const sender=new api.ReliableTransfer({status(){}},{info:{count:1},options:{...options,window:16,adaptive}}),trace=[];
  for(const missing of [20,20,20,20,20,20,0,0,0,0,0,0,0,0]){sender.adjustWindow(missing,100);trace.push(sender.window);}
  assert.deepEqual(trace,adaptive?[16,8,8,4,4,4,4,8,8,16,16,32,32,32]:Array(14).fill(16));
 }
});
for(const op of ['put','get'])for(const scenario of ['low loss with repeated repairs','high loss then recovery'])
test(op+' adjusts complete send windows under '+scenario,async t=>{
 const {client,files,a,b}=await pair(t),sender=op==='put'?a:b,receiver=op==='put'?b:a;
 const growing=scenario.startsWith('low'),initial=growing?8:32,batches=[],seen=new Set(),remainingDrops=new Map();
 const send=sender.sendData.bind(sender);let lostReplies=0;
 sender.sendData=async(record,info,indexes,...args)=>{
  if(!seen.has(indexes[0])){
   // A new train cannot start until all missing packets in the prior window
   // have actually been delivered, even when the next window changes size.
   assert.ok([...remainingDrops.values()].every(value=>value<0));
   batches.push(indexes.length);for(const index of indexes)seen.add(index);
   const loss=growing?0.03:batches.length<=6?0.2:0;
   for(const index of indexes.slice(0,Math.floor(indexes.length*loss)))remainingDrops.set(index,growing?8:1);
  }
  return send(record,info,indexes,...args);
 };
 sender.options.dropData=index=>{
  if(!remainingDrops.has(index))return false;
  const left=remainingDrops.get(index);remainingDrops.set(index,left-1);return left>0;
 };
 // Recovering a lost bitmap must neither count as another window nor inflate
 // data loss. The receiving side returns the same first-attempt information.
 receiver.options.dropControl=frame=>frame.kind==='report'&&lostReplies++<2;
 const bytes=Uint8Array.from({length:(growing?2500:4300)*1024},(_,i)=>i%251);
 files.files.set('window-loss.bin',bytes);
 const result=await client.transact(op,{...options,window:initial},op==='put'?file('window-loss.bin',bytes):'window-loss.bin');
 assert.deepEqual(op==='put'?files.uploads.get('window-loss.bin'):Uint8Array.from(result.content),bytes);
 const expected=growing?[128,128,256,256,512,512,512]:[512,512,256,256,128,128,64,64,128,128,256,256,512,512];
 assert.deepEqual(batches.slice(0,expected.length),expected);
 assert.ok(sender.log.filter(x=>x.kind==='poll').every(x=>x.frame.size<=256));
});
for(const op of ['put','get'])test(op+' sends 512 packets before querying and repairs both halves before starting the next 32-block window',async t=>{
 const {client,files,a,b}=await pair(t),sender=op==='put'?a:b,receiver=op==='put'?b:a;
 const missing=new Set([0,255,256,511,600]),lost=new Set();let lostReplies=0;
 sender.options.dropData=index=>{if(missing.has(index)&&!lost.has(index)){lost.add(index);return true;}return false;};
 receiver.options.dropControl=frame=>{
  if(frame.kind==='report'&&frame.start===256&&lostReplies<2){
   lostReplies++;assert.equal(sender.log.some(x=>x.kind==='data'&&x.index===512),false);return true;
  }return false;
 };
 const bytes=Uint8Array.from({length:700*1024},(_,i)=>i%251),settings={...options,window:32,adaptive:false};
 files.files.set('window32.bin',bytes);
 const result=await client.transact(op,settings,op==='put'?file('window32.bin',bytes):'window32.bin');
 assert.deepEqual(op==='put'?files.uploads.get('window32.bin'):Uint8Array.from(result.content),bytes);
 const firstPoll=sender.log.findIndex(x=>x.kind==='poll'),nextWindow=sender.log.findIndex(x=>x.kind==='data'&&x.index===512);
 assert.equal(sender.log.slice(0,firstPoll).filter(x=>x.kind==='data').length,512);
 const polls=sender.log.filter(x=>x.kind==='poll');assert.deepEqual([...new Set(polls.map(x=>x.frame.start))],[0,256,512]);
 assert.ok(polls.every(x=>x.frame.size<=256&&x.frame.bitmap.length<=32));assert.equal(lostReplies,2);
 for(const index of [0,255,256,511])assert.equal(sender.log.slice(0,nextWindow).filter(x=>x.kind==='data'&&x.index===index).length,2);
 const counts=new Map();for(const entry of sender.log.filter(x=>x.kind==='data'))counts.set(entry.index,(counts.get(entry.index)||0)+1);
 for(const [index,count] of counts)assert.equal(count,missing.has(index)?2:1);
});
test('clean half-duplex windows grow from four blocks to 32 blocks and stop growing there',async t=>{
 const {client,a}=await pair(t);await client.transact('put',{...options,window:4},file('growth32.bin',new Uint8Array(2200*1024)));
 const batches=[];let data=0;
 for(const entry of a.log){if(entry.kind==='data')data++;else if(entry.kind==='poll'&&data){batches.push(data);data=0;}}
 assert.deepEqual(batches.slice(0,8),[64,64,128,128,256,256,512,512]);
 assert.ok(batches.every(count=>count<=512));
});
test('32-block windows retain short control framing through actual waveforms',async t=>{
 const {client,files,a}=await pair(t,{wave:true},{wave:true});let lost=false;
 a.options.dropData=index=>index===511&&!lost&&(lost=true);
 const bytes=Uint8Array.from({length:600*1024},(_,i)=>i%251);
 await client.transact('put',{...options,window:32,adaptive:false,spec:{low:2000,high:22000,fft:512,cp:5,mode:5,fec:3}},file('wave32.bin',bytes));
 assert.deepEqual(files.uploads.get('wave32.bin'),bytes);assert.equal(lost,true);
 const polls=a.log.filter(x=>x.kind==='poll');assert.ok(polls.some(x=>x.frame.start===256));
 assert.ok(polls.every(x=>x.frame.short&&x.frame.size<=256));
});

for(const duplex of ['half','full'])test(duplex+' uploads and downloads across 1024-byte packet boundaries with maximum-length filenames',async t=>{
 const {api,client,files,a,b}=await pair(t,{duplex},{duplex}),name='x'.repeat(512);
 assert.equal(api.PAYLOAD,1024);
 for(const recordLength of [1023,1024,1025,2048,2049]) {
  const bytes=Uint8Array.from({length:recordLength-522},(_,i)=>i%251),count=Math.ceil(recordLength/1024);
  a.log=[];b.log=[];files.files.set(name,bytes);
  await client.transact('put',{...options,adaptive:false},file(name,bytes));
  assert.deepEqual(files.uploads.get(name),bytes);
  const result=await client.transact('get',{...options,adaptive:false},name);
  assert.deepEqual(Uint8Array.from(result.content),bytes);
  for(const transport of [a,b]) {
   const data=transport.log.filter(x=>x.kind==='data');
   assert.deepEqual(data.map(x=>x.index),Array.from({length:count},(_,i)=>i));
   assert.ok(data.every(x=>x.profile.packetBytes===1044));
   assert.ok(transport.log.filter(x=>x.kind==='rpc').every(x=>[64,192].includes(x.profile.packetBytes)));
   assert.ok(transport.log.filter(x=>['ack','poll','report','complete'].includes(x.kind)).every(x=>x.profile.packetBytes===64));
  }
 }
});

'use strict';
const {test:nodeTest}=require('node:test');const test=(name,fn)=>nodeTest(name,{timeout:15000},fn);const assert=require('node:assert/strict');
const fs=require('node:fs');const path=require('node:path');const vm=require('node:vm');
function environment(){
 const context=vm.createContext({TextEncoder,TextDecoder,AbortController,performance,console,setTimeout,clearTimeout,Blob});
 for(const file of ['modem.js','files.js','estimates.js','tuning.js','protocol.js','simplex.js'])vm.runInContext(fs.readFileSync(path.join(__dirname,'..',file),'utf8'),context);
 const api=vm.runInContext('({SoundNode,SimplexNode,ReliableTransfer,FileSelection,fileReference,customProfile,CONTACT_SPEC,CONTACT_PROFILE,CONTACT_RPC,CONTACT_SHORT,TUNE_TIMING,TUNE_DATA_TIMING,tunePacket,parseTunePacket,createProbe,acceptProbe,AutoNegotiator,readRecordBlock,prepareFile,rpcPackets,view,HEADER,modulateFrame,modulatePacket,controlPacket,demodulatePacket,MAX_FILE})',context);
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
 const client=new api.SoundNode({role:'client',transport:a,rpcTimeout:10,retryDelay:1});
 const server=new api.SoundNode({role:'server',transport:b,files,rpcTimeout:10,retryDelay:1});
 t.after(async()=>{await client.stop();await server.stop();});await server.start();
 return {api,context,files,client,server,a,b};
}
function file(name,bytes){return {name,size:bytes.length,arrayBuffer:async()=>Uint8Array.from(bytes).buffer};}

test('server remains silent until a client asks and returns complete files list',async t=>{
 const {files,client,server,b}=await pair(t);files.files.set('dir/a.txt',Uint8Array.of(1,2));files.files.set('b.txt',Uint8Array.of(3));
 assert.equal(b.log.length,0);
 const list=await client.transact('list',options);
 assert.deepEqual(Array.from(list,x=>x.path),['dir/a.txt','b.txt']);assert.equal(server.active,null);assert.equal(server.running,true);
 assert.ok(b.log.filter(x=>x.kind==='rpc').every(x=>x.profile.spec.low===2000&&x.profile.spec.high===10000));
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
test('missing packets are repaired beyond the old limit before any next-window data is sent',async t=>{
 let losses=260;const {files,client,a}=await pair(t,{dropData:i=>i===5&&losses-->0});
 await client.transact('put',{...options,adaptive:false},file('repair.bin',new Uint8Array(40000)));
 assert.equal(files.writes,1);assert.equal(a.log.filter(x=>x.kind==='data'&&x.index===5).length,261);
 const next=a.log.findIndex(x=>x.kind==='data'&&x.index===64);
 assert.equal(a.log.slice(0,next).filter(x=>x.kind==='data'&&x.index===5).length,261);
 assert.ok(a.log.slice(next).filter(x=>x.kind==='poll').every(x=>x.frame.start>=64));
});
test('many repairs retain the strongest fallback instead of overflowing the retry counter',async t=>{
 let losses=260;const {client,a}=await pair(t,{dropData:i=>i===5&&losses-->0});
 await client.transact('put',options,file('fallback.bin',new Uint8Array(5000)));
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
 const bytes=Uint8Array.from({length:40000},(_,i)=>i%251);files.files.set('outage.bin',bytes);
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
 const result=assert.rejects(client.transact('put',options,file('cancel-outage.bin',new Uint8Array(40000))),/取消/);
 await notified;await client.cancel();await result;
 assert.equal(a.log.some(x=>x.kind==='data'&&x.index>=64),false);
 assert.equal(files.writes,0);assert.equal(client.active,null);assert.equal(server.active,null);
});
test('server cancellation stops repeated download queries without sending the next window',async t=>{
 const {client,server,files,a,b}=await pair(t,{dropControl:()=>true});
 files.files.set('cancel.bin',new Uint8Array(40000));server.retryDelay=10000;
 let waiting;const notified=new Promise(resolve=>{waiting=resolve;});
 server.onStatus=text=>{if(text.includes('持续重试当前窗口'))waiting();};
 const result=assert.rejects(client.transact('get',options,'cancel.bin'),/取消/);
 await notified;const task=server.active.task;
 await server.cancel();await task;
 assert.equal(server.active,null);assert.equal(server.pollWait,null);
 assert.equal(b.log.some(x=>x.kind==='data'&&x.index>=64),false);
 await client.cancel();await result;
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
test('detailed tuning selects a bidirectionally working profile within both device limits',async t=>{
 const {client,server,files,a,b}=await pair(t,{maxFrequency:21000},
   {maxFrequency:18000,dropData:(_i,p)=>p.spec.high>12000||p.spec.cp<2||p.spec.fec>1||p.spec.mode===3});
 const result=await client.negotiate({thorough:true});
 assert.equal(result.maxFrequency,18000);assert.ok(result.download.options.spec.high<=12000);
 assert.ok(result.download.options.spec.cp>=2);assert.ok(result.download.options.spec.fec<=1);assert.notEqual(result.download.options.spec.mode,3);
 assert.equal(result.upload.received,8);assert.equal(result.download.received,8);assert.ok(result.tested>8);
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
test('tuning accepts only unique valid probe contents for the active profile and id',()=>{
 const {api}=environment(),p=api.createProbe({spec:api.CONTACT_SPEC,id:4,count:3});
 const packet={id:4,count:3,index:0,block:p.record.slice(0,512),profile:api.customProfile(api.CONTACT_SPEC)};
 api.acceptProbe(p,{...packet,id:5});api.acceptProbe(p,{...packet,index:-1});
 api.acceptProbe(p,{...packet,profile:api.customProfile({...api.CONTACT_SPEC,high:8000})});
 api.acceptProbe(p,{...packet,block:new Uint8Array(512)});assert.equal(p.seen.size,0);
 api.acceptProbe(p,packet);api.acceptProbe(p,packet);assert.equal(p.seen.size,1);
 assert.throws(()=>api.createProbe({spec:api.CONTACT_SPEC,id:4,count:1000}));
});
test('longer verification rejects a fast candidate that only passed the short trial',async()=>{
 const {api}=environment(),controller=new AbortController();
 const tuner=new api.AutoNegotiator(async(spec,count)=>({up:count,down:count===8&&spec.fec>0?0:count,count}),()=>{},controller.signal);
 const result=await tuner.run(22000);
 assert.equal(result.download.options.spec.fec,0);assert.equal(result.download.received,8);
});
test('manual frequencies above a peer sampling limit are rejected before file data',async t=>{
 const {client,a}=await pair(t,{}, {maxFrequency:16000});
 await assert.rejects(client.transact('put',{...options,spec:{...options.spec,high:22000}},file('wide.bin',Uint8Array.of(1))),/采样范围/);
 assert.equal(a.log.some(x=>x.kind==='data'),false);
});
for(const mode of [4,5,6])test('QAM mode '+mode+' uploads and downloads through actual waveforms',async t=>{
 const {client,files}=await pair(t,{wave:true},{wave:true});
 const settings={...options,spec:{...options.spec,mode,fec:2}},bytes=Uint8Array.from({length:1500},(_,i)=>i%239);
 await client.transact('put',settings,file('qam.bin',bytes));
 assert.deepEqual(files.uploads.get('qam.bin'),bytes);files.files.set('qam.bin',bytes);
 const result=await client.transact('get',settings,'qam.bin');assert.deepEqual(Uint8Array.from(result.content),bytes);
});
for(const mode of [4,5,6])test('QAM mode '+mode+' progressively falls back to BPSK without skipping missing packets',async t=>{
 const {client,files,a}=await pair(t,{dropData:(index,profile)=>index===5&&profile.mode!==0});
 const bytes=Uint8Array.from({length:40000},(_,i)=>i%241);
 await client.transact('put',{...options,spec:{...options.spec,mode,fec:3}},file('fallback-qam.bin',bytes));
 assert.deepEqual(files.uploads.get('fallback-qam.bin'),bytes);
 const attempts=a.log.filter(x=>x.kind==='data'&&x.index===5);
 assert.deepEqual(attempts.map(x=>x.profile.mode),[6,5,4,2,0].filter(value=>value<=mode));
 assert.ok(attempts.slice(1).every(x=>x.profile.fec===0&&x.profile.spec.cp===3));
 const next=a.log.findIndex(x=>x.kind==='data'&&x.index===64);
 assert.equal(a.log.slice(0,next).filter(x=>x.kind==='data'&&x.index===5).length,attempts.length);
});
test('automatic tuning can select 256-QAM and independently fall back to 64-QAM or 16-QAM',async t=>{
 const {client,b}=await pair(t);
 const clean=await client.negotiate();assert.equal(clean.download.options.spec.mode,6);
 b.options.dropData=(_index,profile)=>profile.mode===6;
 const mid=await client.negotiate();assert.equal(mid.download.options.spec.mode,5);assert.equal(mid.upload.options.spec.mode,6);
 b.options.dropData=(_index,profile)=>profile.mode>=5;
 const weaker=await client.negotiate();assert.equal(weaker.download.options.spec.mode,4);
 assert.equal(weaker.upload.options.spec.mode,6);
 assert.equal(weaker.download.received,8);assert.equal(weaker.upload.received,8);
});
test('detailed tuning retains working 16-QAM when higher QAM orders fail longer verification',async()=>{
 const {api}=environment(),controller=new AbortController();
 const tuner=new api.AutoNegotiator(async(spec,count)=>({up:count,down:count===8&&spec.mode>=5?0:count,count}),()=>{},controller.signal);
 const result=await tuner.run(22000,true);
 assert.equal(result.download.options.spec.mode,4);assert.equal(result.download.received,8);
});
test('quick negotiation preserves the compact probe budget and adds exactly two four-way close messages',async t=>{
 const {client,a,b,api}=await pair(t);const result=await client.negotiate();
 assert.equal(result.download.options.spec.mode,6);assert.equal(result.tested,1);
 assert.equal(result.download.count,8);assert.equal(result.upload.received,8);assert.equal(result.download.received,8);
 const requests=a.log.filter(x=>x.kind==='rpc').map(x=>x.message.method);
 assert.equal(requests.filter(x=>x==='TUNE_PREPARE').length,result.tested);
 assert.equal(requests.filter(x=>x==='TUNE_DOWN').length,result.tested);
 assert.equal(requests.includes('TUNE_UP_RESULT'),false);
 assert.equal(a.log.filter(x=>x.kind==='data').length,8);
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
 const tuner=new api.AutoNegotiator(async(spec,count)=>{calls.push({spec,count});return {up:count,down:count===8&&spec.mode>=4?0:count,count};},()=>{},new AbortController().signal);
 const result=await tuner.run(22000);
 assert.ok(result.download.options.spec.mode<4);assert.equal(result.download.count,8);assert.equal(result.download.received,8);
 assert.ok(calls.length<=17);
});
test('quick tuning recovers using narrow BPSK when all initial bands fail',async()=>{
 const {api}=environment();
 const tuner=new api.AutoNegotiator(async(spec,count)=>({up:count,down:spec.mode===0&&spec.high<=4000&&spec.cp===3?count:0,count}),()=>{},new AbortController().signal);
 const result=await tuner.run(22000);
 assert.equal(result.download.options.spec.mode,0);assert.equal(result.download.options.spec.high,4000);assert.equal(result.download.received,8);
});
test('asymmetric tuning stops probing the confirmed direction and uses different file transfer profiles',async t=>{
 const {client,files,a,b}=await pair(t,{}, {dropData:(_i,p)=>p.mode!==0||p.spec.high>8000||p.spec.cp!==3});
 const result=await client.negotiate();
 assert.equal(result.upload.options.spec.mode,6);assert.equal(result.download.options.spec.mode,0);
 assert.equal(result.download.options.spec.high,8000);assert.equal(result.upload.received,8);assert.equal(result.download.received,8);
 assert.equal(a.log.filter(x=>x.kind==='data').length,8,'confirmed upload must not keep sending probes');
 assert.ok(a.log.some(x=>x.kind==='rpc'&&x.message.method==='TUNE_PREPARE'&&x.message.params.direction==='download'));
 const bytes=Uint8Array.from({length:1000},(_,i)=>i%251);a.log=[];b.log=[];
 await client.transact('put',result.upload.options,file('asymmetric.bin',bytes));
 files.files.set('asymmetric.bin',files.uploads.get('asymmetric.bin'));
 const downloaded=await client.transact('get',result.download.options,'asymmetric.bin');
 assert.deepEqual(Uint8Array.from(downloaded.content),bytes);
 assert.ok(a.log.filter(x=>x.kind==='data').every(x=>x.profile.mode===6));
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
 const bytes=Uint8Array.from({length:20000},(_,i)=>i%251),source=file('repair.bin',bytes);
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

test('quick 256-QAM negotiation passes full verification through actual waveforms',async t=>{
 const {client}=await pair(t,{wave:true},{wave:true});const result=await client.negotiate();
 for(const direction of ['upload','download']){
  assert.equal(result[direction].options.spec.mode,6);assert.equal(result[direction].received,8);
 }
});
test('simplex sends and receives 256-QAM through actual waveforms',async t=>{
 const {sender,receiver,received,b}=await simplexPair(t,{wave:true});
 const spec={...options.spec,mode:6,fec:3};await receiver.stop();await receiver.listen(spec);
 const bytes=Uint8Array.from({length:1700},(_,i)=>i%251);
 await sender.send(file('256qam.bin',bytes),spec);
 assert.equal(received.length,1);assert.deepEqual(Uint8Array.from(received[0].content),bytes);assert.equal(b.log.length,0);
});

test('both tuning modes choose maximum windows even when verification receives only seven packets',async()=>{
 const {api}=environment();
 for(const thorough of [false,true]){
  const tuner=new api.AutoNegotiator(async(_spec,count)=>({up:count,down:count===8?7:count,count}),()=>{},new AbortController().signal);
  const result=await tuner.run(22000,thorough);
  assert.equal(result.upload.options.window,16);assert.equal(result.download.options.window,16);
  assert.equal(result.download.received,7);assert.equal(result.download.options.adaptive,true);
 }
});
for(const op of ['put','get'])test(op+' keeps maximum windows despite frequent packet loss and missing feedback',async t=>{
 const lost=new Set();let lostReplies=3;
 const senderOptions={dropData:index=>{if(index%19===0&&!lost.has(index)){lost.add(index);return true;}return false;}};
 const receiverOptions={dropControl:frame=>['report','complete'].includes(frame.kind)&&lostReplies-->0};
 const {client,files,a,b}=await pair(t,op==='put'?senderOptions:receiverOptions,op==='put'?receiverOptions:senderOptions);
 const bytes=Uint8Array.from({length:300000},(_,i)=>i%251);files.files.set('large-window.bin',bytes);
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
 const {client,a}=await pair(t);const source=file('window.bin',new Uint8Array(100000));
 for(const adaptive of [false,true]){
  a.log=[];await client.transact('put',{...options,window:1,adaptive},source);
  const sizes=a.log.filter(x=>x.kind==='poll').map(x=>x.frame.size);
  assert.deepEqual(sizes.slice(0,3),adaptive?[16,16,32]:[16,16,16]);
 }
});

test('lost tuning response switches to guarded timing without replaying verified probe trains',async t=>{
 let lost=false;const {client,server,a,b}=await pair(t,{}, {dropMessage:m=>{
  if(m.method==='TUNE_PREPARE'&&!lost){lost=true;return true;}return false;
 }});
 const result=await client.negotiate();assert.equal(result.upload.received,8);assert.equal(result.download.received,8);
 const prepare=a.log.filter(x=>x.kind==='rpc'&&x.message.method==='TUNE_PREPARE');
 assert.deepEqual(prepare.map(x=>x.message.fast),[true,false]);
 for(const transport of [a,b]){
  const data=transport.log.filter(x=>x.kind==='data');assert.equal(data.length,8);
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
 assert.equal((await record.readBlock(0)).length,512);
 const abort=new AbortController();source.slice=(start,end)=>{abort.abort();return slice(start,end);};
 await assert.rejects(api.prepareFile(source,source.name,abort.signal),/取消/);
});
test('upload and download above 32 MiB repair high packet indexes and retain large receipts as blobs',async t=>{
 let lost=false;const {client,files,a,b}=await pair(t,{dropData:i=>i===65536&&!lost&&(lost=true)});
 const bytes=Uint8Array.from({length:33*1024*1024+7},(_,i)=>i%251),source=blobFile('large.bin',bytes);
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
 const {sender,receiver,a,received,feedback}=await simplexPair(t,{dropData:i=>i===17000});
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

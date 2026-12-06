'use strict';
// Browser protocol oracle used only by the Python interoperability tests.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const readline = require('node:readline');
const {webcrypto} = require('node:crypto');
const context = vm.createContext({TextEncoder, TextDecoder, Blob, AbortController,
  setTimeout, clearTimeout, performance, crypto:webcrypto, console});
for (const name of ['modem.js','files.js','estimates.js','tuning.js','protocol.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname,'..',name),'utf8'),context);
}
function run(code) { return vm.runInContext(code,context); }
function write(value) { process.stdout.write(JSON.stringify(value)+'\n'); }
function plain(packet) {
  const out={...packet};delete out.profile;
  if(out.block)out.block=Buffer.from(out.block).toString('base64');
  if(out.bitmap)out.bitmap=Array.from(out.bitmap);
  if(packet.profile)out.spec=packet.profile.spec;
  return out;
}
if(process.argv[2]==='modem') {
  const input=readline.createInterface({input:process.stdin});
  input.on('line',line=>{
    try {
      const task=JSON.parse(line);context.task=task;
      if(task.op==='encode') {
        const out=run(`(()=>{const p=customProfile(task.spec,task.bytes===64,task.bytes);
          const raw=task.control?controlPacket({...task.control,short:true,bitmap:Uint8Array.from(task.control.bitmap)}):
            task.message?tunePacket(task.message):buildPacket(CUSTOM_MAGIC,123,0,1,Uint8Array.from(task.block));
          return {raw,wave:modulateFrame(raw,p)};})()`);
        write({raw:Buffer.from(out.raw).toString('base64'),wave:Buffer.from(out.wave.buffer).toString('base64')});
      } else if(task.op==='decode') {
        const buffer=Buffer.from(task.wave,'base64');
        context.wave=new Float32Array(buffer.buffer.slice(buffer.byteOffset,buffer.byteOffset+buffer.byteLength));
        const packet=run('demodulatePacket(wave,0,customProfile(task.spec,task.bytes===64,task.bytes))');
        write({packet:packet&&plain(packet)});
      }
    }catch(error){write({error:error.stack});}
  });
} else if(process.argv[2]==='client') {
  context.emit=packet=>write({packet:plain(packet)});
  run(`globalThis.transport={profiles:[],setProfiles(p){this.profiles=p;},
    async start(callback){this.onPacket=callback;},async stop(){},cancel(){},
    capabilities(){return {maxFrequency:22000};},
    async sendMessage(message){emit({rpc:message});},
    async sendControl(frame){emit({...frame,control:true});},
    async sendData(record,info,indexes,p,signal,onPlayed){for(const index of indexes){
      aborted(signal);emit({id:info.id,index,count:info.count,block:await readRecordBlock(record,index),profile:p});onPlayed();}}
  };globalThis.client=new SoundNode({role:'client',transport,rpcTimeout:500,retryDelay:10});`);
  const input=readline.createInterface({input:process.stdin});
  input.on('line',line=>{
    const event=JSON.parse(line);
    if(event.begin) {
      context.event=event;
      run(`(async()=>{
        const options={spec:{low:2000,high:8000,fft:2048,cp:3,mode:2,fec:0},window:32,adaptive:true,
          ...(event.startBlock?{startBlock:event.startBlock}:{})};
        if(event.prefixContent){
          const content=Uint8Array.from(event.prefixContent),record=makeFileRecord(event.name,content);
          const info={id:123,name:event.name,size:content.length,count:Math.ceil(record.length/PAYLOAD),checksum:recordChecksum(record)};
          const assembler=client.resumeStore.open(info);
          for(let index=0;index<(event.startBlock-1)*PACKETS_PER_CHUNK;index++)
            assembler.accept({id:info.id,count:info.count,index,block:record.subarray(index*PAYLOAD,(index+1)*PAYLOAD)});
        }
        let source=event.path;
        if(event.begin==='put'){source=new Blob([Uint8Array.from(event.content)]);source.name=event.name;}
        const result=await client.transact(event.begin,options,source);
        if(event.begin==='get')return {name:result.name,content:Array.from(result.content)};
        return result;
      })()`).then(result=>{
        process.stdout.write(JSON.stringify({result})+'\n',()=>process.exit(0));
      },error=>{
        process.stdout.write(JSON.stringify({error:error.stack})+'\n',()=>process.exit(1));
      });
    } else if(event.packet) {
      const p=event.packet;
      if(p.block)p.block=Uint8Array.from(Buffer.from(p.block,'base64'));
      if(p.bitmap)p.bitmap=Uint8Array.from(p.bitmap);
      context.packet=p;
      if(p.spec)run('packet.profile=customProfile(packet.spec)');
      run('transport.onPacket?.(packet)');
    }
  });
}

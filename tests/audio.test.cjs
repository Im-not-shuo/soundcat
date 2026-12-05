'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
test('playback-only audio queues frames without asking for microphone access and stops cleanly',async()=>{
 let opened=0,resumed=0,closed=0;
 class Context{constructor(){opened++;this.state='suspended';}async resume(){resumed++;this.state='running';}async close(){closed++;this.state='closed';}}
 const context=vm.createContext({window:{AudioContext:Context},navigator:{mediaDevices:{getUserMedia(){throw new Error('microphone requested');}}},aborted:()=>{}});
 vm.runInContext(fs.readFileSync(path.join(__dirname,'..','audio.js'),'utf8'),context);
 const audio=vm.runInContext('new AudioTransport()',context);
 await audio.startPlayback();let played=false;await audio.enqueue(()=>{played=true;});
 assert.equal(played,true);assert.equal(audio.stream,null);assert.equal(opened,1);assert.equal(resumed,1);
 await audio.stop();assert.equal(closed,1);assert.equal(audio.context,null);
 await assert.rejects(audio.enqueue(()=>{}),/停止/);
});

test('audio uses shorter guards only for fast tuning messages and explicitly marked probe trains',async()=>{
 const context=vm.createContext({TextEncoder,TextDecoder});
 for(const name of ['modem.js','files.js','protocol.js','audio.js'])vm.runInContext(fs.readFileSync(path.join(__dirname,'..',name),'utf8'),context);
 const api=vm.runInContext('({AudioTransport,CONTACT_SHORT,CONTACT_RPC,CONTACT_PROFILE,TUNE_DATA_TIMING})',context);
 const audio=new api.AudioTransport(),calls=[];audio.enqueue=async action=>action(()=>{});
 audio.play=async(_wave,_check,lead,tail)=>calls.push([lead,tail]);
 const m={v:9,type:'request',sid:'00000000ffffffff',rid:1,method:'TUNE_BEGIN',params:{},compact:true,fast:true};
 await audio.sendMessage(m,api.CONTACT_SHORT);assert.deepEqual(calls.pop(),[0.25,0.1]);
 await audio.sendMessage({...m,fast:false},api.CONTACT_SHORT);assert.deepEqual(calls.pop(),[0.7,0.25]);
 await audio.sendMessage({v:9,type:'request'},api.CONTACT_RPC);assert.deepEqual(calls.pop(),[0.7,0.25]);
 const info={id:1,count:2},record=new Uint8Array(1024);
 await audio.sendData(record,info,[0,1],api.CONTACT_PROFILE,undefined,()=>{},api.TUNE_DATA_TIMING);
 assert.deepEqual(calls.splice(0),[[0.25,0],[0,0]]);
 await audio.sendData(record,info,[0],api.CONTACT_PROFILE,undefined,()=>{});assert.deepEqual(calls.pop(),[0.8,0]);
 await audio.sendControl({kind:'poll',short:true,id:1,seq:1,start:0,size:1,count:1,bitmap:Uint8Array.of(128)},api.CONTACT_SHORT);
 assert.deepEqual(calls.pop(),[undefined,undefined]); // play() retains its ordinary default guards.
});

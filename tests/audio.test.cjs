'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
test('interrupted audio resumes its existing context without reopening the microphone',async()=>{
 const context=vm.createContext({});vm.runInContext(fs.readFileSync(path.join(__dirname,'../audio.js'),'utf8'),context);
 const AudioTransport=vm.runInContext('AudioTransport',context),states=[],audio=new AudioTransport({onState:state=>states.push(state)});
 let resumed=0,notify;
 audio.context={state:'interrupted',addEventListener(type,fn){assert.equal(type,'statechange');notify=fn;},
  async resume(){resumed++;this.state='running';notify();}};
 const original=audio.context;audio.watchState();assert.equal(await audio.resume(),true);
 assert.equal(audio.context,original);assert.equal(resumed,1);assert.deepEqual(states,['running']);
 assert.equal(await audio.resume(),true);assert.equal(resumed,1);
 original.state='closed';assert.equal(await audio.resume(),false);assert.equal(resumed,1);
 audio.context=null;assert.equal(await audio.resume(),false);
});
test('late audio resume cannot claim a stopped or replacement context has recovered',async()=>{
 const context=vm.createContext({});vm.runInContext(fs.readFileSync(path.join(__dirname,'../audio.js'),'utf8'),context);
 const AudioTransport=vm.runInContext('AudioTransport',context),audio=new AudioTransport();let resolve;
 audio.context={state:'suspended',resume:()=>new Promise(done=>{resolve=done;})};
 const task=audio.resume();audio.context={state:'running'};resolve();assert.equal(await task,false);
});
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

for(const fullDuplex of [false,true])test((fullDuplex?'full':'half')+' duplex capture during playback preserves the intended receive behavior',async()=>{
 const node=()=>({connect(target){return target;},disconnect(){}});
 const track={getSettings:()=>({sampleRate:48000}),addEventListener(){},stop(){}};
 class Context {
  constructor(){this.sampleRate=48000;this.state='running';this.destination=node();}
  async resume(){}async close(){this.state='closed';}
  createMediaStreamSource(){return node();}createGain(){return {...node(),gain:{value:1}};}
  createScriptProcessor(){return node();}
 }
 class Receiver {constructor(){this.chunks=0;}push(){this.chunks++;}}
 const context=vm.createContext({window:{AudioContext:Context},navigator:{mediaDevices:{getUserMedia:async()=>({getAudioTracks:()=>[track],getTracks:()=>[track]})}},
  RATE:48000,Receiver,Resampler:class{push(samples){return samples;}},aborted:()=>{}});
 vm.runInContext(fs.readFileSync(path.join(__dirname,'..','audio.js'),'utf8'),context);
 const AudioTransport=vm.runInContext('AudioTransport',context),audio=new AudioTransport({fullDuplex});
 audio.setProfiles([{key:'data'}]);await audio.start(()=>{});
 const receiver=audio.receivers[0],capture=()=>audio.processor.onaudioprocess({inputBuffer:{getChannelData:()=>new Float32Array(2048)}});
 capture();await audio.enqueue(async()=>{assert.equal(audio.transmitting,true);capture();capture();});
 assert.equal(receiver.chunks,fullDuplex?3:1);
 assert.equal(audio.receivers[0]===receiver,fullDuplex);
 capture();assert.equal(audio.receivers[0].chunks,fullDuplex?4:1);await audio.stop();
});
test('full duplex ACK playback has no half-duplex turn-around guard',async()=>{
 const context=vm.createContext({TextEncoder,TextDecoder});
 for(const name of ['modem.js','protocol.js','audio.js'])vm.runInContext(fs.readFileSync(path.join(__dirname,'..',name),'utf8'),context);
 const api=vm.runInContext('({AudioTransport,CONTACT_SHORT})',context),audio=new api.AudioTransport({fullDuplex:true});
 audio.enqueue=async action=>action(()=>{});let timing;
 audio.play=async(_wave,_check,...args)=>{timing=args;};
 await audio.sendControl({kind:'ack',short:true,id:1,seq:1,start:1,size:1,count:2,received:1,bitmap:Uint8Array.of(0)},api.CONTACT_SHORT);
 assert.deepEqual(timing,[0.02,0]);
});

test('spectrum observes input without speaker monitoring and routes scaled playback through output analyser',async()=>{
 const nodes=[],events=[];let source;
 const makeNode=kind=>{const node={kind,connections:[],connect(target){this.connections.push(target);return target;},disconnect(){this.connections=[];}};nodes.push(node);return node;};
 const track={getSettings:()=>({sampleRate:16000}),addEventListener(){},stop(){}};
 class Context {
  constructor(){this.sampleRate=48000;this.state='running';this.currentTime=0;this.destination=makeNode('destination');}
  async resume(){}async close(){this.state='closed';}
  createMediaStreamSource(){return makeNode('input');}createGain(){return {...makeNode('silent'),gain:{value:1}};}
  createScriptProcessor(){return makeNode('capture');}createAnalyser(){return makeNode('analyser');}
  createBuffer(_channels,length,rate){const data=new Float32Array(length);return {duration:length/rate,getChannelData:()=>data};}
  createBufferSource(){source=makeNode('source');source.start=()=>{this.currentTime=10;};source.stop=()=>{};return source;}
 }
 const context=vm.createContext({window:{AudioContext:Context},navigator:{mediaDevices:{getUserMedia:async()=>({getAudioTracks:()=>[track],getTracks:()=>[track]})}},
  RATE:48000,Resampler:class{},Receiver:class{},aborted:()=>{}});
 vm.runInContext(fs.readFileSync(path.join(__dirname,'..','audio.js'),'utf8'),context);
 const AudioTransport=vm.runInContext('AudioTransport',context),audio=new AudioTransport({gain:0.5,onSpectrum:value=>events.push(value)});
 await audio.start(()=>{});const live=events.at(-1);
 assert.equal(live.input,audio.inputAnalyser);assert.equal(live.output,audio.outputAnalyser);assert.equal(live.inputRate,16000);
 assert.deepEqual(audio.input.connections,[audio.processor,audio.inputAnalyser]);
 assert.deepEqual(audio.inputAnalyser.connections,[audio.silent]);assert.equal(audio.silent.gain.value,0);
 assert.deepEqual(audio.outputAnalyser.connections,[audio.context.destination]);
 let playedThrough;audio.context.createBufferSource=(()=>{const original=audio.context.createBufferSource.bind(audio.context);return ()=>{
  const result=original(),start=result.start;result.start=()=>{playedThrough=[...result.connections];start();};return result;
 };})();
 await audio.play(Float32Array.of(1,-1),()=>{},0,0);
 assert.deepEqual(playedThrough,[live.output]);assert.ok(Math.abs(source.buffer.getChannelData(0)[0]-0.325)<1e-6);
 await audio.stop();assert.equal(events.at(-1),null);assert.equal(audio.inputAnalyser,null);assert.equal(audio.outputAnalyser,null);
 assert.deepEqual(live.input.connections,[]);assert.deepEqual(live.output.connections,[]);
});
test('simplex playback spectrum starts without microphone access',async()=>{
 const events=[];let microphoneCalls=0;
 class Context {
  constructor(){this.sampleRate=44100;this.state='running';this.destination={};}
  async resume(){}async close(){this.state='closed';}
  createAnalyser(){return {connect(){},disconnect(){}};}
 }
 const context=vm.createContext({RATE:48000,window:{AudioContext:Context},navigator:{mediaDevices:{getUserMedia(){microphoneCalls++;throw new Error('unexpected microphone');}}}});
 vm.runInContext(fs.readFileSync(path.join(__dirname,'..','audio.js'),'utf8'),context);
 const AudioTransport=vm.runInContext('AudioTransport',context),audio=new AudioTransport({onSpectrum:value=>events.push(value)});
 await audio.startPlayback();assert.equal(microphoneCalls,0);assert.equal(events[0].input,null);assert.ok(events[0].output);
 await audio.stop();assert.equal(events.at(-1),null);
});

function inputDeviceSetup({actualDevice='usb-input',settings={},fail=false,worklet=false}={}) {
 const requests=[],reports=[],workletOptions=[],listeners={};let stopped=0,closed=0;
 const node=()=>({connect(target){return target;},disconnect(){}});
 const track={label:'USB Audio',getSettings:()=>({deviceId:actualDevice,sampleRate:48000,channelCount:1,
  echoCancellation:false,noiseSuppression:false,autoGainControl:false,...settings}),muted:false,enabled:true,readyState:'live',
  addEventListener(event,listener){listeners[event]=listener;},stop(){stopped++;}};
 class Context {
  constructor(){this.sampleRate=44100;this.currentTime=0;this.state='running';this.destination=node();
   if(worklet)this.audioWorklet={async addModule(){}};}
  async resume(){}async close(){closed++;this.state='closed';}
  createMediaStreamSource(){return node();}createGain(){return {...node(),gain:{value:0}};}
  createScriptProcessor(){return node();}
 }
 const context=vm.createContext({RATE:48000,Blob,URL,AudioWorkletNode:class{constructor(_ctx,_name,options){workletOptions.push(options);return {...node(),port:{}};}},
 window:{AudioContext:Context},navigator:{mediaDevices:{async getUserMedia(constraints){
  requests.push(constraints);if(fail)throw new Error('requested input unavailable');
  return {getAudioTracks:()=>[track],getTracks:()=>[track]};
 }}},Receiver:class{},Resampler:class{},aborted(){}});
 vm.runInContext(fs.readFileSync(path.join(__dirname,'../audio.js'),'utf8'),context);
 const api=vm.runInContext('({AudioTransport,inputDescription})',context);
 const audio=new api.AudioTransport({inputDeviceId:'usb-input',onInput:state=>reports.push(state)});
 return {api,audio,requests,reports,track,listeners,workletOptions,stopped:()=>stopped,closed:()=>closed};
}

test('selected USB input is requested exactly and actual capture settings are reported',async()=>{
 const {api,audio,requests,reports,stopped}=inputDeviceSetup({settings:{noiseSuppression:true,autoGainControl:undefined}});
 await audio.start(()=>{});
 assert.equal(requests.length,1);assert.equal(requests[0].audio.deviceId.exact,'usb-input');
 assert.equal(requests[0].audio.echoCancellation,false);assert.equal(requests[0].audio.noiseSuppression,false);
 assert.equal(reports[0].label,'USB Audio');assert.equal(reports[0].sampleRate,48000);assert.equal(reports[0].contextRate,44100);
 assert.match(api.inputDescription(reports[0]),/回声消除 关闭 · 降噪 开启 · 自动增益 未报告/);
 assert.throws(()=>audio.setInputDevice('phone'),/停止监听/);
 await audio.stop();assert.equal(reports.at(-1),null);assert.equal(stopped(),1);
 audio.setInputDevice('');await audio.start(()=>{});assert.equal('deviceId' in requests[1].audio,false);await audio.stop();
});

test('unavailable selected input never retries with the built-in microphone',async()=>{
 const {audio,requests,closed}=inputDeviceSetup({fail:true});
 await assert.rejects(audio.start(()=>{}),/unavailable/);
 assert.equal(requests.length,1);assert.equal(requests[0].audio.deviceId.exact,'usb-input');
 assert.equal(audio.stream,null);assert.equal(audio.context,null);assert.equal(closed(),1);
});

test('a browser reporting a different concrete input is stopped instead of silently continuing',async()=>{
 const {audio,requests,stopped,closed}=inputDeviceSetup({actualDevice:'phone-mic'});
 await assert.rejects(audio.start(()=>{}),/未使用所选输入/);
 assert.equal(requests.length,1);assert.equal(stopped(),1);assert.equal(closed(),1);assert.equal(audio.stream,null);
});

test('system default aliases may resolve to a concrete device ID',async()=>{
 const {audio,reports}=inputDeviceSetup();audio.setInputDevice('default');
 await audio.start(()=>{});assert.equal(reports[0].deviceId,'usb-input');await audio.stop();
});

test('voice capture preserves exact USB selection and reports settings without claiming a native route',async()=>{
 const {api,audio,requests,reports}=inputDeviceSetup({settings:{echoCancellation:false,noiseSuppression:undefined,autoGainControl:undefined}});
 audio.setCaptureMode('voice');await audio.start(()=>{});
 assert.deepEqual(JSON.parse(JSON.stringify(requests[0])),{audio:{echoCancellation:true,deviceId:{exact:'usb-input'}}});
 assert.match(api.inputDescription(reports[0]),/回声消除 关闭 · 降噪 未报告 · 自动增益 未报告/);
 assert.match(api.inputDescription(reports[0]),/请求：语音采集（实验）；不代表已切换系统录音源/);
 assert.throws(()=>audio.setCaptureMode('data'),/停止监听/);
 await audio.stop();audio.setCaptureMode('data');await audio.start(()=>{});
 assert.equal(requests[1].audio.echoCancellation,false);assert.equal(requests[1].audio.noiseSuppression,false);
 assert.equal(requests[1].audio.autoGainControl,false);assert.equal(reports.at(-1).captureMode,'data');
 await audio.stop();
});

test('voice capture does not fall back to a different input when unavailable or misrouted',async()=>{
 for(const options of [{fail:true},{actualDevice:'phone-mic'}]){
  const {audio,requests,closed}=inputDeviceSetup(options);audio.setCaptureMode('voice');
  await assert.rejects(audio.start(()=>{}));assert.equal(requests.length,1);
  assert.equal(requests[0].audio.deviceId.exact,'usb-input');assert.equal(closed(),1);assert.equal(audio.stream,null);
 }
});

test('stereo voice capture explicitly mixes worklet input to mono like its spectrum',async()=>{
 const {api,audio,reports,workletOptions}=inputDeviceSetup({worklet:true,settings:{channelCount:2}});
 audio.setCaptureMode('voice');await audio.start(()=>{});
 assert.ok(audio.processor.port,'must exercise the worklet rather than its fallback');
 assert.deepEqual(JSON.parse(JSON.stringify(workletOptions)),[{channelCount:1,channelCountMode:'explicit',channelInterpretation:'speakers'}]);
 assert.match(api.inputDescription(reports[0]),/声道 2/);await audio.stop();
});

test('capture diagnostics follow muted and ended tracks and ignore events after stop',async()=>{
 const {api,audio,reports,track,listeners}=inputDeviceSetup();const errors=[];audio.onError=e=>errors.push(e);
 await audio.start(()=>{});assert.match(api.inputDescription(reports.at(-1)),/轨道供样 未报告暂停/);
 track.muted=true;listeners.mute();assert.match(api.inputDescription(reports.at(-1)),/轨道供样 暂停/);
 track.muted=false;listeners.unmute();assert.match(api.inputDescription(reports.at(-1)),/轨道供样 未报告暂停/);
 track.readyState='ended';listeners.ended();assert.match(api.inputDescription(reports.at(-1)),/轨道供样 已结束/);
 assert.equal(errors.length,1);await audio.stop();const count=reports.length;
 listeners.mute();listeners.unmute();listeners.ended();assert.equal(reports.length,count);assert.equal(errors.length,1);
});

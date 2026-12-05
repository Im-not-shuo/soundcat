'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
function setup(){
 let now=0,waitHook=null;const nodes=[],events=[];
 const node=kind=>{const item={kind,connections:[],connect(target){this.connections.push(target);return target;},disconnect(target){this.connections=target?this.connections.filter(x=>x!==target):[];}};nodes.push(item);return item;};
 const track={getSettings:()=>({sampleRate:48000}),addEventListener(){},stop(){}};
 class Context {
  constructor(){this.sampleRate=48000;this.currentTime=0;this.state='running';this.destination=node('destination');}
  async resume(){}async close(){this.state='closed';}
  createMediaStreamSource(){return node('input');}createGain(){return {...node('silent'),gain:{value:1}};}
  createScriptProcessor(){return node('capture');}
  createBiquadFilter(){const f=node('filter');f.Q={value:0};f.frequency={value:0,setValueAtTime(value){this.value=value;}};return f;}
  createAnalyser(){return {...node('analyser'),fftSize:2048,get frequencyBinCount(){return this.fftSize/2;},getFloatFrequencyData(values){values.fill(-110);values[Math.round(50*this.fftSize/48000)]=-35;}};}
 }
 const aborted=signal=>{if(signal?.aborted)throw new Error('传输已取消。');};
 const context=vm.createContext({RATE:48000,window:{AudioContext:Context},navigator:{mediaDevices:{getUserMedia:async()=>({getAudioTracks:()=>[track],getTracks:()=>[track]})}},
  Receiver:class{},Resampler:class{push(s){return s;}},performance:{now:()=>now},aborted,
  waitMs:async(ms,signal)=>{aborted(signal);now+=ms;await waitHook?.(ms,signal);aborted(signal);}});
 vm.runInContext(fs.readFileSync(path.join(__dirname,'../audio.js'),'utf8'),context);
 const api=vm.runInContext('({AudioTransport,validateHighpass,noiseRecommendation})',context);
 const make=(highpass,extra={})=>new api.AudioTransport({highpass,onFilter:s=>events.push(s),...extra});
 return {api,make,nodes,events,hook:fn=>{waitHook=fn;},jump:ms=>{now+=ms;},now:()=>now};
}
test('automatic highpass protects contact and low-frequency probes; manual settings are capped and off bypasses',async()=>{
 const {make,events}=setup(),audio=make({mode:'auto'});
 audio.setProfiles([{key:'contact',spec:{low:2000}},{key:'data',spec:{low:8000}}]);await audio.start(()=>{});
 assert.equal(audio.highpassNode.type,'highpass');assert.ok(Math.abs(audio.highpassNode.Q.value+3.01029995664)<1e-9);
 assert.equal(audio.highpassNode.frequency.value,300);
 audio.setNoiseProfile({cutoff:500});assert.equal(audio.highpassNode.frequency.value,500);
 audio.setProfiles([{key:'contact',spec:{low:2000}},{key:'probe',spec:{low:100}}]);
 assert.equal(audio.highpassNode.frequency.value,25);assert.equal(events.at(-1).limited,true);
 audio.setNoiseProfile({cutoff:0});assert.equal(audio.highpassNode.frequency.value,0);
 assert.throws(()=>audio.setHighpass({mode:'manual',frequency:300}),/停止/);
 await audio.stop();audio.setHighpass({mode:'manual',frequency:2000});
 audio.setProfiles([{key:'contact',spec:{low:2000}}]);await audio.start(()=>{});assert.equal(audio.highpassNode.frequency.value,500);
 await audio.stop();audio.setHighpass({mode:'off'});await audio.start(()=>{});
 assert.equal(audio.highpassNode,null);assert.ok(audio.input.connections.includes(audio.processor));await audio.stop();
});
test('raw spectrum and noise measurement bypass the highpass while decoder and filtered spectrum use it',async()=>{
 const {make,hook,now}=setup();let spectra;
 const audio=make({mode:'auto'},{onSpectrum:s=>{spectra=s;}});await audio.start(()=>{});
 assert.ok(audio.input.connections.includes(audio.highpassNode));assert.ok(audio.input.connections.includes(spectra.input));
 assert.ok(!audio.input.connections.includes(audio.processor));assert.ok(audio.highpassNode.connections.includes(audio.processor));
 assert.ok(audio.highpassNode.connections.includes(spectra.filtered));
 const events=[];hook(()=>{assert.equal(audio.transmitting,false);events.push('sample');});
 const signal=new AbortController().signal;
 const measurement=audio.measureNoise(signal),outgoing=audio.enqueue(()=>events.push('transmit'),signal);
 const result=await measurement;await outgoing;
 assert.equal(now(),2400);assert.equal(events.at(-1),'transmit');assert.ok(result.cutoff>=90&&result.cutoff<=120);
 assert.ok(result.peakHz>=45&&result.peakHz<=55);assert.equal(audio.noiseProfile,null,'measurement is applied only after both peers finish');
 assert.equal(audio.input.connections.length,2,'temporary measurement branch was disconnected');
 const filter=audio.highpassNode,processed=spectra.filtered;await audio.stop();
 assert.equal(filter.connections.length,0);assert.equal(processed.connections.length,0);
});
test('noise analysis does not mistake quiet or flat broadband noise for a reason to highpass',()=>{
 const {api}=setup(),power=new Float64Array(4096);
 assert.equal(api.noiseRecommendation(power,48000,8192).cutoff,0);
 power.fill(1e-6);assert.equal(api.noiseRecommendation(power,48000,8192).cutoff,0);
 power.fill(1e-12);power[0]=1e-4;assert.equal(api.noiseRecommendation(power,48000,8192).cutoff,20);
 power.fill(1e-12);power[50]=1e-4;assert.equal(api.noiseRecommendation(power,48000,8192).cutoff,500);
});
test('noise measurement is cancellable and a stalled page cannot sample outside its quiet interval',async()=>{
 const {make,hook,jump}=setup(),audio=make({mode:'auto'});await audio.start(()=>{});
 const controller=new AbortController();hook(()=>controller.abort());
 await assert.rejects(audio.measureNoise(controller.signal),/取消/);assert.equal(audio.input.connections.length,2);
 hook(()=>{audio.context.state='suspended';});
 await assert.rejects(audio.measureNoise(new AbortController().signal),/暂停/);
 assert.equal(audio.input.connections.length,2);audio.context.state='running';hook(()=>jump(3000));
 await assert.rejects(audio.measureNoise(new AbortController().signal),/采样不足/);
 assert.equal(audio.input.connections.length,2);await audio.stop();
});
test('highpass rejects invalid manual cutoffs and unknown modes',()=>{
 const {api}=setup();
 for(const value of [{mode:'other'},{mode:'manual',frequency:NaN},{mode:'manual',frequency:Infinity},{mode:'manual',frequency:0},{mode:'manual',frequency:2001}])assert.throws(()=>api.validateHighpass(value),/无效/);
 assert.equal(api.validateHighpass({mode:'auto',frequency:NaN}).mode,'auto');
});

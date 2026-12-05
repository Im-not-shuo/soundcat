'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
function setup(){
 const nodes=[],events=[];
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
  Receiver:class{},Resampler:class{push(s){return s;}},aborted});
 vm.runInContext(fs.readFileSync(path.join(__dirname,'../audio.js'),'utf8'),context);
 const api=vm.runInContext('({AudioTransport,validateHighpass})',context);
 const make=(highpass,extra={})=>new api.AudioTransport({highpass,onFilter:s=>events.push(s),...extra});
 return {api,make,nodes,events};
}
test('manual highpass protects contact and low-frequency probes; off bypasses',async()=>{
 const {make,events}=setup(),audio=make({mode:'manual',frequency:300});
 audio.setProfiles([{key:'contact',spec:{low:2000}},{key:'data',spec:{low:8000}}]);await audio.start(()=>{});
 assert.equal(audio.highpassNode.type,'highpass');assert.ok(Math.abs(audio.highpassNode.Q.value+3.01029995664)<1e-9);
 assert.equal(audio.highpassNode.frequency.value,300);
 audio.setProfiles([{key:'contact',spec:{low:2000}},{key:'probe',spec:{low:100}}]);
 assert.equal(audio.highpassNode.frequency.value,25);assert.equal(events.at(-1).limited,true);
 assert.equal(audio.highpass.frequency,300,'band protection preserves the manual setting');
 audio.setProfiles([{key:'contact',spec:{low:2000}}]);assert.equal(audio.highpassNode.frequency.value,300);
 assert.throws(()=>audio.setHighpass({mode:'manual',frequency:450}),/停止/);
 await audio.stop();audio.setHighpass({mode:'manual',frequency:2000});
 await audio.start(()=>{});assert.equal(audio.highpassNode.frequency.value,500);
 await audio.stop();audio.setHighpass({mode:'off'});await audio.start(()=>{});
 assert.equal(audio.highpassNode,null);assert.ok(audio.input.connections.includes(audio.processor));await audio.stop();
});
test('raw spectrum bypasses manual highpass while decoder and filtered spectrum use it',async()=>{
 const {make}=setup();let spectra;
 const audio=make({mode:'manual',frequency:300},{onSpectrum:s=>{spectra=s;}});await audio.start(()=>{});
 assert.ok(audio.input.connections.includes(audio.highpassNode));assert.ok(audio.input.connections.includes(spectra.input));
 assert.ok(!audio.input.connections.includes(audio.processor));assert.ok(audio.highpassNode.connections.includes(audio.processor));
 assert.ok(audio.highpassNode.connections.includes(spectra.filtered));
 assert.equal(audio.input.connections.length,2);
 const filter=audio.highpassNode,processed=spectra.filtered;await audio.stop();
 assert.equal(filter.connections.length,0);assert.equal(processed.connections.length,0);
});
test('highpass defaults to off and rejects automatic mode and invalid manual cutoffs',()=>{
 const {api}=setup();
 for(const value of [{mode:'auto'},{mode:'other'},{mode:'manual',frequency:NaN},{mode:'manual',frequency:Infinity},{mode:'manual',frequency:0},{mode:'manual',frequency:2001}])assert.throws(()=>api.validateHighpass(value),/无效/);
 assert.equal(api.validateHighpass().mode,'off');
 for(const frequency of [10,300,2000])assert.equal(api.validateHighpass({mode:'manual',frequency}).frequency,frequency);
});

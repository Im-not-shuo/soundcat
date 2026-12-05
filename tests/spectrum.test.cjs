'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
test('live spectra use sample-rate frequency mapping, throttle rendering, and clear on stop',()=>{
 const frames=new Map(),labels=[];let frameId=0,reads=0;
 const drawing={setTransform(){},fillRect(){},beginPath(){},moveTo(){},lineTo(){},stroke(){},fillText(text){labels.push(text);}};
 const canvas=()=>({getContext:()=>drawing,getBoundingClientRect:()=>({width:360})});
 const context=vm.createContext({window:{devicePixelRatio:2},document:{hidden:false},
  requestAnimationFrame:callback=>{frames.set(++frameId,callback);return frameId;},cancelAnimationFrame:id=>frames.delete(id)});
 vm.runInContext(fs.readFileSync(path.join(__dirname,'../spectrum.js'),'utf8'),context);
 const Display=vm.runInContext('SpectrumDisplay',context),inputStatus={},outputStatus={},inputCanvas=canvas();
 const display=new Display(inputCanvas,canvas(),inputStatus,outputStatus);
 assert.equal(frames.size,0);assert.equal(inputStatus.textContent,'输入未开启');
 const analyser={fftSize:4096,frequencyBinCount:2048,getFloatFrequencyData(values){reads++;values.fill(-Infinity);values[512]=-35;values[1536]=-10;}};
 display.setSource({input:analyser,output:analyser,context:{sampleRate:48000,state:'running'},inputRate:16000});
 assert.match(inputStatus.textContent,/6.00 kHz · -35.0 dBFS/);assert.match(outputStatus.textContent,/18.00 kHz · -10.0 dBFS/);
 assert.equal(inputCanvas.width,720);assert.equal(frames.size,1);assert.ok(labels.includes('0–24.0 kHz'));
 const tick=time=>{const [id,callback]=frames.entries().next().value;frames.delete(id);callback(time);};
 tick(0);const initial=reads;tick(20);assert.equal(reads,initial);tick(60);assert.equal(reads,initial+2);
 vm.runInContext('document.hidden=true',context);tick(120);assert.equal(reads,initial+2);
 display.setSource(null);assert.equal(frames.size,0);assert.equal(inputStatus.textContent,'输入未开启');assert.equal(outputStatus.textContent,'输出未开启');
 display.setSource({output:analyser,context:{sampleRate:44100,state:'suspended'}});
 assert.equal(outputStatus.textContent,'音频已暂停');assert.ok(labels.includes('0–22.1 kHz'));
 display.setSource(null);assert.equal(frames.size,0);
});

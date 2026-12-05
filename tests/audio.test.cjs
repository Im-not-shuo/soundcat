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

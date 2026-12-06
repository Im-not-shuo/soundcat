'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
function setup(){
 const context=vm.createContext({TextEncoder,TextDecoder,performance,AbortController});
 for(const name of ['modem.js','estimates.js','tuning.js','protocol.js'])vm.runInContext(fs.readFileSync(path.join(__dirname,'..',name),'utf8'),context);
 return vm.runInContext('({TransferEstimate,estimateText,probeSeconds,closingSeconds,rpcSeconds,rpcPackets,CONTACT_RPC,CONTACT_SHORT,CONTACT_SPEC,customProfile,AutoNegotiator})',context);
}
const spec={low:2000,high:10000,fft:1024,cp:3,mode:2,fec:0};
test('transfer ETA starts from waveform and feedback costs and declines with actual progress',()=>{
 const api=setup();let now=0;const model=new api.TransferEstimate(100,spec,4,{now:()=>now});
 const first=model.sample(0);assert.ok(Number.isFinite(first.seconds)&&first.seconds>0);
 now=20000;const next=model.sample(50,{confirmed:48});assert.ok(next.seconds>0&&next.seconds<first.seconds);
 const repaired=model.sample(50,{confirmed:48,pending:16,frame:5});assert.ok(repaired.seconds>next.seconds);
 now=21000;const final=model.sample(100,{confirmed:99,pending:1,frame:5});assert.ok(final.seconds>5);
 assert.equal(model.sample(100,{confirmed:100}).seconds,0);
});
test('outage time does not contaminate the resumed transfer rate estimate',()=>{
 const api=setup();let now=0;const model=new api.TransferEstimate(100,spec,4,{now:()=>now});
 now=100000;model.sample(10);model.pause();now+=3600000;model.pause();
 const resumed=model.sample(20);assert.equal(resumed.seconds,400);
});
test('simplex ETA uses selected playback packet count and has no feedback overhead',()=>{
 const api=setup(),frame=api.customProfile(spec).frame/48000;
 const model=new api.TransferEstimate(16,spec,4,{simplex:true,now:()=>0});
 assert.equal(model.sample(0).seconds,16*frame);assert.equal(model.sample(8).seconds,8*frame);
});
test('estimated countdown cannot announce success at zero or during stalled reception',()=>{
 const {estimateText}=setup();
 assert.match(estimateText({kind:'probe',seconds:65},0),/1 分 5 秒/);
 assert.match(estimateText({kind:'transfer',seconds:10},20),/等待当前步骤完成/);
 assert.match(estimateText({kind:'transfer',seconds:100,staleAfter:12},13),/暂无法估算/);
 assert.match(estimateText({kind:'transfer',state:'等待对端应答，暂无法估算'},999),/等待对端应答/);
 assert.doesNotMatch(estimateText({kind:'probe',seconds:NaN}),/NaN/);
 assert.equal(estimateText(null),'');
});
test('probe ETA accounts for compact RPC, one-direction probing and guarded timing fallback',()=>{
 const api=setup(),fast={low:2000,high:22000,fft:512,cp:0,mode:6,fec:3};
 const group=api.probeSeconds(fast,8);
 assert.ok(group>5&&group<7);assert.ok(api.probeSeconds(fast,8,'download')<group);
 assert.ok(api.probeSeconds(fast,8,'both',false)>group);
 const message={name:'声'.repeat(160)};
 assert.equal(api.rpcSeconds(message),api.rpcPackets(message,192).length*api.CONTACT_RPC.frame/48000+0.95);
});
test('quick fallback and detailed searches publish finite dynamically revised total estimates',async()=>{
 const api=setup();
 for(const thorough of [false,true]){
  const events=[];const tuner=new api.AutoNegotiator(async(s,count)=>({up:count,down:s.mode>2?0:count,count}),()=>{},new AbortController().signal,e=>events.push(e));
  const result=await tuner.run(22000,thorough);
  assert.ok(events.length>1);assert.equal(events.length,result.tested);
  assert.ok(events.every(e=>e.kind==='probe'&&Number.isFinite(e.seconds)&&e.seconds>0));
  assert.ok(new Set(events.map(e=>e.seconds)).size>1);
  assert.match(events[0].note,thorough?/剩余候选/:/候选通过/);
 }
});
test('closing ETA includes four control messages and a quiet listening interval',()=>{
 const api=setup(),frame=api.CONTACT_SHORT.frame/48000;
 for(const fast of [true,false]){
  const message=frame+(fast?0.35:0.95),linger=Math.ceil((2*message+1)*1000)/1000;
  assert.equal(api.closingSeconds(fast),4*message+linger);
 }
});

test('full duplex ETA overlaps data and ACK costs and retains unconfirmed feedback time',()=>{
 const api=setup(),fast={low:2000,high:22000,fft:512,cp:0,mode:6,fec:3};
 const model=new api.TransferEstimate(100,fast,undefined,{fullDuplex:true,now:()=>0});
 const ack=api.CONTACT_SHORT.frame/48000+0.02;
 assert.equal(model.sample(0).seconds,100*ack);
 assert.equal(model.sample(100,{confirmed:99}).seconds,ack);
 assert.equal(model.sample(100,{confirmed:100}).seconds,0);
 assert.match(model.sample(0).note,/ACK/);
 assert.ok(api.probeSeconds(fast,8,'both',true,true)<api.probeSeconds(fast,8));
});

test('32-block ETA budgets two short feedback sections for each full send window',()=>{
 const api=setup(),make=window=>new api.TransferEstimate(1024,spec,window,{now:()=>0});
 assert.equal(make(32).sample(0).seconds,make(16).sample(0).seconds);
 assert.ok(make(32).sample(0).seconds<make(8).sample(0).seconds);
 assert.equal(make(32).sample(512,{confirmed:512}).seconds,make(16).sample(512,{confirmed:512}).seconds);
});

test('resume ETA counts the retained prefix as complete without counting it as fresh throughput',()=>{
 const api=setup();let now=0;
 const model=new api.TransferEstimate(100,spec,4,{initial:80,now:()=>now});
 const fresh=new api.TransferEstimate(20,spec,4,{now:()=>0});
 assert.equal(model.sample(80,{confirmed:80}).seconds,fresh.sample(0).seconds);
 now=1000000;
 assert.equal(model.sample(81,{confirmed:81}).seconds,19000);
 assert.equal(model.sample(100,{confirmed:100}).seconds,0);
});

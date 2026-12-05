'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
function setup(spec={low:2000,high:10000,fft:1024,cp:5,mode:8,fec:3},adaptive=true){
 const context=vm.createContext({TextEncoder,TextDecoder});
 for(const name of ['modem.js','estimates.js','protocol.js'])vm.runInContext(fs.readFileSync(path.join(__dirname,'..',name),'utf8'),context);
 const api=vm.runInContext('({AdaptiveRate,transferProfiles,ReliableTransfer,TransferEstimate})',context),changes=[];
 const profiles=api.transferProfiles(spec,adaptive),rate=new api.AdaptiveRate(profiles,event=>changes.push(event));
 let index=0;
 const batch=losses=>{for(let i=0;i<32;i++){rate.begin(index);rate.outcome(index++,i<losses);}};
 return {api,rate,changes,batch,spec};
}
test('persistent first-attempt loss lowers new packets; four clean batches restore the original parameters',()=>{
 const {rate,changes,batch,spec}=setup();
 batch(8);assert.equal(rate.profile.mode,8);batch(8);assert.equal(rate.profile.mode,7);
 assert.equal(rate.profile.fec,0);assert.equal(rate.profile.spec.cp,3);
 for(let i=0;i<3;i++)batch(1);assert.equal(rate.profile.mode,7);
 batch(1);assert.deepEqual({...rate.profile.spec},spec);
 for(let i=0;i<8;i++)batch(0);assert.equal(changes.length,2,'recovery never exceeds the initial ceiling');
});
test('isolated and moderate loss breaks consecutive evidence instead of making the rate oscillate',()=>{
 const {rate,changes,batch}=setup();
 for(let i=0;i<8;i++){batch(8);batch(4);}
 assert.equal(changes.length,0);batch(8);batch(8);assert.equal(rate.profile.mode,7);
 for(let i=0;i<6;i++){batch(0);batch(0);batch(0);batch(4);}
 assert.equal(rate.profile.mode,7);assert.equal(changes.length,1);
});
test('duplicate, repair and stale-generation feedback cannot count as fresh low-loss samples',()=>{
 const {rate,batch}=setup();rate.begin(10000);batch(16);batch(16);
 assert.equal(rate.profile.mode,7);assert.equal(rate.samples,0);
 rate.outcome(10000,false);for(let i=0;i<200;i++)rate.outcome(0,false);
 assert.equal(rate.samples,0);assert.equal(rate.good,0);
 for(let i=0;i<3;i++)batch(0);assert.equal(rate.profile.mode,7);
 batch(0);assert.equal(rate.profile.mode,8);
});
test('identical fallback entries are skipped and rate changes stay within the supported ladder',()=>{
 const {rate,batch}=setup({low:2000,high:10000,fft:1024,cp:3,mode:2,fec:0});
 batch(32);batch(32);assert.equal(rate.profile.mode,0);
 for(let i=0;i<8;i++)batch(32);assert.equal(rate.profile.mode,0);
 for(let i=0;i<4;i++)batch(0);assert.equal(rate.profile.mode,2);assert.equal(rate.stage,0);
});
test('disabling automatic adaptation holds the exact chosen parameters',()=>{
 const {rate,batch,spec,changes}=setup(undefined,false);
 for(let i=0;i<8;i++)batch(32);for(let i=0;i<8;i++)batch(0);
 assert.deepEqual({...rate.profile.spec},spec);assert.equal(changes.length,0);assert.equal(rate.pending.size,0);
});
test('recovery of new packets cannot upgrade an older packet still needing robust repairs',()=>{
 const {api,spec}=setup(),session={info:{count:200},options:{spec,adaptive:true,window:4}},node={status(){}};
 const sender=new api.ReliableTransfer(node,session);
 assert.equal(sender.packetProfile([0],false).mode,8);
 for(let i=0;i<64;i++){sender.rate.begin(i+1);sender.rate.outcome(i+1,true);}
 assert.equal(sender.rate.profile.mode,7);
 for(let i=0;i<10;i++)sender.packetProfile([0],true);
 assert.equal(sender.packetProfile([0],true).mode,0);
 for(let i=0;i<128;i++){sender.rate.begin(i+1);sender.rate.outcome(i+1,false);}
 assert.equal(sender.rate.profile.mode,8);
 assert.equal(sender.packetProfile([0],true).mode,0);
 assert.equal(sender.packetProfile([199],false).mode,8);
});
test('remaining-time estimates account for the current new-packet rate separately from repairs',()=>{
 const {api,spec}=setup(),model=new api.TransferEstimate(200,spec,4,{now:()=>0}),initial=model.frame;
 const baseline=model.sample(20,{confirmed:20}).seconds;
 const slower=model.sample(20,{confirmed:20,newFrame:initial*4}).seconds;
 assert.ok(slower>baseline);assert.equal(model.sample(20,{confirmed:20,newFrame:initial}).seconds,baseline);
});

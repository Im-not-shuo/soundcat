'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
function setup(){
 const context=vm.createContext({TextEncoder,TextDecoder,performance,AbortController});
 for(const name of ['modem.js','estimates.js','tuning.js','protocol.js'])vm.runInContext(fs.readFileSync(path.join(__dirname,'..',name),'utf8'),context);
 return vm.runInContext('({AutoNegotiator,customProfile})',context);
}
function rank(spec){
 return spec.mode===0?(spec.low===500?8:spec.high===4000?7:6):[8,7,6,5,4,2].indexOf(spec.mode);
}
function harness(api,quality,fullDuplex=false,signal=new AbortController().signal){
 const calls=[],trials=new Set(),estimates=[];
 const tuner=new api.AutoNegotiator(async(spec,count,direction)=>{
  calls.push({spec,count,direction});
  const received={up:0,down:0,count};
  for(const d of ['upload','download'])if(direction==='both'||direction===d){
   const key=rank(spec)+':'+count+':'+d;
   assert.equal(trials.has(key),false,'a completed directional trial must not be replayed');trials.add(key);
   received[d==='upload'?'up':'down']=quality(spec,count,d);
  }
  return received;
 },()=>{},signal,value=>estimates.push(value),fullDuplex);
 return {tuner,calls,estimates};
}

for(const maximum of [10000,16000,22000])test('quick tuning covers nine valid presets at '+maximum+' Hz',async()=>{
 const api=setup(),{tuner,calls}=harness(api,()=>0);
 await assert.rejects(tuner.run(maximum),/没有频段通过双向测试/);
 assert.equal(calls.length,9);
 assert.deepEqual([...new Set(calls.map(call=>rank(call.spec)))].sort((a,b)=>a-b),[0,1,2,3,4,5,6,7,8]);
 assert.deepEqual([...new Set(calls.map(call=>call.spec.mode))].sort((a,b)=>a-b),[0,2,4,5,6,7,8]);
 assert.equal(Math.min(...calls.map(call=>call.spec.low)),500);
 assert.equal(Math.max(...calls.map(call=>call.spec.high)),maximum);
 for(const {spec} of calls){assert.ok(spec.high<=maximum);assert.ok(api.customProfile(spec).frame>0);}
});

for(const fullDuplex of [false,true])test((fullDuplex?'full':'half')+' binary tuning handles every pair of independent rate boundaries',async()=>{
 const api=setup();
 for(let up=0;up<9;up++)for(let down=0;down<9;down++){
  const {tuner,calls,estimates}=harness(api,(spec,count,d)=>rank(spec)>=(d==='upload'?up:down)?count:0,fullDuplex);
  const result=await tuner.run(22000);
  for(const [direction,boundary] of [['upload',up],['download',down]]){
   assert.equal(rank(result[direction].options.spec),boundary);
   assert.equal(result[direction].received,4);assert.equal(result[direction].count,4);
   const directional=calls.filter(call=>call.direction==='both'||call.direction===direction);
   assert.ok(directional.length<=6,'first trial + at most four binary screens + final verification');
   assert.equal(directional.at(-1).count,4);
   assert.equal(rank(directional.at(-1).spec),boundary,'confirmed directions must stop probing');
  }
  if(up===down)assert.ok(calls.length<=6,'equal boundaries must share probes');
  assert.equal(result.tested,calls.length);assert.equal(estimates.length,calls.length);
  assert.ok(estimates.every(value=>Number.isFinite(value.seconds)&&value.seconds>0));
 }
});

test('failed long trials fall back without treating short passes as verified settings',async()=>{
 const api=setup(),{tuner,calls}=harness(api,(spec,count,d)=>count===1?1:rank(spec)>=(d==='upload'?3:7)?4:3);
 const result=await tuner.run(22000);
 assert.equal(rank(result.upload.options.spec),3);assert.equal(rank(result.download.options.spec),7);
 assert.equal(result.upload.received,4);assert.equal(result.download.received,4);
 assert.ok(calls.length<=34,'each of eight remaining profiles is screened and verified at most once per direction');
});

test('nonmonotonic isolated working profiles are found before reporting failure',async()=>{
 const api=setup();
 for(let working=1;working<9;working++){
  const {tuner}=harness(api,(spec,count,d)=>d==='upload'||rank(spec)===working?count:0);
  const result=await tuner.run(22000);
  assert.equal(rank(result.upload.options.spec),0);assert.equal(rank(result.download.options.spec),working);
  assert.equal(result.download.received,4);
 }
});

test('all short trials passing cannot hide a direction that fails every verification',async()=>{
 const api=setup(),{tuner}=harness(api,(_spec,count,d)=>d==='upload'?count:count===1?1:3);
 await assert.rejects(tuner.run(22000),/未通过双向复核/);
});

test('binary search remains cancellable between probes',async()=>{
 const api=setup(),controller=new AbortController();let calls=0;
 const {tuner}=harness(api,(_spec,_count,d)=>{
  if(d==='upload'&&++calls===2)controller.abort();return 0;
 },false,controller.signal);
 await assert.rejects(tuner.run(22000),/取消/);
 assert.equal(calls,2);
});

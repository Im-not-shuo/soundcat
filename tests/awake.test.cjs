'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const tick=()=>new Promise(resolve=>setImmediate(resolve));
class Lock extends EventTarget {
  constructor(){super();this.released=false;this.releases=0;}
  async release(){this.releases++;this.released=true;this.dispatchEvent(new Event('release'));}
}
function setup(request,secure=true){
  const states=[],page={visibilityState:'visible'},device={wakeLock:request?{request}:undefined};
  const context=vm.createContext({});vm.runInContext(fs.readFileSync(path.join(__dirname,'../awake.js'),'utf8'),context);
  const Guard=vm.runInContext('ScreenAwake',context);
  return {guard:new Guard({page,device,secure,onChange:state=>states.push(state)}),page,states};
}
test('activity shares one screen lock and releases it when stopped',async()=>{
  const lock=new Lock();let requests=0;
  const {guard}=setup(async type=>{assert.equal(type,'screen');requests++;return lock;});
  guard.setActive(true);guard.setActive(true);guard.request();await tick();
  assert.equal(requests,1);assert.equal(guard.state,'held');
  guard.setActive(false);await tick();assert.equal(lock.releases,1);assert.equal(guard.state,'idle');
});
test('hidden pages release the lock and reacquire on return only while active',async()=>{
  const locks=[],{guard,page}=setup(async()=>{const lock=new Lock();locks.push(lock);return lock;});
  guard.setActive(true);await tick();page.visibilityState='hidden';guard.visibilityChanged();
  assert.equal(locks[0].released,true);assert.equal(guard.state,'hidden');
  guard.request();await tick();assert.equal(locks.length,1);
  page.visibilityState='visible';guard.visibilityChanged();await tick();
  assert.equal(locks.length,2);assert.equal(guard.state,'held');
  guard.setActive(false);guard.visibilityChanged();await tick();assert.equal(locks.length,2);
});
test('late permission completion after Stop immediately releases the returned lock',async()=>{
  let resolve;const lock=new Lock(),{guard}=setup(()=>new Promise(done=>{resolve=done;}));
  guard.setActive(true);guard.setActive(false);resolve(lock);await tick();
  assert.equal(lock.released,true);assert.equal(guard.lock,null);assert.equal(guard.state,'idle');
});
test('a pending request spanning hide and return is replaced without leaking a lock',async()=>{
  const old=new Lock(),current=new Lock();let resolve,requests=0;
  const {guard,page}=setup(()=>++requests===1?new Promise(done=>{resolve=done;}):Promise.resolve(current));
  guard.setActive(true);page.visibilityState='hidden';guard.visibilityChanged();
  page.visibilityState='visible';guard.visibilityChanged();resolve(old);await tick();
  assert.equal(old.released,true);assert.equal(current.released,false);assert.equal(requests,2);assert.equal(guard.lock,current);
  guard.setActive(false);
});
test('rejection is nonfatal, is not retried by progress updates, and supports explicit retry',async()=>{
  let requests=0;const lock=new Lock(),{guard}=setup(async()=>{if(++requests===1)throw new Error('NotAllowedError');return lock;});
  guard.setActive(true);await tick();assert.equal(guard.state,'unavailable');
  guard.setActive(true);await tick();assert.equal(requests,1);
  await guard.request();assert.equal(guard.state,'held');guard.setActive(false);
});
test('system release updates the UI without endlessly fighting a power-saving policy',async()=>{
  const locks=[],{guard}=setup(async()=>{const lock=new Lock();locks.push(lock);return lock;});
  guard.setActive(true);await tick();await locks[0].release();await tick();
  assert.equal(guard.state,'unavailable');assert.equal(locks.length,1);
  await guard.request();assert.equal(guard.state,'held');assert.equal(locks.length,2);guard.setActive(false);
});
test('unsupported or insecure pages do not prevent starting activity',async()=>{
  for(const [request,secure] of [[undefined,true],[()=>{throw new Error('must not be called');},false]]){
    const {guard}=setup(request,secure);guard.setActive(true);await tick();assert.equal(guard.state,'unsupported');
    guard.setActive(false);assert.equal(guard.state,'idle');
  }
});

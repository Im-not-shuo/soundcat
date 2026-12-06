'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
function setup({wakeLock,mediaDevices={getUserMedia(){}},localStorage}={}){
 const html=fs.readFileSync(path.join(__dirname,'../tools/index.template.html'),'utf8'),elements=new Map();
 class Element {
  constructor(){this.value='';this.files=[];this.children=[];this.listeners={};}
  addEventListener(name,fn){this.listeners[name]=fn;}
  append(...items){this.children.push(...items);}prepend(item){this.children.unshift(item);}
  replaceChildren(...items){this.children=items;}setAttribute(){}
 }
 for(const match of html.matchAll(/<([a-z-]+)\b([^>]*\bid="([^"]+)"[^>]*)>/g)) {
  const [,tag,attrs,id]=match,node=new Element();
  node.value=/\bvalue="([^"]*)"/.exec(attrs)?.[1]??'';
  node.checked=/\bchecked\b/.test(attrs);node.hidden=/\bhidden\b/.test(attrs);
  if(tag==='select'){
   const body=html.slice(match.index+match[0].length).split('</select>')[0];
   const opts=[...body.matchAll(/<option([^>]*)>([^<]*)<\/option>/g)];
   const selected=opts.find(x=>/\bselected\b/.test(x[1]))??opts[0];
   node.value=/\bvalue="([^"]*)"/.exec(selected[1])?.[1]??selected[2];
  }
  elements.set(id,node);
 }
 const context=vm.createContext({TextEncoder,TextDecoder,AbortController,performance,Blob,URL,setTimeout,clearTimeout,setInterval,clearInterval,localStorage,
  window:{isSecureContext:true,addEventListener(){}},navigator:{wakeLock,mediaDevices},
  document:{addEventListener(){},getElementById:id=>{assert.ok(elements.has(id),'missing DOM element '+id);return elements.get(id);},
   createElement:()=>new Element(),querySelectorAll:()=>[]}});
 for(const file of ['modem.js','files.js','estimates.js','tuning.js','protocol.js','audio.js','simplex.js','spectrum.js','awake.js','app.js'])vm.runInContext(fs.readFileSync(path.join(__dirname,'..',file),'utf8'),context);
 return {elements,run:code=>vm.runInContext(code,context)};
}
test('one shared start block applies to uploads and downloads but not listings or other modes',async()=>{
 const {elements:e,run}=setup();await Promise.resolve();
 assert.equal(run('transferOptions("get").startBlock'),undefined);
 assert.equal(e.has('download-start-block'),false);assert.equal(e.has('upload-start-block'),false);
 e.get('start-block').value='3';
 assert.equal(run('transferOptions("get").startBlock'),3);
 assert.equal(run('transferOptions("put").startBlock'),3);
 assert.equal(run('transferOptions("list").startBlock'),undefined);
 e.get('start-block').value='0';assert.throws(()=>run('transferOptions("get")'),/起始块/);
 assert.equal(run('transferOptions("list").startBlock'),undefined);
 e.get('start-block').value='3';
 run('busy=true;renderControls()');assert.equal(e.get('start-block').disabled,true);
 run('busy=false');e.get('transmission-mode').value='full';await e.get('transmission-mode').listeners.change();
 assert.equal(e.get('start-block-settings').hidden,true);
 assert.equal(run('transferOptions("get").startBlock'),undefined);
 e.get('transmission-mode').value='half';await e.get('transmission-mode').listeners.change();
 assert.equal(e.get('start-block-settings').hidden,false);
 assert.equal(run('transferOptions("get").startBlock'),3);
 assert.equal(await run('getNode().then(n=>n.resumeStore===resumeStore)'),true);
 run('screenAwake.setActive(false)');
});
test('connection status shows only packet counts and the safe confirmed resume block',()=>{
 const {elements:e,run}=setup();
 run('progress({phase:"Sending",direction:"send",sent:64,total:100,confirmed:47,completeChunks:4,prefixPackets:15,canResume:true,resent:2})');
 const text=e.get('progress-text').textContent;
 assert.equal(text,'已发送包数 64/100 | 已确认包数 47/100 | 续传起始块 1');
 run('progress({phase:"Sending",direction:"send",sent:100,total:100,confirmed:100,completeChunks:7,prefixPackets:100,canResume:true})');
 assert.equal(e.get('progress-text').textContent,'已发送包数 100/100 | 已确认包数 100/100');
});
test('received packet counts and retained resume hints do not skip a gap in the first block',()=>{
 const {elements:e,run}=setup();
 run(`const receipt=resumeStore.open({id:7,name:'gap.bin',size:50000,count:49,checksum:123});
   let received;
   for(let i=0;i<32;i++)if(i!==5)received=receipt.accept({id:7,count:49,index:i,block:new Uint8Array(1024)});
   progress({phase:'Receiving',direction:'receive',sent:received.received,total:received.total,confirmed:received.received,
     completeChunks:received.completeChunks,prefixPackets:received.prefixPackets,canResume:true});`);
 assert.equal(e.get('progress-text').textContent,'已接收包数 31/49 | 续传起始块 1');
 assert.match(e.get('resume-status').textContent,/已接收包数 31\/49 \| 续传起始块 1/);
 assert.doesNotMatch(e.get('resume-status').textContent,/blocks|prefix/);
 run(`received=receipt.accept({id:7,count:49,index:5,block:new Uint8Array(1024)});
   progress({phase:'Receiving',direction:'receive',sent:received.received,total:received.total,confirmed:received.received,
     completeChunks:received.completeChunks,prefixPackets:received.prefixPackets,canResume:true});`);
 assert.equal(e.get('progress-text').textContent,'已接收包数 32/49 | 续传起始块 3');
 run('node=null;renderControls()');
 assert.match(e.get('resume-status').textContent,/已接收包数 32\/49 \| 续传起始块 3/);
 assert.equal(e.get('progress-text').textContent,'已接收包数 32/49 | 续传起始块 3');
});
test('file-list and non-resumable progress never suggest a resume block',()=>{
 const {elements:e,run}=setup();
 run('progress({phase:"Receiving",direction:"receive",sent:1,total:1,confirmed:1,completeChunks:1,prefixPackets:1,canResume:false})');
 assert.equal(e.get('progress-text').textContent,'已接收包数 1/1');
});
test('Python peer errors are displayed in Chinese in both current status and event history',()=>{
 const {elements:e,run}=setup();
 run(`log('No matching complete prefix for this start block. Select an earlier block or start from block 1. 数据发送已停止，正在进行取消四次挥手。')`);
 assert.equal(e.get('status').textContent,'未找到此起始块所需的完整前缀数据，请选择更早的块或从第 1 块重新传输。 数据发送已停止，正在进行取消四次挥手。');
 assert.match(e.get('events').children[0].textContent,/未找到此起始块所需的完整前缀数据/);
 assert.doesNotMatch(e.get('events').children[0].textContent,/No matching|Select an earlier/);
 run(`log('File CRC verification failed.')`);
 assert.equal(e.get('status').textContent,'文件 CRC 校验失败。');
 run(`log('文件校验成功：report.bin')`);
 assert.equal(e.get('status').textContent,'文件校验成功：report.bin');
});
test('mode switching keeps half/full direction settings independent and hides query controls only where unused',async()=>{
 const {elements:e,run}=setup();await Promise.resolve();
 const change=async(id,value)=>{e.get(id).value=value;await e.get(id).listeners.change();};
 e.get('window').value='4';e.get('frequency-low').value='2500';
 await change('transmission-mode','full');
 assert.equal(e.get('window-label').hidden,true);assert.equal(e.get('window').disabled,true);
 assert.equal(e.get('full-status-hint').hidden,false);assert.equal(e.get('half-status-hint').hidden,true);
 assert.equal(run('options().duplex'),'full');assert.equal(run('options().window'),undefined);
 assert.equal((await run('getNode()')).transport.fullDuplex,true);
 e.get('frequency-low').value='3000';await change('transfer-direction','upload');e.get('frequency-low').value='3500';
 await change('transmission-mode','half');
 assert.equal(e.get('window-label').hidden,false);assert.equal(e.get('window').disabled,false);
 await change('transfer-direction','download');
 assert.equal(Number(e.get('frequency-low').value),2500);assert.equal(Number(e.get('window').value),4);
 await change('transmission-mode','full');assert.equal(Number(e.get('frequency-low').value),3000);
 await change('transfer-direction','upload');assert.equal(Number(e.get('frequency-low').value),3500);
 assert.equal(run("transferOptions('put').duplex"),'full');
 await change('transmission-mode','simplex');assert.equal(e.get('simplex-panel').hidden,false);
 assert.equal(e.get('adaptive').disabled,true);assert.equal(e.get('window-label').hidden,true);
 await change('transmission-mode','half');assert.equal(e.get('simplex-panel').hidden,true);
 assert.equal(e.get('adaptive').disabled,false);
});

test('screen stays awake through preparation and idle listening, then releases for both duplex and simplex',async()=>{
 const locks=[],wakeLock={async request(){const lock={released:false,addEventListener(){},async release(){this.released=true;}};locks.push(lock);return lock;}};
 const {elements:e,run}=setup({wakeLock});
 run('busy=true;renderControls()');await new Promise(resolve=>setImmediate(resolve));
 assert.equal(locks.length,1);assert.match(e.get('awake-status').textContent,/已开启/);
 await run('getNode()');run('node.running=true;busy=false;renderControls()');
 assert.equal(locks[0].released,false,'server waiting for requests still needs an awake screen');
 run('node.running=false;renderControls()');assert.equal(locks[0].released,true);
 run('getSimplex();simplex.active={};simplex.running=true;renderControls()');await new Promise(resolve=>setImmediate(resolve));
 assert.equal(locks.length,2);assert.equal(locks[1].released,false);
 run('simplex.active=null;simplex.running=false;renderControls()');assert.equal(locks[1].released,true);
 assert.equal(e.get('resume-connection').hidden,true);
});

test('audio recovery button resumes an interrupted context without replacing the active session',async()=>{
 const {elements:e,run}=setup();const n=await run('getNode()');let resumed=0;
 n.running=true;n.active={};const session=n.active;
 n.transport.context={state:'interrupted',async resume(){resumed++;this.state='running';}};
 run('renderControls()');assert.equal(e.get('audio-interrupted').hidden,false);assert.equal(e.get('resume-connection').hidden,false);
 e.get('resume-connection').listeners.click();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(resumed,1);assert.equal(n.active,session);assert.equal(e.get('audio-interrupted').hidden,true);
 n.transport.context=null;n.active=null;n.running=false;run('renderControls()');
});
test('receiver filter controls offer only manual and off without affecting simplex playback permissions',async()=>{
 const {elements:e,run}=setup();await Promise.resolve();
 e.get('highpass-mode').value='manual';e.get('highpass-frequency').value='450';await e.get('highpass-mode').listeners.change();
 assert.equal(e.get('highpass-frequency-label').hidden,false);
 const node=await run('getNode()');assert.equal(node.transport.highpass.frequency,450);
 e.get('highpass-mode').value='off';await e.get('highpass-mode').listeners.change();
 assert.equal(node.transport.highpass.mode,'off');assert.equal(e.get('highpass-frequency-label').hidden,true);
 e.get('highpass-mode').value='manual';await e.get('highpass-mode').listeners.change();
 await node.stop();run('node=null');assert.equal((await run('getNode()')).transport.highpass.frequency,450);
 const html=fs.readFileSync(path.join(__dirname,'../tools/index.template.html'),'utf8');
 const filterSelect=/<select id="highpass-mode">(.*?)<\/select>/.exec(html)[1];
 assert.deepEqual([...filterSelect.matchAll(/value="([^"]+)"/g)].map(m=>m[1]),['off','manual']);
 node.running=true;run('node.running=true;renderControls()');assert.equal(e.get('highpass-mode').disabled,true);
 run('node.running=false');e.get('transmission-mode').value='simplex';await e.get('transmission-mode').listeners.change();
 assert.equal(e.get('highpass-settings').hidden,true);
 e.get('simplex-role').value='receive';await e.get('simplex-role').listeners.change();assert.equal(e.get('highpass-settings').hidden,false);
 assert.equal(e.get('highpass-mode').disabled,false);
});

test('cancellation UI retains listening while waiting and provides a separate force-stop action',async()=>{
 const {elements:e,run}=setup(),node=await run('getNode()');
 node.running=true;node.active={cancellation:{done:false}};run('renderControls()');
 assert.equal(e.get('cancel').disabled,true);assert.match(e.get('cancel').textContent,/正在确认取消/);
 assert.equal(e.get('force-stop').hidden,false);assert.equal(node.running,true);
 let stopped=false;node.stop=async()=>{stopped=true;node.running=false;node.active=null;};
 await e.get('force-stop').listeners.click();
 assert.equal(stopped,true);assert.equal(run('node'),null);assert.equal(e.get('force-stop').hidden,true);
 assert.match(e.get('status').textContent,/未确认对端关闭/);
});
test('server force-stop button releases the transfer while stop-service closes listening',async()=>{
 const {elements:e,run}=setup();e.get('role').value='server';
 const n=await run('getNode()');let stopped=0;
 n.transport.stop=async()=>{stopped++;};n.transport.setProfiles=()=>{};n.running=true;
 run(`node.active=node.newSession('0011223344556677',options());
   node.active.op='put';node.beginCancellation(node.active.sid);renderControls();`);
 const cancelled=n.active.cancellation;
 await e.get('force-stop').listeners.click();
 assert.equal(run('node'),n);assert.equal(n.running,true);assert.equal(n.active,null);assert.equal(stopped,0);
 assert.equal(cancelled.done,true);assert.equal(cancelled.abort.signal.aborted,true);
 assert.equal(e.get('force-stop').hidden,true);assert.equal(e.get('start-server').disabled,true);
 assert.equal(e.get('stop-server').disabled,false);assert.match(e.get('status').textContent,/服务端继续静默监听/);
 await e.get('stop-server').listeners.click();
 assert.equal(stopped,1);assert.equal(n.running,false);assert.equal(run('node'),null);
});

test('window selector offers 4, 8, 16 and 32 blocks with 16 as default',()=>{
 const {elements:e,run}=setup();
 const html=fs.readFileSync(path.join(__dirname,'../tools/index.template.html'),'utf8');
 const body=/<select id="window">(.*?)<\/select>/.exec(html)[1];
 assert.deepEqual([...body.matchAll(/<option[^>]*>(\d+)<\/option>/g)].map(m=>Number(m[1])),[4,8,16,32]);
 assert.equal(run('options().window'),16);e.get('window').value='32';assert.equal(run('options().window'),32);
});

test('input picker requests permission only on detection, preserves selection and configures both modes',async()=>{
 let asked=0,stopped=0;let devices=[{kind:'audioinput',deviceId:'phone',label:'Phone mic'},
  {kind:'audioinput',deviceId:'usb',label:'USB Audio'},{kind:'audiooutput',deviceId:'speaker',label:'Speaker'}];
 const mediaDevices={async enumerateDevices(){return devices;},async getUserMedia(){asked++;return {getTracks:()=>[{stop(){stopped++;}}]};}};
 const {elements:e,run}=setup({mediaDevices});await new Promise(resolve=>setImmediate(resolve));
 assert.equal(asked,0);assert.deepEqual(e.get('input-device').children.map(x=>x.value),['','phone','usb']);
 await e.get('refresh-input-devices').listeners.click();assert.equal(asked,1);assert.equal(stopped,1);
 e.get('input-device').value='usb';await e.get('input-device').listeners.change();
 const node=await run('getNode()');assert.equal(node.transport.inputDeviceId,'usb');
 const simplex=run('getSimplex()');assert.equal(simplex.transport.inputDeviceId,'usb');
 node.running=true;run('renderControls()');
 assert.equal(e.get('input-device').disabled,true);assert.equal(e.get('refresh-input-devices').disabled,true);
 await e.get('refresh-input-devices').listeners.click();assert.equal(asked,1);
 node.running=false;devices=devices.filter(x=>x.deviceId!=='usb');await run('refreshInputDevices()');
 assert.equal(e.get('input-device').value,'usb');assert.match(e.get('input-device').children.at(-1).textContent,/当前未列出/);
 e.get('input-device').value='phone';await e.get('input-device').listeners.change();
 assert.equal(node.transport.inputDeviceId,'phone');assert.equal(simplex.transport.inputDeviceId,'phone');
 e.get('transmission-mode').value='simplex';await e.get('transmission-mode').listeners.change();
 assert.equal(e.get('input-device-settings').hidden,true);
});

test('input detection releases its temporary stream and unlocks controls after enumeration fails',async()=>{
 let stopped=0;
 const mediaDevices={async enumerateDevices(){throw new Error('enumeration failed');},async getUserMedia(){return {getTracks:()=>[{stop(){stopped++;}}]};}};
 const {elements:e,run}=setup({mediaDevices});await new Promise(resolve=>setImmediate(resolve));
 await e.get('refresh-input-devices').listeners.click();
 assert.equal(stopped,1);assert.equal(run('busy'),false);assert.equal(e.get('refresh-input-devices').disabled,false);
 assert.match(e.get('status').textContent,/enumeration failed/);
});

test('capture mode reaches detection and both transports, and is locked during listening',async()=>{
 const requests=[];
 const mediaDevices={async enumerateDevices(){return [];},async getUserMedia(options){requests.push(options);return {getTracks:()=>[{stop(){}}]};}};
 const {elements:e,run}=setup({mediaDevices});
 assert.equal(e.get('capture-mode').value,'data');
 e.get('capture-mode').value='voice';await e.get('capture-mode').listeners.change();
 await e.get('refresh-input-devices').listeners.click();
 assert.deepEqual(JSON.parse(JSON.stringify(requests[0])),{audio:{echoCancellation:true}});
 const node=await run('getNode()'),simplex=run('getSimplex()');
 assert.equal(node.transport.captureMode,'voice');assert.equal(simplex.transport.captureMode,'voice');
 node.running=true;run('renderControls()');assert.equal(e.get('capture-mode').disabled,true);
 node.running=false;run('renderControls()');assert.equal(e.get('capture-mode').disabled,false);
 e.get('capture-mode').value='data';await e.get('capture-mode').listeners.change();
 assert.equal(node.transport.captureMode,'data');assert.equal(simplex.transport.captureMode,'data');
 e.get('transmission-mode').value='simplex';await e.get('transmission-mode').listeners.change();
 assert.equal(e.get('capture-mode').disabled,true);
});

function memoryStorage(initial={}) {
 const data=new Map(Object.entries(initial));
 return {data,getItem:key=>data.get(key)??null,setItem:(key,value)=>data.set(key,String(value))};
}
function negotiatedResult(mode='half',low=2000) {
 const settings=(spec)=>({spec,adaptive:true,...(mode==='full'?{duplex:'full'}:{window:16})});
 return {upload:{options:settings({low,high:12000,fft:1024,cp:4,mode:6,fec:2}),received:8,count:8,estimatedKbps:10},
  download:{options:settings({low:low+500,high:16000,fft:2048,cp:5,mode:7,fec:3}),received:8,count:8,estimatedKbps:12}};
}
async function tuneInUI(app,mode,result,error) {
 const {elements:e,run}=app;
 if(e.get('transmission-mode').value!==mode){e.get('transmission-mode').value=mode;await e.get('transmission-mode').listeners.change();}
 const node=await run('getNode()');node.negotiate=async()=>{if(error)throw error;return result;};node.stop=async()=>{};
 await e.get('auto-negotiate').listeners.click();
}
const cacheKey='soundcat.negotiated-settings.v1';
const plain=value=>JSON.parse(JSON.stringify(value));

for(const mode of ['half','full'])test(mode+' successful negotiation restores both directions and mode on reopening without microphone access',async()=>{
 const storage=memoryStorage(),app=setup({localStorage:storage}),result=negotiatedResult(mode);
 await tuneInUI(app,mode,result);assert.match(app.elements.get('negotiation-result').textContent,/已保存/);
 let opened=0;const restored=setup({localStorage:storage,mediaDevices:{getUserMedia(){opened++;throw new Error('unexpected capture');}}});
 assert.equal(opened,0);assert.equal(restored.elements.get('transmission-mode').value,mode);
 assert.equal(restored.elements.get('frequency-low').value,result.download.options.spec.low);
 assert.match(restored.elements.get('negotiation-result').textContent,/已恢复/);
 for(const [op,direction] of [['put','upload'],['get','download']]){
  const settings=restored.run(`transferOptions('${op}')`);
  assert.deepEqual(plain(settings.spec),result[direction].options.spec);assert.equal(settings.duplex,mode);
  assert.equal(settings.adaptive,true);assert.equal(settings.window,16);
 }
 assert.equal(restored.run('node'),null);
});

test('quick and detailed successes replace their own saved mode without overwriting the other mode or saving manual edits',async()=>{
 const storage=memoryStorage(),app=setup({localStorage:storage});
 await tuneInUI(app,'half',negotiatedResult('half'));
 app.elements.get('tuning-depth').value='thorough';await tuneInUI(app,'full',negotiatedResult('full',3000));
 app.elements.get('frequency-low').value='4500';await app.elements.get('frequency-low').listeners.change();
 await tuneInUI(app,'half',negotiatedResult('half',2500));
 const reopened=setup({localStorage:storage});
 assert.equal(reopened.elements.get('transmission-mode').value,'half');
 assert.equal(reopened.run("transferOptions('put').spec.low"),2500);
 reopened.elements.get('transmission-mode').value='full';await reopened.elements.get('transmission-mode').listeners.change();
 assert.equal(reopened.run("transferOptions('get').spec.low"),3500,'the manual full-duplex edit must not change its saved successful result');
 assert.equal(reopened.run("transferOptions('put').spec.low"),3000);
 assert.equal(reopened.elements.get('window-label').hidden,true);
});

test('cancelled and failed negotiation leave the previous successful cache intact',async()=>{
 const storage=memoryStorage(),app=setup({localStorage:storage});await tuneInUI(app,'half',negotiatedResult());
 const saved=storage.getItem(cacheKey);
 for(const reason of ['传输已取消。','服务端未应答']){
  await tuneInUI(app,'half',null,new Error(reason));assert.equal(storage.getItem(cacheKey),saved);
  assert.match(app.elements.get('negotiation-result').textContent,/协商未完成/);
 }
 const reopened=setup({localStorage:storage});assert.equal(reopened.run("transferOptions('put').spec.low"),2000);
});

test('unreadable or unwritable browser storage does not turn successful negotiation into a failure',async()=>{
 const localStorage={getItem(){throw new Error('blocked');},setItem(){throw new Error('quota');}};
 const app=setup({localStorage}),result=negotiatedResult();await tuneInUI(app,'half',result);
 assert.match(app.elements.get('negotiation-result').textContent,/参数已应用.*无法保存/);
 assert.doesNotMatch(app.elements.get('negotiation-result').textContent,/协商未完成/);
 assert.deepEqual(plain(app.run("transferOptions('put').spec")),result.upload.options.spec);
});

test('corrupt, obsolete and invalid cached options are ignored without breaking page initialization',async()=>{
 const seed=memoryStorage(),app=setup({localStorage:seed});await tuneInUI(app,'half',negotiatedResult());
 const valid=JSON.parse(seed.getItem(cacheKey));
 const badMode=plain(valid);badMode.modes.half.upload.spec.mode=1;
 const missingDirection=plain(valid);delete missingDirection.modes.half.download;
 const wrongDuplex=plain(valid);wrongDuplex.modes.half.upload.duplex='full';
 for(const value of ['{broken',JSON.stringify({...valid,version:99}),JSON.stringify({...valid,protocol:13}),
  JSON.stringify(badMode),JSON.stringify(missingDirection),JSON.stringify(wrongDuplex)]){
  const restored=setup({localStorage:memoryStorage({[cacheKey]:value})});
  assert.equal(restored.run("transferOptions('put').spec.mode"),2);
  assert.equal(restored.elements.get('transmission-mode').value,'half');
 }
});

test('one damaged cached mode does not discard the other valid mode',async()=>{
 const storage=memoryStorage(),app=setup({localStorage:storage});
 await tuneInUI(app,'half',negotiatedResult());await tuneInUI(app,'full',negotiatedResult('full',3000));
 const cache=JSON.parse(storage.getItem(cacheKey));cache.lastMode='half';cache.modes.half.download.spec.cp=99;
 storage.setItem(cacheKey,JSON.stringify(cache));
 const restored=setup({localStorage:storage});assert.equal(restored.elements.get('transmission-mode').value,'full');
 assert.equal(restored.run("transferOptions('get').spec.low"),3500);
});

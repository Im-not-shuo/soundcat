'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
function setup({wakeLock,mediaDevices={getUserMedia(){}}}={}){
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
 const context=vm.createContext({TextEncoder,TextDecoder,AbortController,performance,Blob,URL,setTimeout,clearTimeout,setInterval,clearInterval,
  window:{isSecureContext:true,addEventListener(){}},navigator:{wakeLock,mediaDevices},
  document:{addEventListener(){},getElementById:id=>{assert.ok(elements.has(id),'missing DOM element '+id);return elements.get(id);},
   createElement:()=>new Element(),querySelectorAll:()=>[]}});
 for(const file of ['modem.js','files.js','estimates.js','tuning.js','protocol.js','audio.js','simplex.js','spectrum.js','awake.js','app.js'])vm.runInContext(fs.readFileSync(path.join(__dirname,'..',file),'utf8'),context);
 return {elements,run:code=>vm.runInContext(code,context)};
}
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

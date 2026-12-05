'use strict';
const $=id=>document.getElementById(id);
const sharedFiles=new FileSelection(),receivedURLs=new Map();
let node=null,simplex=null,busy=false,remoteFiles=[],selectedPath=null,resultURL=null;
let transmissionMode='half',simplexSettings=null;
let settingsDirection='download';const directionSettings={};
const controls=['frequency-low','frequency-high','fft','cp','mode','fec','window','adaptive'];
let estimateTimer=null;
function showEstimate(value){
  clearInterval(estimateTimer);estimateTimer=null;
  const output=$('time-estimate');output.hidden=!value;
  if(!value){output.textContent='';return;}
  const started=performance.now(),render=()=>{output.textContent=estimateText(value,(performance.now()-started)/1000);};
  render();if(!value.state)estimateTimer=setInterval(render,1000);
}
function log(message){
  $('status').textContent=message;const item=document.createElement('li');
  item.textContent=new Date().toLocaleTimeString()+' · '+message;$('events').prepend(item);
  while($('events').children.length>60)$('events').lastChild.remove();renderControls();
}
function sizeLabel(size){return size<1024?size+' B':size<1024*1024?(size/1024).toFixed(1)+' KiB':(size/1024/1024).toFixed(2)+' MiB';}
function options(){return validateTransferOptions({spec:{low:Number($('frequency-low').value),high:Number($('frequency-high').value),
  fft:Number($('fft').value),cp:Number($('cp').value),mode:Number($('mode').value),fec:Number($('fec').value)},
  window:Number($('window').value),adaptive:$('adaptive').checked});}
function summary(){try{const p=customProfile(options().spec);$('profile-summary').textContent='单包约 '+(p.frame/RATE).toFixed(2)+' 秒 · 满包约 '+(PAYLOAD*8*RATE/p.frame/1000).toFixed(2)+' kbps（不含查询、补发）';}catch(error){$('profile-summary').textContent=error.message;}}
function showSettings(settings){
  $('frequency-low').value=settings.spec.low;$('frequency-high').value=settings.spec.high;
  for(const key of ['fft','cp','mode','fec'])$(key).value=settings.spec[key];
  $('window').value=settings.window;$('adaptive').checked=settings.adaptive;summary();
}
function transferOptions(op){
  directionSettings[settingsDirection]=options();
  return directionSettings[op==='put'?'upload':'download'];
}
function renderControls(){
  const oneWay=$('transmission-mode').value==='simplex',server=$('role').value==='server';
  const active=busy||Boolean(node?.active)||Boolean(simplex?.active),listening=Boolean(node?.running||simplex?.running);
  $('server-panel').hidden=oneWay||!server;$('client-panel').hidden=oneWay||server;$('role').disabled=active||listening;
  $('half-role').hidden=oneWay;$('simplex-panel').hidden=!oneWay;$('parameters-panel').hidden=!oneWay&&server;
  $('transmission-mode').disabled=active||listening;$('simplex-role').disabled=active||listening;
  $('simplex-send-panel').hidden=$('simplex-role').value!=='send';$('simplex-receive-panel').hidden=$('simplex-role').value!=='receive';
  $('simplex-file').disabled=active;$('simplex-chunks').disabled=active;
  $('simplex-send').disabled=active||!$('simplex-file').files.length;$('simplex-listen').disabled=active;
  $('simplex-stop').disabled=!simplex?.active;
  $('direction-label').hidden=oneWay;$('direction-hint').hidden=oneWay;$('simplex-settings-hint').hidden=!oneWay;$('half-status-hint').hidden=oneWay;
  for(const id of controls)$(id).disabled=active;
  if(oneWay){$('window').disabled=true;$('adaptive').disabled=true;}
  $('gain').disabled=active||listening;
  $('share-files').disabled=active;$('clear-shared').disabled=active||!sharedFiles.selected.size;
  for(const button of document.querySelectorAll('[data-remove-shared]'))button.disabled=active;
  $('start-server').disabled=listening||busy;$('stop-server').disabled=!listening;
  $('list-files').disabled=active;$('download-file').disabled=active||!selectedPath;
  $('auto-negotiate').disabled=active;
  $('tuning-depth').disabled=active;
  $('transfer-direction').disabled=active||oneWay;
  $('upload-file').disabled=active;$('upload').disabled=active||!$('upload-file').files.length;
  $('cancel').disabled=!node?.active&&!simplex?.active;
}
function progress(p){$('progress').max=p.total||1;$('progress').value=p.sent;
  $('progress-text').textContent=p.phase+' · '+p.sent+' / '+p.total+' 包 · 已确认 '+p.confirmed+' 包'+(p.resent?' · 补发 '+p.resent+' 包':'');renderControls();}
async function getNode(){
  if(node)return node;
  const transport=new AudioTransport({gain:Number($('gain').value),onError:error=>{log(error.message);node?.stop().catch(()=>{});}});
  node=new SoundNode({role:$('role').value,transport,files:sharedFiles,onStatus:log,onProgress:progress,onEstimate:showEstimate,onReceived:renderReceived});
  return node;
}
function getSimplex(){
  if(!simplex)simplex=new SimplexNode({transport:new AudioTransport({gain:Number($('gain').value),onError:error=>{log(error.message);simplex?.stop().catch(()=>{});}}),
    onStatus:log,onProgress:progress,onEstimate:showEstimate,onFeedback:text=>{$('simplex-feedback').textContent=text;},
    onFile:result=>saveLink(new Blob([result.content]),result.name)});
  simplex.transport.gain=Number($('gain').value);return simplex;
}
function cell(row,text){const td=document.createElement('td');td.textContent=text;row.append(td);return td;}
function emptyTable(target,text){target.replaceChildren();const row=document.createElement('tr');const td=cell(row,text);td.colSpan=3;target.append(row);}
function saveLink(file,name){if(resultURL)URL.revokeObjectURL(resultURL);resultURL=URL.createObjectURL(file);
  const link=$('download-result');link.href=resultURL;link.download=name;link.textContent='保存文件：'+name;link.hidden=false;}
async function renderShared(){
  const files=await sharedFiles.list(),target=$('shared-files');target.replaceChildren();
  if(!files.length)emptyTable(target,'尚未选择文件；服务端仍可接收客户端上传。');
  for(const file of files){const row=document.createElement('tr');cell(row,file.name);cell(row,sizeLabel(file.size));
    const td=cell(row,''),button=document.createElement('button');button.textContent='移除共享';button.setAttribute('data-remove-shared','');
    button.addEventListener('click',()=>action(async()=>{if(busy||node?.active)return;sharedFiles.remove(file.path);await renderShared();}));td.append(button);target.append(row);}
  renderControls();
}
function renderReceived(){
  const target=$('received-files');target.replaceChildren();
  for(const [id,url] of receivedURLs)if(!sharedFiles.received.has(id)){URL.revokeObjectURL(url);receivedURLs.delete(id);}
  if(!sharedFiles.received.size)emptyTable(target,'尚未收到上传文件');
  for(const [id,file] of sharedFiles.received){
    const row=document.createElement('tr');cell(row,file.name);cell(row,sizeLabel(file.blob.size));const td=cell(row,'');
    if(!receivedURLs.has(id))receivedURLs.set(id,URL.createObjectURL(file.blob));
    const link=document.createElement('a');link.href=receivedURLs.get(id);link.download=file.name;link.textContent='保存到本机';link.className='button';td.append(link);
    const remove=document.createElement('button');remove.textContent='移除';remove.addEventListener('click',()=>{sharedFiles.removeReceived(id);renderReceived();});td.append(' ',remove);target.append(row);
  }
}
function renderRemote(){
  const target=$('remote-files');target.replaceChildren();selectedPath=null;
  if(!remoteFiles.length)emptyTable(target,'服务端尚未选择可共享文件。');
  for(const file of remoteFiles){const row=document.createElement('tr'),td=cell(row,''),radio=document.createElement('input');
    radio.type='radio';radio.name='remote-file';radio.disabled=file.size>MAX_FILE;
    radio.setAttribute('aria-label','选择 '+(file.name||file.path));radio.addEventListener('change',()=>{selectedPath=file.path;renderControls();});td.append(radio);
    cell(row,file.name||file.path);cell(row,sizeLabel(file.size)+(file.size>MAX_FILE?'（不可传输）':''));target.append(row);}
  renderControls();
}
async function action(fn){try{await fn();}catch(error){log(error.message);}finally{renderControls();}}
$('role').addEventListener('change',()=>action(async()=>{if(node)await node.stop();node=null;await renderShared();renderReceived();}));
$('share-files').addEventListener('change',()=>action(async()=>{
  try{if(busy||node?.active)throw new Error('传输期间不能修改共享列表，请会话结束后重试。');
    sharedFiles.add($('share-files').files);await renderShared();log('共享列表已更新；客户端重新获取列表即可看到所选文件。');
  }finally{$('share-files').value='';}
}));
$('clear-shared').addEventListener('click',()=>action(async()=>{if(busy||node?.active)return;sharedFiles.clear();await renderShared();}));
$('start-server').addEventListener('click',()=>action(async()=>{busy=true;renderControls();try{const n=await getNode();await n.start();}finally{busy=false;}}));
$('stop-server').addEventListener('click',()=>action(async()=>{if(node)await node.stop();node=null;}));
async function request(op,file){
  if(busy)return;const settings=transferOptions(op);busy=true;renderControls();
  try{const n=await getNode();const result=await n.transact(op,settings,file);
    if(op==='list'){remoteFiles=result;renderRemote();}
    else if(op==='get')saveLink(new Blob([result.content]),result.name);
    else log('上传成功：'+result.received+'；请在服务端点击“保存到本机”。');
  }finally{busy=false;if(node){await node.stop(true);node=null;}renderControls();}
}
$('list-files').addEventListener('click',()=>action(()=>request('list')));
$('download-file').addEventListener('click',()=>action(()=>request('get',selectedPath)));
$('upload-file').addEventListener('change',renderControls);
$('upload').addEventListener('click',()=>action(()=>request('put',$('upload-file').files[0])));
$('auto-negotiate').addEventListener('click',()=>action(async()=>{
  if(busy)return;busy=true;renderControls();$('negotiation-result').textContent='正在探测，请保持两端设备位置不变…';
  try {
    const n=await getNode(),result=await n.negotiate({thorough:$('tuning-depth').value==='thorough'});
    for(const direction of ['upload','download'])directionSettings[direction]=result[direction].options;
    showSettings(directionSettings[settingsDirection]);
    $('negotiation-result').textContent='已分别应用：'+['upload','download'].map(direction=>{
      const measured=result[direction],settings=measured.options;
      return (direction==='upload'?'上传':'下载')+' '+settings.spec.low+'–'+settings.spec.high+' Hz · FFT '+settings.spec.fft+
        ' · '+MODES[settings.spec.mode].toUpperCase()+' · 纠错 '+FEC_LABELS[settings.spec.fec]+' · 前缀 '+PREFIX_RATIOS[settings.spec.cp]+
        ' · '+settings.window+' 块/窗口 · 复核 '+measured.received+'/'+measured.count+' · 估计 '+measured.estimatedKbps.toFixed(2)+' kbps';
    }).join('；')+'（非保证速率）。';
  }catch(error){$('negotiation-result').textContent='协商未完成，保留原传输参数。';throw error;}
  finally{busy=false;if(node){await node.stop(true);node=null;}renderControls();}
}));
$('cancel').addEventListener('click',()=>action(async()=>{if(node)await node.cancel();if(simplex?.active){await simplex.stop();log('单工任务已取消。');}}));
$('transmission-mode').addEventListener('change',()=>action(async()=>{
  try{if(transmissionMode==='half')directionSettings[settingsDirection]=options();else simplexSettings=options();}
  catch(error){$('transmission-mode').value=transmissionMode;throw error;}
  if(node){await node.stop(true);node=null;}if(simplex)await simplex.stop();
  transmissionMode=$('transmission-mode').value;
  showSettings(transmissionMode==='simplex'?simplexSettings:directionSettings[settingsDirection]);
  if(transmissionMode==='simplex')$('data-settings').open=true;
}));
$('simplex-role').addEventListener('change',renderControls);
$('simplex-file').addEventListener('change',renderControls);
$('simplex-send').addEventListener('click',()=>action(async()=>{
  const spec=options().spec;busy=true;renderControls();
  try{await getSimplex().send($('simplex-file').files[0],spec,$('simplex-chunks').value);}finally{busy=false;}
}));
$('simplex-listen').addEventListener('click',()=>action(async()=>{
  const spec=options().spec;busy=true;renderControls();try{await getSimplex().listen(spec);}finally{busy=false;}
}));
$('simplex-stop').addEventListener('click',()=>action(async()=>{if(simplex)await simplex.stop();log('单工任务已停止。');}));
$('transfer-direction').addEventListener('change',()=>action(async()=>{
  try{directionSettings[settingsDirection]=options();}catch(error){$('transfer-direction').value=settingsDirection;throw error;}
  settingsDirection=$('transfer-direction').value;showSettings(directionSettings[settingsDirection]);
}));
for(const id of controls)$(id).addEventListener('change',()=>{summary();$('negotiation-result').textContent='参数已手动修改，可重新自动协商。';});
window.addEventListener('pagehide',()=>{showEstimate(null);node?.stop();simplex?.stop();if(resultURL)URL.revokeObjectURL(resultURL);});
if(!window.isSecureContext||!navigator.mediaDevices?.getUserMedia)$('warning').textContent='麦克风需要 HTTPS 或本机 localhost。请通过 HTTPS 静态页面打开；文件选择和声波通信均在浏览器中运行。';
directionSettings.upload=options();directionSettings.download=options();simplexSettings=options();
summary();renderControls();renderShared();renderReceived();

'use strict';
const $=id=>document.getElementById(id);
const spectrumDisplay=new SpectrumDisplay($('input-spectrum'),$('output-spectrum'),$('input-spectrum-status'),$('output-spectrum-status'));
const sharedFiles=new FileSelection(),receivedURLs=new Map();
let node=null,simplex=null,busy=false,remoteFiles=[],selectedPath=null,resultURL=null;
let transmissionMode='half',simplexSettings=null;
let settingsDirection='download',directionSettings={};
const duplexSettings={half:directionSettings,full:{}};
const controls=['frequency-low','frequency-high','fft','cp','mode','fec','window','adaptive'];
let receiverNoiseProfile=null;
let estimateTimer=null;
let pageLeaving=false;
const screenAwake=new ScreenAwake({onChange:showAwake});
function showAwake(state){
  $('awake-status').textContent=({idle:'监听或传输期间自动请求保持屏幕常亮。',requesting:'正在请求屏幕常亮…',
    held:'屏幕常亮已开启，请保持页面在前台。',hidden:'页面已进入后台，常亮已释放；请返回页面继续。',
    unsupported:'当前浏览器或访问方式不支持常亮，请在手机设置中延长自动锁屏时间。',
    unavailable:'系统未允许保持常亮或已释放常亮，请重试或在手机设置中延长自动锁屏时间。'})[state];
  showAudioState();
}
function audioTransports(){return [node?.transport,simplex?.transport].filter(t=>t?.context);}
function showAudioState(){
  const interrupted=audioTransports().some(t=>t.context.state!=='running'&&t.context.state!=='closed');
  $('audio-interrupted').hidden=!interrupted;
  $('resume-connection').hidden=!screenAwake.active||(!interrupted&&!['unavailable','unsupported'].includes(screenAwake.state));
}
function recoverActivity(){
  if(pageLeaving||document.visibilityState==='hidden')return;
  screenAwake.request();
  // Invoke resume directly in the click handler when user activation is needed.
  for(const transport of audioTransports())transport.resume().then(running=>{
    showAudioState();
    if(!running&&transport.context)log('音频尚未恢复，请点击“恢复音频 / 重试常亮”。');
  }).catch(()=>{showAudioState();log('浏览器未恢复音频，请再次点击恢复；若麦克风已断开，请重新开启监听。');});
}
function filterOptions(){return validateHighpass({mode:$('highpass-mode').value,frequency:Number($('highpass-frequency').value)});}
function showFilter(state) {
  const label=state.mode==='off'?'高通已关闭':(state.mode==='auto'?'自动高通':'手动高通')+' · '+
    (state.cutoff?state.cutoff+' Hz':'旁路')+(state.active?'':'（未监听）');
  $('highpass-status').textContent=label+(state.limited?' · 为保护当前 '+state.low+' Hz 起始频带，已降低截止频率':'')+
    (state.mode==='auto'?(state.noiseProfile?' · 静默测量：低频峰值 '+state.noiseProfile.peakHz+' Hz / '+state.noiseProfile.peakDb+' dBFS':' · 尚未测量噪声，自动协商时将先静默测量'):'');
}
function filterChanged(state){if(state.active)receiverNoiseProfile=state.noiseProfile;showFilter(state);}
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
  duplex:transmissionMode==='full'?'full':'half',window:Number($('window').value),adaptive:$('adaptive').checked});}
function summary(){try{const p=customProfile(options().spec);$('profile-summary').textContent='单包约 '+(p.frame/RATE).toFixed(2)+' 秒 · 满包约 '+(PAYLOAD*8*RATE/p.frame/1000).toFixed(2)+(transmissionMode==='full'?' kbps（不含 ACK 限速、补发）':' kbps（不含查询、补发）');}catch(error){$('profile-summary').textContent=error.message;}}
function showSettings(settings){
  $('frequency-low').value=settings.spec.low;$('frequency-high').value=settings.spec.high;
  for(const key of ['fft','cp','mode','fec'])$(key).value=settings.spec[key];
  if(settings.window!==undefined)$('window').value=settings.window;$('adaptive').checked=settings.adaptive;summary();
}
function transferOptions(op){
  directionSettings[settingsDirection]=options();
  const settings=directionSettings[op==='put'?'upload':'download'];
  return {...settings,window:settings.window??16,duplex:transmissionMode==='full'?'full':'half'};
}
function renderControls(){
  const oneWay=$('transmission-mode').value==='simplex',server=$('role').value==='server';
  const active=busy||Boolean(node?.active)||Boolean(simplex?.active),listening=Boolean(node?.running||simplex?.running);
  screenAwake.setActive(!pageLeaving&&(active||listening));showAudioState();
  $('server-panel').hidden=oneWay||!server;$('client-panel').hidden=oneWay||server;$('role').disabled=active||listening;
  $('half-role').hidden=oneWay;$('simplex-panel').hidden=!oneWay;$('parameters-panel').hidden=!oneWay&&server;
  $('transmission-mode').disabled=active||listening;$('simplex-role').disabled=active||listening;
  $('simplex-send-panel').hidden=$('simplex-role').value!=='send';$('simplex-receive-panel').hidden=$('simplex-role').value!=='receive';
  $('simplex-file').disabled=active;$('simplex-chunks').disabled=active;
  $('simplex-send').disabled=active||!$('simplex-file').files.length;$('simplex-listen').disabled=active;
  $('simplex-stop').disabled=!simplex?.active;
  $('direction-label').hidden=oneWay;$('direction-hint').hidden=oneWay;$('simplex-settings-hint').hidden=!oneWay;$('half-status-hint').hidden=oneWay;
  for(const id of controls)$(id).disabled=active;
  $('window-label').hidden=oneWay||transmissionMode==='full';
  $('window-hint').hidden=oneWay||transmissionMode==='full';
  $('full-status-hint').hidden=transmissionMode!=='full';
  $('half-status-hint').hidden=transmissionMode!=='half';
  $('adaptive-text').textContent=transmissionMode==='full'?'自动调整补发参数':'自动扩大窗口并调整补发参数';
  if(oneWay||transmissionMode==='full')$('window').disabled=true;
  if(oneWay)$('adaptive').disabled=true;
  $('gain').disabled=active||listening;
  const playbackOnly=oneWay&&$('simplex-role').value==='send';
  $('highpass-mode').disabled=active||listening||playbackOnly;
  $('highpass-frequency-label').hidden=$('highpass-mode').value!=='manual';
  $('highpass-frequency').disabled=active||listening||playbackOnly||$('highpass-mode').value!=='manual';
  $('highpass-settings').hidden=playbackOnly;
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
  const transport=new AudioTransport({gain:Number($('gain').value),onState:showAudioState,highpass:filterOptions(),noiseProfile:receiverNoiseProfile,onFilter:filterChanged,onSpectrum:value=>spectrumDisplay.setSource(value),onError:error=>{log(error.message);node?.stop().catch(()=>{}).finally(renderControls);}});
  node=new SoundNode({role:$('role').value,duplex:transmissionMode,transport,files:sharedFiles,onStatus:log,onProgress:progress,onEstimate:showEstimate,onReceived:renderReceived});
  return node;
}
function getSimplex(){
  if(!simplex)simplex=new SimplexNode({transport:new AudioTransport({gain:Number($('gain').value),onState:showAudioState,highpass:filterOptions(),noiseProfile:receiverNoiseProfile,onFilter:filterChanged,onSpectrum:value=>spectrumDisplay.setSource(value),onError:error=>{log(error.message);simplex?.stop().catch(()=>{}).finally(renderControls);}}),
    onStatus:log,onProgress:progress,onEstimate:showEstimate,onFeedback:text=>{$('simplex-feedback').textContent=text;},
    onFile:result=>saveLink(new Blob([result.content]),result.name)});
  simplex.transport.gain=Number($('gain').value);simplex.transport.setHighpass(filterOptions());
  simplex.transport.setNoiseProfile(receiverNoiseProfile);return simplex;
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
        (transmissionMode==='full'?' · 逐包 ACK · 复核 ':' · '+settings.window+' 块/窗口 · 复核 ')+measured.received+'/'+measured.count+' · 估计 '+measured.estimatedKbps.toFixed(2)+' kbps';
    }).join('；')+'（非保证速率）。'+(result.noise?' 静默测量建议：本机 '+result.noise.local.cutoff+' Hz，对端 '+result.noise.remote.cutoff+' Hz；仅自动模式应用，实际值按接收频带限制。':'');
  }catch(error){$('negotiation-result').textContent='协商未完成，保留原传输参数。';throw error;}
  finally{busy=false;if(node){await node.stop(true);node=null;}renderControls();}
}));
$('cancel').addEventListener('click',()=>action(async()=>{if(node)await node.cancel();if(simplex?.active){await simplex.stop();log('单工任务已取消。');}}));
$('transmission-mode').addEventListener('change',()=>action(async()=>{
  try{if(transmissionMode!=='simplex')directionSettings[settingsDirection]=options();else simplexSettings=options();}
  catch(error){$('transmission-mode').value=transmissionMode;throw error;}
  if(node){await node.stop(true);node=null;}if(simplex)await simplex.stop();
  transmissionMode=$('transmission-mode').value;
  if(transmissionMode!=='simplex')directionSettings=duplexSettings[transmissionMode];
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
for(const id of ['highpass-mode','highpass-frequency'])$(id).addEventListener('change',()=>action(async()=>{
  const settings=filterOptions();
  if(node)node.transport.setHighpass(settings);
  if(simplex)simplex.transport.setHighpass(settings);
  if(!node&&!simplex)showFilter(new AudioTransport({highpass:settings,noiseProfile:receiverNoiseProfile}).filterState());
  $('negotiation-result').textContent='接收滤波已修改，请重新自动协商验证效果。';
}));
window.addEventListener('resize',()=>spectrumDisplay.draw());
$('resume-connection').addEventListener('click',recoverActivity);
document.addEventListener('visibilitychange',()=>{screenAwake.visibilityChanged();if(screenAwake.active)recoverActivity();});
window.addEventListener('pageshow',()=>{pageLeaving=false;renderControls();});
window.addEventListener('pagehide',()=>{pageLeaving=true;screenAwake.setActive(false);spectrumDisplay.setSource(null);showEstimate(null);node?.stop();simplex?.stop();if(resultURL)URL.revokeObjectURL(resultURL);});
if(!window.isSecureContext||!navigator.mediaDevices?.getUserMedia)$('warning').textContent='麦克风需要 HTTPS 或本机 localhost。请通过 HTTPS 静态页面打开；文件选择和声波通信均在浏览器中运行。';
directionSettings.upload=options();directionSettings.download=options();simplexSettings=options();
for(const direction of ['upload','download'])duplexSettings.full[direction]=validateTransferOptions({...options(),duplex:'full'});
summary();renderControls();renderShared();renderReceived();

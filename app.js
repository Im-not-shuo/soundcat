'use strict';
const $=id=>document.getElementById(id);
const spectrumDisplay=new SpectrumDisplay($('input-spectrum'),$('output-spectrum'),$('input-spectrum-status'),$('output-spectrum-status'));
const sharedFiles=new FileSelection(),receivedURLs=new Map();
const resumeStore=new ResumeStore();
// Translate peer errors only when displaying them; Python keeps its English messages.
const peerErrorTranslations=new Map([
  ['Invalid file name.','文件名无效。'],
  ['Start block is outside this file. Blocks are numbered from 1.','起始块超出文件范围，块号从 1 开始。'],
  ['Files must be smaller than 4 GiB.','文件必须小于 4 GiB。'],
  ['Invalid packet index.','包编号无效。'],
  ['Source file changed during transmission.','源文件在传输过程中发生了变化。'],
  ['Source file was truncated during transmission.','源文件在传输过程中被截断。'],
  ['The out directory contains more than 10000 files.','服务端 out/ 目录中的文件超过 10000 个。'],
  ['The requested file is not available in out/.','请求的文件不在服务端 out/ 目录中，请重新获取文件列表。'],
  ['Invalid packet count.','总包数无效。'],
  ['A file checksum is required for resume.','断点续传需要文件校验值。'],
  ['The partial-file directory must not be a symbolic link.','服务端的断点目录不能是符号链接。'],
  ['Partial-file records must not be symbolic links.','服务端的断点文件不能是符号链接。'],
  ['Invalid checkpoint.','断点记录无效。'],
  ['Missing prefix data.','起始块之前的数据缺失。'],
  ['No matching complete prefix for this start block. Select an earlier block or start from block 1.','未找到此起始块所需的完整前缀数据，请选择更早的块或从第 1 块重新传输。'],
  ['A retained partial file and checksum are required for resume.','断点续传需要保留的未完成文件及其校验值。'],
  ['Incomplete retained header.','保留的文件头不完整。'],
  ['Invalid retained header.','保留的文件头无效。'],
  ['Retained prefix does not match the negotiated file.','保留的数据与协商的文件不匹配。'],
  ['Transfer identification mismatch.','传输标识不匹配。'],
  ['Invalid data packet.','数据包无效。'],
  ['Incomplete file header.','文件头不完整。'],
  ['Invalid file length.','文件长度无效。'],
  ['The received file does not match the negotiated metadata.','收到的文件与协商的信息不一致。'],
  ['File CRC verification failed.','文件 CRC 校验失败。'],
  ['Cannot allocate a received file name.','服务端无法为收到的文件分配文件名。'],
  ['Invalid transfer options.','传输参数无效。'],
  ['This server supports half-duplex sessions only.','此服务端仅支持半双工会话。'],
  ['Invalid window or adaptive setting.','窗口或自动适应设置无效。'],
  ['Start block must be a positive integer.','起始块必须是正整数。'],
  ['Missing file metadata.','缺少文件信息。'],
  ['Invalid file checksum.','文件校验值无效。'],
  ['Invalid file metadata.','文件信息无效。'],
  ['Invalid request.','请求无效。'],
  ['Invalid request parameters.','请求参数无效。'],
  ['The server is busy with another session.','服务端正在处理另一会话，请稍后重试。'],
  ['This session has already ended.','此会话已经结束，请重新发起请求。'],
  ['Select half-duplex on both devices.','请在两端都选择半双工模式。'],
  ['Unsupported file operation.','不支持此文件操作。'],
  ['File listings must start from block 1.','文件列表必须从第 1 块开始传输。'],
  ['Missing upload metadata.','缺少上传文件信息。'],
  ['The session does not exist or has ended.','会话不存在或已结束。'],
  ['The session is closing.','会话正在关闭。'],
  ['Not a tuning session.','当前不是参数协商会话。'],
  ['Invalid probe parameters.','测试包参数无效。'],
  ['Probe identification mismatch.','测试标识不匹配。'],
  ['Unsupported tuning request.','不支持此协商请求。'],
  ['A tuning session cannot start a file transfer.','参数协商不能启动文件传输。'],
  ['The file has not been received completely.','文件尚未接收完整。'],
  ['Close identification mismatch.','关闭请求标识不匹配。'],
  ['Unsupported request.','不支持此请求。'],
  ['Missing modulation profile.','缺少调制参数。'],
  ['Profile values must be integers.','调制参数必须为整数。'],
  ['Invalid modulation profile.','调制参数无效。'],
  ['The frequency band must contain at least 32 carriers.','频带必须包含至少 32 个子载波，请加宽频带或增加 FFT 点数。'],
  ['Invalid frame size.','帧长度无效。'],
  ['A packet exceeds 30 seconds; widen the band or raise the rate.','单包超过 30 秒，请加宽频带或提高码率。'],
]);
function browserMessage(message){
  let text=String(message);
  for(const [english,chinese] of peerErrorTranslations)text=text.split(english).join(chinese);
  return text;
}
let node=null,simplex=null,busy=false,remoteFiles=[],selectedPath=null,resultURL=null;
let transmissionMode='half',simplexSettings=null;
let settingsDirection='download',directionSettings={};
const duplexSettings={half:directionSettings,full:{}};
const NEGOTIATION_CACHE_KEY='soundcat.negotiated-settings.v1';
const savedNegotiations={};
const controls=['frequency-low','frequency-high','fft','cp','mode','fec','window','adaptive'];
let estimateTimer=null;
let pageLeaving=false;
let lastInputDescription='';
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
async function refreshInputDevices() {
  if(!navigator.mediaDevices?.enumerateDevices)return;
  const devices=(await navigator.mediaDevices.enumerateDevices()).filter(device=>device.kind==='audioinput');
  const select=$('input-device'),selected=select.value,items=[];
  const option=(value,label)=>{const item=document.createElement('option');item.value=value;item.textContent=label;items.push(item);};
  option('','系统默认输入');
  for(const [index,device] of devices.entries())if(device.deviceId)
    option(device.deviceId,device.label||'音频输入 '+(index+1)+'（授权后显示名称）');
  if(selected&&!devices.some(device=>device.deviceId===selected))option(selected,'此前选择的输入（当前未列出，请重新选择）');
  select.replaceChildren(...items);select.value=selected;
}
function showInput(state) {
  if(!state){$('input-device-status').textContent='输入已停止。'+(lastInputDescription?'上次：'+lastInputDescription:'');return;}
  lastInputDescription=inputDescription(state);$('input-device-status').textContent=lastInputDescription;
  log(lastInputDescription);
  refreshInputDevices().catch(()=>{});
}
function showFilter(state) {
  const label=state.mode==='off'?'高通已关闭':'手动高通'+' · '+
    (state.cutoff?state.cutoff+' Hz':'旁路')+(state.active?'':'（未监听）');
  $('highpass-status').textContent=label+(state.limited?' · 为保护当前 '+state.low+' Hz 起始频带，已降低截止频率':'');
}
function showEstimate(value){
  clearInterval(estimateTimer);estimateTimer=null;
  const output=$('time-estimate');output.hidden=!value;
  if(!value){output.textContent='';return;}
  const started=performance.now(),render=()=>{output.textContent=estimateText(value,(performance.now()-started)/1000);};
  render();if(!value.state)estimateTimer=setInterval(render,1000);
}
function log(message){
  message=browserMessage(message);
  $('status').textContent=message;const item=document.createElement('li');
  item.textContent=new Date().toLocaleTimeString()+' · '+message;$('events').prepend(item);
  while($('events').children.length>60)$('events').lastChild.remove();renderControls();
}
function sizeLabel(size){return size<1024?size+' B':size<1024*1024?(size/1024).toFixed(1)+' KiB':(size/1024/1024).toFixed(2)+' MiB';}
function options(){return validateTransferOptions({spec:{low:Number($('frequency-low').value),high:Number($('frequency-high').value),
  fft:Number($('fft').value),cp:Number($('cp').value),mode:Number($('mode').value),fec:Number($('fec').value)},
  duplex:transmissionMode==='full'?'full':'half',window:Number($('window').value),adaptive:$('adaptive').checked});}
function summary(){try{const p=customProfile(options().spec);$('profile-summary').textContent='每包最多 '+PAYLOAD+' 字节 · 单包约 '+(p.frame/RATE).toFixed(2)+' 秒 · 满包约 '+(PAYLOAD*8*RATE/p.frame/1000).toFixed(2)+(transmissionMode==='full'?' kbps（不含 ACK 限速、补发）':' kbps（不含查询、补发）');}catch(error){$('profile-summary').textContent=error.message;}}
function showSettings(settings){
  $('frequency-low').value=settings.spec.low;$('frequency-high').value=settings.spec.high;
  for(const key of ['fft','cp','mode','fec'])$(key).value=settings.spec[key];
  if(settings.window!==undefined)$('window').value=settings.window;$('adaptive').checked=settings.adaptive;summary();
}
function validatedNegotiation(mode,pair) {
  if(!['half','full'].includes(mode))throw new Error('缓存模式无效。');
  const result={};
  for(const direction of ['upload','download']) {
    const settings=validateTransferOptions(pair?.[direction]);
    if(settings.duplex!==mode)throw new Error('缓存参数模式不匹配。');
    result[direction]=settings;
  }
  return result;
}
function saveNegotiation(mode,pair) {
  savedNegotiations[mode]=validatedNegotiation(mode,pair);
  try {
    const storage=globalThis.localStorage;if(!storage)return false;
    storage.setItem(NEGOTIATION_CACHE_KEY,JSON.stringify({version:1,protocol:PROTOCOL_VERSION,lastMode:mode,modes:savedNegotiations}));
    return true;
  } catch{return false;}
}
function restoreNegotiations() {
  let cache;
  try{cache=JSON.parse(globalThis.localStorage?.getItem(NEGOTIATION_CACHE_KEY)||'null');}catch{return;}
  if(cache?.version!==1||cache.protocol!==PROTOCOL_VERSION)return;
  for(const mode of ['half','full']) {
    try {
      const pair=validatedNegotiation(mode,cache.modes?.[mode]);
      savedNegotiations[mode]=pair;
      // Keep the saved snapshot separate from editable in-page settings.
      Object.assign(duplexSettings[mode],validatedNegotiation(mode,pair));
    } catch{} // A damaged mode must not prevent restoring the other one.
  }
  const mode=['half','full'].includes(cache.lastMode)&&savedNegotiations[cache.lastMode]?cache.lastMode:
    ['half','full'].find(value=>savedNegotiations[value]);
  if(!mode)return;
  transmissionMode=mode;$('transmission-mode').value=mode;directionSettings=duplexSettings[mode];
  showSettings(directionSettings[settingsDirection]);
  showNegotiation('已恢复上次'+(mode==='full'?'全双工':'半双工')+'协商的上传和下载参数，可直接传输。设备或连接环境改变后请重新协商。');
}
function transferOptions(op){
  directionSettings[settingsDirection]=options();
  const settings=directionSettings[op==='put'?'upload':'download'];
  const startBlock=transmissionMode==='half'&&op!=='list'?Number($('start-block').value):1;
  return {...validateTransferOptions({...settings,window:settings.window??16,duplex:transmissionMode==='full'?'full':'half',startBlock}),window:settings.window??16};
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
  $('start-block-settings').hidden=transmissionMode!=='half'||server;
  $('start-block').disabled=active||transmissionMode!=='half'||server;
  const partials=resumeStore.list().filter(item=>item.received>0);
  $('resume-status').hidden=transmissionMode!=='half'||!partials.length;
  $('resume-status').textContent=partials.map(item=>item.name+'：已接收包数 '+item.received+'/'+item.total+
    ' | 续传起始块 '+item.nextBlock+'。').join(' ')+
    ' 请保持接收页面打开，刷新会清除未完成文件。';
  $('window-label').hidden=oneWay||transmissionMode==='full';
  $('window-hint').hidden=oneWay||transmissionMode==='full';
  $('full-status-hint').hidden=transmissionMode!=='full';
  $('half-status-hint').hidden=transmissionMode!=='half';
  $('adaptive-text').textContent=transmissionMode==='full'?'自动升降调制与补发参数':'自动调整窗口、升降调制与补发参数';
  if(oneWay||transmissionMode==='full')$('window').disabled=true;
  if(oneWay)$('adaptive').disabled=true;
  $('gain').disabled=active||listening;
  const playbackOnly=oneWay&&$('simplex-role').value==='send';
  $('input-device-settings').hidden=playbackOnly;
  $('input-device').disabled=active||listening||playbackOnly;
  $('capture-mode').disabled=active||listening||playbackOnly;
  $('refresh-input-devices').disabled=active||listening||playbackOnly;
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
  const uploadFile=$('upload-file').files[0];
  $('upload-file-info').hidden=!uploadFile;
  $('upload-file-info').textContent=uploadFile?'文件大小：'+sizeLabel(uploadFile.size):'';
  const cancelling=Boolean(node?.active?.cancellation&&!node.active.cancellation.done);
  $('cancel').disabled=cancelling||(!node?.active&&!simplex?.active);
  $('cancel').textContent=cancelling?'正在确认取消…':'取消当前传输';
  $('force-stop').hidden=!cancelling;
}
function progress(p){$('progress').max=p.total||1;$('progress').value=p.sent;
  let text=(p.direction==='receive'?'已接收包数':'已发送包数')+' '+p.sent+'/'+p.total;
  if(p.direction!=='receive')text+=' | 已确认包数 '+p.confirmed+'/'+p.total;
  if(p.canResume&&Number.isInteger(p.prefixPackets)&&p.prefixPackets<p.total)
    text+=' | 续传起始块 '+(Math.floor(p.prefixPackets/PACKETS_PER_CHUNK)+1);
  $('progress-text').textContent=text;renderControls();}
async function getNode(){
  if(node)return node;
  const transport=new AudioTransport({gain:Number($('gain').value),inputDeviceId:$('input-device').value,captureMode:$('capture-mode').value,onInput:showInput,onState:showAudioState,highpass:filterOptions(),onFilter:showFilter,onSpectrum:value=>spectrumDisplay.setSource(value),onError:error=>{log(error.message);node?.stop().catch(()=>{}).finally(renderControls);}});
  node=new SoundNode({role:$('role').value,duplex:transmissionMode,transport,files:sharedFiles,resumeStore,onStatus:log,onProgress:progress,onEstimate:showEstimate,onReceived:renderReceived});
  return node;
}
function getSimplex(){
  if(!simplex)simplex=new SimplexNode({transport:new AudioTransport({gain:Number($('gain').value),inputDeviceId:$('input-device').value,captureMode:$('capture-mode').value,onInput:showInput,onState:showAudioState,highpass:filterOptions(),onFilter:showFilter,onSpectrum:value=>spectrumDisplay.setSource(value),onError:error=>{log(error.message);simplex?.stop().catch(()=>{}).finally(renderControls);}}),
    onStatus:log,onProgress:progress,onEstimate:showEstimate,onFeedback:text=>{$('simplex-feedback').textContent=text;},
    onFile:result=>saveLink(new Blob([result.content]),result.name)});
  simplex.transport.gain=Number($('gain').value);simplex.transport.setHighpass(filterOptions());
  simplex.transport.setInputDevice($('input-device').value);
  simplex.transport.setCaptureMode($('capture-mode').value);
  return simplex;
}
function cell(row,text){const td=document.createElement('td');td.textContent=text;row.append(td);return td;}
function showNegotiation(message,result=null){
  $('negotiation-result').textContent=message;
  $('negotiation-details').hidden=!result;
  const rows=$('negotiation-rows');rows.replaceChildren();
  if(!result)return;
  const prefixes=['1/8','1/4','3/8','1/2','1/16','1/32'];
  for(const direction of ['upload','download']) {
    const measured=result[direction],settings=measured.options,spec=settings.spec;
    const row=document.createElement('tr'),heading=document.createElement('th');
    heading.scope='row';heading.textContent=direction==='upload'?'上传':'下载';row.append(heading);
    for(const value of [spec.low+'–'+spec.high+' Hz',spec.fft,MODES[spec.mode].toUpperCase(),
      FEC_LABELS[spec.fec],prefixes[spec.cp],transmissionMode==='full'?'逐包 ACK':settings.window+' 块/窗口',
      measured.received+'/'+measured.count,measured.estimatedKbps.toFixed(2)+' kbps'])cell(row,value);
    rows.append(row);
  }
}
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
$('refresh-input-devices').addEventListener('click',()=>action(async()=>{
  if(busy||node?.running||simplex?.running)return;
  if(!navigator.mediaDevices?.getUserMedia||!navigator.mediaDevices.enumerateDevices)
    throw new Error('当前浏览器无法列出音频输入，请使用 HTTPS 页面和支持麦克风权限的浏览器。');
  busy=true;renderControls();let stream;
  try {
    stream=await navigator.mediaDevices.getUserMedia(inputConstraints('',$('capture-mode').value));
    await refreshInputDevices();
    $('input-device-status').textContent='设备列表已刷新，请选择与其他 App 相同的输入，再开始监听。';
  } finally{stream?.getTracks().forEach(track=>track.stop());busy=false;}
}));
$('input-device').addEventListener('change',()=>action(async()=>{
  const id=$('input-device').value;node?.transport.setInputDevice(id);simplex?.transport.setInputDevice(id);
  $('input-device-status').textContent='输入选择已更改，下次开启监听时生效。';
}));
$('capture-mode').addEventListener('change',()=>action(async()=>{
  const mode=$('capture-mode').value;
  node?.transport.setCaptureMode(mode);simplex?.transport.setCaptureMode(mode);
  $('input-device-status').textContent='采集模式已更改，下次开启监听时生效。请核对输入频谱和浏览器报告的设置。';
}));
navigator.mediaDevices?.addEventListener?.('devicechange',()=>refreshInputDevices().catch(()=>{}));
refreshInputDevices().catch(()=>{});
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
  if(busy)return;busy=true;renderControls();showNegotiation('正在探测，请保持两端设备位置不变…');
  try {
    const n=await getNode(),result=await n.negotiate({thorough:$('tuning-depth').value==='thorough'});
    for(const direction of ['upload','download'])directionSettings[direction]=result[direction].options;
    showSettings(directionSettings[settingsDirection]);
    const saved=saveNegotiation(transmissionMode,directionSettings);
    showNegotiation('已分别应用上传和下载参数（估计速率非保证速率）。'+
      (saved?' 已保存，下次打开自动恢复。':' 本次参数已应用，但浏览器无法保存，下次打开需重新协商。'),result);
  }catch(error){showNegotiation('协商未完成，保留原传输参数。');throw error;}
  finally{busy=false;if(node){await node.stop(true);node=null;}renderControls();}
}));
$('cancel').addEventListener('click',()=>action(async()=>{if(node)await node.cancel();if(simplex?.active){await simplex.stop();log('单工任务已取消。');}}));
$('force-stop').addEventListener('click',()=>action(async()=>{
  const current=node;
  if(current?.role==='server'){current.forceCancel();return;}
  if(current)await current.stop(true);if(node===current)node=null;
  log('已强制停止本机，未确认对端关闭。');
}));
$('transmission-mode').addEventListener('change',()=>action(async()=>{
  try{if(transmissionMode!=='simplex')directionSettings[settingsDirection]=options();else simplexSettings=options();}
  catch(error){$('transmission-mode').value=transmissionMode;throw error;}
  if(node){await node.stop(true);node=null;}if(simplex)await simplex.stop();
  transmissionMode=$('transmission-mode').value;
  if(transmissionMode!=='simplex')directionSettings=duplexSettings[transmissionMode];
  showSettings(transmissionMode==='simplex'?simplexSettings:directionSettings[settingsDirection]);
  showNegotiation('传输模式已切换，可重新自动协商。');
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
for(const id of controls)$(id).addEventListener('change',()=>{summary();showNegotiation('参数已手动修改，可重新自动协商。');});
for(const id of ['highpass-mode','highpass-frequency'])$(id).addEventListener('change',()=>action(async()=>{
  const settings=filterOptions();
  if(node)node.transport.setHighpass(settings);
  if(simplex)simplex.transport.setHighpass(settings);
  if(!node&&!simplex)showFilter(new AudioTransport({highpass:settings}).filterState());
  showNegotiation('接收滤波已修改，请重新自动协商验证效果。');
}));
window.addEventListener('resize',()=>spectrumDisplay.draw());
$('resume-connection').addEventListener('click',recoverActivity);
document.addEventListener('visibilitychange',()=>{screenAwake.visibilityChanged();if(screenAwake.active)recoverActivity();});
window.addEventListener('pageshow',()=>{pageLeaving=false;renderControls();});
window.addEventListener('pagehide',()=>{pageLeaving=true;screenAwake.setActive(false);spectrumDisplay.setSource(null);showEstimate(null);node?.stop();simplex?.stop();if(resultURL)URL.revokeObjectURL(resultURL);});
if(!window.isSecureContext||!navigator.mediaDevices?.getUserMedia)$('warning').textContent='麦克风需要 HTTPS 或本机 localhost。请通过 HTTPS 静态页面打开；文件选择和声波通信均在浏览器中运行。';
directionSettings.upload=options();directionSettings.download=options();simplexSettings=options();
for(const direction of ['upload','download'])duplexSettings.full[direction]=validateTransferOptions({...options(),duplex:'full'});
restoreNegotiations();
summary();renderControls();renderShared();renderReceived();

'use strict';
const $=id=>document.getElementById(id);
let cache=null,node=null,busy=false,remoteFiles=[],selectedPath=null,resultURL=null;
const controls=['frequency-low','frequency-high','fft','cp','mode','fec','window','adaptive'];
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
function renderControls(){
  const server=$('role').value==='server',active=busy||Boolean(node?.active),listening=Boolean(node?.running);
  $('server-panel').hidden=!server;$('client-panel').hidden=server;$('role').disabled=active||listening;
  for(const id of controls)$(id).disabled=active;
  $('gain').disabled=active||listening;
  $('open-cache').disabled=active||listening;$('cache-name').disabled=active||listening;$('pick-directory').disabled=active||listening;
  for(const id of ['import-files','import-folder','refresh-cache'])$(id).disabled=!cache||active;
  $('persist-cache').disabled=!cache?.privateStorage||active||cache.persistent;
  $('start-server').disabled=!cache||listening||busy;$('stop-server').disabled=!listening;
  $('list-files').disabled=active;$('download-file').disabled=active||!selectedPath;
  $('upload-file').disabled=active;$('upload').disabled=active||!$('upload-file').files.length;
  $('cancel').disabled=!node?.active;
}
function progress(p){$('progress').max=p.total||1;$('progress').value=p.sent;
  $('progress-text').textContent=p.phase+' · '+p.sent+' / '+p.total+' 包 · 已确认 '+p.confirmed+' 包'+(p.resent?' · 补发 '+p.resent+' 包':'');renderControls();}
async function getNode(){
  if(node)return node;
  const transport=new AudioTransport({gain:Number($('gain').value),onError:error=>{log(error.message);node?.stop().catch(()=>{});}});
  node=new SoundNode({role:$('role').value,transport,cache,onStatus:log,onProgress:progress,onCache:refreshCache});
  return node;
}
function cell(row,text){const td=document.createElement('td');td.textContent=text;row.append(td);return td;}
function emptyTable(target,text){target.replaceChildren();const row=document.createElement('tr');const td=cell(row,text);td.colSpan=3;target.append(row);}
function saveLink(file,name){if(resultURL)URL.revokeObjectURL(resultURL);resultURL=URL.createObjectURL(file);
  const link=$('download-result');link.href=resultURL;link.download=name;link.textContent='保存文件：'+name;link.hidden=false;}
async function refreshCache(){
  if(!cache)return;const files=await cache.list();const target=$('cache-files');target.replaceChildren();
  if(!files.length){emptyTable(target,'缓存目录为空，可导入文件或等待客户端上传。');return;}
  for(const file of files){const row=document.createElement('tr');cell(row,file.path);cell(row,sizeLabel(file.size)+(file.available?'':'（超过传输上限）'));
    const td=cell(row,''),button=document.createElement('button');button.textContent='导出';button.addEventListener('click',()=>action(async()=>{
      const data=await cache.read(file.path);const url=URL.createObjectURL(data),a=document.createElement('a');a.href=url;a.download=file.path.split('/').pop();a.click();setTimeout(()=>URL.revokeObjectURL(url),60000);
    }));td.append(button);target.append(row);}
}
function renderRemote(){
  const target=$('remote-files');target.replaceChildren();selectedPath=null;
  if(!remoteFiles.length)emptyTable(target,'服务端缓存目录为空。');
  for(const file of remoteFiles){const row=document.createElement('tr'),td=cell(row,''),radio=document.createElement('input');
    radio.type='radio';radio.name='remote-file';radio.disabled=file.size>MAX_FILE;
    radio.setAttribute('aria-label','选择 '+file.path);radio.addEventListener('change',()=>{selectedPath=file.path;renderControls();});td.append(radio);
    cell(row,file.path);cell(row,sizeLabel(file.size)+(file.size>MAX_FILE?'（不可传输）':''));target.append(row);}
  renderControls();
}
async function action(fn){try{await fn();}catch(error){log(error.message);}finally{renderControls();}}
$('role').addEventListener('change',()=>action(async()=>{if(node)await node.stop();node=null;renderControls();}));
$('open-cache').addEventListener('click',()=>action(async()=>{
  busy=true;renderControls();try{
  cache=await openBrowserCache($('cache-name').value.trim());if(node){await node.stop();node=null;}
  $('cache-description').textContent='当前缓存区：'+cache.label+'（浏览器内部目录）'+(cache.persistent?' · 已获持久存储许可。':' · 浏览器可能在空间不足时清理，请保留重要文件备份。');
  await refreshCache();log('缓存区已打开。');
  }finally{busy=false;}
}));
$('persist-cache').addEventListener('click',()=>action(async()=>{
  if(!cache?.privateStorage)return;
  cache.persistent=await navigator.storage.persist?.()||false;
  $('cache-description').textContent='当前缓存区：'+cache.label+'（浏览器内部目录）'+
    (cache.persistent?' · 已获持久存储许可。':' · 浏览器未授予持久存储许可，请保留重要文件备份。');
  log(cache.persistent?'浏览器已允许长期保留缓存。':'未获得长期保留许可，缓存仍可正常使用。');
}));
$('pick-directory').hidden=typeof window.showDirectoryPicker!=='function';
$('pick-directory').addEventListener('click',()=>action(async()=>{
  busy=true;renderControls();try{
  const handle=await window.showDirectoryPicker({mode:'readwrite'});cache=new DirectoryCache(handle,handle.name);
  if(node){await node.stop();node=null;}$('cache-description').textContent='设备缓存目录：'+handle.name+'；此目录下的文件可供客户端下载。';await refreshCache();log('设备目录已授权。');
  }finally{busy=false;}
}));
for(const id of ['import-files','import-folder'])$(id).addEventListener('change',()=>action(async()=>{
  if(!cache)return;busy=true;renderControls();
  try{for(const file of $(id).files){if(file.size>MAX_FILE)throw new Error(file.name+' 超过 8 MiB。');await cache.write(file.webkitRelativePath||file.name,new Uint8Array(await file.arrayBuffer()));}
    await refreshCache();log('文件已导入缓存目录。');}finally{busy=false;$(id).value='';}
}));
$('refresh-cache').addEventListener('click',()=>action(refreshCache));
$('start-server').addEventListener('click',()=>action(async()=>{busy=true;renderControls();try{const n=await getNode();await n.start();}finally{busy=false;}}));
$('stop-server').addEventListener('click',()=>action(async()=>{if(node)await node.stop();node=null;}));
async function request(op,file){
  if(busy)return;const settings=options();busy=true;renderControls();
  try{const n=await getNode();const result=await n.transact(op,settings,file);
    if(op==='list'){remoteFiles=result;renderRemote();}
    else if(op==='get')saveLink(new Blob([result.content]),result.name);
    else log('上传成功，已存为：'+result.saved);
  }finally{busy=false;if(node){await node.stop(true);node=null;}renderControls();}
}
$('list-files').addEventListener('click',()=>action(()=>request('list')));
$('download-file').addEventListener('click',()=>action(()=>request('get',selectedPath)));
$('upload-file').addEventListener('change',renderControls);
$('upload').addEventListener('click',()=>action(()=>request('put',$('upload-file').files[0])));
$('cancel').addEventListener('click',()=>action(async()=>{if(node)await node.cancel();}));
for(const id of controls)$(id).addEventListener('change',summary);
window.addEventListener('pagehide',()=>{node?.stop();if(resultURL)URL.revokeObjectURL(resultURL);});
if(!window.isSecureContext||!navigator.mediaDevices?.getUserMedia)$('warning').textContent='麦克风需要 HTTPS 或本机 localhost。电脑可运行 node tools/serve.mjs；手机访问需要受信任的 HTTPS 地址。';
summary();renderControls();

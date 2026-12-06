'use strict';
// Local estimates only: never change pacing, acknowledgements or the wire format.
function rpcSeconds(message) {
  const bytes=new TextEncoder().encode(JSON.stringify(message)).length;
  return Math.ceil(bytes/(RPC_PACKET-HEADER-4))*CONTACT_RPC.frame/RATE+0.95;
}
function probeSeconds(spec,count,direction='both',fast=true,fullDuplex=false) {
  return (fullDuplex?6*(CONTACT_SHORT.frame/RATE+0.02):4*closeMessageSeconds(fast))+(direction==='both'&&!fullDuplex?2:1)*
    ((fast?TUNE_DATA_TIMING.lead:0.8)+count*customProfile(spec).frame/RATE);
}
function closeMessageSeconds(fast=true) {return CONTACT_SHORT.frame/RATE+(fast?TUNE_TIMING.lead+TUNE_TIMING.tail:0.95);}
function closeRetryMilliseconds(fast=true) {return Math.ceil((closeMessageSeconds(fast)+0.5)*1000);}
function closeLingerMilliseconds(fast=true) {return Math.ceil((2*closeMessageSeconds(fast)+1)*1000);}
function closingSeconds(fast=true) {return 4*closeMessageSeconds(fast)+closeLingerMilliseconds(fast)/1000;}
class TransferEstimate {
  constructor(total,spec,window=4,{simplex=false,fullDuplex=false,initial=0,now=()=>performance.now()}={}) {
    Object.assign(this,{total,spec,window,simplex,fullDuplex,now});this.started=now();this.pausedAt=null;this.paused=0;
    this.initial=initial;this.done=initial;this.frame=customProfile(spec).frame/RATE;
  }
  pause() {if(this.pausedAt===null)this.pausedAt=this.now();}
  resume() {if(this.pausedAt!==null){this.paused+=this.now()-this.pausedAt;this.pausedAt=null;}}
  sample(done,{confirmed=done,pending=0,frame=this.frame,newFrame=this.frame,window=this.window}={}) {
    this.resume();this.done=Math.max(this.done,Math.min(this.total,done));
    const left=this.total-this.done,round=this.simplex?0:2*CONTACT_SHORT.frame/RATE+2.7;
    const baseline=this.fullDuplex?
      Math.max(left*newFrame,(this.total-confirmed)*(CONTACT_SHORT.frame/RATE+0.02))+pending*frame:
      left*newFrame+pending*frame+Math.ceil((this.total-confirmed)/Math.min(window*PACKETS_PER_CHUNK,SHORT_WINDOW_PACKETS))*round;
    const elapsed=Math.max(0,(this.now()-this.started-this.paused)/1000);
    const progressed=this.done-this.initial;
    const measured=progressed?left*elapsed/progressed:baseline;
    return {kind:'transfer',seconds:Math.max(baseline,measured),
      staleAfter:Math.max(12,3*Math.max(frame,newFrame)+round),
      note:this.simplex?'按单工播放/接收进度估算':this.fullDuplex?'按双向并行及逐包 ACK 估算，随补发调整':'含查询开销，随补发和实际进度调整'};
  }
}
function estimateText(value,elapsed=0) {
  if(!value)return '';
  const label=value.kind==='probe'?'探测预计剩余':'传输预计剩余';
  if(value.state)return label+'：'+value.state;
  if(!Number.isFinite(value.seconds))return label+'：正在估算…';
  if(value.staleAfter&&elapsed>=value.staleAfter)return label+'：等待数据或应答，暂无法估算';
  const remaining=value.seconds-elapsed;
  if(remaining<=0)return label+'：等待当前步骤完成，正在更新估算…';
  const seconds=Math.ceil(remaining),hours=Math.floor(seconds/3600),minutes=Math.floor(seconds%3600/60),rest=seconds%60;
  const time=hours?hours+' 小时 '+minutes+' 分钟':minutes?minutes+' 分 '+rest+' 秒':rest+' 秒';
  return label+'：约 '+time+(value.note?'（'+value.note+'）':'');
}

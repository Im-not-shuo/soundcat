'use strict';
// Local estimates only: never change pacing, acknowledgements or the wire format.
function rpcSeconds(message) {
  const bytes=new TextEncoder().encode(JSON.stringify(message)).length;
  return Math.ceil(bytes/(RPC_PACKET-HEADER-4))*CONTACT_RPC.frame/RATE+0.95;
}
function probeSeconds(spec,count,direction='both') {
  const sid='ffffffffffffffff',rid=0xffffffff,id=0xffffffff;
  const request=(method,params)=>({v:PROTOCOL_VERSION,type:'request',sid,rid,method,params});
  const response=data=>({v:PROTOCOL_VERSION,type:'response',sid,rid,ok:true,data});
  return rpcSeconds(request('TUNE_PREPARE',{spec,count,id,direction}))+rpcSeconds(response({ready:true}))+
    rpcSeconds(request('TUNE_DOWN',{id}))+rpcSeconds(response({sent:true,received:count}))+
    (direction==='both'?2:1)*(0.8+count*customProfile(spec).frame/RATE);
}
function closingSeconds() { return 2*(CONTACT_RPC.frame/RATE+0.95); }
class TransferEstimate {
  constructor(total,spec,window=4,{simplex=false,now=()=>performance.now()}={}) {
    Object.assign(this,{total,spec,window,simplex,now});this.started=now();this.pausedAt=null;this.paused=0;
    this.done=0;this.frame=customProfile(spec).frame/RATE;
  }
  pause() {if(this.pausedAt===null)this.pausedAt=this.now();}
  resume() {if(this.pausedAt!==null){this.paused+=this.now()-this.pausedAt;this.pausedAt=null;}}
  sample(done,{confirmed=done,pending=0,frame=this.frame,window=this.window}={}) {
    this.resume();this.done=Math.max(this.done,Math.min(this.total,done));
    const left=this.total-this.done,round=this.simplex?0:2*CONTACT_SHORT.frame/RATE+2.7;
    const baseline=left*this.frame+pending*frame+Math.ceil((this.total-confirmed)/(window*PACKETS_PER_CHUNK))*round;
    const elapsed=Math.max(0,(this.now()-this.started-this.paused)/1000);
    const measured=this.done?left*elapsed/this.done:baseline;
    return {kind:'transfer',seconds:Math.max(baseline,measured),
      staleAfter:Math.max(12,3*Math.max(frame,this.frame)+round),
      note:this.simplex?'按单工播放/接收进度估算':'含查询开销，随补发和实际进度调整'};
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

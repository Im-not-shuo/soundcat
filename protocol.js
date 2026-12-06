'use strict';
// Both roles use this immutable rendezvous channel, including tuning reports.
const CONTACT_SPEC = Object.freeze({low:2000, high:8000, fft:2048, cp:3, mode:0, fec:0});
const CONTACT_PROFILE = customProfile(CONTACT_SPEC);
const CONTACT_RPC = customProfile(CONTACT_SPEC,false,RPC_PACKET);
const CONTACT_SHORT = customProfile(CONTACT_SPEC, true);
const PROTOCOL_VERSION = 14;
const HALF_WINDOWS = [4,8,16,32];
// Survive client-node replacement on this page so a late close reply can still
// recover a lost final acknowledgement. Refreshing the page clears this cache.
const recentCloseAcks = new Map();
const recentAbortAcks = new Map();
function waitMs(ms, signal) {
  aborted(signal);
  return new Promise((resolve,reject) => {
    const finish=() => { signal?.removeEventListener('abort',cancel); resolve(); };
    const timer=setTimeout(finish,ms);
    const cancel=() => { clearTimeout(timer); signal.removeEventListener('abort',cancel); reject(new Error('传输已取消。')); };
    signal?.addEventListener('abort',cancel,{once:true});
  });
}
function aborted(signal) { if (signal?.aborted) throw new Error('传输已取消。'); }
function timeoutFor(profile, frames = 1) { return Math.ceil((profile.frame / RATE * frames + 3) * 1000); }
function sessionId() { return randomId().toString(16).padStart(8,'0') + randomId().toString(16).padStart(8,'0'); }
function validateTransferOptions(value = {}) {
  const spec = validateSpec(value.spec);
  const duplex=value.duplex??'half';
  if(!['half','full'].includes(duplex))throw new Error('双工模式无效。');
  const window = value.window;
  if ((duplex==='half'&&!HALF_WINDOWS.includes(window)) || typeof value.adaptive !== 'boolean') throw new Error('传输参数无效。');
  // Validate fallback profiles before accepting the session, too.
  transferProfiles(spec, value.adaptive);
  const startBlock=value.startBlock??1;
  if(!Number.isInteger(startBlock)||startBlock<1||startBlock>Math.ceil(MAX_PACKETS/PACKETS_PER_CHUNK)||
      (duplex!=='half'&&startBlock!==1))throw new Error('起始块必须是有效的正整数，只有半双工模式支持从后续块开始传输。');
  return {spec, ...(duplex==='half'?{window}:{}), adaptive:value.adaptive,duplex,...(startBlock>1?{startBlock}:{})};
}
function validateFileInfo(info) {
  if (!info || !Number.isInteger(info.id) || info.id < 0 || info.id > 0xffffffff ||
      !Number.isInteger(info.size) || info.size < 0 || info.size > MAX_FILE ||
      typeof info.name !== 'string' || !info.name || info.name.includes('/') || info.name.includes('\\') ||
      new TextEncoder().encode(info.name).length > MAX_NAME || !Number.isInteger(info.count) ||
      info.count !== Math.ceil((FILE_HEADER + new TextEncoder().encode(info.name).length + info.size) / PAYLOAD)) {
    throw new Error('文件描述无效。');
  }
  fileReference(info.name);
  if(info.checksum!==undefined)resumeKey(info);
  return info;
}
// Non-overlapping batches of first-attempt outcomes provide hysteresis. Repairs
// and stale outcomes from an earlier rate must never imply a healthy new rate.
class AdaptiveRate {
  constructor(profiles,onChange) {
    this.profiles=profiles;this.onChange=onChange;this.stage=0;this.generation=0;
    this.pending=new Map();this.samples=0;this.lost=0;this.bad=0;this.good=0;
  }
  get profile(){return this.profiles[this.stage];}
  begin(index){if(this.profiles.length>1)this.pending.set(index,this.generation);}
  outcome(index,lost) {
    const generation=this.pending.get(index);this.pending.delete(index);
    if(generation===undefined||generation!==this.generation)return;
    this.samples++;if(lost)this.lost++;
    if(this.samples<32)return;
    const loss=this.lost/this.samples;
    this.bad=loss>=0.25?this.bad+1:0;this.good=loss<=0.05?this.good+1:0;
    this.samples=0;this.lost=0;
    const direction=this.bad>=2?1:this.good>=4?-1:0;
    if(!direction)return;
    this.bad=0;this.good=0;
    let next=this.stage+direction;
    while(next>=0&&next<this.profiles.length&&this.profiles[next].key===this.profile.key)next+=direction;
    if(next<0||next>=this.profiles.length)return;
    // Duplicate fallback entries (e.g. QPSK already at FEC 1/2) are one rate.
    if(direction<0)while(next>0&&this.profiles[next-1].key===this.profiles[next].key)next--;
    const previous=this.profile;
    this.stage=next;this.generation++;
    this.onChange({previous,profile:this.profile,direction,loss});
  }
}
class ReliableTransfer {
  constructor(node, session) {
    this.node=node; this.session=session; this.status=new Uint8Array(session.info.count);
    this.packetStages=new Uint8Array(session.info.count); this.seq=randomId() & 65535;
    this.profiles=transferProfiles(session.options.spec,session.options.adaptive);
    this.rate=new AdaptiveRate(this.profiles,({previous,profile,direction,loss})=>{
      const label=p=>MODES[p.mode].toUpperCase()+' / 纠错 '+FEC_LABELS[p.fec]+' / 前缀 '+PREFIX_RATIOS[p.spec.cp];
      this.node.status('自动'+(direction>0?'降档':'升档')+'：后续新包 '+label(previous)+' → '+label(profile)+
        '；最近一组新包首发未确认率 '+(loss*100).toFixed(1)+'%。');
    });
    this.window=session.options.window; this.goodWindows=0; this.badWindows=0; this.resent=0;
    this.start=resumeOffset(session.options.startBlock,session.info.count);
    this.confirmedPrefix=this.start;
    this.status.fill(1,0,this.start);
    this.complete=false; this.sent=this.start;this.known=this.start;this.missing=0;
  }
  report() {
    const known = this.known;
    while(this.confirmedPrefix<this.status.length&&this.status[this.confirmedPrefix]===1)this.confirmedPrefix++;
    this.node.progress({phase:'发送', sent:this.sent, total:this.status.length, confirmed:known, resent:this.resent,
      completeChunks:this.sent===this.status.length?Math.ceil(this.sent/PACKETS_PER_CHUNK):Math.floor(this.sent/PACKETS_PER_CHUNK),
      prefixPackets:this.confirmedPrefix,modulation:MODES[this.rate.profile.mode].toUpperCase()});
    this.node.estimate(known===this.status.length?{kind:'transfer',state:'数据已确认，等待会话结束'}:
      this.session.estimate.sample(this.sent,{confirmed:known,
      pending:this.missing,frame:this.frame,newFrame:this.rate.profile.frame/RATE,window:this.window}));
  }
  packetProfile(indexes,retry) {
    let stage=this.rate.stage;
    if(retry)stage=Math.min(this.profiles.length-1,Math.max(stage,1+Math.max(...indexes.map(i=>this.packetStages[i]))));
    for(const index of indexes){this.packetStages[index]=stage;if(!retry)this.rate.begin(index);}
    return this.profiles[stage];
  }
  async send(indexes, retry=false) {
    const s=this.session; aborted(s.abort.signal);
    const profile=this.packetProfile(indexes,retry);
    this.frame=profile.frame/RATE;
    await this.node.transport.sendData(s.record,s.info,indexes,profile,s.abort.signal,()=> {
      if (retry) this.resent++; else this.sent++;
      this.report(); this.node.touch(s);
    });
  }
  async query(indexes, span) {
    const bitmap=new Uint8Array(Math.ceil(span.size/8));
    for (const index of indexes) setBit(bitmap,index-span.start);
    const frame={kind:'poll',short:true,id:this.session.info.id,count:this.status.length,
      seq:this.seq=(this.seq+1)&65535,start:span.start,size:span.size,bitmap};
    const response=await this.node.poll(frame,this.session);
    if (response.kind==='complete') {
      this.rate.pending.clear();this.complete=true; this.status.fill(1);this.known=this.status.length;this.missing=0; this.report(); return [];
    }
    const missing=[];
    for (const index of indexes) {
      const absent=getBit(response.bitmap,index-span.start);
      this.rate.outcome(index,Boolean(absent));
      if(this.status[index]===1)this.known--;if(this.status[index]===2)this.missing--;
      if(absent)this.missing++;else this.known++;
      this.status[index]=absent ? 2 : 1; if (absent) missing.push(index);
      if(absent)this.confirmedPrefix=Math.min(this.confirmedPrefix,index);
    }
    this.report(); return missing;
  }
  async repair(indexes, span) {
    let targets=indexes.filter(i=>this.status[i]!==1), firstMissing=null;
    while (targets.length) {
      aborted(this.session.abort.signal);
      const missing=await this.query(targets,span);
      // Only the first valid report describes the original data train. Later
      // reports cover repairs; lost feedback itself is not a data loss sample.
      if(firstMissing===null)firstMissing=missing.length;
      if (!missing.length) return firstMissing;
      await this.send(missing,true); targets=missing;
    }
    return firstMissing??0;
  }
  adjustWindow(missing,total) {
    if(!this.session.options.adaptive||!total)return;
    // Strict thresholds leave 5–15% (inclusive) neutral. Count complete send
    // windows, including both feedback segments of a 32-block window.
    this.goodWindows=missing*100<total*5?this.goodWindows+1:0;
    this.badWindows=missing*100>total*15?this.badWindows+1:0;
    const direction=this.goodWindows>=2?1:this.badWindows>=2?-1:0;
    if(!direction)return;
    this.goodWindows=0;this.badWindows=0;
    const previous=this.window,index=HALF_WINDOWS.indexOf(previous);
    this.window=HALF_WINDOWS[Math.max(0,Math.min(HALF_WINDOWS.length-1,index+direction))];
    if(this.window!==previous)this.node.status('半双工窗口'+(direction>0?'升档':'降档')+'：'+previous+' → '+this.window+
      ' 块；本窗口首发缺包率 '+(missing/total*100).toFixed(1)+'%。');
  }
  async run() {
    this.node.beginEstimate(this.session);
    let offset=this.start;
    while (offset<this.status.length && !this.complete) {
      const size=Math.min(this.window*PACKETS_PER_CHUNK,this.status.length-offset);
      const indexes=Array.from({length:size},(_,i)=>offset+i);
      await this.send(indexes);
      // A 32-block send window contains 512 packets. Keep each short feedback
      // bitmap within its 256-packet capacity and finish every part before
      // allowing any new data from the next send window.
      let missing=0;
      for(let at=0;at<size&&!this.complete;at+=SHORT_WINDOW_PACKETS) {
        const part=indexes.slice(at,at+SHORT_WINDOW_PACKETS);
        missing+=await this.repair(part,{start:offset+at,size:part.length});
      }
      this.adjustWindow(missing,size);
      offset+=size;
    }
    return {complete:this.complete, unresolved:this.status.length-this.known};
  }
}
// Bounded packets in flight, independent of the half-duplex query window.
// Each ACK frees one slot immediately; missing ACKs retransmit only that packet.
const FULL_FLIGHT = 8;
const FULL_ACK_SECONDS = CONTACT_SHORT.frame/RATE+0.02;
class FullDuplexTransfer extends ReliableTransfer {
  constructor(node,session) {
    super(node,session);this.inflight=new Map();this.next=0;this.wake=null;this.error=null;
  }
  finish() {
    this.complete=true;this.status.fill(1);this.known=this.status.length;this.missing=0;
    this.inflight.clear();this.rate.pending.clear();this.wake?.();this.report();
  }
  acknowledge(frame) {
    const index=frame.start;
    if(!frame.short||frame.size!==1||frame.seq!==(index&65535)||!this.inflight.has(index)||
      frame.bitmap?.some(byte=>byte!==0))return;
    if(frame.kind==='reject')this.error=new Error('接收端文件校验或保存失败。');
    else if(frame.received!==1)return;
    else if(frame.kind==='complete') {if(this.next===this.status.length)this.finish();return;}
    else if(frame.kind==='ack') {
      this.rate.outcome(index,false);
      this.inflight.delete(index);this.status[index]=1;this.known++;
      this.report();
    } else return;
    this.wake?.();
  }
  async packet(index,retry) {
    const s=this.session,profile=this.packetProfile([index],retry);
    // Register before playback: the ACK may arrive while sendData is pending.
    this.inflight.set(index,Infinity);
    const started=performance.now();this.frame=profile.frame/RATE;
    await this.node.transport.sendData(s.record,s.info,[index],profile,s.abort.signal,()=>{
      if(retry)this.resent++;else this.sent++;
      this.report();this.node.touch(s);
    },{lead:0.02,tail:0});
    if(this.inflight.has(index))this.inflight.set(index,performance.now()+
      (this.node.rpcTimeout??Math.ceil((this.frame+FULL_FLIGHT*FULL_ACK_SECONDS+3)*1000)));
    // Do not produce ACKs faster than the reverse channel can play them.
    if(this.node.rpcTimeout===null&&!this.complete) {
      const pause=FULL_ACK_SECONDS*1000-(performance.now()-started);
      if(pause>0)await waitMs(pause,s.abort.signal);
    }
  }
  async wait(ms) {
    const signal=this.session.abort.signal;aborted(signal);
    await new Promise(resolve=>{
      const done=()=>{clearTimeout(timer);signal.removeEventListener('abort',done);this.wake=null;resolve();};
      const timer=setTimeout(done,ms);this.wake=done;signal.addEventListener('abort',done,{once:true});
    });
  }
  async run() {
    this.node.beginEstimate(this.session);
    while(!this.complete) {
      aborted(this.session.abort.signal);if(this.error)throw this.error;
      const expired=[...this.inflight].find(([,deadline])=>deadline<=performance.now());
      if(expired) {
        this.rate.outcome(expired[0],true);
        this.node.status('等待逐包 ACK，正在补发未确认包；可取消当前传输。');
        await this.packet(expired[0],true);
      } else if(this.next<this.status.length&&this.inflight.size<FULL_FLIGHT) {
        await this.packet(this.next++,false);
      } else {
        // The final packet is acknowledged only after CRC and file acceptance.
        await this.wait(Math.max(1,Math.min(...this.inflight.values())-performance.now()));
      }
    }
    return {complete:true,unresolved:0};
  }
}
class SoundNode {
  constructor({role,transport,files=null,onStatus=()=>{},onProgress=()=>{},onEstimate=()=>{},onReceived=()=>{},rpcTimeout=null,retryDelay=1000,duplex='half',resumeStore=new ResumeStore()}) {
    if(!['half','full'].includes(duplex))throw new Error('双工模式无效。');
    this.duplex=duplex;transport.fullDuplex=duplex==='full';
    this.resumeStore=resumeStore;
    Object.assign(this,{role,transport,files,onStatus,onProgress,onEstimate,onReceived,rpcTimeout,retryDelay});
    this.active=null; this.pending=new Map(); this.messages=new MessageAssembler(); this.responses=new Map();
    this.closed=new Map(); this.running=false; this.pollWait=null; this.lease=0;
    this.answeringRequests=new Set();
    this.clientClosing=null;this.cancellations=new Map();
  }
  status(text) { this.onStatus(text); }
  progress(value) {
    const s=this.active;
    this.onProgress({...value,direction:s?.direction,
      canResume:this.duplex==='half'&&['get','put'].includes(s?.op)&&s.info?.checksum!==undefined});
  }
  estimate(value) { this.estimateValue=value;this.onEstimate(value); }
  beginEstimate(s) {
    const initial=resumeOffset(s.options.startBlock,s.info.count);
    if(!s.estimate)s.estimate=new TransferEstimate(s.info.count,s.options.spec,s.options.window,{fullDuplex:this.duplex==='full',initial});
    this.estimate(s.estimate.sample(initial,{confirmed:initial}));
    this.progress({phase:s.direction==='send'?'发送':'接收',sent:initial,total:s.info.count,confirmed:initial,resent:0,
      completeChunks:initial/PACKETS_PER_CHUNK,prefixPackets:initial});
  }
  profiles(session=null) {
    const profiles=[CONTACT_RPC,CONTACT_SHORT];
    if (session) profiles.push(...transferProfiles(session.options.spec,session.options.adaptive));
    this.transport.setProfiles(profiles);
  }
  async start() {
    if (this.running) return;
    this.profiles(); await this.transport.start(packet=>this.receive(packet));
    try{this.transport.assertSpec?.(CONTACT_SPEC);}catch(error){await this.transport.stop();throw error;}
    this.running=true;
    this.status(this.role==='server' ? '服务端静默监听中，等待客户端请求。' : '客户端已准备好。');
  }
  touch(session) {
    if (this.role!=='server' || this.active!==session) return;
    clearTimeout(this.lease);
    this.lease=0;
    if(session.closing||session.cancellation)return;
    // Once START is accepted, only completion, cancellation or an explicit error
    // ends the transfer. Neither side may discard a session during an outage.
    if(session.started&&session.op!=='tune')return;
    const longest=Math.max(...transferProfiles(session.options.spec,session.options.adaptive).map(p=>p.frame/RATE));
    this.lease=setTimeout(()=>this.release(session,'会话空闲超时，恢复静默监听。'),Math.max(180000,longest*(session.op==='tune'?12000:4000)));
  }
  newSession(sid, options) {
    options={...options,duplex:this.duplex};
    return {sid,options,abort:new AbortController(),assembler:new FileAssembler(),status:'preparing',
      started:false,record:null,result:null,save:null,error:null,completionSent:false,task:null};
  }
  async emit(message,signal) { await this.transport.sendMessage(message,tunePacket(message)?CONTACT_SHORT:CONTACT_RPC,signal); }
  async call(method, params, session, attempts=3, responseTimeout=null) {
    const priorEstimate=this.estimateValue;
    const stage=({HELLO:'请求联络',START:'启动传输',STATUS:'查询传输状态',ABORT:'取消传输',
      TUNE_BEGIN:'协商联络',TUNE_PREPARE:'试包准备',TUNE_DOWN:'下行试包与结果确认',
      TUNE_RESULT:'双向试包最终结果确认',CLOSE:'关闭请求确认'})[method]||method;
    const label=stage+'（'+method+'）';
    const rid=method==='CLOSE'&&this.clientClosing?.session===session?this.clientClosing.rid:randomId(), key=session.sid+':'+rid;
    const message={v:PROTOCOL_VERSION,type:'request',sid:session.sid,rid,method,params};
    for (let attempt=0; attempt<attempts; attempt++) {
      aborted(session.abort.signal);
      if(session.op==='tune'||method==='CLOSE') {
        if(attempt)session.fast=false;
        // Keep the same request ID when falling back to regular RPC: the peer
        // must return the cached result, not replay probes or reset their score.
        Object.assign(message,{compact:!(method.startsWith('TUNE_')&&attempt>=2),fast:session.op==='tune'&&session.fast!==false});
      }
      let resolve,reject;
      const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});
      // Avoid a transient unhandled rejection if cancellation arrives during audio playback.
      promise.catch(()=>{});
      const pending={resolve,reject,method,session,timer:0}; this.pending.set(key,pending);
      try {
        await this.emit(message,session.abort.signal);
        const timeout=this.rpcTimeout ?? responseTimeout ?? timeoutFor(CONTACT_RPC,['HELLO','STATUS'].includes(method)?12:4);
        if (this.pending.get(key)===pending) pending.timer=setTimeout(()=>resolve(null),timeout);
        const result=await promise;
        if (result) {
          if (!result.ok) throw new Error(result.error || '服务端拒绝了请求。');
          if(attempt&&session.op==='tune')this.status(label+'：已恢复应答。');
          if(attempt&&this.active===session)this.estimate(priorEstimate);
          return result.data;
        }
      } finally { clearTimeout(pending.timer); if(this.pending.get(key)===pending)this.pending.delete(key); }
      if(attempts===Infinity) {
        this.status(label+'：等待服务端确认，将持续重试'+(session.op==='tune'&&method.startsWith('TUNE_')?'结果请求，不重播试包；可取消协商。':'；可取消当前传输。'));
        await waitMs(this.retryDelay,session.abort.signal);
      } else if(attempt+1<attempts) {
        this.status(label+'：未收到应答，准备第 '+(attempt+2)+' 次请求。');
      }
      if(this.active===session)this.estimate({kind:session.op==='tune'?'probe':'transfer',state:label+'，等待应答，正在重试，暂无法估算'});
    }
    throw new Error(label+'：服务端未应答（已发送 '+attempts+' 次请求），请查看服务端最近状态并检查收发链路。');
  }
  receive(packet) {
    if (!this.running || !packet) return;
    if(packet.rpc){this.message(packet.rpc).catch(error=>this.status(error.message));return;}
    if (packet.message) {
      const message=this.messages.accept(packet);
      if(message) this.message(message).catch(error=>this.status(error.message));
      return;
    }
    const s=this.active;
    if(s?.op==='tune') { if(!s.abort.signal.aborted)acceptProbe(s.probe,packet); return; }
    if (!s || s.abort.signal.aborted || !s.info || packet.id!==s.info.id || packet.count!==s.info.count) return;
    this.touch(s);
    if (packet.control) {
      if(this.duplex==='full') {if(s.direction==='send')s.sender?.acknowledge(packet);return;}
      if (packet.kind==='poll' && s.direction==='receive') this.answerPoll(packet,s).catch(error=>this.fail(s,error));
      else if (this.pollWait && ['report','complete'].includes(packet.kind)) {
        const w=this.pollWait;
        if(w.session===s && packet.seq===w.frame.seq && packet.start===w.frame.start && packet.size===w.frame.size) w.resolve(packet);
      }
      return;
    }
    if(s.direction!=='receive' || !s.started) return;
    if(this.duplex==='full' && (!Number.isInteger(packet.index)||packet.index<0||packet.index>=s.info.count||
      !packet.block?.length||packet.block.length>PAYLOAD))return;
    if(s.save || s.result || s.error) {
      if(this.duplex==='full')this.answerAck(packet,s).catch(error=>this.fail(s,error));
      return;
    }
    // An actual data packet also proves START succeeded if STARTED was lost.
    for(const p of this.pending.values()) if(p.session===s && p.method==='START') p.resolve({ok:true,data:{started:true}});
    try {
      const result=s.assembler.accept(packet);
      if(!result)return;
      this.progress({phase:'接收',sent:result.received,total:result.total,confirmed:result.received,resent:0,
        completeChunks:result.completeChunks,prefixPackets:result.prefixPackets});
      if(!s.estimate)this.beginEstimate(s);
      this.estimate(s.estimate.sample(result.received));
      if(result.content) {
        this.estimate({kind:'transfer',state:'数据已收齐，正在校验并等待完成确认'});
        if(result.name!==s.info.name || (result.content.size??result.content.length)!==s.info.size) throw new Error('文件与协商的信息不一致。');
        s.status='saving';
        s.save=this.finishReceive(s,result).catch(error=>this.fail(s,error));
      }
    } catch(error) { this.fail(s,error); }
    if(this.duplex==='full')this.answerAck(packet,s).catch(error=>this.fail(s,error));
  }
  async answerAck(packet,s) {
    if(!s.acks)s.acks=new Map();
    if(s.acks.has(packet.index))return s.acks.get(packet.index);
    const job=(async()=>{
      if(s.save)await s.save;
      aborted(s.abort.signal);
      const kind=s.error?'reject':s.status==='complete'?'complete':'ack';
      await this.transport.sendControl({kind,short:true,id:s.info.id,count:s.info.count,
        seq:packet.index&65535,start:packet.index,size:1,received:s.error?0:1,bitmap:new Uint8Array(1)},CONTACT_SHORT,s.abort.signal);
      if(kind==='complete')s.completionSent=true;
    })();
    s.acks.set(packet.index,job);
    try{await job;}finally{s.acks.delete(packet.index);}
  }
  async finishReceive(s,result) {
    this.resumeStore.forget(s.info);
    if(this.role==='server') {
      s.result=await this.files.receive(s.info.name,result.content);
      await Promise.resolve(this.onReceived()).catch(()=>{});
    } else s.result=result;
    if (s.abort.signal.aborted || this.active!==s) return;
    s.status='complete';
    this.status(this.role==='server' ? '文件已校验，请保存到本机：'+s.result.received : '文件校验成功，正在确认完成。');
  }
  fail(s,error) { if(s.abort.signal.aborted||this.active!==s)return; this.resumeStore.forget(s.info);s.error=error.message; s.status='failed'; this.estimate(null);this.status(error.message); }
  async answerPoll(poll,s) {
    if(s.answering || poll.start+poll.size>s.info.count || poll.size>SHORT_WINDOW_PACKETS)return;
    s.answering=true;
    try {
      // Do not acknowledge the last packets before validation/acceptance finishes.
      // A slow receiver can keep the sender polling the current window safely.
      if(s.save)await s.save;
      aborted(s.abort.signal);
      const status=s.assembler.windowStatus(poll.id,poll.start,poll.size,poll.bitmap);
      const frame={...poll,kind:s.status==='complete' ? 'complete':'report',received:status.received,bitmap:status.bitmap,short:true};
      await this.transport.sendControl(frame,CONTACT_SHORT,s.abort.signal);
      if(frame.kind==='complete')s.completionSent=true;
    } finally { s.answering=false; }
  }
  async poll(frame,session) {
    for(let attempt=0;;attempt++) {
      aborted(session.abort.signal);
      let resolve; const promise=new Promise(done=>{resolve=done;});
      const w={frame,session,resolve,timer:0}; this.pollWait=w;
      try {
        await this.transport.sendControl(frame,CONTACT_SHORT,session.abort.signal);
        w.timer=setTimeout(()=>resolve(null),this.rpcTimeout ?? timeoutFor(CONTACT_SHORT));
        const response=await promise; aborted(session.abort.signal);
        if(response) {
          if(attempt)this.status('已恢复应答，继续确认当前窗口。');
          return response;
        }
      } finally {clearTimeout(w.timer);if(this.pollWait===w)this.pollWait=null;}
      session.estimate?.pause();this.estimate({kind:'transfer',state:'等待对端应答，暂无法估算'});
      if(!attempt)this.status('等待'+(this.role==='server'?'客户端':'服务端')+'回应，将持续重试当前窗口查询；可取消当前传输。');
      await waitMs(this.retryDelay,session.abort.signal);
    }
  }
  async message(m) {
    if(!m || m.v!==PROTOCOL_VERSION || !/^[0-9a-f]{16}$/.test(m.sid) ||
      !Number.isInteger(m.rid) || m.rid<0 || m.rid>0xffffffff)return;
    const key=m.sid+':'+m.rid;
    if(['ABORT','ABORT_FIN','ABORT_ACK'].includes(m.method)){await this.abortMessage(m);return;}
    if(this.cancellations.has(m.sid))return;
    if(this.role==='client'&&m.type==='request'&&m.method==='CLOSE_FIN') {
      const c=this.clientClosing;
      if(c&&c.session.sid===m.sid&&c.rid===m.rid) {
        c.fast=Boolean(m.fast);clearTimeout(c.timer);
        this.status('四次挥手 3/4：已收到服务端关闭通知（CLOSE_FIN）。');
        // FIN also proves that the close request was accepted if step 2 was lost.
        this.pending.get(key)?.resolve({ok:true,data:{closing:true}});
        this.sendCloseAck(c).catch(c.reject);
      } else {
        const receipt=recentCloseAcks.get(key);
        if(receipt)await this.emit({...receipt,fast:Boolean(m.fast)});
      }
      return;
    }
    if(m.type==='response') {
      const p=this.pending.get(key);
      if(p){if(p.method==='CLOSE'&&m.ok)this.status('四次挥手 2/4：服务端已确认关闭请求，等待关闭通知。');p.resolve(m);}
      return;
    }
    if(m.type!=='request' || this.role!=='server' || typeof m.method!=='string')return;
    if(m.method==='CLOSE_ACK') {
      const s=this.active;
      if(s?.sid===m.sid&&s.closing?.rid===m.rid&&s.closing.finSent){this.release(s,'已收到最终关闭确认，服务端恢复静默监听。');}
      return;
    }
    if(this.answeringRequests.has(key))return;
    this.answeringRequests.add(key);
    try {
    // One cached computation per request ID prevents repeated uploads/starts on retry.
    if(!this.responses.has(key)) {
      if(this.responses.size>=64)this.responses.delete(this.responses.keys().next().value);
      this.responses.set(key,this.handleRequest(m).catch(error=>({data:null,error:error.message})));
    }
    const result=await this.responses.get(key);
    if(this.cancellations.has(m.sid))return;
    const reply={v:PROTOCOL_VERSION,type:'response',sid:m.sid,rid:m.rid,ok:!result.error,
      ...(m.compact?{method:m.method,compact:true,fast:m.fast}:{}),
      ...(result.error?{error:result.error}:{data:result.data})};
    if(m.method==='CLOSE'&&!result.error&&this.active?.sid===m.sid&&this.active.closing)await this.sendCloseReply(this.active,reply);
    else await this.emit(reply);
    if(result.after)result.after();
    } finally {this.answeringRequests.delete(key);}
  }
  async handleRequest(m) {
    let s=this.active;
    if(m.method==='TUNE_BEGIN') {
      if((m.params?.duplex??'half')!==this.duplex)throw new Error('两端传输模式不一致，请都选择相同的双工模式。');
      if(s && (s.sid!==m.sid || s.op!=='tune'))throw new Error('服务端正在处理另一会话，请稍后重试。');
      if(!s) {
        if(this.closed.has(m.sid))throw new Error('此会话已经结束，请重新发起请求。');
        s=this.newSession(m.sid,{spec:CONTACT_SPEC,window:4,adaptive:false});
        s.op='tune';s.started=true;s.status='tuning';this.active=s;this.touch(s);
        this.status('正在与客户端自动协商传输参数。');
      }
      return {data:{maxFrequency:this.transport.capabilities?.().maxFrequency??22000,duplex:this.duplex}};
    }
    if(m.method==='HELLO') {
      if(s && s.sid!==m.sid)throw new Error('服务端正在处理另一会话，请稍后重试。');
      if(!s) {
        if(!this.files)throw new Error('服务端文件列表尚未就绪。');
        if(this.closed.has(m.sid))throw new Error('此会话已经结束，请重新发起请求。');
        const p=m.params || {}, options=validateTransferOptions(p);
        if(options.duplex!==this.duplex)throw new Error('两端传输模式不一致，请都选择相同的双工模式。');
        this.transport.assertSpec?.(options.spec);
        if(!['list','get','put'].includes(p.op))throw new Error('请求类型无效。');
        if(p.op==='list'&&options.startBlock)throw new Error('文件列表必须从第 1 块开始传输。');
        s=this.newSession(m.sid,options); s.op=p.op; this.active=s; this.touch(s);
        this.status('收到客户端请求，正在准备'+(p.op==='list'?'文件列表':p.op==='get'?'下载文件':'接收上传')+'。');
        s.preparing=(async()=>{
          if(p.op==='put') {
            s.info=validateFileInfo({...p.file,id:randomId()});s.direction='receive';
            if(this.duplex==='half')s.assembler=this.resumeStore.open(s.info,options.startBlock);
          } else {
            let name,content;
            if(p.op==='list') {
              name='files.json'; content=new TextEncoder().encode(JSON.stringify({v:1,files:await this.files.list()}));
            } else {
              const path=fileReference(p.path), file=await this.files.read(path);
              name=file.name || path.split('/').pop();s.record=await prepareFile(file,name,s.abort.signal,()=>this.touch(s));
              content={length:file.size};
            }
            if(!s.record)s.record=makeFileRecord(name,content);
            s.info=validateFileInfo({id:randomId(),name,size:content.length,count:Math.ceil(s.record.length/PAYLOAD)});
            if(p.op==='get'&&this.duplex==='half')s.info.checksum=recordChecksum(s.record);
            s.direction='send';
          }
          resumeOffset(options.startBlock,s.info.count);
          aborted(s.abort.signal); s.status='ready'; this.profiles(s);
        })();
        try {await s.preparing;}catch(error){this.release(s,'请求失败，恢复静默监听。');throw error;}
      } else {if(s.op==='tune')throw new Error('正在协商参数。');await s.preparing;}
      return {data:{info:s.info,options:s.options}};
    }
    if(!s || s.sid!==m.sid) {
      const closed=this.closed.get(m.sid);
      if(closed && ['STATUS','CLOSE','ABORT'].includes(m.method))return {data:closed};
      throw new Error('会话已结束或不存在。');
    }
    this.touch(s);
    if(s.closing&&!['CLOSE','ABORT','STATUS'].includes(m.method))throw new Error('会话正在关闭，等待最终确认。');
    if(m.method.startsWith('TUNE_')) {
      if(s.op!=='tune')throw new Error('当前不是参数协商会话。');
      if(m.method==='TUNE_PREPARE') {
        if(s.probe?.sending)throw new Error('上一组测试尚未结束。');
        const probe=createProbe(m.params);this.transport.assertSpec?.(probe.spec);
        this.estimate({kind:'probe',seconds:probeSeconds(probe.spec,probe.count,probe.direction,m.fast!==false,this.duplex==='full'),note:'仅当前测试组；后续候选由客户端决定'});
        s.probe=probe;s.options={spec:probe.spec,window:4,adaptive:false,duplex:this.duplex};this.profiles(s);
        return {data:{ready:true}};
      }
      const probe=s.probe;
      if(!probe || m.params?.id!==probe.id)throw new Error('测试标识不匹配。');
      if(m.method==='TUNE_RESULT'&&this.duplex==='full') {
        if(!probe.task)throw new Error('测试尚未开始。');
        await probe.task;
        this.status('正在返回双向试包最终统计（TUNE_RESULT），收到客户端 '+probe.seen.size+'/'+probe.count+' 包。');
        return {data:{sent:true,received:probe.seen.size}};
      }
      if(m.method==='TUNE_DOWN') {
        if(!probe.task) {
          probe.sending=true;
          probe.task=(probe.direction==='upload'?Promise.resolve():this.transport.sendData(probe.record,probe,probe.indexes,customProfile(probe.spec),s.abort.signal,()=>{},m.fast?TUNE_DATA_TIMING:undefined))
            .finally(()=>{probe.sending=false;});
        }
        await probe.task;
        this.status('本组试包播放结束，正在返回结果（TUNE_DOWN）。');
        this.estimate({kind:'probe',state:'本组播放结束，等待客户端下一步'});return {data:{sent:true,received:probe.seen.size}};
      }
      throw new Error('不支持的协商请求。');
    }
    if(m.method==='START') {
      if(s.op==='tune')throw new Error('参数协商不能启动文件传输。');
      if(s.status==='preparing')await s.preparing;
      s.started=true;
      this.beginEstimate(s);
      this.touch(s);
      return {data:{started:true},after:()=>{
        if(s.direction==='send' && !s.task && !s.abort.signal.aborted) {
          s.status='transferring';s.sender=this.duplex==='full'?new FullDuplexTransfer(this,s):new ReliableTransfer(this,s);
          s.task=s.sender.run().then(result=>{
            if(!s.abort.signal.aborted)s.status=result.complete?'complete':'unconfirmed';
          }).catch(error=>{if(!s.abort.signal.aborted)this.fail(s,error);});
        }
      }};
    }
    if(m.method==='STATUS')return {data:{status:s.status,error:s.error,result:s.direction==='receive'?s.result:null}};
    if(m.method==='CLOSE') {
      if(s.direction==='receive' && s.status!=='complete')throw new Error(s.error || '文件尚未完成接收。');
      if(s.closing&&s.closing.rid!==m.rid)throw new Error('关闭请求标识不匹配。');
      if(!s.closing) {
        s.closing={rid:m.rid,timer:0,sending:false};clearTimeout(this.lease);this.lease=0;
        // A verified receiver's CLOSE also confirms completion if its last
        // COMPLETE bitmap was lost. Stop the sender's outstanding query.
        if(this.pollWait?.session===s)this.pollWait.resolve({...this.pollWait.frame,kind:'complete'});
        if(this.duplex==='full'&&s.direction==='send')s.sender?.finish();
        this.status('收到关闭请求，等待客户端最终关闭确认。');
        this.estimate({kind:s.op==='tune'?'probe':'transfer',state:'等待最终关闭确认'});
      }
      return {data:{closing:true}};
    }
    throw new Error('不支持的请求。');
  }
  closeRetryDelay(fast) {return this.rpcTimeout??closeRetryMilliseconds(fast);}
  closeLingerDelay(fast) {return this.rpcTimeout===null?closeLingerMilliseconds(fast):3*this.rpcTimeout+2*this.retryDelay;}
  async sendCloseReply(s,reply) {
    const closing=s.closing;
    if(this.active!==s||!closing||closing.sending)return;
    closing.sending=true;closing.fast=Boolean(reply.fast);clearTimeout(closing.timer);
    try {
      await this.emit(reply,s.abort.signal); // Step 2: acknowledgement of CLOSE.
      aborted(s.abort.signal);
      closing.finSent=true;
      await this.emit({v:PROTOCOL_VERSION,type:'request',method:'CLOSE_FIN',sid:s.sid,rid:closing.rid,
        params:{},compact:true,fast:closing.fast},s.abort.signal); // Step 3.
    } finally {closing.sending=false;this.scheduleCloseFin(s);}
  }
  scheduleCloseFin(s) {
    if(this.active!==s||!s.closing||s.abort.signal.aborted)return;
    clearTimeout(s.closing.timer);
    s.closing.timer=setTimeout(()=>this.repeatCloseFin(s),this.closeRetryDelay(s.closing.fast));
  }
  async repeatCloseFin(s) {
    const closing=s.closing;
    if(this.active!==s||!closing||closing.sending||s.abort.signal.aborted)return;
    closing.sending=true;closing.fast=false; // Give slow devices longer turn-around on retry.
    try {
      this.status('等待客户端最终确认，正在重发关闭通知。');
      closing.finSent=true;
      await this.emit({v:PROTOCOL_VERSION,type:'request',method:'CLOSE_FIN',sid:s.sid,rid:closing.rid,
        params:{},compact:true,fast:closing.fast},s.abort.signal);
    } catch(error){if(this.active===s)this.status(error.message);}
    finally{closing.sending=false;this.scheduleCloseFin(s);}
  }
  async sendCloseAck(c) {
    if(c.ackTask)return c.ackTask;
    const job=(async()=>{
      const s=c.session;aborted(s.abort.signal);
      const ack={v:PROTOCOL_VERSION,type:'request',method:'CLOSE_ACK',sid:s.sid,rid:c.rid,params:{},compact:true,fast:c.fast};
      await this.emit(ack,s.abort.signal);aborted(s.abort.signal); // Step 4.
      const key=s.sid+':'+c.rid;
      if(!recentCloseAcks.has(key)&&recentCloseAcks.size>=8)recentCloseAcks.delete(recentCloseAcks.keys().next().value);
      recentCloseAcks.set(key,ack);
      if(this.clientClosing!==c)return;
      this.status('四次挥手 4/4：最终关闭确认已发送，短暂监听以处理重发。');
      this.estimate({kind:s.op==='tune'?'probe':'transfer',seconds:this.closeLingerDelay(c.fast)/1000,note:'关闭保护等待，收到重复通知会补发确认'});
      clearTimeout(c.timer);c.timer=setTimeout(c.resolve,this.closeLingerDelay(c.fast));
    })();
    c.ackTask=job;
    try{await job;}finally{c.ackTask=null;}
  }
  async closeSession(s) {
    const c={session:s,rid:randomId(),timer:0,ackTask:null,fast:s.op==='tune'&&s.fast!==false};
    const done=new Promise((resolve,reject)=>{c.resolve=resolve;c.reject=reject;});done.catch(()=>{});
    this.clientClosing=c;
    this.status((s.op==='tune'?'试包结果已确认。':'')+'四次挥手 1/4：正在发送关闭请求（CLOSE）。');
    this.estimate({kind:s.op==='tune'?'probe':'transfer',seconds:closingSeconds(c.fast),note:'正在进行四次关闭确认'});
    try {
      await this.call('CLOSE',{},s,Infinity);
      await done;aborted(s.abort.signal);
    } finally {clearTimeout(c.timer);if(this.clientClosing===c)this.clientClosing=null;}
  }
  release(s,text) {
    if(this.active!==s)return;
    if(s.cancellation&&!s.cancellation.done)return;
    clearTimeout(s.closing?.timer);
    if(this.clientClosing?.session===s){clearTimeout(this.clientClosing.timer);this.clientClosing.reject(new Error('关闭等待已取消。'));}
    s.abort.abort(); this.transport.cancel();
    if(this.pollWait?.session===s)this.pollWait.resolve(null);
    for(const p of this.pending.values())if(p.session===s)p.reject(new Error('传输已取消。'));
    clearTimeout(this.lease); this.lease=0;
    if(this.closed.size>=8)this.closed.delete(this.closed.keys().next().value);
    this.closed.set(s.sid,{status:s.status,result:s.direction==='receive'&&this.role==='server'?s.result:null,closed:true});
    this.active=null; this.estimate(null);this.profiles(); this.status(text);
  }
  async transact(op,options,fileOrPath=null) {
    if(this.role!=='client' || this.active)throw new Error('当前不能发起新请求。');
    if(options.duplex!==undefined&&options.duplex!==this.duplex)throw new Error('传输参数与当前双工模式不一致。');
    const s=this.newSession(sessionId(),validateTransferOptions({...options,duplex:this.duplex,...(op==='list'?{startBlock:1}:{})}));this.active=s; s.op=op;
    this.estimate({kind:'transfer',state:'正在联络，等待文件信息'});
    try {
      await this.start(); let file;
      this.transport.assertSpec?.(s.options.spec);
      if(op==='put') {
        this.status('正在分段读取文件并计算校验…');
        s.record=await prepareFile(fileOrPath,fileOrPath?.name,s.abort.signal);
        file={name:fileOrPath.name,size:fileOrPath.size,count:Math.ceil(s.record.length/PAYLOAD)};
        if(this.duplex==='half')file.checksum=recordChecksum(s.record);
        resumeOffset(s.options.startBlock,file.count);
      }
      this.status('正在用固定联络信道请求服务端…');
      const offer=await this.call('HELLO',{op,...s.options,...(op==='put'?{file}:op==='get'?{path:fileReference(fileOrPath)}:{})},s,op==='get'?Infinity:3);
      s.info=validateFileInfo(offer.info);
      if(JSON.stringify(validateTransferOptions(offer.options))!==JSON.stringify(s.options))throw new Error('服务端返回了不同的传输参数。');
      if(op==='put' && (s.info.name!==file.name || s.info.size!==file.size || s.info.count!==file.count))throw new Error('服务端返回的文件描述不匹配。');
      resumeOffset(s.options.startBlock,s.info.count);
      if(op==='put'&&s.options.startBlock&&s.info.checksum!==file.checksum)throw new Error('服务端未确认续传文件的校验值。');
      if(op==='get'&&this.duplex==='half')s.assembler=this.resumeStore.open(s.info,s.options.startBlock);
      s.direction=op==='put'?'send':'receive';s.started=true;this.profiles(s);
      this.beginEstimate(s);
      s.status='transferring';await this.call('START',{},s);
      let output;
      if(op==='put') {
        s.sender=this.duplex==='full'?new FullDuplexTransfer(this,s):new ReliableTransfer(this,s); const sent=await s.sender.run();
        this.estimate({kind:'transfer',state:'数据已发送，等待完成确认'});
        if(sent.unresolved && !sent.complete)throw new Error('仍有缺包或未确认包，请重新上传。');
        for(;;) {
          const status=await this.call('STATUS',{},s,Infinity);
          if(status.status==='failed')throw new Error(status.error);
          if(status.status==='complete'){output=status.result;break;}
          await waitMs(1000,s.abort.signal);
        }
        if(!output)throw new Error('未获得服务端接收完成的确认。');
      } else {
        while(!s.completionSent) {
          aborted(s.abort.signal);if(s.error)throw new Error(s.error);
          await waitMs(100,s.abort.signal);
        }
        output=s.result;
        if(op==='list') {
          const content=output.content instanceof Blob?await output.content.arrayBuffer():output.content;
          const manifest=JSON.parse(new TextDecoder().decode(content));
          if(manifest.v!==1 || !Array.isArray(manifest.files) || manifest.files.length>10000)throw new Error('文件列表格式错误。');
          for(const entry of manifest.files){
            if(!Number.isSafeInteger(entry.size)||entry.size<0)throw new Error('文件列表大小无效。');
            fileReference(entry.path);if(entry.name!==undefined)selectedFileName(entry.name);
          }
          output=manifest.files;
        }
      }
      await this.closeSession(s);
      this.release(s,op==='put'?'上传成功，服务端已接收，请在服务端保存到本机。':op==='list'?'已获取服务端文件列表。':'下载成功，文件校验通过。');
      return output;
    } catch(error) {await this.cancel(error.message);throw error;}
  }
  async probe(spec,count,session,direction='both') {
    aborted(session.abort.signal);
    const probe=createProbe({spec,count,id:randomId(),direction});this.transport.assertSpec?.(probe.spec);
    session.probe=probe;session.options={spec:probe.spec,window:4,adaptive:false,duplex:this.duplex};this.profiles(session);
    await this.call('TUNE_PREPARE',{spec:probe.spec,count,id:probe.id,direction},session);
    const upload=()=>direction==='download'?Promise.resolve():this.transport.sendData(probe.record,probe,probe.indexes,customProfile(spec),session.abort.signal,()=>{},session.fast!==false?TUNE_DATA_TIMING:undefined);
    const download=()=>{
      this.status('等待服务端下行试包及结果确认（TUNE_DOWN），确认后才能结束本组测试。');
      return this.call('TUNE_DOWN',{id:probe.id},session,Infinity,
        timeoutFor(customProfile(spec),count)+timeoutFor(CONTACT_RPC,4));
    };
    let up;
    if(this.duplex==='full') {
      // Queue the trigger first, then play upload probes while receiving download.
      await Promise.all([download(),upload()]);
      this.status('双向试包已发送，等待服务端最终接收统计（TUNE_RESULT）。');
      up=await this.call('TUNE_RESULT',{id:probe.id},session,Infinity);
    } else {await upload();up=await download();}
    if(!Number.isInteger(up.received)||up.received<0||up.received>count)throw new Error('服务端测试结果无效。');
    return {up:up.received,down:probe.seen.size,count};
  }
  async negotiate({thorough=false}={}) {
    if(this.role!=='client'||this.active)throw new Error('当前不能开始自动协商。');
    const s=this.newSession(sessionId(),{spec:CONTACT_SPEC,window:4,adaptive:false});s.op='tune';this.active=s;
    this.estimate({kind:'probe',state:'正在联络，等待两端频率能力'});
    try {
      await this.start();this.status('正在通过 2–8 kHz 联络信道启动自动协商…');
      const remote=await this.call('TUNE_BEGIN',{duplex:this.duplex},s);
      if((remote.duplex??'half')!==this.duplex)throw new Error('两端传输模式不一致。');
      if(!Number.isInteger(remote.maxFrequency)||remote.maxFrequency<10000||remote.maxFrequency>22000)throw new Error('服务端频率能力无效。');
      const maximum=Math.min(remote.maxFrequency,this.transport.capabilities?.().maxFrequency??22000);
      const tuner=new AutoNegotiator((spec,count,direction)=>this.probe(spec,count,s,direction),text=>this.status(text),s.abort.signal,value=>this.estimate(value),this.duplex==='full');
      const result=await tuner.run(maximum,thorough);
      this.estimate({kind:'probe',seconds:closingSeconds(s.fast!==false),note:'等待协商结束确认'});
      await this.closeSession(s);this.release(s,'自动协商完成，已找到通过双向测试的传输参数。');
      return result;
    } catch(error){await this.cancel(error.message);throw error;}
  }
  beginCancellation(sid,reason='对端已取消传输。') {
    const existing=this.cancellations.get(sid);if(existing)return existing;
    // Completed handshakes are retained briefly for duplicate requests. Active
    // cancellations are never evicted while they are awaiting confirmation.
    for(const [key,value] of this.cancellations)if(this.cancellations.size>=8&&value.done)this.cancellations.delete(key);
    const s=this.active?.sid===sid?this.active:null;
    const c={sid,session:s,reason,abort:new AbortController(),local:null,remote:null,done:false};
    c.promise=new Promise(resolve=>{c.resolve=resolve;});this.cancellations.set(sid,c);
    if(s) {
      s.cancellation=c;s.status='cancelled';s.error='传输已取消。';
      clearTimeout(this.lease);this.lease=0;clearTimeout(s.closing?.timer);
      if(this.clientClosing?.session===s){clearTimeout(this.clientClosing.timer);this.clientClosing.reject(new Error('传输已取消。'));}
      s.abort.abort();this.transport.cancel();
      if(this.pollWait?.session===s)this.pollWait.resolve(null);
      for(const p of this.pending.values())if(p.session===s)p.reject(new Error('传输已取消。'));
      this.profiles();this.status(reason+' 数据发送已停止，正在进行取消四次挥手。');
      this.estimate({kind:s.op==='tune'?'probe':'transfer',state:'正在确认取消，保持监听；链路恢复后继续握手'});
    }
    return c;
  }
  abortFrame(c,r,method,type='request') {
    return {v:PROTOCOL_VERSION,type,method,sid:c.sid,rid:r.rid,compact:true,fast:r.fast,
      ...(type==='response'?{ok:true,data:{closed:true}}:{params:{}})};
  }
  abortRetryDelay(r) {
    // Jitter avoids repeated collisions when both half-duplex peers cancel at once.
    return this.closeRetryDelay(r.fast)+(this.rpcTimeout===null?Math.floor(Math.random()*250):0);
  }
  abortStatus(c,text) {if(this.active===c.session&&!c.done)this.status(text);}
  async sendAbortRequest(c) {
    const r=c.local;if(c.done||c.abort.signal.aborted||r.sending||r.finSeen)return;
    r.sending=true;clearTimeout(r.timer);
    try {
      this.abortStatus(c,'取消四次挥手 1/4：'+(r.attempts++?'重发':'发送')+'取消请求（ABORT），等待对端确认。');
      if(r.attempts>1)r.fast=false;
      await this.emit(this.abortFrame(c,r,'ABORT'),c.abort.signal);
    } catch(error){if(!c.abort.signal.aborted)this.abortStatus(c,error.message);}
    finally {
      r.sending=false;
      // Leave time for both the acknowledgement and FIN on half-duplex audio.
      if(!c.done&&!c.abort.signal.aborted&&!r.finSeen)r.timer=setTimeout(()=>this.sendAbortRequest(c),2*this.abortRetryDelay(r));
      this.finishCancellation(c);
    }
  }
  async sendAbortFin(c,reply=false) {
    const r=c.remote;if(c.abort.signal.aborted||r.sending)return;
    r.sending=true;clearTimeout(r.timer);
    try {
      if(reply) {
        this.abortStatus(c,'取消四次挥手 2/4：确认收到对端取消请求。');
        await this.emit(this.abortFrame(c,r,'ABORT','response'),c.abort.signal);
      }
      aborted(c.abort.signal);
      this.abortStatus(c,'取消四次挥手 3/4：发送取消关闭通知（ABORT_FIN），等待最终确认。');
      r.finSent=true;
      await this.emit(this.abortFrame(c,r,'ABORT_FIN'),c.abort.signal);
    } catch(error){if(!c.abort.signal.aborted)this.abortStatus(c,error.message);}
    finally {
      r.sending=false;
      if(r.ackReceived){r.finished=true;this.finishCancellation(c);}
      else if(!c.done&&!c.abort.signal.aborted)r.timer=setTimeout(()=>{r.fast=false;this.sendAbortFin(c);},this.abortRetryDelay(r));
    }
  }
  async sendAbortAck(c) {
    const r=c.local;if(c.abort.signal.aborted||r.ackSending)return;
    r.ackSending=true;clearTimeout(r.timer);
    try {
      const ack=this.abortFrame(c,r,'ABORT_ACK');
      await this.emit(ack,c.abort.signal);aborted(c.abort.signal);
      const key=this.role+':'+c.sid+':'+r.rid;
      if(!recentAbortAcks.has(key)&&recentAbortAcks.size>=8)recentAbortAcks.delete(recentAbortAcks.keys().next().value);
      recentAbortAcks.set(key,ack);
      this.abortStatus(c,'取消四次挥手 4/4：已发送最终确认，短暂监听以处理重发。');
      const linger=this.rpcTimeout===null?closeLingerMilliseconds(r.fast):3*this.rpcTimeout+2;
      if(!c.done)r.timer=setTimeout(()=>{r.finished=true;this.finishCancellation(c);},linger);
    } catch(error){if(!c.abort.signal.aborted)this.abortStatus(c,error.message);}
    finally{r.ackSending=false;}
  }
  finishCancellation(c) {
    if(c.done||c.abort.signal.aborted||(!c.local&&!c.remote))return;
    if(c.local&&(!c.local.finished||c.local.sending||c.local.ackSending))return;
    if(c.remote&&(!c.remote.finished||c.remote.sending))return;
    c.done=true;
    if(c.session&&this.active===c.session)this.release(c.session,'传输已取消，四次挥手完成。'+(this.role==='server'?'服务端恢复静默监听。':''));
    c.session=null;
    c.resolve();
  }
  async abortMessage(m) {
    let c=this.cancellations.get(m.sid);
    if(m.method==='ABORT'&&m.type==='request') {
      // A missing/closed session still acknowledges cancellation, without
      // touching a different active session (e.g. a late preparation request).
      c=c||this.beginCancellation(m.sid);
      if(c.remote&&c.remote.rid!==m.rid)return;
      if(!c.remote)c.remote={rid:m.rid,fast:Boolean(m.fast),timer:0,sending:false,finSent:false,ackReceived:false,finished:false};
      c.remote.fast=Boolean(m.fast);
      await this.sendAbortFin(c,true);return;
    }
    if(m.method==='ABORT'&&m.type==='response') {
      if(c?.local?.rid===m.rid&&m.ok)this.abortStatus(c,'取消四次挥手 2/4：对端已确认取消请求。');
      return;
    }
    if(m.method==='ABORT_FIN'&&m.type==='request') {
      if(c?.local?.rid===m.rid&&!c.abort.signal.aborted) {
        const r=c.local;r.finSeen=true;r.fast=Boolean(m.fast);clearTimeout(r.timer);
        if(!c.done)r.finished=false;
        this.abortStatus(c,'取消四次挥手 3/4：已收到对端取消关闭通知。');
        await this.sendAbortAck(c);
      } else {
        const ack=recentAbortAcks.get(this.role+':'+m.sid+':'+m.rid);
        if(ack)await this.emit({...ack,fast:Boolean(m.fast)});
      }
      return;
    }
    if(m.method==='ABORT_ACK'&&m.type==='request'&&c?.remote?.rid===m.rid&&c.remote.finSent) {
      const r=c.remote;r.ackReceived=true;clearTimeout(r.timer);
      if(!r.sending){r.finished=true;this.finishCancellation(c);}
    }
  }
  async cancel(reason='传输已取消。') {
    const s=this.active;if(!s)return;
    if(s.cancellation)return s.cancellation.promise;
    if(!this.running){this.release(s,reason);return;}
    const c=this.beginCancellation(s.sid,reason);
    c.local={rid:randomId(),fast:s.op==='tune'&&s.fast!==false,timer:0,sending:false,ackSending:false,finSeen:false,finished:false,attempts:0};
    this.sendAbortRequest(c);
    return c.promise;
  }

  forceCancel() {
    const s=this.active;if(!s)return;
    const c=s.cancellation;
    if(c) {
      c.abort.abort();clearTimeout(c.local?.timer);clearTimeout(c.remote?.timer);
      c.done=true;c.session=null;c.resolve();
      // Keep the cancelled session ID so delayed requests cannot restart it.
    }
    s.status='cancelled';s.error='传输已强制停止。';
    this.release(s,'已强制停止本次传输，未确认对端关闭。'+
      (this.role==='server'&&this.running?'服务端继续静默监听。':''));
  }

  async stop(quiet=false) {
    for(const c of this.cancellations.values()){
      c.abort.abort();clearTimeout(c.local?.timer);clearTimeout(c.remote?.timer);
      if(!c.done){c.done=true;c.resolve();}
    }
    this.cancellations.clear();
    const s=this.active;if(s)this.release(s,'已停止。');
    clearTimeout(this.lease);this.running=false;await this.transport.stop();
    if(!quiet)this.status('已停止监听。');
  }
}

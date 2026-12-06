'use strict';
// A one-way transport: neither announcements nor acknowledgements are
// sent. Both devices select the same profile before playback starts.
class SimplexNode {
  constructor({transport,onStatus=()=>{},onProgress=()=>{},onEstimate=()=>{},onFile=()=>{},onFeedback=()=>{}}) {
    Object.assign(this,{transport,onStatus,onProgress,onEstimate,onFile,onFeedback});
    this.assembler=new FileAssembler();this.active=null;this.running=false;
  }
  async listen(spec) {
    if(this.active)throw new Error('请先停止当前单工任务。');
    const profile=customProfile(spec),session={abort:new AbortController()};this.active=session;
    session.spec=spec;this.onEstimate({kind:'transfer',state:'等待单工文件数据'});
    try {
      this.transport.setProfiles([profile]);
      await this.transport.start(packet=>this.receive(packet));aborted(session.abort.signal);
      this.transport.assertSpec?.(spec);this.running=true;
      this.onStatus('单工接收中，不发送应答；请让另一端使用相同参数播放文件。');
    } catch(error){await this.stop();throw error;}
  }
  receive(packet) {
    if(!this.active||!this.running||!packet||packet.control||packet.message||packet.rpc)return;
    try {
      const result=this.assembler.accept(packet);if(!result)return;
      const s=this.active;
      if(s.fileId!==packet.id){s.fileId=packet.id;s.estimate=new TransferEstimate(result.total,s.spec,4,{simplex:true});}
      this.onEstimate(s.estimate.sample(result.received));
      this.onProgress({phase:'单工接收',direction:'receive',sent:result.received,total:result.total,confirmed:result.received,resent:0,
        completeChunks:result.completeChunks});
      if(result.content) {
        this.onEstimate({kind:'transfer',state:'已完成接收并校验'});
        this.onFeedback('');this.onFile(result);
        this.onStatus('单工文件已完整接收并校验，请保存到本机：'+result.name);
      } else {
        const chunks=Array.from(result.chunkPackets,(_n,i)=>i).filter(i=>result.chunkPackets[i]<Math.min(PACKETS_PER_CHUNK,result.total-i*PACKETS_PER_CHUNK)).map(i=>i+1);
        this.onFeedback('SC1-'+transferCode(packet.id)+':'+chunkRanges(chunks));
      }
    }catch(error){
      this.onEstimate({kind:'transfer',state:'校验失败，等待重播'});
      this.active.fileId=null;
      this.assembler.transfers.delete(packet.id);
      this.onFeedback('SC1-'+transferCode(packet.id)+':'+chunkRanges(Array.from({length:Math.ceil(packet.count/PACKETS_PER_CHUNK)},(_,i)=>i+1)));
      this.onStatus(error.message+' 请重播原文件。');
    }
  }
  async send(file,spec,chunks='') {
    if(this.active)throw new Error('请先停止当前单工任务。');
    if(!file||file.size>MAX_FILE)throw new Error('请选择小于 4 GiB 的有效文件。');
    const profile=customProfile(spec),session={abort:new AbortController()};this.active=session;
    try {
      // Unlock playback from the click, without requesting microphone access.
      await this.transport.startPlayback();aborted(session.abort.signal);this.transport.assertSpec?.(spec);
      this.running=true;this.onStatus('正在分段读取文件并计算校验…');
      const record=await prepareFile(file,file.name,session.abort.signal);aborted(session.abort.signal);
      this.onStatus('单工播放中，不查询缺包，也不等待接收端应答。');
      const info={id:record.id??transferId(record),count:Math.ceil(record.length/PAYLOAD)};
      const indexes=packetIndexes(requestedChunks(chunks.trim(),info),info.count);let sent=0;
      const estimate=new TransferEstimate(indexes.length,spec,4,{simplex:true});this.onEstimate(estimate.sample(0));
      await this.transport.sendData(record,info,indexes,profile,session.abort.signal,()=>{
        this.onProgress({phase:'单工发送',sent:++sent,total:indexes.length,confirmed:0,resent:0});
        this.onEstimate(estimate.sample(sent));
      });
      aborted(session.abort.signal);this.onStatus('单工播放结束；接收是否成功，请查看接收端。');
    } finally {await this.stop();}
  }
  async stop() {
    this.active?.abort.abort();this.active=null;this.running=false;this.onEstimate(null);await this.transport.stop();
  }
}

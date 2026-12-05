'use strict';
const CAPTURE_WORKLET = `
class SoundCapture extends AudioWorkletProcessor {
  constructor(){super();this.samples=new Float32Array(2048);this.length=0;}
  process(inputs){const input=inputs[0]?.[0];if(!input)return true;
    for(const value of input){this.samples[this.length++]=value;if(this.length===2048){
      this.port.postMessage(this.samples,[this.samples.buffer]);this.samples=new Float32Array(2048);this.length=0;}}
    return true;}
}
registerProcessor('sound-capture',SoundCapture);`;
class AudioTransport {
  constructor({gain=0.77,onError=()=>{}}={}) {
    this.gain=gain;this.onError=onError;this.context=null;this.stream=null;this.sources=new Set();
    this.queue=Promise.resolve();this.epoch=0;this.transmitting=false;this.specs=[];this.receivers=[];this.onPacket=()=>{};
  }
  setProfiles(profiles) {
    const unique=new Map(profiles.map(p=>[p.key,p]));this.specs=[...unique.values()];this.resetReceivers();
  }
  resetReceivers() { this.receivers=this.specs.map(profile=>new Receiver(packet=>{this.onPacket(packet);return false;},profile)); }
  capabilities() {
    const contextRate=this.context?.sampleRate||RATE;
    const inputRate=this.stream?.getAudioTracks()[0]?.getSettings?.().sampleRate || Math.min(contextRate,RATE);
    return {inputRate,contextRate,maxFrequency:Math.min(22000,Math.floor((Math.min(inputRate,contextRate)/2-1000)/100)*100)};
  }
  assertSpec(spec) {
    if(spec.high>this.capabilities().maxFrequency)throw new Error('所选频率超过本机音频采样率允许的范围，请降低频率或使用自动协商。');
  }
  async startPlayback() {
    const Engine=window.AudioContext||window.webkitAudioContext;
    if(!Engine)throw new Error('此浏览器不支持音频播放。');
    this.context=new Engine();await this.context.resume();
  }
  async start(onPacket) {
    this.onPacket=onPacket;
    if(this.stream)return;
    if(!navigator.mediaDevices?.getUserMedia)throw new Error('麦克风需要 HTTPS 或本机 localhost，请使用安全地址打开页面。');
    const Engine=window.AudioContext||window.webkitAudioContext;
    if(!Engine)throw new Error('此浏览器不支持音频播放。');
    this.context=new Engine();
    // Called directly from the user's start/request click to unlock Safari audio.
    const resumed=this.context.resume();
    try {
      this.stream=await navigator.mediaDevices.getUserMedia({audio:{channelCount:{ideal:1},
        echoCancellation:false,noiseSuppression:false,autoGainControl:false}});
      await resumed;
      const ctx=this.context;
      this.input=ctx.createMediaStreamSource(this.stream);this.silent=ctx.createGain();this.silent.gain.value=0;
      this.resampler=new Resampler(ctx.sampleRate);this.resetReceivers();
      const receive=samples=>{
        if(!this.stream||this.transmitting)return;
        try {const chunk=this.resampler.push(samples);for(const receiver of this.receivers)receiver.push(chunk);}
        catch(error){this.onError(error);}
      };
      if(ctx.audioWorklet){
        const url=URL.createObjectURL(new Blob([CAPTURE_WORKLET],{type:'text/javascript'}));
        try {
          await ctx.audioWorklet.addModule(url);this.processor=new AudioWorkletNode(ctx,'sound-capture');
          this.processor.port.onmessage=event=>receive(event.data);
        }catch{}finally{URL.revokeObjectURL(url);}
      }
      if(!this.processor){this.processor=ctx.createScriptProcessor(2048,1,1);
        this.processor.onaudioprocess=event=>receive(event.inputBuffer.getChannelData(0));}
      this.input.connect(this.processor).connect(this.silent).connect(ctx.destination);
      this.stream.getAudioTracks()[0].addEventListener('ended',()=>this.onError(new Error('麦克风已断开，请重新开启。')));
    } catch(error){await this.stop();throw error;}
  }
  enqueue(action,signal) {
    const epoch=this.epoch;
    const job=this.queue.catch(()=>{}).then(async()=>{
      aborted(signal);if(epoch!==this.epoch||!this.context||this.context.state==='closed')throw new Error('音频任务已停止。');
      this.transmitting=true;
      try {await action(()=>{aborted(signal);if(epoch!==this.epoch)throw new Error('音频任务已取消。');});}
      finally{this.transmitting=false;this.resetReceivers();}
    });
    this.queue=job;return job;
  }
  async play(samples,check,lead=0.7,tail=0.25) {
    check();const context=this.context;
    if(context.state==='suspended')await context.resume();check();
    let peak=0;for(const sample of samples)peak=Math.max(peak,Math.abs(sample));
    const buffer=context.createBuffer(1,samples.length,RATE),data=buffer.getChannelData(0);
    const scale=Math.min(1,0.65/(peak||1))*this.gain;
    for(let i=0;i<samples.length;i++)data[i]=samples[i]*scale;
    const source=context.createBufferSource();source.buffer=buffer;source.connect(context.destination);this.sources.add(source);
    const start=context.currentTime+lead,end=start+buffer.duration+tail,deadline=Date.now()+(buffer.duration+lead+tail+5)*2000;
    source.start(start);
    try {
      while(context.currentTime<end){check();if(Date.now()>deadline)throw new Error('音频播放停滞，请让页面保持前台运行。');await waitMs(25);}
      check();
    } finally{try{source.stop();}catch{}source.disconnect();this.sources.delete(source);}
  }
  sendMessage(message,profile,signal) {
    return this.enqueue(async check=>{
      const packets=profile.short?[tunePacket(message)]:rpcPackets(message,profile.packetBytes);
      const timing=profile.short&&message.fast?TUNE_TIMING:{lead:0.7,tail:0.25};
      for(let i=0;i<packets.length;i++)await this.play(modulateFrame(packets[i],profile),check,i?0:timing.lead,i===packets.length-1?timing.tail:0);
    },signal);
  }
  sendControl(frame,profile,signal) {
    return this.enqueue(check=>this.play(modulateFrame(controlPacket(frame),profile),check),signal);
  }
  sendData(record,info,indexes,profile,signal,onPlayed,timing={lead:0.8,tail:0}) {
    return this.enqueue(async check=>{
      for(let i=0;i<indexes.length;i++) {
        check();const index=indexes[i],block=record.subarray(index*PAYLOAD,(index+1)*PAYLOAD);
        await this.play(modulatePacket(block,info.id,index,info.count,profile),check,i?0:timing.lead,i===indexes.length-1?timing.tail:0);
        onPlayed();
      }
    },signal);
  }
  cancel(){this.epoch++;for(const source of this.sources){try{source.stop();}catch{}}}
  async stop(){
    this.cancel();const stream=this.stream;this.stream=null;
    if(this.processor){if(this.processor.port)this.processor.port.onmessage=null;else this.processor.onaudioprocess=null;this.processor.disconnect();}
    this.input?.disconnect();this.silent?.disconnect();stream?.getTracks().forEach(track=>track.stop());
    if(this.context&&this.context.state!=='closed')await this.context.close().catch(()=>{});
    this.context=null;this.processor=null;this.input=null;this.silent=null;this.receivers=[];
  }
}

'use strict';
function validateCaptureMode(mode) {
  if(!['data','voice'].includes(mode))throw new Error('采集模式无效。');
  return mode;
}
function inputConstraints(deviceId='',captureMode='data') {
  validateCaptureMode(captureMode);
  // Voice capture leaves the rest of the browser's speech preset intact.
  // This is a preference, not access to Android's native AudioSource API.
  const processing=captureMode==='voice'?{echoCancellation:true}:
    {channelCount:{ideal:1},echoCancellation:false,noiseSuppression:false,autoGainControl:false};
  return {audio:{...processing,
    ...(deviceId?{deviceId:{exact:deviceId}}:{})}};
}
function inputDescription(state) {
  const hz=value=>Number.isFinite(value)?value+' Hz':'未报告';
  const flag=value=>value===false?'关闭':value===true?'开启':typeof value==='string'?value:'未报告';
  return '浏览器报告输入：'+(state.label||'未提供设备名称')+
    ' · 采集 '+hz(state.sampleRate)+' · 音频处理 '+hz(state.contextRate)+
    ' · 声道 '+(Number.isInteger(state.channelCount)&&state.channelCount>0?state.channelCount:'未报告')+
    ' · 轨道供样 '+(state.readyState==='ended'?'已结束':state.enabled===false?'已禁用':state.muted===true?'暂停':state.muted===false?'未报告暂停':'未报告')+
    ' · 回声消除 '+flag(state.echoCancellation)+' · 降噪 '+flag(state.noiseSuppression)+
    ' · 自动增益 '+flag(state.autoGainControl)+
    (state.captureMode==='voice'?' · 请求：语音采集（实验）；不代表已切换系统录音源':'');
}
function validateHighpass(value={mode:'off',frequency:300}) {
  if(!value||!['off','manual'].includes(value.mode)||
    (value.mode==='manual'&&(!Number.isFinite(value.frequency)||value.frequency<10||value.frequency>2000))) {
    throw new Error('高通滤波参数无效：手动截止频率需为 10–2000 Hz。');
  }
  return {mode:value.mode,frequency:value.mode==='manual'?value.frequency:300};
}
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
  constructor({gain=0.77,onError=()=>{},fullDuplex=false,onSpectrum=()=>{},highpass,onFilter=()=>{},onState=()=>{},inputDeviceId='',captureMode='data',onInput=()=>{}}={}) {
    this.inputDeviceId=inputDeviceId;this.onInput=onInput;
    this.captureMode=validateCaptureMode(captureMode);
    this.onState=onState;
    this.fullDuplex=fullDuplex;
    this.onSpectrum=onSpectrum;this.inputAnalyser=null;this.outputAnalyser=null;this.filteredAnalyser=null;
    this.highpass=validateHighpass(highpass);this.onFilter=onFilter;this.highpassNode=null;
    this.gain=gain;this.onError=onError;this.context=null;this.stream=null;this.sources=new Set();
    this.queue=Promise.resolve();this.epoch=0;this.transmitting=false;this.specs=[];this.receivers=[];this.onPacket=()=>{};
  }
  setProfiles(profiles) {
    const unique=new Map(profiles.map(p=>[p.key,p]));this.specs=[...unique.values()];this.resetReceivers();
    this.updateHighpass();
  }
  setHighpass(value) {
    const settings=validateHighpass(value);
    if(this.input)throw new Error('请先停止监听，再修改高通滤波设置。');
    this.highpass=settings;this.updateHighpass();
  }
  setInputDevice(deviceId) {
    if(this.stream)throw new Error('请先停止监听，再切换输入设备。');
    this.inputDeviceId=deviceId;
  }
  setCaptureMode(mode) {
    if(this.stream)throw new Error('请先停止监听，再切换采集模式。');
    this.captureMode=validateCaptureMode(mode);
  }
  inputState() {
    const track=this.stream?.getAudioTracks()[0];
    if(!track)return null;
    return {...track.getSettings?.(),label:track.label||'',contextRate:this.context.sampleRate,captureMode:this.captureMode,
      muted:track.muted,enabled:track.enabled,readyState:track.readyState};
  }
  filterState() {
    const lows=this.specs.map(p=>p.spec?.low).filter(x=>Number.isFinite(x)&&x>0);
    const low=lows.length?Math.min(...lows):2000;
    const requested=this.highpass.mode==='off'?0:this.highpass.frequency;
    const cutoff=Math.min(requested,low/4);
    return {mode:this.highpass.mode,requested,cutoff,limited:cutoff<requested,low,active:Boolean(this.input)};
  }
  updateHighpass() {
    const state=this.filterState();
    // Frequency zero is the Web Audio highpass bypass. Update only at profile
    // boundaries so one packet never sees a continuously changing filter.
    if(this.highpassNode)this.highpassNode.frequency.setValueAtTime(state.cutoff,this.context.currentTime);
    this.onFilter(state);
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
  createAnalyser() {
    if(!this.context.createAnalyser)return null;
    const analyser=this.context.createAnalyser();analyser.fftSize=4096;
    analyser.minDecibels=-100;analyser.maxDecibels=0;analyser.smoothingTimeConstant=0.65;
    return analyser;
  }
  startSpectrum() {
    if(!this.context.createAnalyser){this.onSpectrum(null);return;}
    this.outputAnalyser=this.createAnalyser();this.outputAnalyser?.connect(this.context.destination);
    if(this.input) {
      this.inputAnalyser=this.createAnalyser();
      // Observe the microphone before half-duplex gating, without monitoring it
      // through the speakers or changing the decoder's sample stream.
      if(this.inputAnalyser)this.input.connect(this.inputAnalyser).connect(this.silent);
      if(this.highpassNode) {
        this.filteredAnalyser=this.createAnalyser();
        this.highpassNode.connect(this.filteredAnalyser).connect(this.silent);
      }
    }
    this.onSpectrum({input:this.inputAnalyser,filtered:this.filteredAnalyser,output:this.outputAnalyser,context:this.context,
      inputRate:this.capabilities().inputRate});
  }
  async startPlayback() {
    const Engine=window.AudioContext||window.webkitAudioContext;
    if(!Engine)throw new Error('此浏览器不支持音频播放。');
    this.context=new Engine();this.watchState();await this.context.resume();this.startSpectrum();
  }
  watchState(){
    const context=this.context;
    context.addEventListener?.('statechange',()=>{if(this.context===context)this.onState(context.state);});
  }
  async resume(){
    const context=this.context;
    if(!context||context.state==='closed')return false;
    if(context.state!=='running')await context.resume();
    return this.context===context&&context.state==='running';
  }
  async start(onPacket) {
    this.onPacket=onPacket;
    if(this.stream)return;
    if(!navigator.mediaDevices?.getUserMedia)throw new Error('麦克风需要 HTTPS 或本机 localhost，请使用安全地址打开页面。');
    const Engine=window.AudioContext||window.webkitAudioContext;
    if(!Engine)throw new Error('此浏览器不支持音频播放。');
    this.context=new Engine();this.watchState();
    // Called directly from the user's start/request click to unlock Safari audio.
    const resumed=this.context.resume();
    try {
      this.stream=await navigator.mediaDevices.getUserMedia(inputConstraints(this.inputDeviceId,this.captureMode));
      await resumed;
      const actualDevice=this.stream.getAudioTracks()[0]?.getSettings?.().deviceId;
      if(this.inputDeviceId&&!['default','communications'].includes(this.inputDeviceId)&&actualDevice&&actualDevice!==this.inputDeviceId)
        throw new Error('浏览器未使用所选输入设备，请检查 USB 连接或更换浏览器。');
      const ctx=this.context;
      this.input=ctx.createMediaStreamSource(this.stream);this.silent=ctx.createGain();this.silent.gain.value=0;
      this.resampler=new Resampler(ctx.sampleRate);this.resetReceivers();
      const receive=samples=>{
        if(!this.stream||(this.transmitting&&!this.fullDuplex))return;
        try {const chunk=this.resampler.push(samples);for(const receiver of this.receivers)receiver.push(chunk);}
        catch(error){this.onError(error);}
      };
      if(ctx.audioWorklet){
        const url=URL.createObjectURL(new Blob([CAPTURE_WORKLET],{type:'text/javascript'}));
        try {
          await ctx.audioWorklet.addModule(url);
          // Match the analyser's mono down-mix and the ScriptProcessor fallback.
          // Otherwise a stereo stream is plotted as L+R but decoded as L only.
          this.processor=new AudioWorkletNode(ctx,'sound-capture',{
            channelCount:1,channelCountMode:'explicit',channelInterpretation:'speakers'});
          this.processor.port.onmessage=event=>receive(event.data);
        }catch{}finally{URL.revokeObjectURL(url);}
      }
      if(!this.processor){this.processor=ctx.createScriptProcessor(2048,1,1);
        this.processor.onaudioprocess=event=>receive(event.inputBuffer.getChannelData(0));}
      let capture=this.input;
      if(this.highpass.mode!=='off') {
        this.highpassNode=ctx.createBiquadFilter();this.highpassNode.type='highpass';
        // Web Audio highpass Q is in dB: -3.01 dB gives Butterworth Q=1/sqrt(2).
        this.highpassNode.Q.value=20*Math.log10(Math.SQRT1_2);
        this.updateHighpass();this.input.connect(this.highpassNode);capture=this.highpassNode;
      }
      capture.connect(this.processor).connect(this.silent).connect(ctx.destination);
      this.startSpectrum();
      this.updateHighpass();
      this.onInput(this.inputState());
      const track=this.stream.getAudioTracks()[0];
      const current=()=>this.stream?.getAudioTracks()[0]===track;
      for(const event of ['mute','unmute'])track.addEventListener(event,()=>{if(current())this.onInput(this.inputState());});
      track.addEventListener('ended',()=>{if(current()){
        this.onInput(this.inputState());this.onError(new Error('麦克风已断开，请重新开启。'));
      }});
    } catch(error){await this.stop();throw error;}
  }
  enqueue(action,signal) {
    const epoch=this.epoch;
    const job=this.queue.catch(()=>{}).then(async()=>{
      aborted(signal);if(epoch!==this.epoch||!this.context||this.context.state==='closed')throw new Error('音频任务已停止。');
      this.transmitting=true;
      try {await action(()=>{aborted(signal);if(epoch!==this.epoch)throw new Error('音频任务已取消。');});}
      finally{this.transmitting=false;if(!this.fullDuplex)this.resetReceivers();}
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
    const source=context.createBufferSource();source.buffer=buffer;source.connect(this.outputAnalyser||context.destination);this.sources.add(source);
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
      const timing=this.fullDuplex?{lead:0.02,tail:0}:
        profile.short&&message.fast?TUNE_TIMING:{lead:0.7,tail:0.25};
      for(let i=0;i<packets.length;i++)await this.play(modulateFrame(packets[i],profile),check,i?0:timing.lead,i===packets.length-1?timing.tail:0);
    },signal);
  }
  sendControl(frame,profile,signal) {
    return this.enqueue(check=>this.fullDuplex?
      this.play(modulateFrame(controlPacket(frame),profile),check,0.02,0):
      this.play(modulateFrame(controlPacket(frame),profile),check),signal);
  }
  sendData(record,info,indexes,profile,signal,onPlayed,timing={lead:0.8,tail:0}) {
    return this.enqueue(async check=>{
      for(let i=0;i<indexes.length;i++) {
        check();const index=indexes[i],block=await readRecordBlock(record,index);check();
        await this.play(modulatePacket(block,info.id,index,info.count,profile),check,i?0:timing.lead,i===indexes.length-1?timing.tail:0);
        onPlayed();
      }
    },signal);
  }
  cancel(){this.epoch++;for(const source of this.sources){try{source.stop();}catch{}}}
  async stop(){
    this.cancel();const stream=this.stream;this.stream=null;
    this.onSpectrum(null);
    this.onInput(null);
    if(this.processor){if(this.processor.port)this.processor.port.onmessage=null;else this.processor.onaudioprocess=null;this.processor.disconnect();}
    this.input?.disconnect();this.silent?.disconnect();stream?.getTracks().forEach(track=>track.stop());
    this.highpassNode?.disconnect();this.highpassNode=null;
    this.inputAnalyser?.disconnect();this.outputAnalyser?.disconnect();this.inputAnalyser=null;this.outputAnalyser=null;
    this.filteredAnalyser?.disconnect();this.filteredAnalyser=null;
    if(this.context&&this.context.state!=='closed')await this.context.close().catch(()=>{});
    this.context=null;this.processor=null;this.input=null;this.silent=null;this.receivers=[];
    this.updateHighpass();
  }
}

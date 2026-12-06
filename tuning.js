'use strict';
// Probes are deterministic full-size packets, never file records. Both directions
// must decode their CRC and match their contents; duplicates cannot raise the score.
function createProbe(value) {
  const spec=validateSpec(value?.spec),id=value.id,count=value.count,direction=value.direction??'both';
  if(!Number.isInteger(id)||id<0||id>0xffffffff||!PROBE_COUNTS.includes(count)||!['both','upload','download'].includes(direction))throw new Error('测试包参数无效。');
  const random=sequence(id||1),record=Uint8Array.from({length:count*PAYLOAD},()=>random()&255);
  return {id,count,spec,direction,record,indexes:Array.from({length:count},(_,i)=>i),seen:new Set(),sending:false,task:null};
}
function acceptProbe(probe,packet) {
  if(!probe||packet.control||packet.message||packet.id!==probe.id||packet.count!==probe.count||
    !Number.isInteger(packet.index)||packet.index<0||packet.index>=probe.count||packet.block?.length!==PAYLOAD)return;
  if(packet.profile?.key!==profileKey(probe.spec))return;
  const offset=packet.index*PAYLOAD;
  if(packet.block.every((byte,i)=>byte===probe.record[offset+i]))probe.seen.add(packet.index);
}
function probeScore(spec,result,direction='both',fullDuplex=false) {
  const quality=(direction==='upload'?result.up:direction==='download'?result.down:Math.min(result.up,result.down))/result.count;
  // Half duplex amortizes feedback; full duplex is bounded by the slower of
  // data and per-packet ACK playback. Loss still affects candidate scoring.
  const window=16;
  const seconds=customProfile(spec).frame/RATE;
  const feedbackSeconds=2*CONTACT_SHORT.frame/RATE+1.75;
  const interval=fullDuplex?Math.max(seconds,CONTACT_SHORT.frame/RATE+0.02):seconds+feedbackSeconds/(window*PACKETS_PER_CHUNK);
  const bps=PAYLOAD*8*quality/interval;
  return {...result,spec,quality,window,bps};
}
class AutoNegotiator {
  constructor(probe,onStatus,signal,onEstimate=()=>{},fullDuplex=false) {
    Object.assign(this,{probe,onStatus,signal,onEstimate,fullDuplex});this.results=new Map();this.tested=0;
    this.remainingScreen=0;this.remainingChecks=0;this.slowdown=1;
  }
  score(spec,result,direction='both') {return probeScore(spec,result,direction,this.fullDuplex);}
  seconds(spec,count,direction='both') {return probeSeconds(spec,count,direction,true,this.fullDuplex);}
  async test(spec,count=3,direction='both') {
    aborted(this.signal);
    spec=validateSpec(spec);const key=profileKey(spec),verification=count===4||count===8;
    if(this.thorough){if(!verification)this.remainingScreen=Math.max(0,this.remainingScreen-1);else this.remainingChecks=Math.max(0,this.remainingChecks-1);}
    const prior=this.results.get(key);
    if(!verification&&prior&&(prior.direction==='both'||prior.direction===direction))return prior;
    this.tested++;
    this.onStatus((verification?'复核':'探测')+' #'+this.tested+'（'+(direction==='both'?'双向':direction==='upload'?'上传':'下载')+'）：'+spec.low+'–'+spec.high+' Hz · FFT '+spec.fft+
      ' · '+MODES[spec.mode].toUpperCase()+' · 纠错 '+FEC_LABELS[spec.fec]+' · 前缀 '+PREFIX_RATIOS[spec.cp]);
    const duration=this.seconds(spec,count,direction),started=performance.now();
    const tail=this.thorough?this.remainingScreen*this.seconds(spec,3)+this.remainingChecks*this.seconds(spec,8):!verification?this.seconds(spec,4,direction):0;
    this.onEstimate({kind:'probe',seconds:(duration+tail+closingSeconds())*this.slowdown,
      note:this.thorough?'按剩余候选估算，随筛选结果更新':'以当前候选通过为前提，失败后重新估算'});
    const result=await this.probe(spec,count,direction);
    this.slowdown=Math.max(1,Math.min(3,(performance.now()-started)/1000/duration));
    if(result.count!==count||![result.up,result.down].every(x=>Number.isInteger(x)&&x>=0&&x<=count))throw new Error('双向测试结果无效。');
    const scored=this.score(spec,{...result,direction});
    if(!verification)this.results.set(key,scored);
    return scored;
  }
  ranked(direction) {
    return [...this.results.values()].filter(r=>r.direction==='both'||r.direction===direction)
      .map(r=>this.score(r.spec,r,direction)).filter(r=>r.quality>=2/3).sort((a,b)=>b.bps-a.bps);
  }
  result(selected,maxFrequency) {
    const pack=(best,direction)=>({options:{spec:best.spec,...(this.fullDuplex?{duplex:'full'}:{window:best.window}),adaptive:true},
      received:direction==='upload'?best.up:best.down,count:best.count,estimatedKbps:best.bps/1000});
    const upload=pack(selected.upload,'upload'),download=pack(selected.download,'download');
    return {upload,download,tested:this.tested,maxFrequency};
  }
  async run(maxFrequency,thorough=false) {
    this.thorough=thorough;
    return thorough?this.runDetailed(maxFrequency):this.runQuick(maxFrequency);
  }
  async runQuick(maxFrequency) {
    // Nine representative profiles span fast wideband QAM through robust BPSK.
    // Their reliability is only approximately ordered, so binary search has an
    // exhaustive fallback if it finds no verified profile for a direction.
    const choices=[
      {low:2000,high:maxFrequency,fft:512,cp:5,mode:8,fec:3},
      {low:2000,high:maxFrequency,fft:512,cp:4,mode:7,fec:3},
      {low:2000,high:maxFrequency,fft:512,cp:0,mode:6,fec:3},
      {low:2000,high:Math.min(16000,maxFrequency),fft:1024,cp:1,mode:5,fec:1},
      {low:2000,high:Math.min(16000,maxFrequency),fft:1024,cp:2,mode:4,fec:0},
      {low:2000,high:10000,fft:1024,cp:3,mode:2,fec:0},
      {low:2000,high:8000,fft:2048,cp:3,mode:0,fec:0},
      {low:2000,high:4000,fft:2048,cp:3,mode:0,fec:0},
      {low:500,high:2500,fft:2048,cp:3,mode:0,fec:0}
    ];
    choices.sort((a,b)=>this.score(b,{up:2,down:2,count:2}).bps-this.score(a,{up:2,down:2,count:2}).bps);
    const screenCount=1,verifyCount=4;
    const selected={},directions=['upload','download'],trials=new Map();
    const measure=async(index,count,pending)=>{
      aborted(this.signal);
      const key=index+':'+count,cached=trials.get(key)||{};
      const missing=pending.filter(direction=>cached[direction]===undefined);
      if(missing.length) {
        const result=await this.test(choices[index],count,missing.length===2?'both':missing[0]);
        for(const direction of missing)cached[direction]=result[direction==='upload'?'up':'down'];
        trials.set(key,cached);
      }
      return cached;
    };
    const select=(index,direction,received)=>{
      selected[direction]=this.score(choices[index],{up:direction==='upload'?received:0,
        down:direction==='download'?received:0,count:verifyCount},direction);
    };
    // Preserve the one-trial path on clean links. Confirmed directions stop
    // sending probes while the other direction searches its own interval.
    const first=await measure(0,verifyCount,directions);
    for(const direction of directions)if(first[direction]>=verifyCount)select(0,direction,first[direction]);
    const states=directions.map(direction=>({direction,low:1,high:choices.length-1,best:null}));
    while(true) {
      aborted(this.signal);
      const plans=states.flatMap(state=>{
        if(selected[state.direction])return [];
        const screening=state.low<=state.high,index=screening?Math.floor((state.low+state.high)/2):state.best;
        return index===null?[]:[{state,index,count:screening?screenCount:verifyCount}];
      });
      if(!plans.length)break;
      // Batch matching midpoints; asymmetric links otherwise advance separately.
      const next=plans[0],batch=plans.filter(plan=>plan.index===next.index&&plan.count===next.count);
      const measured=await measure(next.index,next.count,batch.map(({state})=>state.direction));
      for(const {state,index,count} of batch) {
        const received=measured[state.direction];
        if(count===screenCount) {
          if(received===screenCount){state.best=index;state.high=index-1;}else state.low=index+1;
        } else if(received>=verifyCount)select(index,state.direction,received);
        else {
          // A short screening pass is never enough to apply settings. If its
          // longer trial fails, search below it and reuse earlier screenings.
          state.low=index+1;state.high=choices.length-1;state.best=null;
        }
      }
    }
    // Frequency notches and random losses can break monotonicity. Before
    // declaring failure, examine skipped profiles, reusing each direction's
    // screening and verification separately (never replay a completed trial).
    for(let index=1;index<choices.length;index++) {
      const pending=directions.filter(direction=>!selected[direction]&&trials.get(index+':'+verifyCount)?.[direction]===undefined);
      if(!pending.length)continue;
      const preliminary=await measure(index,screenCount,pending);
      const ready=pending.filter(direction=>preliminary[direction]===screenCount);
      if(!ready.length)continue;
      const verified=await measure(index,verifyCount,ready);
      for(const direction of ready)if(verified[direction]>=verifyCount)select(index,direction,verified[direction]);
    }
    if(selected.upload&&selected.download)return this.result(selected,maxFrequency);
    if(directions.some(direction=>!selected[direction]&&
      !choices.some((_,index)=>trials.get(index+':'+screenCount)?.[direction]===screenCount)))
      throw new Error('没有频段通过双向测试，请调整设备距离或音量，或尝试细致协商。');
    throw new Error('快速协商未通过双向复核，已保留原参数；可调整设备位置或尝试细致协商。');
  }
  async runDetailed(maxFrequency) {
    const base={fft:2048,cp:3,mode:0,fec:0};
    const finalistLimit=QAM_LEVELS.size;
    const bands=[[500,3000],[2000,4000],[2000,8000],[2000,10000],[4000,12000],[8000,16000],[12000,20000],[16000,22000]];
    const refinements=2*(MODE_IDS.length+FFT_SIZES.length+PREFIX_RATIOS.length+4);
    // Later candidates depend on measured bands; budget their remaining count
    // using the current frame duration, then revise at each search phase.
    this.remainingScreen=bands.filter(([low,top])=>Math.min(top,maxFrequency)-low>=1000).length+8+refinements;
    this.remainingChecks=2*(finalistLimit+1);
    const usable=[];
    for(const [low,top] of bands) {
      const high=Math.min(top,maxFrequency);if(high-low<1000)continue;
      const result=await this.test({...base,low,high});if(Math.max(result.up,result.down)>=2)usable.push([low,high]);
    }
    if(!usable.length)throw new Error('没有频段通过双向测试，请调整设备距离或音量后重试。');
    // Try the union of overlapping usable bands as well, since a wider band can
    // carry more symbols but may fail in a spectral notch between the endpoints.
    usable.sort((a,b)=>a[0]-b[0]);const merged=[];
    for(const band of usable) {
      const prior=merged.at(-1);
      if(prior&&band[0]<=prior[1])prior[1]=Math.max(prior[1],band[1]);else merged.push([...band]);
    }
    this.remainingScreen=merged.length+refinements;
    for(const [low,high] of merged)await this.test({...base,low,high});
    // Refine two promising frequency bands, holding the remaining dimensions
    // fixed at each step. This is a bounded search, not a claim of global optimality.
    const seeds={upload:this.ranked('upload')[0],download:this.ranked('download')[0]};
    if(!seeds.upload||!seeds.download)throw new Error('没有频段通过双向测试，请调整设备距离或音量后重试。');
    for(const direction of ['upload','download']) {
      const seed=seeds[direction];
      let best=seed;
      for(const [field,values] of [['mode',MODE_IDS],['fft',FFT_SIZES],['cp',PREFIX_RATIOS.map((_,i)=>i)],['fec',[0,1,2,3]]]) {
        const origin=best.spec;
        for(const value of values) {
          const spec={...origin,[field]:value};
          try{customProfile(spec);}catch{continue;}
          const result=this.score(spec,await this.test(spec),direction);
          if(result.quality>=2/3&&result.bps>best.bps)best=result;
        }
      }
    }
    this.remainingScreen=0;
    const selected={},verification=new Map();
    // Keep modulation diversity: variants of a high-order mode must not crowd
    // out lower orders when longer trials expose a marginal channel.
    for(const direction of ['upload','download']) {
      const verified=[],modes=new Set(),finalists=this.ranked(direction).filter(candidate=>{
        if(modes.has(candidate.spec.mode))return false;modes.add(candidate.spec.mode);return true;
      }).slice(0,finalistLimit);
      this.remainingChecks=finalists.filter(candidate=>!verification.has(profileKey(candidate.spec))).length+1+(direction==='upload'?finalistLimit+1:0);
      for(const candidate of finalists) {
        const key=profileKey(candidate.spec);
        if(!verification.has(key))verification.set(key,await this.test(candidate.spec,8));
        const check=this.score(candidate.spec,verification.get(key),direction);
        if(check.quality>=7/8)verified.push(check);
      }
      // Always include a robust reference if fast candidates fail their longer trial.
      if(!verified.length) {
        const spec=seeds[direction].spec,key=profileKey(spec);
        if(!verification.has(key))verification.set(key,await this.test(spec,8));
        const check=this.score(spec,verification.get(key),direction);
        if(check.quality>=7/8)verified.push(check);
      }
      if(!verified.length)throw new Error('候选参数未通过最终双向复核，已保留原参数。请调整设备位置后重试。');
      selected[direction]=verified.sort((a,b)=>b.bps-a.bps)[0];
    }
    return this.result(selected,maxFrequency);
  }
}

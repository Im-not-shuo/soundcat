'use strict';
// Probes are deterministic full-size packets, never file records. Both directions
// must decode their CRC and match their contents; duplicates cannot raise the score.
function createProbe(value) {
  const spec=validateSpec(value?.spec),id=value.id,count=value.count;
  if(!Number.isInteger(id)||id<0||id>0xffffffff||![3,8].includes(count))throw new Error('测试包参数无效。');
  const random=sequence(id||1),record=Uint8Array.from({length:count*PAYLOAD},()=>random()&255);
  return {id,count,spec,record,indexes:Array.from({length:count},(_,i)=>i),seen:new Set(),sending:false,task:null};
}
function acceptProbe(probe,packet) {
  if(!probe||packet.control||packet.message||packet.id!==probe.id||packet.count!==probe.count||
    !Number.isInteger(packet.index)||packet.index<0||packet.index>=probe.count||packet.block?.length!==PAYLOAD)return;
  if(packet.profile?.key!==profileKey(probe.spec))return;
  const offset=packet.index*PAYLOAD;
  if(packet.block.every((byte,i)=>byte===probe.record[offset+i]))probe.seen.add(packet.index);
}
function probeScore(spec,result) {
  const quality=Math.min(result.up,result.down)/result.count;
  // A short clean trial allows a large starting window; observed loss uses a
  // smaller one. Normal transfers keep adapting it with actual acknowledgements.
  const window=quality===1?16:quality>=0.875?4:1;
  const seconds=customProfile(spec).frame/RATE;
  const feedbackSeconds=2*CONTACT_SHORT.frame/RATE+1.75;
  const bps=PAYLOAD*8*quality/(seconds+feedbackSeconds/(window*PACKETS_PER_CHUNK));
  return {...result,spec,quality,window,bps};
}
class AutoNegotiator {
  constructor(probe,onStatus,signal) {Object.assign(this,{probe,onStatus,signal});this.results=new Map();this.tested=0;}
  async test(spec,count=3) {
    aborted(this.signal);
    spec=validateSpec(spec);const key=profileKey(spec);
    if(count===3&&this.results.has(key))return this.results.get(key);
    this.tested++;
    this.onStatus((count===8?'复核':'探测')+' #'+this.tested+'：'+spec.low+'–'+spec.high+' Hz · FFT '+spec.fft+
      ' · '+MODES[spec.mode].toUpperCase()+' · 纠错 '+FEC_LABELS[spec.fec]+' · 前缀 '+PREFIX_RATIOS[spec.cp]);
    const result=await this.probe(spec,count);
    if(result.count!==count||![result.up,result.down].every(x=>Number.isInteger(x)&&x>=0&&x<=count))throw new Error('双向测试结果无效。');
    const scored=probeScore(spec,result);
    if(count===3)this.results.set(key,scored);
    return scored;
  }
  ranked() {return [...this.results.values()].filter(r=>r.quality>=2/3).sort((a,b)=>b.bps-a.bps);}
  async run(maxFrequency) {
    const base={fft:2048,cp:3,mode:0,fec:0};
    const bands=[[500,3000],[2000,4000],[2000,8000],[2000,10000],[4000,12000],[8000,16000],[12000,20000],[16000,22000]];
    const usable=[];
    for(const [low,top] of bands) {
      const high=Math.min(top,maxFrequency);if(high-low<1000)continue;
      const result=await this.test({...base,low,high});if(result.quality>=2/3)usable.push([low,high]);
    }
    if(!usable.length)throw new Error('没有频段通过双向测试，请调整设备距离或音量后重试。');
    // Try the union of overlapping usable bands as well, since a wider band can
    // carry more symbols but may fail in a spectral notch between the endpoints.
    usable.sort((a,b)=>a[0]-b[0]);const merged=[];
    for(const band of usable) {
      const prior=merged.at(-1);
      if(prior&&band[0]<=prior[1])prior[1]=Math.max(prior[1],band[1]);else merged.push([...band]);
    }
    for(const [low,high] of merged)await this.test({...base,low,high});
    // Refine two promising frequency bands, holding the remaining dimensions
    // fixed at each step. This is a bounded search, not a claim of global optimality.
    const seeds=this.ranked().slice(0,2);
    for(const seed of seeds) {
      let best=seed;
      for(const [field,values] of [['mode',MODES.map((_,i)=>i)],['fft',FFT_SIZES],['cp',[0,1,2,3]],['fec',[0,1,2,3]]]) {
        const origin=best.spec;
        for(const value of values) {
          const spec={...origin,[field]:value};
          try{customProfile(spec);}catch{continue;}
          const result=await this.test(spec);
          if(result.quality>=2/3&&result.bps>best.bps)best=result;
        }
      }
    }
    const verified=[];
    // Keep modulation diversity: three fast 64-QAM variants must not crowd out
    // 16-QAM/QPSK when longer trials expose a marginal high-order channel.
    const modes=new Set(),finalists=this.ranked().filter(candidate=>{
      if(modes.has(candidate.spec.mode))return false;modes.add(candidate.spec.mode);return true;
    }).slice(0,3);
    for(const candidate of finalists) {
      const check=await this.test(candidate.spec,8);
      if(check.up>=7&&check.down>=7)verified.push(check);
    }
    // Always include a robust reference if fast candidates fail their longer trial.
    if(!verified.length) {
      const check=await this.test(seeds[0].spec,8);
      if(check.up>=7&&check.down>=7)verified.push(check);
    }
    if(!verified.length)throw new Error('候选参数未通过最终双向复核，已保留原参数。请调整设备位置后重试。');
    const best=verified.sort((a,b)=>b.bps-a.bps)[0];
    return {options:{spec:best.spec,window:best.window,adaptive:true},up:best.up,down:best.down,count:best.count,
      estimatedKbps:best.bps/1000,tested:this.tested,maxFrequency};
  }
}

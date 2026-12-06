'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
function app(){
 const context=vm.createContext({TextEncoder,TextDecoder,console});
 vm.runInContext(fs.readFileSync(path.join(__dirname,'..','modem.js'),'utf8'),context);
 return {context,run:code=>vm.runInContext(code,context)};
}

test('full and short controls round-trip through waveform, config, FEC and CRC', () => {
  const a = app();
  for (const short of [false, true]) for (const kind of ['poll', 'report', 'complete']) {
    const result = a.run(`(() => {
      const bitmap = new Uint8Array(8);
      if ('${kind}' !== 'complete') { setBit(bitmap, 2); setBit(bitmap, 63); }
      const frame = {kind: '${kind}', short: ${short}, id: 99, seq: 65535, start: 32, size: 64, count: 128, bitmap};
      const samples = modulateControl(frame);
      const decoded = demodulatePacket(samples, 0);
      return {kind: decoded?.kind, short: decoded?.short, seq: decoded?.seq, id: decoded?.id,
        indexes: decoded && bitmapItems(decoded.bitmap), samples: samples.length};
    })()`);
    assert.equal(result.kind, kind);
    assert.equal(result.short, short);
    assert.equal(result.seq, 65535);
    assert.equal(result.id, 99);
    assert.deepEqual(Array.from(result.indexes), kind === 'complete' ? [] : [2, 63]);
  }
  assert.ok(a.run('SHORT_CONTROL_PROFILE.frame < CONTROL_PROFILE.frame / 2'));
});

test('short bitmap supports 256 packets, full format retains 4000-packet compatibility', () => {
  const a = app();
  for (const [short, size] of [[true, 256], [false, 4000]]) {
    const result = a.run(`(() => {
      const bitmap = new Uint8Array(${size} / 8); setBit(bitmap, ${size - 1});
      return demodulatePacket(modulateControl({kind: 'report', short: ${short}, id: 7, seq: 8,
        start: 0, size: ${size}, count: ${size}, bitmap}), 0);
    })()`);
    assert.equal(result.size, size);
    assert.equal(a.run(`getBit(Uint8Array.from(${JSON.stringify(Array.from(result.bitmap))}), ${size - 1})`), 1);
  }
  assert.throws(() => a.run("controlPacket({kind:'poll', short:true, size:257, bitmap:new Uint8Array(33)})"));
});

test('supported legacy modulation modes and FEC rates still decode data', () => {
  const a = app();
  for (const mode of [0,2]) for (let fec = 0; fec < 4; fec++) {
    assert.equal(a.run(`(() => {
      const bytes = Uint8Array.from({length: LEGACY_PAYLOAD}, (_, i) => (i * 17) & 255);
      const profile = getProfile(1, 1, 3, ${mode}, ${fec});
      const packet = demodulatePacket(modulatePacket(bytes, 123, 0, 1, profile), 0);
      return packet?.block.every((b, i) => b === bytes[i]);
    })()`), true, `mode=${mode}, fec=${fec}`);
  }
});

test('legacy 512-byte frames and new 1024-byte frames reassemble files independently',()=>{
 const a=app();
 assert.equal(a.run(`(()=>{
  const bytes=Uint8Array.from({length:1600},(_,i)=>i%251),name='x'.repeat(512),record=makeFileRecord(name,bytes);
  const custom=customProfile({low:2000,high:10000,fft:1024,cp:3,mode:5,fec:3});
  for(const profile of [BASE_PROFILE,custom]) {
   const payload=profile.packetBytes-HEADER-4,count=Math.ceil(record.length/payload),assembler=new FileAssembler();let result;
   for(let index=count-1;index>=0;index--) {
    const block=record.subarray(index*payload,(index+1)*payload);
    const packet=demodulatePacket(modulatePacket(block,17,index,count,profile),0,profile);
    if(!packet)return false;
    result=assembler.accept(packet);
   }
   if(result.name!==name||result.content.length!==bytes.length||!result.content.every((x,i)=>x===bytes[i]))return false;
  }
  return BASE_PROFILE.packetBytes===532&&custom.packetBytes===1044;
 })()`),true);
});

test('new data framing rejects oversized payloads and the old custom magic',()=>{
 const a=app();
 assert.throws(()=>a.run('buildPacket(CUSTOM_MAGIC,1,0,1,new Uint8Array(1025))'),/容量/);
 assert.equal(a.run(`(()=>{
  const p=customProfile({low:2000,high:10000,fft:1024,cp:3,mode:5,fec:3});
  const packet=buildPacket(CUSTOM_MAGIC,1,0,1,new Uint8Array(PAYLOAD));
  view(packet).setUint32(0,0x34544353,true);
  view(packet).setUint32(packet.length-4,crc32(packet.subarray(0,packet.length-4)),true);
  return demodulatePacket(modulateFrame(packet,p),0,p);
 })()`),null);
});

test('removed mode IDs are rejected by profiles and negotiation frames', () => {
  const a=app();
  assert.deepEqual(Array.from(a.run('MODE_IDS')),[0,2,4,5,6,7,8]);
  for(const mode of [1,3]) {
    assert.throws(()=>a.run(`getProfile(1,1,3,${mode},0)`));
    assert.throws(()=>a.run(`customProfile({low:2000,high:10000,fft:1024,cp:3,mode:${mode},fec:0})`));
    assert.equal(a.run(`(()=>{
      const packet=tunePacket({compact:true,v:12,type:'request',sid:'0123456789abcdef',rid:1,
        method:'TUNE_PREPARE',params:{spec:{low:2000,high:10000,fft:1024,cp:3,mode:2,fec:0},count:3,id:1}});
      packet[HEADER+18]=${mode};
      view(packet).setUint32(packet.length-4,crc32(packet.subarray(0,packet.length-4)),true);
      return parseTunePacket(packet);
    })()`),null);
  }
});

test('streaming decoder skips reserved legacy mode IDs and receives the next valid packet', () => {
  const a=app();
  const result=a.run(`(()=>{
    const base=getProfile(1,1,3,0,0);
    const waves=[1,3].map(mode=>modulatePacket(Uint8Array.of(9),99,0,1,{...base,id:base.id|(mode<<2)}));
    const rejected=waves.every(w=>readConfig(w,0)===null&&demodulatePacket(w,0)===null);
    waves.push(modulatePacket(Uint8Array.of(42),123,0,1));
    const samples=new Float32Array(waves.reduce((sum,w)=>sum+w.length,0)+4096);
    let offset=2048;
    for(const wave of waves){samples.set(wave,offset);offset+=wave.length;}
    const packets=[],receiver=new Receiver(p=>{packets.push(p);return false;});
    for(let i=0;i<samples.length;i+=2048)receiver.push(samples.subarray(i,i+2048));
    return {rejected,ids:packets.map(p=>p.id),bytes:packets.map(p=>p.block[0])};
  })()`);
  assert.equal(result.rejected,true);
  assert.deepEqual(Array.from(result.ids),[123]);
  assert.deepEqual(Array.from(result.bytes),[42]);
});

test('streaming decoder switches between short controls and legacy data', () => {
  const a = app();
  const kinds = a.run(`(() => {
    const waves = [modulateControl({kind:'poll', short:true, id:1, seq:1, start:0, size:1, count:1, bitmap:Uint8Array.of(128)}),
      modulatePacket(Uint8Array.of(42), 1, 0, 1),
      modulateControl({kind:'complete', short:true, id:1, seq:2, start:0, size:1, count:1, bitmap:Uint8Array.of(0)})];
    const samples = new Float32Array(waves.reduce((sum,w) => sum + w.length, 0) + 4096);
    let offset = 2048;
    for (const wave of waves) { samples.set(wave, offset); offset += wave.length; }
    const kinds = [];
    const receiver = new Receiver(p => { kinds.push(p.kind || 'data'); return false; });
    for (let i = 0; i < samples.length; i += 2048) receiver.push(samples.subarray(i, i+2048));
    return kinds;
  })()`);
  assert.deepEqual(Array.from(kinds), ['poll', 'data', 'complete']);
});

test('completed transfer retains zero-missing evidence and rejects duplicate data', () => {
  const a = app();
  const result = a.run(`(() => {
    const asm = new FileAssembler();
    const record = makeFileRecord('a.txt', Uint8Array.of(1, 2, 3));
    const packet = {id: 9, count: 1, index: 0, block: record};
    const result = asm.accept(packet);
    return [result.content.length, asm.isComplete(9,1), asm.accept(packet),
      asm.windowStatus(9,0,1,Uint8Array.of(128)).bitmap[0]];
  })()`);
  assert.deepEqual(Array.from(result), [3, true, null, 0]);
});

test('corrupt file never gains completion status', () => {
  const a = app();
  assert.equal(a.run(`(() => {
    const asm = new FileAssembler();
    const record = makeFileRecord('x', Uint8Array.of(1)); record[record.length-1] ^= 1;
    try { asm.accept({id:1, count:1, index:0, block:record}); } catch {}
    return asm.isComplete(1,1);
  })()`), false);
});

test('old v1 controls without capability flags still decode', () => {
  const a = app();
  assert.deepEqual(Array.from(a.run(`(() => {
    const packet = controlPacket({kind:'report',id:9,seq:3,start:0,size:64,count:64,bitmap:new Uint8Array(8)});
    packet[14]=0; view(packet).setUint32(packet.length-4,crc32(packet.subarray(0,packet.length-4)),true);
    const result = demodulatePacket(modulateFrame(packet,CONTROL_PROFILE),0);
    return [result.kind, result.supportsShort, result.short];
  })()`)), ['report',false,false]);
});

test('CRC detects damaged control contents and invalid short versions are rejected', () => {
  const a = app();
  assert.equal(a.run(`(() => {
    const packet=controlPacket({kind:'report',short:true,id:1,seq:1,start:0,size:64,count:64,bitmap:new Uint8Array(8)});
    packet[HEADER+CONTROL_HEAD] ^= 128;
    return demodulatePacket(modulateFrame(packet,SHORT_CONTROL_PROFILE),0);
  })()`), null);
  assert.equal(a.run(`(() => {
    const packet=controlPacket({kind:'report',short:true,id:1,seq:1,start:0,size:64,count:64,bitmap:new Uint8Array(8)});
    packet[HEADER+1]=1;
    return parseControl(packet);
  })()`), null);
});

test('custom frequency bands and every modulation/FEC combination decode',()=>{
 const a=app();
 for(const [low,high] of [[1800,3600],[3125,9375],[16000,22000]])for(const mode of [0,2,4,5,6,7,8])for(let fec=0;fec<4;fec++){
  assert.equal(a.run(`(()=>{const p=customProfile({low:${low},high:${high},fft:2048,cp:3,mode:${mode},fec:${fec}});
   const block=Uint8Array.from({length:PAYLOAD},(_,i)=>(i*19)&255);
   const packet=demodulatePacket(modulatePacket(block,22,0,1,p),0,p);
   return packet?.block.every((b,i)=>b===block[i]);})()`),true,`${low}-${high} mode${mode} fec${fec}`);
 }
});
test('custom full and short frames stream through their explicit receivers',()=>{
 const a=app();
 for(const short of [false,true])assert.equal(a.run(`(()=>{
  const p=customProfile({low:2000,high:10000,fft:2048,cp:3,mode:0,fec:0},${short});
  const frame=${short}?controlPacket({kind:'poll',short:true,id:1,seq:1,start:0,size:64,count:64,bitmap:new Uint8Array(8)}):buildPacket(CUSTOM_MAGIC,1,0,1,Uint8Array.of(42));
  const wave=modulateFrame(frame,p),all=new Float32Array(wave.length+4096);all.set(wave,2048);
  let received=0;const r=new Receiver(()=>{received++;return false;},p);
  for(let i=0;i<all.length;i+=2048)r.push(all.subarray(i,i+2048));
  return received;})()`),1);
});
test('frequency validation rejects invalid, too-narrow and nonfinite bands',()=>{
 const a=app();
 for(const spec of [
  {low:4000,high:2000,fft:2048,cp:3,mode:0,fec:0},
  {low:2000,high:2100,fft:512,cp:3,mode:0,fec:0},
  {low:2000,high:24000,fft:2048,cp:3,mode:0,fec:0},
  {low:2000,high:4000,fft:1000,cp:3,mode:0,fec:0}
 ])assert.throws(()=>a.run(`customProfile(${JSON.stringify(spec)})`));
});
test('fragmented requests reassemble out of order and reject duplicate delivery',()=>{
 const a=app();assert.equal(a.run(`(()=>{
  const body={sid:'abcdef',data:'中文'.repeat(500)},packets=rpcPackets(body),assembler=new MessageAssembler();
  let result;
  for(const bytes of packets.reverse()){
   const f=view(bytes),packet={id:f.getUint32(4,true),index:f.getUint16(8,true),count:f.getUint16(10,true),block:bytes.slice(HEADER,HEADER+f.getUint16(12,true))};
   result=assembler.accept(packet)||result;
   if(assembler.accept(packet)!==null)throw new Error('duplicate');
  }
  return JSON.stringify(result)===JSON.stringify(body);})()`),true);
});
test('parallel bootstrap and negotiated decoders handle alternating full, short and fallback frames',()=>{
 const a=app();const result=a.run(`(()=>{
  const contact=customProfile({low:2000,high:10000,fft:2048,cp:3,mode:0,fec:0});
  const short=customProfile(contact.spec,true),data=customProfile({low:2500,high:6500,fft:1024,cp:3,mode:2,fec:0});
  const fallback=customProfile({...data.spec,mode:0});
  const waves=[modulateFrame(rpcPackets({v:6,type:'request'})[0],contact),
    modulatePacket(new Uint8Array(PAYLOAD),55,0,3,data),modulatePacket(new Uint8Array(PAYLOAD),55,1,3,data),
    modulatePacket(Uint8Array.of(42),55,2,3,fallback),
    modulateFrame(controlPacket({kind:'poll',short:true,id:55,seq:7,start:0,size:3,count:3,bitmap:Uint8Array.of(224)}),short)];
  const all=new Float32Array(waves.reduce((sum,w)=>sum+w.length+24000,0));let at=0;
  for(const wave of waves){all.set(wave,at);at+=wave.length+24000;}
  const found=[];const receivers=[contact,short,data,fallback].map(p=>new Receiver(packet=>{
    found.push(packet.message?'message':packet.control?'poll':packet.index);return false;},p));
  for(let i=0;i<all.length;i+=2048)for(const r of receivers)r.push(all.subarray(i,i+2048));
  return found;})()`);
 assert.deepEqual(Array.from(result),['message',0,1,2,'poll']);
});
test('QAM equalization tolerates frequency-selective echoes, attenuation, gain drift and noise',()=>{
 const a=app();
 for(const mode of [4,5,6,7,8])for(const size of [512,1024,2048,4096])assert.equal(a.run(`(()=>{
  const p=customProfile({low:2000,high:10000,fft:${size},cp:1,mode:${mode},fec:0});
  const random=sequence(199),bytes=Uint8Array.from({length:PAYLOAD},()=>random()&255),wave=modulatePacket(bytes,8,0,1,p),g=p.geometry;
  // Change gain after training, independently for each payload OFDM symbol.
  for(let i=0;i<p.dataSymbols;i++){
   const gain=.6+.25*Math.sin(i),from=p.trainingStart+(i+2)*g.symbol;
   for(let j=from;j<from+g.symbol;j++)wave[j]*=gain;
  }
  const received=Float32Array.from(wave,(x,i)=>.25*(x+.2*(wave[i-17]||0)-.1*(wave[i-43]||0)));
  const rms=Math.sqrt(received.reduce((sum,x)=>sum+x*x,0)/received.length),noise=rms/Math.pow(10,${mode===8?48:mode===7?40:32}/20);
  for(let i=0;i<received.length;i++){
   const u=(random()+1)/4294967297,v=(random()+1)/4294967297;
   received[i]+=noise*Math.sqrt(-2*Math.log(u))*Math.cos(2*Math.PI*v);
  }
  const packet=demodulatePacket(received,0,p);return packet?.block.every((x,i)=>x===bytes[i]);
 })()`),true,'mode '+mode+' FFT '+size);
});
test('QAM increases payload capacity while preserving the legacy configuration format',()=>{
 const a=app();const result=a.run(`(()=>{
  const spec={low:2000,high:10000,fft:1024,cp:3,mode:2,fec:0};
  return [2,4,5,6,7,8].map(mode=>{const p=customProfile({...spec,mode});return {bits:p.bitsPerCarrier,slots:p.slots,frame:p.frame};});
 })()`);
 assert.deepEqual(Array.from(result,p=>p.bits),[2,4,6,8,10,12]);
 assert.equal(result[1].slots,2*result[0].slots);assert.equal(result[2].slots,3*result[0].slots);
 assert.equal(result[3].slots,4*result[0].slots);assert.equal(result[4].slots,5*result[0].slots);
 assert.equal(result[5].slots,6*result[0].slots);assert.ok(result[5].frame<result[4].frame);
 assert.ok(result[4].frame<result[3].frame);
 assert.ok(result[3].frame<result[2].frame&&result[2].frame<result[1].frame&&result[1].frame<result[0].frame);
 for(const mode of [4,5,6,7,8])assert.throws(()=>a.run(`getProfile(1,1,3,${mode},0)`));
 assert.throws(()=>a.run('customProfile({low:2000,high:10000,fft:1024,cp:3,mode:9,fec:0})'));
});
test('QAM short and full frames retain CRC rejection of corrupt contents',()=>{
 const a=app();for(const mode of [4,5,6,7,8])for(const short of [false,true])assert.equal(a.run(`(()=>{
  const p=customProfile({low:2000,high:10000,fft:1024,cp:3,mode:${mode},fec:0},${short});
  const bytes=${short}?controlPacket({kind:'report',short:true,id:1,seq:1,start:0,size:1,count:1,bitmap:Uint8Array.of(0)}):buildPacket(CUSTOM_MAGIC,1,0,1,Uint8Array.of(42));
  bytes[HEADER]^=1;return demodulatePacket(modulateFrame(bytes,p),0,p);
 })()`),null);
});
test('streaming receivers decode all QAM fallback stages alongside the fixed contact channel',()=>{
 const a=app();const result=a.run(`(()=>{
  const contact=customProfile({low:2000,high:10000,fft:2048,cp:3,mode:0,fec:0}),short=customProfile(contact.spec,true);
  const data=transferProfiles({low:3000,high:14000,fft:1024,cp:0,mode:8,fec:3},true);
  const waves=[modulateFrame(rpcPackets({v:6,type:'request'})[0],contact),
   ...data.map((p,i)=>modulatePacket(new Uint8Array(PAYLOAD).fill(42),99,i,data.length,p)),
   modulateFrame(controlPacket({kind:'poll',short:true,id:99,seq:1,start:0,size:data.length,count:data.length,bitmap:new Uint8Array(1)}),short)];
  const all=new Float32Array(waves.reduce((sum,w)=>sum+w.length+24000,0));let at=0;
  for(const wave of waves){all.set(wave,at);at+=wave.length+24000;}
  const found=[],receivers=[contact,short,...data].map(p=>new Receiver(packet=>{
   found.push(packet.message?'message':packet.control?'poll':packet.profile.mode);return false;
  },p));
  for(let i=0;i<all.length;i+=2048)for(const r of receivers)r.push(all.subarray(i,i+2048));
  return found;
 })()`);
 assert.deepEqual(Array.from(result),['message',8,7,6,5,4,2,0,'poll']);
});

test('compact fragmented RPC decodes from streaming audio with Unicode and duplicate fragments',()=>{
 const a=app();assert.equal(a.run(`(()=>{
  const p=customProfile({low:2000,high:10000,fft:2048,cp:3,mode:0,fec:0},false,RPC_PACKET);
  const message={name:'声波'.repeat(90),v:8},packets=rpcPackets(message,RPC_PACKET),assembler=new MessageAssembler();
  let result=null,received=0;const r=new Receiver(packet=>{received++;result=assembler.accept(packet)||result;return false;},p);
  for(const packet of [packets[1],...packets]){
   const wave=modulateFrame(packet,p),all=new Float32Array(wave.length+4096);all.set(wave,2048);
   for(let i=0;i<all.length;i+=2048)r.push(all.subarray(i,i+2048));
  }
  return received===packets.length+1&&JSON.stringify(result)===JSON.stringify(message);
 })()`),true);
});
test('compact RPC accepts the maximum fragmented request and rejects oversize JSON',()=>{
 const a=app();assert.equal(a.run(`(()=>{
  const message={text:'a'.repeat(16373)},packets=rpcPackets(message,RPC_PACKET),assembler=new MessageAssembler();let result;
  for(const bytes of packets){const f=view(bytes);result=assembler.accept({id:f.getUint32(4,true),index:f.getUint16(8,true),count:f.getUint16(10,true),block:bytes.slice(HEADER,HEADER+f.getUint16(12,true))});}
  return packets.length===96&&result.text===message.text;
 })()`),true);assert.throws(()=>a.run(`rpcPackets({text:'a'.repeat(16374)},RPC_PACKET)`),/过长/);
});

test('binary tuning messages preserve all fields through 64-byte waveform frames',()=>{
 const a=app();const result=a.run(`(()=>{
  const p=customProfile({low:2000,high:10000,fft:2048,cp:3,mode:0,fec:0},true),sid='00000000ffffffff';let checked=0;
  for(const fast of [false,true])for(const method of TUNE_METHODS)for(const type of ['request','response']){
   const spec={low:100,high:22000,fft:4096,cp:3,mode:8,fec:3};
   const params=method==='TUNE_PREPARE'?{spec,count:8,direction:'download',id:0xffffffff}:['TUNE_DOWN','TUNE_RESULT'].includes(method)?{id:0}:{};
   const data=method==='TUNE_BEGIN'?{maxFrequency:22000}:method==='TUNE_PREPARE'?{ready:true}:['TUNE_DOWN','TUNE_RESULT'].includes(method)?{sent:true,received:7}:method==='CLOSE'?{closing:true}:{closed:true};
   const m={v:9,sid,rid:0xffffffff,method,type,compact:true,fast,...(type==='request'?{params}:{ok:true,data})};
   const bytes=tunePacket(m),decoded=demodulatePacket(modulateFrame(bytes,p),0,p)?.rpc;
   if(bytes.length!==64||!decoded||decoded.sid!==sid||decoded.rid!==m.rid||decoded.v!==9||decoded.fast!==fast||decoded.method!==method||decoded.type!==type)return false;
   if(JSON.stringify(type==='request'?decoded.params:decoded.data)!==JSON.stringify(type==='request'?params:data))return false;
   checked++;
  }
  return checked===TUNE_METHODS.length*4;
 })()`);assert.equal(result,true);
});
test('binary tuning accepts short and legacy probe counts and rejects unsupported counts',()=>{
 const a=app();assert.equal(a.run(`(()=>{
  const message={v:14,sid:'0123456789abcdef',rid:1,method:'TUNE_PREPARE',type:'request',compact:true,fast:true,
   params:{spec:{low:2000,high:10000,fft:2048,cp:3,mode:0,fec:0},count:1,id:123,direction:'both'}};
  for(const count of [1,2,3,4,8]){
   message.params.count=count;
   if(parseTunePacket(tunePacket(message))?.params.count!==count)return false;
  }
  for(const count of [0,5,6,7,9,255]){
   message.params.count=count;let rejected=false;
   try{tunePacket(message);}catch{rejected=true;}if(!rejected)return false;
   message.params.count=1;const packet=tunePacket(message);packet[HEADER+20]=count;
   view(packet).setUint32(packet.length-4,crc32(packet.subarray(0,packet.length-4)),true);
   if(parseTunePacket(packet)!==null)return false;
  }
  return true;
 })()`),true);
});
test('streaming short receiver distinguishes binary tuning messages from packet feedback and rejects corrupt tuning',()=>{
 const a=app();assert.equal(a.run(`(()=>{
  const p=customProfile({low:2000,high:10000,fft:2048,cp:3,mode:0,fec:0},true);
  const m={v:9,sid:'0123456789abcdef',rid:42,method:'TUNE_BEGIN',type:'request',compact:true,fast:true,params:{}};
  const good=tunePacket(m),bad=good.slice();bad[HEADER+4]^=1;
  if(parseTunePacket(bad)!==null)return false;
  const invalid=good.slice();invalid[HEADER+1]=255;view(invalid).setUint32(60,crc32(invalid.subarray(0,60)),true);
  if(parseTunePacket(invalid)!==null)return false;
  const control=controlPacket({kind:'poll',short:true,id:4,seq:1,start:0,size:1,count:1,bitmap:Uint8Array.of(128)});
  const found=[],r=new Receiver(packet=>{found.push(packet.rpc?.method||packet.kind);return false;},p);
  for(const frame of [good,bad,control]){
   const wave=modulateFrame(frame,p),all=new Float32Array(wave.length+12000);all.set(wave,2048);
   for(let i=0;i<all.length;i+=2048)r.push(all.subarray(i,i+2048));
  }
  return JSON.stringify(found)===JSON.stringify(['TUNE_BEGIN','poll']);
 })()`),true);
});

test('extended data and 256-packet feedback preserve indexes across 16-bit and 4-GiB boundaries',()=>{
 const a=app();assert.equal(a.run(`(()=>{
  const p=customProfile({low:2000,high:10000,fft:1024,cp:3,mode:6,fec:0}),short=customProfile(p.spec,true);
  for(const index of [65535,65536,4194304,MAX_PACKETS-1]){
   const block=new Uint8Array(PAYLOAD).fill(42),decoded=demodulatePacket(modulatePacket(block,7,index,MAX_PACKETS,p),0,p);
   if(decoded?.index!==index||decoded.count!==MAX_PACKETS||!decoded.block.every(x=>x===42))return false;
  }
  for(const start of [65530,65536,MAX_PACKETS-256])for(const received of [0,255,256]){
   const bitmap=new Uint8Array(32);setBit(bitmap,255);
   const packet=controlPacket({kind:'report',short:true,id:7,seq:65535,start,size:256,count:MAX_PACKETS,received,bitmap});
   const decoded=demodulatePacket(modulateFrame(packet,short),0,short);
   if(decoded?.start!==start||decoded.count!==MAX_PACKETS||decoded.received!==received||!getBit(decoded.bitmap,255))return false;
  }
  return true;
 })()`),true);
 assert.throws(()=>a.run('buildPacket(CUSTOM_MAGIC,1,0,MAX_PACKETS+1,Uint8Array.of(1))'),/范围/);
 assert.throws(()=>a.run('buildPacket(MAGIC,1,0,65536,Uint8Array.of(1))'),/范围/);
});
test('incremental file CRC matches whole-file CRC across empty and irregular chunks',()=>{
 const a=app();assert.equal(a.run(`(()=>{
  const bytes=Uint8Array.from({length:10001},(_,i)=>i%251);let sum=0;
  for(let i=0;i<bytes.length;i+=137){sum=crc32(bytes.subarray(i,i+137),sum);sum=crc32(new Uint8Array(),sum);}
  return sum===crc32(bytes);
 })()`),true);
});

test('full duplex ACK and rejection frames preserve 24-bit indexes and reject malformed feedback',()=>{
 const a=app();assert.equal(a.run(`(()=>{
  const p=customProfile({low:2000,high:10000,fft:2048,cp:3,mode:0,fec:0},true);
  for(const start of [65535,65536,MAX_PACKETS-1])for(const kind of ['ack','reject','complete']) {
   const frame={kind,short:true,id:123,seq:start&65535,start,size:1,count:MAX_PACKETS,received:kind==='reject'?0:1,bitmap:new Uint8Array(1)};
   const bytes=controlPacket(frame),decoded=demodulatePacket(modulateFrame(bytes,p),0,p);
   if(!decoded||decoded.kind!==kind||decoded.start!==start||decoded.count!==MAX_PACKETS||decoded.id!==123)return false;
  }
  const valid={kind:'ack',short:true,id:123,seq:1,start:1,size:1,count:10,received:1,bitmap:new Uint8Array(1)};
  for(const invalid of [{...valid,size:2},{...valid,seq:2},{...valid,bitmap:Uint8Array.of(1)},{...valid,received:0}]) {
   if(parseControl(controlPacket(invalid)))return false;
  }
  const m={v:12,type:'request',method:'TUNE_BEGIN',sid:'0123456789abcdef',rid:1,compact:true,fast:true,params:{duplex:'full'}};
  if(parseTunePacket(tunePacket(m)).params.duplex!=='full')return false;
  const reply={...m,type:'response',ok:true,data:{maxFrequency:22000,duplex:'full'}};
  return parseTunePacket(tunePacket(reply)).data.duplex==='full';
 })()`),true);
});

for(const axisBits of [5,6])test((2**(2*axisBits))+'-QAM has Gray-coded axes, unit energy and correct soft decisions',()=>{
 const a=app();assert.equal(a.run(`(()=>{
  const axisBits=${axisBits},order=2**axisBits,levels=QAM_LEVELS.get(2*axisBits),soft=new Float32Array(axisBits);
  if(levels.length!==order||new Set(levels).size!==order)return false;
  const average=2*levels.reduce((sum,value)=>sum+value*value,0)/levels.length;
  if(Math.abs(average-1)>1e-12)return false;
  for(let index=0;index<order;index++) {
   const label=index^(index>>1),bits=Uint8Array.from({length:axisBits},(_,bit)=>(label>>(axisBits-1-bit))&1);
   if(qamAmplitude(bits,0,axisBits,levels)!==levels[label])return false;
   if(index&&levels[label]<=levels[(index-1)^((index-1)>>1)])return false;
   if(index){const delta=label^((index-1)^((index-1)>>1));if(delta&(delta-1))return false;}
   qamMetrics(levels[label],levels,axisBits,1,soft,0);
   if(soft.some((value,bit)=>(value<0)!==Boolean(bits[bit])))return false;
  }
  return true;
 })()`),true);
});

for(const cp of [4,5])test('short prefix '+cp+' decodes all FFT sizes and modes across streaming packet boundaries',()=>{
 const a=app();
 for(const fft of [512,1024,2048,4096])for(const mode of [0,2,4,5,6,7,8])for(const fec of [0,3]) {
  const result=a.run(`(()=>{
   const p=customProfile({low:2000,high:10000,fft:${fft},cp:${cp},mode:${mode},fec:${fec}});
   const block=Uint8Array.from({length:PAYLOAD},(_,i)=>(i*19)&255),wave=modulatePacket(block,123,0,1,p);
   const samples=new Float32Array(wave.length+4096);samples.set(wave,1037);
   const found=[],receiver=new Receiver(packet=>{found.push(packet);return false;},p);
   for(let i=0;i<samples.length;i+=337)receiver.push(samples.subarray(i,i+337));
   return {prefix:p.geometry.prefix,decoded:found.length===1&&found[0].id===123&&found[0].block.every((b,i)=>b===block[i])};
  })()`);
  assert.equal(result.prefix,fft/(cp===4?16:32));
  assert.equal(result.decoded,true,`cp=${cp}, fft=${fft}, mode=${mode}, fec=${fec}`);
 }
});
test('short prefix IDs round-trip through tuning frames without aliasing legacy profiles',()=>{
 const a=app();
 assert.deepEqual(Array.from(a.run('PREFIX_RATIOS')),[1/8,1/4,3/8,1/2,1/16,1/32]);
 for(const cp of [4,5]) {
  assert.throws(()=>a.run(`getProfile(1,1,${cp},0,0)`),/循环前缀/);
  assert.equal(a.run(`(()=>{
   const spec={low:2000,high:10000,fft:512,cp:${cp},mode:8,fec:3};
   const packet=tunePacket({compact:true,v:12,type:'request',sid:'0123456789abcdef',rid:1,
    method:'TUNE_PREPARE',params:{spec,count:3,id:1}});
   const contact=customProfile({...spec,fft:2048,cp:3,mode:0,fec:0},true);
   return demodulatePacket(modulateFrame(packet,contact),0,contact)?.rpc.params.spec.cp;
  })()`),cp);
 }
 for(const cp of [-1,6,1.5])assert.throws(()=>a.run(`customProfile({low:2000,high:10000,fft:1024,cp:${cp},mode:2,fec:0})`));
 assert.equal(a.run(`(()=>{
  const spec={low:2000,high:10000,fft:1024,mode:2,fec:0};
  return customProfile({...spec,cp:5}).frame<customProfile({...spec,cp:4}).frame&&
   customProfile({...spec,cp:4}).frame<customProfile({...spec,cp:0}).frame;
 })()`),true);
});

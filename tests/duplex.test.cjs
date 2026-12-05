'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const source = html.match(/<script>([\s\S]*?)<\/script>/)[1];

function app(script = source, timers = {}) {
  const nodes = new Map();
  const values = {band: '1', 'fft-size': '1', prefix: '3', modulation: 'qpsk', fec: '0', 'tx-gain': '1', 'duplex-window': '4'};
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, {value: values[id] || '', checked: true, files: [], hidden: true,
      textContent: '', max: 1, get position() { return Number(this.value) / this.max; },
      addEventListener() {}, hasAttribute() { return false; }, removeAttribute() {}, focus() {}, select() {}});
    return nodes.get(id);
  };
  const context = vm.createContext({console, TextEncoder, TextDecoder, Blob, URL,
    setTimeout: timers.setTimeout || setTimeout, clearTimeout: timers.clearTimeout || clearTimeout,
    queueMicrotask, document: {getElementById: node}, navigator: {mediaDevices: {getUserMedia() {}}},
    location: {protocol: 'https:'}, window: {isSecureContext: true, addEventListener() {}}});
  vm.runInContext(script, context);
  return {context, run: code => vm.runInContext(code, context)};
}

function simulation() {
  const a = app(undefined, {setTimeout: fn => setTimeout(fn, 0), clearTimeout});
  a.run('renderDuplex = () => {};');
  // sleep is a const; zero-delay timers above make it deterministic without changing production code.
  a.run(`
    const transmissions = [], polls = [];
    let d, onData = () => {}, onPoll = () => {};
    modulateControl = frame => frame;
    playWaveform = async (frame, gain, options) => {
      polls.push(frame);
      await onPoll(frame, options);
      return !options.stop();
    };
    PacketPlayer = class {
      constructor(profile) { this.profile = profile; this.played = 0; this.active = false; this.state = 'idle'; }
      load(data) { Object.assign(this, data); }
      async open() {}
      async start() {
        transmissions.push({indexes: [...this.indexes], profile: this.profile});
        await onData(this.indexes);
        this.played = this.indexes.length;
        this.state = 'done';
      }
      stop() { this.active = false; }
      pause() { this.state = 'paused'; }
      async resume() {}
    };
    function setup(count = 128, options = {}) {
      d = new DuplexTransfer({record: new Uint8Array(count * PAYLOAD), id: 123, count,
        profile: BASE_PROFILE, gain: 1, chunks: Array.from({length: Math.ceil(count / 16)}, (_, i) => i + 1),
        pollChunks: 4, adaptive: false, ...options});
      duplex = d;
      return d;
    }
    function reply(frame, missing = [], extra = {}) {
      const bitmap = new Uint8Array(Math.ceil(frame.size / 8));
      for (const index of missing) setBit(bitmap, index - frame.start);
      d.deliverReport({...frame, kind: 'report', supportsShort: true, bitmap, ...extra});
    }
  `);
  return a;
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

test('all modulation modes and FEC rates still decode data', () => {
  const a = app();
  for (let mode = 0; mode < 4; mode++) for (let fec = 0; fec < 4; fec++) {
    assert.equal(a.run(`(() => {
      const bytes = Uint8Array.from({length: PAYLOAD}, (_, i) => (i * 17) & 255);
      const profile = getProfile(1, 1, 3, ${mode}, ${fec});
      const packet = demodulatePacket(modulatePacket(bytes, 123, 0, 1, profile), 0);
      return packet?.block.every((b, i) => b === bytes[i]);
    })()`), true, `mode=${mode}, fec=${fec}`);
  }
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

test('single window report combines missing packets across all four chunks', async () => {
  const a = simulation();
  await a.run(`(async () => {
    setup(128);
    onPoll = frame => reply(frame, polls.length === 1 ? [2, 50] : []);
    await d.run();
  })()`);
  assert.deepEqual(Array.from(a.run('transmissions[1].indexes')), [2, 50]);
  assert.equal(a.run('polls[0].size'), 64);
  assert.deepEqual(Array.from(a.run('bitmapItems(polls[1].bitmap, polls[1].start, polls[1].size)')), [2, 50]);
  assert.equal(a.run('polls[0].short'), false);
  assert.equal(a.run('polls[1].short'), true);
  assert.equal(a.run('d.confirmedCount'), 128);
  assert.equal(a.run('d.playedPackets'), 128);
});

test('three actual resends are followed by a fourth confirmation query', async () => {
  const a = simulation();
  await a.run(`(async () => {
    setup(64); d.window = d.makeWindow(d.groups[0]);
    onPoll = frame => reply(frame, [5]);
    await d.arq();
  })()`);
  assert.equal(a.run('polls.length'), 4);
  assert.equal(a.run('transmissions.length'), 3);
  assert.equal(a.run('d.missingCount'), 1);
});

test('final repair revisits earlier gaps and can confirm the complete file', async () => {
  const a = simulation();
  await a.run(`(async () => {
    setup(128);
    onPoll = frame => {
      if (frame.start === 0 && polls.length <= 4) reply(frame, [5]);
      else if (frame.start === 64) reply(frame, []);
      else reply(frame, [], {kind:'complete'});
    };
    await d.run();
  })()`);
  assert.equal(a.run('d.stats.repairs'), 1);
  assert.equal(a.run('d.confirmedComplete'), true);
  assert.equal(a.run('d.unknownCount + d.missingCount'), 0);
  assert.match(a.run('d.summary()'), /已确认文件校验成功/);
});

test('no report retains known missing and unknown states; negotiated retry ID is stable', async () => {
  const a = simulation();
  await a.run(`(async () => {
    setup(64); d.window = d.makeWindow(d.groups[0]);
    d.packetState[5] = 2; d.peerShort = true;
    await d.query(d.window.indexes);
  })()`);
  assert.equal(a.run('d.missingCount'), 1);
  assert.equal(a.run('d.unknownCount'), 63);
  assert.equal(a.run('polls.length'), 2);
  assert.equal(a.run('polls[0].seq === polls[1].seq'), true);
});

test('strict query matching rejects stale IDs, wrong files, ranges and counts', async () => {
  const a = simulation();
  await a.run(`(async () => {
    setup(64); d.window = d.makeWindow(d.groups[0]);
    onPoll = frame => {
      for (const extra of [{seq:(frame.seq-1)&65535}, {id:999}, {start:1}, {size:1}, {count:65}]) {
        reply(frame, [], extra);
        if (!d.reportWait) throw new Error('accepted mismatched report');
      }
      reply(frame, []);
    };
    await d.query(d.window.indexes);
  })()`);
  assert.equal(a.run('d.confirmedCount'), 64);
});

test('sequence IDs wrap at 16 bits and early replies are retained', async () => {
  const a = simulation();
  await a.run(`(async () => {
    setup(64); d.seq = 65535; d.window = d.makeWindow(d.groups[0]);
    onPoll = frame => reply(frame, []);
    await d.query(d.window.indexes);
  })()`);
  assert.equal(a.run('polls[0].seq'), 0);
  assert.equal(a.run('d.stats.reports'), 1);
  assert.equal(a.run('d.reportWait'), null);
});

test('pause during query restarts without consuming timeout retries', async () => {
  const a = simulation();
  await a.run(`(async () => {
    setup(64); d.window = d.makeWindow(d.groups[0]);
    onPoll = async frame => {
      if (polls.length === 1) { await d.pause(); await d.resume(); }
      else reply(frame, []);
    };
    await d.query(d.window.indexes);
  })()`);
  assert.equal(a.run('polls.length'), 2);
  assert.equal(a.run('d.stats.silent'), 0);
  assert.equal(a.run('d.reportWait'), null);
});

test('cancel during query playback creates no trailing wait or subsequent sends', async () => {
  const a = simulation();
  await a.run(`(async () => {
    setup(128); onPoll = () => d.cancel('test'); await d.run();
  })()`);
  assert.equal(a.run('d.state'), 'cancelled');
  assert.equal(a.run('d.reportWait'), null);
  assert.equal(a.run('polls.length'), 1);
  assert.equal(a.run('transmissions.length'), 1);
});

test('silent fallback probes again and recovers on a valid report', async () => {
  const a = simulation();
  await a.run(`(async () => {
    setup(384);
    onPoll = frame => { if (polls.length > 4) reply(frame, []); };
    await d.run();
  })()`);
  assert.equal(a.run('polls[4].start'), 256);
  assert.equal(a.run('d.stats.recoveries'), 1);
  assert.equal(a.run('d.polling'), true);
  assert.equal(a.run('d.unknownCount'), 0);
});

test('lost short reply retries with full control format and the same query ID', async () => {
  const a = simulation();
  await a.run(`(async () => {
    setup(64); d.peerShort = true; d.window = d.makeWindow(d.groups[0]);
    onPoll = frame => { if (!frame.short) reply(frame, []); };
    await d.query(d.window.indexes);
  })()`);
  assert.deepEqual(Array.from(a.run('polls.map(p => p.short)')), [true, false]);
  assert.equal(a.run('polls[0].seq === polls[1].seq'), true);
});

test('old peers remain on full controls and are never reported as file-complete', async () => {
  const a = simulation();
  await a.run(`(async () => {
    setup(128); onPoll = frame => reply(frame, [], {supportsShort:false}); await d.run();
  })()`);
  assert.equal(a.run('polls.every(p => !p.short)'), true);
  assert.equal(a.run('d.confirmedComplete'), false);
  assert.match(a.run('d.summary()'), /尚未获得文件完成确认/);
});

test('adaptive windows grow after clean windows and shrink on loss', async () => {
  const a = simulation();
  await a.run(`(async () => {
    setup(512, {adaptive:true});
    onPoll = frame => reply(frame, polls.length === 3 ? [frame.start] : []);
    await d.run();
  })()`);
  assert.deepEqual(Array.from(a.run('transmissions.filter(t=>t.indexes.length>1).slice(0,4).map(t=>t.indexes.length)')), [64,64,128,64]);
  assert.equal(a.run('d.confirmedCount'), 512);
});

test('adaptive retransmission lowers FEC rate and repeated loss uses BPSK with long prefix', () => {
  const a = simulation();
  assert.deepEqual(Array.from(a.run(`(() => {
    setup(64, {adaptive:true, profile:getProfile(1,1,0,2,3)});
    const first = d.retransmitProfile([5]); d.retryCounts[5] = 1;
    const second = d.retransmitProfile([5]);
    return [first.fec, first.mode, second.fec, second.mode, second.geometry.prefix / second.geometry.fftSize];
  })()`)), [0,2,0,0,0.5]);
});

test('sparse selections split before exceeding short bitmap capacity', () => {
  const a = app();
  assert.deepEqual(Array.from(a.run('transferGroups([1, 30, 31], 512, 4).map(g => g.join(","))')), ['1', '30,31']);
});

test('completion reply loss is recovered by querying again', async () => {
  const a = simulation();
  await a.run(`(async () => {
    setup(64);
    onPoll = frame => { if (polls.length === 2) reply(frame, [], {kind:'complete'}); };
    await d.run();
  })()`);
  assert.equal(a.run('d.confirmedComplete'), true);
  assert.equal(a.run('polls.length'), 2);
  assert.equal(a.run('transmissions.length'), 1);
});

test('completely silent receiver has bounded final repair and remains unconfirmed', async () => {
  const a = simulation();
  await a.run('setup(640); d.run()');
  assert.equal(a.run('d.stats.repairs'), 2);
  assert.equal(a.run('d.unknownCount'), 640);
  assert.equal(a.run('d.confirmedComplete'), false);
  assert.equal(a.run('d.stats.resent'), 0);
});

test('pause while waiting clears the timer and retries after resume', async () => {
  const a = simulation();
  await a.run(`(async () => {
    setup(64); d.window = d.makeWindow(d.groups[0]);
    const timers = [];
    setTimeout = (fn, delay) => { timers.push(fn); return timers.length; };
    clearTimeout = () => {};
    let query = d.query(d.window.indexes);
    for (let i=0; i<12; i++) await Promise.resolve();
    if (!d.reportWait?.timer) throw new Error('wait timer was not armed');
    await d.pause();
    if (d.reportWait) throw new Error('paused wait was retained');
    onPoll = frame => reply(frame, []);
    await d.resume();
    for (let i=0; i<12; i++) await Promise.resolve();
    for (const timer of timers) timer();
    await query;
  })()`);
  assert.equal(a.run('d.stats.silent'), 0);
  assert.equal(a.run('d.confirmedCount'), 64);
});

test('cancel during response wait clears it without retrying', async () => {
  const a = simulation();
  await a.run(`(async () => {
    setup(64); d.window = d.makeWindow(d.groups[0]);
    setTimeout = () => 1; clearTimeout = () => {};
    const query = d.query(d.window.indexes);
    for (let i=0; i<12; i++) await Promise.resolve();
    if (!d.reportWait?.timer) throw new Error('wait timer was not armed');
    d.cancel('cancel waiting');
    await query;
  })()`);
  assert.equal(a.run('d.reportWait'), null);
  assert.equal(a.run('polls.length'), 1);
  assert.equal(a.run('d.stats.silent'), 0);
});

test('PacketPlayer cannot start after cancellation while audio resume is pending', async () => {
  const a = app();
  await a.run(`(async () => {
    let release;
    ensureAudioOut = () => ({currentTime:0, resume:() => new Promise(resolve => { release=resolve; })});
    const player = new PacketPlayer(BASE_PROFILE, 1);
    player.tick = () => { throw new Error('cancelled player started'); };
    const pending = player.start();
    player.stop();
    release();
    await pending;
    if (player.state === 'playing') throw new Error('cancelled player became active');
  })()`);
});

test('waveform cancellation stops its source even during the trailing guard', async () => {
  const a = app();
  assert.equal(await a.run(`(async () => {
    let started = false, stopped = false, clock = 0;
    ensureAudioOut = () => ({get currentTime() { return clock; }, destination:{},
      createBuffer:(channels, length, rate) => ({duration:length/rate, getChannelData:()=>new Float32Array(length)}),
      createBufferSource:() => ({connect(){}, disconnect(){}, start(at){ started=true; clock=at+0.1; }, stop(){ stopped=true; }})});
    const played = await playWaveform(new Float32Array(4800).fill(0.1), 1,
      {lead:0, tail:1, stop:() => started});
    return !played && stopped;
  })()`), true);
});

test('receiver repeats completion replies, uses full reports for old senders, and preserves file evidence', async () => {
  const a = app(undefined, {setTimeout: () => 1, clearTimeout() {}});
  await a.run(`(async () => {
    const record = makeFileRecord('a', Uint8Array.of(42));
    assembling = assembler.accept({id:123,count:1,index:0,block:record});
    receiveId = 123; microphone = {}; gainControl.value = 1;
    const replies = []; globalThis.replyLog = replies;
    modulateControl = frame => frame;
    playWaveform = async frame => { replies.push(frame); return true; };
    const poll = {kind:'poll',id:123,seq:2,start:0,size:1,count:1,bitmap:Uint8Array.of(128),short:false,supportsShort:true};
    for (let attempt=0; attempt<2; attempt++) {
      respondToPoll(poll);
      for (let i=0; i<10; i++) await Promise.resolve();
    }
    await answerPoll({...poll,supportsShort:false});
    await answerPoll({...poll,short:true});
  })()`);
  assert.deepEqual(Array.from(a.run('replyLog.map(p=>p.kind)')), ['complete','complete','report','complete']);
  assert.equal(a.run('replyLog[2].bitmap[0]'), 0);
  assert.equal(a.run('replyLog[2].short'), false);
  assert.equal(a.run('replyLog[3].short'), true);
  assert.equal(a.run('assembler.isComplete(123,1)'), true);
});

test('completion linger expires and stale timers cannot stop a newer microphone session', () => {
  const a = app(undefined, {setTimeout: () => 1, clearTimeout() {}});
  assert.deepEqual(Array.from(a.run(`(() => {
    const timers=[]; let stops=0;
    setTimeout = fn => { timers.push(fn); return timers.length; };
    stopMicrophone = () => { stops++; };
    assembling={content:Uint8Array.of(42)}; microphone={}; captureGeneration=1;
    extendCompletionLinger(); captureGeneration=2; timers[0]();
    const staleStops=stops;
    extendCompletionLinger(); timers[1]();
    return [staleStops, stops];
  })()`)), [0,1]);
});

test('old v1 controls without capability flags still decode', () => {
  const a = app();
  assert.deepEqual(Array.from(a.run(`(() => {
    const packet = controlPacket({kind:'report',id:9,seq:3,start:0,size:64,count:64,bitmap:new Uint8Array(8)});
    packet[14]=0; view(packet).setUint32(PACKET-4,crc32(packet.subarray(0,PACKET-4)),true);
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

test('unnegotiated retries use fresh IDs to avoid old receivers eight-second duplicate suppression', async () => {
  const a = simulation();
  await a.run(`(async () => {
    setup(64); d.window = d.makeWindow(d.groups[0]);
    let lastSeq;
    onPoll = frame => {
      if (lastSeq === frame.seq) return;
      lastSeq = frame.seq;
      if (polls.length > 1) reply(frame, [], {supportsShort:false});
    };
    await d.query(d.window.indexes);
  })()`);
  assert.equal(a.run('polls[0].seq !== polls[1].seq'), true);
  assert.equal(a.run('d.confirmedCount'), 64);
});

test('end-to-end file transfer with real waveforms survives repeated data loss and lost completion reply', async () => {
  const sender = simulation();
  const receiver = app();
  const drops = new Map([[2,2],[70,1]]);
  let lostComplete = false;
  sender.run(`
    const content = Uint8Array.from({length:40000}, (_,i) => (i*31)&255);
    const record = makeFileRecord('integration.bin', content);
    setup(Math.ceil(record.length / PAYLOAD), {adaptive:true});
    d.record = record;
  `);
  receiver.run('microphone = {}; gainControl.value = 1;');
  sender.context.forwardData = indexes => {
    for (const index of indexes) {
      if (drops.get(index) > 0) { drops.set(index, drops.get(index)-1); continue; }
      receiver.context.wave = sender.run(`modulatePacket(d.record.subarray(${index}*PAYLOAD,(${index}+1)*PAYLOAD),
        d.id,${index},d.count,transmissions[transmissions.length-1].profile)`);
      receiver.run(`
        const decodedData = demodulatePacket(wave,0);
        if (!decodedData) throw new Error('data waveform failed to decode');
        const result = assembler.accept(decodedData);
        if (result) { assembling=result; receiveId=decodedData.id; }
      `.replaceAll('const decodedData', 'var decodedData').replaceAll('const result', 'var result'));
    }
  };
  sender.context.forwardPoll = async frame => {
    receiver.context.frame = frame;
    receiver.run('var decodedPoll = demodulatePacket(modulateControl(frame),0);');
    await receiver.run('answerPoll(decodedPoll)');
  };
  receiver.context.returnReply = samples => {
    sender.context.replyWave = samples;
    const report = sender.run('demodulatePacket(replyWave,0)');
    assert.ok(report);
    if (report.kind === 'complete' && !lostComplete) { lostComplete = true; return; }
    sender.context.replyPacket = report;
    sender.run('d.deliverReport(replyPacket)');
  };
  receiver.run('playWaveform = async samples => { returnReply(samples); return true; };');
  sender.run('onData=forwardData; onPoll=forwardPoll;');
  await sender.run('d.run()');
  assert.equal(sender.run('d.confirmedComplete'), true);
  assert.equal(lostComplete, true);
  assert.equal(sender.run('polls.some(p=>p.short)'), true);
  assert.equal(sender.run('transmissions.some(t=>t.profile.mode===0)'), true);
  assert.deepEqual(Array.from(receiver.run('assembling.content')), Array.from(sender.run('content')));
});

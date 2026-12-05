
'use strict';
const RATE = 48000;
const BAND_LIMITS = [4000, 8000, 12000, 20000];
const FFT_SIZES = [512, 1024, 2048, 4096];
const PREFIX_RATIOS = [1 / 8, 1 / 4, 3 / 8, 1 / 2];
const MODES = ['bpsk', 'dbpsk', 'qpsk', 'dqpsk', '16-qam', '64-qam', '256-qam', '1024-qam', '4096-qam'];
const BITS_PER_CARRIER = [1, 1, 2, 2, 4, 6, 8, 10, 12];
const FEC_LABELS = ['1/2', '2/3', '3/4', '5/6'];
const PUNCTURE = [
  [1, 1], [1, 1, 1, 0], [1, 1, 1, 0, 0, 1], [1, 1, 1, 0, 0, 1, 1, 0, 0, 1]
];

const PAYLOAD = 512;
const HEADER = 16;
const PACKET = HEADER + PAYLOAD + 4;
const MAX_FILE = 0xffffffff; // Unsigned 32-bit file length on the wire.
const MAX_NAME = 512;
const FILE_HEADER = 10;
const MAX_PACKETS = Math.ceil((MAX_FILE + MAX_NAME + FILE_HEADER) / PAYLOAD);
const PACKETS_PER_CHUNK = 16;
const CHUNKS_PER_WAV = 16;
const MAX_WAV = 100 * 1024 * 1024;
const MAGIC = 0x31544353; // SCT1, little endian
const DIFFERENTIAL_MAGIC = 0x31444353; // SCD1, little endian
const CONFIGURED_MAGIC = 0x32544353; // SCT2, little endian
const STEPS = PACKET * 8 + 6;
const CHIRP_SIZE = 1024;
const GUARD = 768;
const TRAILING = 1024;
const TRAINING = CHIRP_SIZE + GUARD;
const CONFIG_SIGNATURE = 0xa400;
const CONFIG_BITS = 24;
const CONFIG_SAMPLES = 2 * 1536;
const MESSAGE_MAGIC = 0x33524353; // SCR3
const TUNE_MAGIC = 0x39544353; // SCT9: fixed-size binary tuning RPC
const TUNE_METHODS = ['TUNE_BEGIN','TUNE_PREPARE','TUNE_DOWN','CLOSE','ABORT','CLOSE_ACK','CLOSE_FIN','TUNE_RESULT'];
const TUNE_TIMING = Object.freeze({lead:0.25,tail:0.1});
const TUNE_DATA_TIMING = Object.freeze({lead:0.25,tail:0});
const CUSTOM_MAGIC = 0x34544353; // SCT4: 24-bit packet index/count
const CONTROL_MAGIC = 0x31434353; // SCC1, little endian
const POLL_FRAME = 1;
const REPORT_FRAME = 2;
const COMPLETE_FRAME = 3;
const ACK_FRAME = 4;
const REJECT_FRAME = 5;
const SHORT_CONFIG_SIGNATURE = 0xa800;
const SHORT_PACKET = 64;
const RPC_PACKET = 192;
const CONTROL_CAP_SHORT = 1;                     // capability in header byte 14 (ignored by v1)
const CONTROL_VERSION = 1;
const CONTROL_HEAD = 12;                          // bytes ahead of the bitmap
const SHORT_WINDOW_PACKETS = (SHORT_PACKET - HEADER - 4 - CONTROL_HEAD) * 8;

function codingPositions(steps, pattern) {
  let sequenceIndex = 0;
  const indexes = Int16Array.from({length: steps * 2}, (_, i) =>
    pattern[i % pattern.length] ? sequenceIndex++ : -1);
  return {indexes, count: sequenceIndex};
}
const fecPositions = PUNCTURE.map(pattern => codingPositions(STEPS, pattern));

function gcd(a, b) {
  while (b) [a, b] = [b, a % b];
  return a;
}

const profiles = new Map();
const geometries = new Map();
function getProfile(band, size, cp, mode, fec) {
  // The legacy configuration word has only two mode bits. QAM is negotiated
  // explicitly via custom profiles and must never alias a legacy profile ID.
  if(!Number.isInteger(mode)||mode<0||mode>3)throw new Error('旧版帧不支持此调制方式，请使用协商参数。');
  const geometryId = (((band << 2) | size) << 2) | cp;
  const id = (((geometryId << 2) | mode) << 2) | fec;
  if (profiles.has(id)) return profiles.get(id);

  let geometry = geometries.get(geometryId);
  if (!geometry) {
    const fftSize = FFT_SIZES[size];
    const spacing = RATE / fftSize;
    const first = Math.ceil(2000 / spacing);
    const last = Math.floor(BAND_LIMITS[band] / spacing);
    const count = last - first + 1;
    const pilotCount = Math.max(2, Math.round(count / 16));
    const pilots = Array.from({length: pilotCount}, (_, i) =>
      first + Math.floor((i + 0.5) * count / pilotCount) - 1);
    const nulls = pilots.map(bin => bin + 1);
    const data = Array.from({length: count}, (_, i) => first + i)
      .filter(bin => !pilots.includes(bin) && !nulls.includes(bin));
    const random = sequence(0x10a44c79);
    const signs = Float64Array.from({length: count}, () => (random() & 1) ? -1 : 1);
    const prefix = fftSize * PREFIX_RATIOS[cp];
    geometry = {fftSize, spacing, first, last, pilots, nulls, data, signs, prefix,
      symbol: fftSize + prefix, lead: Math.min(96, Math.floor(prefix / 4))};
    geometries.set(geometryId, geometry);
  }

  const bitsPerCarrier = mode >= 2 ? 2 : 1;
  const slots = geometry.data.length * bitsPerCarrier;
  const dataSymbols = Math.ceil(fecPositions[fec].count / slots);
  const frameBits = dataSymbols * slots;
  let interleave = 109;
  while (gcd(interleave, frameBits) !== 1) interleave += 2;
  const legacy = band === 1 && size === 1 && cp === 3 && mode >= 2 && fec === 0;
  const trainingStart = TRAINING + (legacy ? 0 : CONFIG_SAMPLES);
  const frame = trainingStart + (2 + dataSymbols) * geometry.symbol + TRAILING;

  const profile = {id, band, mode, fec, geometry, bitsPerCarrier, slots, dataSymbols, frameBits, interleave,
    legacy, differential: Boolean(mode & 1), trainingStart, frame,
    packetBytes: PACKET, steps: STEPS, coding: fecPositions[fec],
    window: frame - TRAILING - geometry.lead};
  profiles.set(id, profile);
  return profile;
}

const BASE_PROFILE = getProfile(1, 1, 3, 2, 0);
// The reverse channel is fixed: FEC 1/2 QPSK on a 2048-point FFT. Legacy shapes cannot
// carry the config word, so the fallback geometry (FFT 1024) is not usable here.
const CONTROL_PROFILE = getProfile(1, 2, 3, 2, 0);
// A separate, checksummed configuration signature selects the short v2 frame.
// Data frames and full v1 control frames retain their original wire format.
const SHORT_CONTROL_PROFILE = (() => {
  const base = CONTROL_PROFILE;
  const steps = SHORT_PACKET * 8 + 6;
  const coding = codingPositions(steps, PUNCTURE[0]);
  const dataSymbols = Math.ceil(coding.count / base.slots);
  const frameBits = dataSymbols * base.slots;
  let interleave = 109;
  while (gcd(interleave, frameBits) !== 1) interleave += 2;
  const frame = base.trainingStart + (2 + dataSymbols) * base.geometry.symbol + TRAILING;
  return {...base, short: true, packetBytes: SHORT_PACKET, steps, coding, dataSymbols,
    frameBits, interleave, frame, window: frame - TRAILING - base.geometry.lead};
})();
const MAX_FRAME = Math.max(...FFT_SIZES.map((_, i) => getProfile(0, i, 3, 0, 0).frame));

const fftTables = new Map();
function tableFor(size) {
  if (fftTables.has(size)) return fftTables.get(size);
  const reversal = new Uint16Array(size);
  const cosine = new Float64Array(size / 2);
  const sine = new Float64Array(size / 2);
  const bits = Math.log2(size);
  for (let i = 0; i < size; i++) {
    let position = i;
    for (let bit = 0; bit < bits; bit++) {
      reversal[i] = (reversal[i] << 1) | (position & 1);
      position >>= 1;
    }
  }
  for (let i = 0; i < cosine.length; i++) {
    cosine[i] = Math.cos(2 * Math.PI * i / size);
    sine[i] = Math.sin(2 * Math.PI * i / size);
  }
  const tables = {reversal, cosine, sine};
  fftTables.set(size, tables);
  return tables;
}

function fft(real, imag, inverse = false) {
  const length = real.length;
  const {reversal, cosine, sine} = tableFor(length);
  for (let i = 0; i < length; i++) {
    const j = reversal[i];
    if (j <= i) continue;
    [real[i], real[j]] = [real[j], real[i]];
    [imag[i], imag[j]] = [imag[j], imag[i]];
  }
  for (let size = 2; size <= length; size *= 2) {
    const half = size / 2;
    const stride = length / size;
    for (let k = 0; k < half; k++) {
      const wr = cosine[k * stride];
      const wi = sine[k * stride] * (inverse ? 1 : -1);
      for (let i = k; i < length; i += size) {
        const j = i + half;
        const r = wr * real[j] - wi * imag[j];
        const q = wr * imag[j] + wi * real[j];
        real[j] = real[i] - r;
        imag[j] = imag[i] - q;
        real[i] += r;
        imag[i] += q;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < length; i++) {
      real[i] /= length;
      imag[i] /= length;
    }
  }
}

function view(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

const crcTable = Uint32Array.from({length: 256}, (_, i) => {
  for (let bit = 0; bit < 8; bit++) i = (i >>> 1) ^ ((i & 1) ? 0xedb88320 : 0);
  return i;
});
function crc32(bytes, previous = 0) {
  let crc = previous ^ 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}

function parity(value) {
  value ^= value >> 4;
  value ^= value >> 2;
  return (value ^ (value >> 1)) & 1;
}

// Rate-1/2, constraint length 7, with a zero tail. Metrics are positive for bit zero.
const branch = Uint8Array.from({length: 128}, (_, i) =>
  (parity(i & 0o171) << 1) | parity(i & 0o133));
function encodeBits(packet, profile) {
  const {indexes} = profile.coding;
  let state = 0;
  const out = new Uint8Array(profile.frameBits);
  for (let i = 0; i < profile.steps; i++) {
    const bit = i < profile.packetBytes * 8 ? (packet[i >> 3] >> (7 - (i & 7))) & 1 : 0;
    const register = (state << 1) | bit;
    state = register & 63;
    const a = indexes[2 * i], b = indexes[2 * i + 1];
    if (a >= 0) out[a * profile.interleave % profile.frameBits] = branch[register] >> 1;
    if (b >= 0) out[b * profile.interleave % profile.frameBits] = branch[register] & 1;
  }
  return out;
}

function decodeBits(soft, profile) {
  const {indexes} = profile.coding;
  let previous = new Float64Array(64).fill(-Infinity);
  let next = new Float64Array(64);
  const path = new Uint8Array(profile.steps * 64);
  previous[0] = 0;
  for (let i = 0; i < profile.steps; i++) {
    const first = indexes[2 * i], second = indexes[2 * i + 1];
    const a = first < 0 ? 0 : soft[first * profile.interleave % profile.frameBits];
    const b = second < 0 ? 0 : soft[second * profile.interleave % profile.frameBits];
    const scores = [a + b, a - b, b - a, -a - b];
    for (let state = 0; state < 64; state++) {
      const from = state >> 1;
      const low = previous[from] + scores[branch[state]];
      const high = previous[from + 32] + scores[branch[state + 64]];
      const upper = high > low;
      next[state] = upper ? high : low;
      path[i * 64 + state] = from + (upper ? 32 : 0);
    }
    [previous, next] = [next, previous];
  }
  let state = 0;
  const packet = new Uint8Array(profile.packetBytes);
  for (let i = profile.steps - 1; i >= 0; i--) {
    if (i < profile.packetBytes * 8) packet[i >> 3] |= (state & 1) << (7 - (i & 7));
    state = path[i * 64 + state];
  }
  return packet;
}

function setBit(bitmap, i) {
  bitmap[i >> 3] |= 0x80 >> (i & 7);
}
function getBit(bitmap, i) {
  return (bitmap[i >> 3] >> (7 - (i & 7))) & 1;
}
function bitmapItems(bitmap, offset = 0, limit = bitmap.length * 8) {
  const items = [];
  for (let i = 0; i < limit; i++) if (getBit(bitmap, i)) items.push(offset + i);
  return items;
}

function sequence(seed) {
  return () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
  };
}
const chirp = Float32Array.from({length: CHIRP_SIZE}, (_, i) => {
  const t = i / RATE;
  return 0.32 * Math.sin(Math.PI * i / CHIRP_SIZE) ** 2 *
    Math.sin(2 * Math.PI * (1900 * t + 6100 * t * i / (2 * CHIRP_SIZE)));
});
const chirpPower = chirp.reduce((sum, x, i) => sum + ((i % 4 === 0) ? x * x : 0), 0);

function putCarrier(real, imag, bin, r, q) {
  real[bin] = real[real.length - bin] = r;
  imag[bin] = q;
  imag[real.length - bin] = -q;
}
function pilotSign(symbol, pilot) {
  return (symbol + pilot) % 2 ? -1 : 1;
}

function trainingPolarity(bin) {
  return bin % 2 ? -1 : 1;
}

function trainingSymbol(geometry, differential) {
  const key = differential ? 'differentialTraining' : 'training';
  if (geometry[key]) return geometry[key];
  const real = new Float64Array(geometry.fftSize);
  const imag = new Float64Array(geometry.fftSize);
  for (const bin of [...geometry.data, ...geometry.pilots]) {
    const sign = differential ? trainingPolarity(bin) : 1;
    putCarrier(real, imag, bin, sign * geometry.signs[bin - geometry.first], 0);
  }
  fft(real, imag, true);
  geometry[key] = real;
  return real;
}

// Square QAM: reflected Gray labels on each axis, unit average complex energy.
// The array is indexed by the transmitted axis bit label, not amplitude order.
const QAM_LEVELS = new Map(BITS_PER_CARRIER.filter(bits=>bits>=4).map(bits=>{
  const order=1<<(bits/2),normalization=Math.sqrt(2*(order*order-1)/3);
  const levels=new Float64Array(order);
  for(let index=0;index<order;index++)levels[index^(index>>1)]=(2*index+1-order)/normalization;
  return [bits,levels];
}));
function qamAmplitude(bits,offset,axisBits,levels) {
  let label=0;for(let i=0;i<axisBits;i++)label=(label<<1)|bits[offset+i];
  return levels[label];
}
// Max-log soft metrics: positive means bit zero, as required by the Viterbi decoder.
function qamMetrics(value,levels,axisBits,weight,soft,offset) {
  for(let bit=0;bit<axisBits;bit++) {
    let zero=Infinity,one=Infinity;const mask=1<<(axisBits-bit-1);
    for(let label=0;label<levels.length;label++) {
      const distance=(value-levels[label])**2;
      if(label&mask)one=Math.min(one,distance);else zero=Math.min(zero,distance);
    }
    soft[offset+bit]=(one-zero)*weight;
  }
}

function modulateSymbol(bits, index, profile, previous) {
  const {geometry, slots, bitsPerCarrier} = profile;
  const real = new Float64Array(geometry.fftSize);
  const imag = new Float64Array(geometry.fftSize);
  const amplitude = bitsPerCarrier === 1 ? 1 : Math.SQRT1_2;
  const levels=QAM_LEVELS.get(bitsPerCarrier),axisBits=bitsPerCarrier/2;
  geometry.pilots.forEach((bin, i) => putCarrier(real, imag, bin, pilotSign(index, i), 0));
  geometry.data.forEach((bin, i) => {
    const offset = index * slots + bitsPerCarrier * i;
    const r = levels ? qamAmplitude(bits,offset,axisBits,levels) : bits[offset] ? -amplitude : amplitude;
    const q = levels ? qamAmplitude(bits,offset+axisBits,axisBits,levels) : bitsPerCarrier === 2 ? (bits[offset + 1] ? -amplitude : amplitude) : 0;
    if (previous) {
      const a = previous.real[i], b = previous.imag[i];
      previous.real[i] = r * a - q * b;
      previous.imag[i] = q * a + r * b;
      putCarrier(real, imag, bin, previous.real[i], previous.imag[i]);
    } else {
      putCarrier(real, imag, bin, r, q);
    }
  });
  fft(real, imag, true);
  return real;
}

function putSymbol(out, start, values, geometry = BASE_PROFILE.geometry, gain = 1) {
  const {prefix, fftSize} = geometry;
  for (let i = 0; i < prefix; i++) out[start + i] = values[fftSize - prefix + i] * gain;
  for (let i = 0; i < fftSize; i++) out[start + prefix + i] = values[i] * gain;
}

function configChecksum(word) {
  return crc32(Uint8Array.of(word >> 8, word & 255)) & 255;
}

function writeConfig(out, profile) {
  const base = BASE_PROFILE.geometry;
  const word = (profile.short ? SHORT_CONFIG_SIGNATURE : CONFIG_SIGNATURE) | profile.id;
  const bits = (word << 8) | configChecksum(word);
  const real = new Float64Array(base.fftSize);
  const imag = new Float64Array(base.fftSize);
  for (const bin of base.pilots) putCarrier(real, imag, bin, base.signs[bin - base.first], 0);
  base.data.forEach((bin, i) => {
    const sign = (bits >> (CONFIG_BITS - 1 - i % CONFIG_BITS)) & 1 ? -1 : 1;
    putCarrier(real, imag, bin, sign * base.signs[bin - base.first], 0);
  });
  fft(real, imag, true);
  putSymbol(out, TRAINING, trainingSymbol(base, false), base, 5);
  putSymbol(out, TRAINING + base.symbol, real, base, 5);
}

function dataMagic(profile) {
  return profile.custom ? CUSTOM_MAGIC : profile.legacy ? (profile.differential ? DIFFERENTIAL_MAGIC : MAGIC) : CONFIGURED_MAGIC;
}

function buildPacket(magic, id, index, count, block, packetBytes = PACKET) {
  const maximum=magic===CUSTOM_MAGIC?MAX_PACKETS:65535;
  if(!Number.isInteger(index)||index<0||index>maximum||!Number.isInteger(count)||count<1||count>maximum)throw new Error('分包编号超出协议范围。');
  const packet = new Uint8Array(packetBytes);
  const fields = view(packet);
  fields.setUint32(0, magic, true);
  fields.setUint32(4, id, true);
  fields.setUint16(8, index, true);
  fields.setUint16(10, count, true);
  fields.setUint16(12, block.length, true);
  if(magic===CUSTOM_MAGIC){packet[14]=Math.floor(index/65536);packet[15]=Math.floor(count/65536);}
  packet.set(block, HEADER);
  fields.setUint32(packetBytes - 4, crc32(packet.subarray(0, packetBytes - 4)), true);
  return packet;
}

// Short v3 controls use u24 start/count, keeping the 256-packet bitmap.
// The nine-bit received count uses header bytes 14/15; full v1 stays intact.
function controlPacket(frame) {
  const packetBytes = frame.short ? SHORT_PACKET : PACKET;
  const body = new Uint8Array(packetBytes - HEADER - 4);
  if (!Number.isInteger(frame.size)||frame.size<1||frame.size > (body.length - CONTROL_HEAD) * 8||
    !Number.isInteger(frame.start)||frame.start<0||!Number.isInteger(frame.count)||frame.count<1||
    frame.count>(frame.short?MAX_PACKETS:65535)||frame.start+frame.size>frame.count||
    !Number.isInteger(frame.received??0)||(frame.received??0)<0||(frame.received??0)>frame.size) {
    throw new Error('控制帧窗口超出范围。');
  }
  const fields = view(body);
  fields.setUint8(0, frame.kind === 'poll' ? POLL_FRAME :
    frame.kind === 'complete' ? COMPLETE_FRAME : frame.kind === 'ack' ? ACK_FRAME :
    frame.kind === 'reject' ? REJECT_FRAME : REPORT_FRAME);
  fields.setUint8(1, frame.short ? 3 : CONTROL_VERSION);
  fields.setUint16(2, frame.seq, true);
  if(frame.short) {
    fields.setUint16(4,frame.start,true);body[6]=Math.floor(frame.start/65536);
    fields.setUint16(7,frame.size,true);fields.setUint16(9,frame.count,true);body[11]=Math.floor(frame.count/65536);
  } else {
    fields.setUint16(4, frame.start, true);fields.setUint16(6, frame.size, true);
    fields.setUint16(8, frame.count, true);fields.setUint16(10, frame.received || 0, true);
  }
  body.set(frame.bitmap, CONTROL_HEAD);
  const packet = buildPacket(CONTROL_MAGIC, frame.id, frame.seq, frame.size, body, packetBytes);
  packet[14] = CONTROL_CAP_SHORT;
  if(frame.short){packet[14]|=((frame.received||0)>>8)<<1;packet[15]=(frame.received||0)&255;}
  view(packet).setUint32(packetBytes - 4, crc32(packet.subarray(0, packetBytes - 4)), true);
  return packet;
}

function parseControl(packet) {
  const short = packet.length === SHORT_PACKET;
  const body = packet.subarray(HEADER, packet.length - 4);
  const fields = view(body);
  const kind = fields.getUint8(0);
  const seq = fields.getUint16(2, true);
  const extended=short&&fields.getUint8(1)===3;
  const start = fields.getUint16(4, true)+(extended?body[6]*65536:0);
  const size = fields.getUint16(extended?7:6, true);
  const count = fields.getUint16(extended?9:8, true)+(extended?body[11]*65536:0);
  if (![POLL_FRAME, REPORT_FRAME, COMPLETE_FRAME, ACK_FRAME, REJECT_FRAME].includes(kind)) return null;
  if (!(extended||fields.getUint8(1)===(short?2:CONTROL_VERSION)) || !size ||
      size > (body.length - CONTROL_HEAD) * 8 || !count || count > MAX_PACKETS ||
      start + size > count || view(packet).getUint16(8, true) !== seq ||
      view(packet).getUint16(10, true) !== size) return null;
  const received = extended?packet[15]+((packet[14]>>1)&1)*256:fields.getUint16(10, true);
  if (received > size) return null;
  const bitmap = body.slice(CONTROL_HEAD, CONTROL_HEAD + Math.ceil(size / 8));
  if (kind === COMPLETE_FRAME && bitmap.some(byte => byte !== 0)) return null;
  if ([ACK_FRAME,REJECT_FRAME].includes(kind) && (!short || size!==1 || bitmap.some(byte=>byte!==0) ||
    seq!==(start&65535) || received!==(kind===ACK_FRAME?1:0))) return null;
  return {control: true, kind: kind === POLL_FRAME ? 'poll' :
    kind === COMPLETE_FRAME ? 'complete' : kind === ACK_FRAME ? 'ack' : kind === REJECT_FRAME ? 'reject' : 'report', seq, start, size, count, received, bitmap,
    short, supportsShort: Boolean(packet[14] & CONTROL_CAP_SHORT)};
}

function modulateFrame(packet, profile) {
  const waveform = new Float32Array(profile.frame);
  waveform.set(profile.chirp || chirp);
  if (!profile.legacy && !profile.custom) writeConfig(waveform, profile);

  const {geometry, trainingStart, differential} = profile;
  const {symbol, fftSize, data, pilots, signs, first} = geometry;
  const gain = 5 * (fftSize / 1024) * Math.sqrt(120 / (data.length + pilots.length));
  putSymbol(waveform, trainingStart, trainingSymbol(geometry, false), geometry, gain);
  putSymbol(waveform, trainingStart + symbol, trainingSymbol(geometry, differential), geometry, gain);

  // The second payload training symbol seeds each differential carrier.
  const previous = differential ? {
    real: Float64Array.from(data, bin => trainingPolarity(bin) * signs[bin - first]),
    imag: new Float64Array(data.length)
  } : null;
  const coded = encodeBits(packet, profile);
  for (let i = 0; i < profile.dataSymbols; i++) {
    const samples = modulateSymbol(coded, i, profile, previous);
    putSymbol(waveform, trainingStart + (i + 2) * symbol, samples, geometry, gain);
  }
  return waveform;
}

function modulatePacket(block, id, index, count, profile = BASE_PROFILE) {
  return modulateFrame(buildPacket(dataMagic(profile), id, index, count, block), profile);
}

function modulateControl(frame) {
  return modulateFrame(controlPacket(frame), frame.short ? SHORT_CONTROL_PROFILE : CONTROL_PROFILE);
}

function makeFileRecord(name, content) {
  const nameBytes = new TextEncoder().encode(name);
  if (nameBytes.length > MAX_NAME || content.length > MAX_FILE) throw new Error('文件或文件名超出大小限制。');
  const record = new Uint8Array(FILE_HEADER + nameBytes.length + content.length);
  const fields = view(record);
  fields.setUint16(0, nameBytes.length, true);
  fields.setUint32(2, content.length, true);
  fields.setUint32(6, crc32(content), true);
  record.set(nameBytes, FILE_HEADER);
  record.set(content, FILE_HEADER + nameBytes.length);
  return record;
}

function waveHeader(samples) {
  const bytes = new Uint8Array(44);
  const fields = view(bytes);
  bytes.set(new TextEncoder().encode('RIFF'), 0);
  bytes.set(new TextEncoder().encode('WAVEfmt '), 8);
  bytes.set(new TextEncoder().encode('data'), 36);
  fields.setUint32(4, 36 + samples * 2, true);
  fields.setUint32(16, 16, true);
  fields.setUint16(20, 1, true);
  fields.setUint16(22, 1, true);
  fields.setUint32(24, RATE, true);
  fields.setUint32(28, RATE * 2, true);
  fields.setUint16(32, 2, true);
  fields.setUint16(34, 16, true);
  fields.setUint32(40, samples * 2, true);
  return bytes;
}

function pcm16(samples, gain) {
  const bytes = new Uint8Array(samples.length * 2);
  const fields = view(bytes);
  for (let i = 0; i < samples.length; i++) {
    fields.setInt16(i * 2, Math.round(samples[i] * gain * 32767), true);
  }
  return bytes;
}

function readWave(buffer) {
  const fields = new DataView(buffer);
  const tag = offset => fields.getUint32(offset);
  if (buffer.byteLength < 44 || tag(0) !== 0x52494646 || tag(8) !== 0x57415645) {
    throw new Error('请选择 RIFF PCM WAV 文件。');
  }
  let format, data;
  const end = fields.getUint32(4, true) + 8;
  if (end > buffer.byteLength) throw new Error('WAV 文件不完整。');
  for (let i = 12; i + 8 <= end;) {
    const size = fields.getUint32(i + 4, true);
    const start = i + 8;
    if (start + size > end) throw new Error('WAV 文件不完整。');
    if (tag(i) === 0x666d7420 && size >= 16) {
      format = {
        type: fields.getUint16(start, true), channels: fields.getUint16(start + 2, true),
        rate: fields.getUint32(start + 4, true), stride: fields.getUint16(start + 12, true),
        bits: fields.getUint16(start + 14, true)
      };
    }
    if (tag(i) === 0x64617461 && !data) data = {start, size};
    i = start + size + (size & 1);
  }
  if (!data || !format || format.type !== 1 || format.bits !== 16 ||
      ![1, 2].includes(format.channels) || format.stride !== format.channels * 2 ||
      format.rate < 16000 || format.rate > 192000 || data.size % format.stride) {
    throw new Error('需要单声道或双声道的 16 位 PCM WAV。');
  }
  return {...format, ...data, fields};
}

class Resampler {
  constructor(rate) {
    this.step = rate / RATE;
    this.position = 0;
    this.previous = 0;
    this.started = false;
  }
  push(samples) {
    if (this.step === 1 || !samples.length) return samples;
    const output = new Float32Array(Math.ceil((samples.length + 2) / this.step));
    let length = 0;
    if (!this.started) {
      this.previous = samples[0];
      this.started = true;
    }
    while (this.position < samples.length - 1) {
      const i = Math.floor(this.position);
      const f = this.position - i;
      const left = i < 0 ? this.previous : samples[i];
      output[length++] = left + f * (samples[i + 1] - left);
      this.position += this.step;
    }
    this.position -= samples.length;
    this.previous = samples[samples.length - 1];
    return output.subarray(0, length);
  }
}

function spectrum(samples, start, fftSize = BASE_PROFILE.geometry.fftSize) {
  const real = Float64Array.from(samples.subarray(start, start + fftSize));
  const imag = new Float64Array(fftSize);
  fft(real, imag);
  return {real, imag};
}

function nullNoise(received, geometry) {
  let power = 0;
  for (const bin of geometry.nulls) power += received.real[bin] ** 2 + received.imag[bin] ** 2;
  return power / geometry.nulls.length + 1e-8;
}

function matchedCarrier(received, reference, bin) {
  const r = received.real[bin], q = received.imag[bin];
  const hr = reference.real[bin], hi = reference.imag[bin];
  return [r * hr + q * hi, q * hr - r * hi];
}

function readConfig(samples, start) {
  const geometry = BASE_PROFILE.geometry;
  const first = start + TRAINING + geometry.prefix - geometry.lead;
  const reference = spectrum(samples, first);
  const received = spectrum(samples, first + geometry.symbol);
  let pilotReal = 0, pilotImag = 0;
  for (const bin of geometry.pilots) {
    const [r, q] = matchedCarrier(received, reference, bin);
    pilotReal += r;
    pilotImag += q;
  }
  const phase = Math.atan2(pilotImag, pilotReal);
  const cos = Math.cos(phase), sin = Math.sin(phase);
  const metrics = new Float64Array(CONFIG_BITS);
  const noise = nullNoise(reference, geometry);
  geometry.data.forEach((bin, i) => {
    const [r, q] = matchedCarrier(received, reference, bin);
    const weight = 1 / Math.sqrt(noise + reference.real[bin] ** 2 + reference.imag[bin] ** 2);
    metrics[i % CONFIG_BITS] += (r * cos + q * sin) * weight;
  });
  let bits = 0;
  for (const metric of metrics) bits = (bits << 1) | (metric < 0 ? 1 : 0);
  const word = bits >>> 8;
  if ((bits & 255) !== configChecksum(word)) return BASE_PROFILE;
  if ((word & 0xfc00) === SHORT_CONFIG_SIGNATURE) {
    return (word & 0x3ff) === CONTROL_PROFILE.id ? SHORT_CONTROL_PROFILE : BASE_PROFILE;
  }
  if ((word & 0xfc00) !== CONFIG_SIGNATURE) return BASE_PROFILE;
  const profile = getProfile((word >> 8) & 3, (word >> 6) & 3, (word >> 4) & 3, (word >> 2) & 3, word & 3);
  return profile.legacy ? BASE_PROFILE : profile;
}

// An older headerless packet signals QPSK versus DQPSK in its training symbols.
function legacyDifferential(a, b, geometry) {
  const sumReal = [0, 0], sumImag = [0, 0];
  for (const bin of [...geometry.data, ...geometry.pilots]) {
    const [r, q] = matchedCarrier(b, a, bin);
    sumReal[bin % 2] += r;
    sumImag[bin % 2] += q;
  }
  return sumReal[0] * sumReal[1] + sumImag[0] * sumImag[1] < 0;
}

function estimateChannel(samples, start, profile) {
  const {geometry} = profile;
  const a = spectrum(samples, start, geometry.fftSize);
  const b = spectrum(samples, start + geometry.symbol, geometry.fftSize);
  const differential = profile.legacy ? legacyDifferential(a, b, geometry) : profile.differential;
  const referenceNoise = nullNoise(b, geometry);
  const noiseFloor = (nullNoise(a, geometry) + referenceNoise) / 2;
  const real = new Float64Array(geometry.fftSize);
  const imag = new Float64Array(geometry.fftSize);
  const power = new Float64Array(geometry.fftSize);
  const noise = new Float64Array(geometry.fftSize);
  for (let bin = geometry.first; bin <= geometry.last; bin++) {
    const sign = geometry.signs[bin - geometry.first] / 2;
    const polarity = differential ? trainingPolarity(bin) : 1;
    const br = b.real[bin] * polarity;
    const bq = b.imag[bin] * polarity;
    real[bin] = (a.real[bin] + br) * sign;
    imag[bin] = (a.imag[bin] + bq) * sign;
    power[bin] = real[bin] ** 2 + imag[bin] ** 2;
    noise[bin] = Math.max(noiseFloor, ((a.real[bin] - br) ** 2 + (a.imag[bin] - bq) ** 2) / 2);
  }
  return {real, imag, power, noise, differential, reference: b, referenceNoise};
}

// Fit the rotation and timing slope across the pilot carriers.
function pilotPhase(received, channel, symbol, previous, geometry) {
  const middle = (geometry.first + geometry.last + 1) / 2;
  let weight = 0, x = 0, y = 0, xx = 0, xy = 0;
  let lastAngle;
  geometry.pilots.forEach((bin, i) => {
    const w = Math.min(100, channel.power[bin] / channel.noise[bin]);
    if (w < 2) return;
    const [r, q] = matchedCarrier(received, previous || channel, bin);
    let sign = pilotSign(symbol, i);
    if (previous) {
      sign *= symbol ? pilotSign(symbol - 1, i) :
        trainingPolarity(bin) * geometry.signs[bin - geometry.first];
    }
    let angle = Math.atan2(sign * q, sign * r);
    if (lastAngle !== undefined) angle += 2 * Math.PI * Math.round((lastAngle - angle) / (2 * Math.PI));
    lastAngle = angle;
    const d = bin - middle;
    weight += w;
    x += w * d;
    y += w * angle;
    xx += w * d * d;
    xy += w * d * angle;
  });
  if (!weight) return [0, 0];
  const denominator = weight * xx - x * x;
  const slope = denominator > 0 ? (weight * xy - x * y) / denominator : 0;
  return [(y - slope * x) / weight - middle * slope, slope];
}

// QAM also needs amplitude equalization. Track common per-symbol gain changes
// against the known pilots, after removing their estimated phase/timing slope.
function pilotGain(received,channel,symbol,geometry,phase,slope) {
  let sum=0,power=0;
  geometry.pilots.forEach((bin,i)=>{
    if(channel.power[bin]<2*channel.noise[bin])return;
    const [r,q]=matchedCarrier(received,channel,bin),angle=phase+slope*bin;
    sum+=pilotSign(symbol,i)*(r*Math.cos(angle)+q*Math.sin(angle));power+=channel.power[bin];
  });
  return power&&sum>0 ? Math.max(0.001,Math.min(100,sum/power)) : 1;
}

function demodulatePacket(samples, start, profile = readConfig(samples, start)) {
  const {geometry, bitsPerCarrier, slots} = profile;
  const training = start + profile.trainingStart + geometry.prefix - geometry.lead;
  const channel = estimateChannel(samples, training, profile);
  const soft = new Float32Array(profile.frameBits);
  const levels=QAM_LEVELS.get(bitsPerCarrier),axisBits=bitsPerCarrier/2;
  let previous = channel.differential ? channel.reference : null;
  let previousNoise = channel.referenceNoise;
  for (let i = 0; i < profile.dataSymbols; i++) {
    const received = spectrum(samples, training + (i + 2) * geometry.symbol, geometry.fftSize);
    const [phase, slope] = pilotPhase(received, channel, i, previous, geometry);
    const noiseFloor = nullNoise(received, geometry);
    const gain=levels?pilotGain(received,channel,i,geometry,phase,slope):1;
    geometry.data.forEach((bin, j) => {
      const [r, q] = matchedCarrier(received, previous || channel, bin);
      const angle = phase + slope * bin;
      const cos = Math.cos(angle), sin = Math.sin(angle);
      const floor = Math.max(channel.noise[bin], channel.power[bin] / (levels?10000:100));
      const noise = Math.max(noiseFloor, floor);
      let weight = 1 / noise;
      if (previous) {
        const priorNoise = Math.max(previousNoise, floor);
        const currentPower = received.real[bin] ** 2 + received.imag[bin] ** 2;
        const priorPower = previous.real[bin] ** 2 + previous.imag[bin] ** 2;
        weight = channel.power[bin] / (noise * priorPower + priorNoise * currentPower + noise * priorNoise);
      }
      const offset = i * slots + bitsPerCarrier * j;
      if(levels) {
        const power=Math.max(channel.power[bin],1e-12),scale=power*gain;
        const confidence=power*gain*gain/noise;
        qamMetrics((r*cos+q*sin)/scale,levels,axisBits,confidence,soft,offset);
        qamMetrics((q*cos-r*sin)/scale,levels,axisBits,confidence,soft,offset+axisBits);
      } else {
        soft[offset] = (r * cos + q * sin) * weight;
        if (bitsPerCarrier === 2) soft[offset + 1] = (q * cos - r * sin) * weight;
      }
    });
    if (previous) {
      previous = received;
      previousNoise = noiseFloor;
    }
  }
  const packet = decodeBits(soft, profile);
  const fields = view(packet);
  if (fields.getUint32(packet.length - 4, true) !== crc32(packet.subarray(0, packet.length - 4))) return null;
  const magic = fields.getUint32(0, true);
  const id = fields.getUint32(4, true);
  const known = profile.legacy && channel.differential ? getProfile(1, 1, 3, 3, 0) : profile;
  if(magic===TUNE_MAGIC&&profile.custom&&profile.short) {
    const rpc=parseTunePacket(packet);return rpc?{rpc}:null;
  }
  if (magic === MESSAGE_MAGIC && profile.custom && !profile.short) {
    const index = fields.getUint16(8, true), count = fields.getUint16(10, true);
    const length = fields.getUint16(12, true);
    if (!count || count > Math.ceil(16384/(profile.packetBytes-HEADER-4)) || index >= count || !length || length > profile.packetBytes-HEADER-4) return null;
    return {message: true, id, index, count, block: packet.slice(HEADER, HEADER + length)};
  }
  if (magic === CONTROL_MAGIC) {
    if (profile.legacy) return null;
    const frame = parseControl(packet);
    return frame ? Object.assign(frame, {id, profile: known}) : null;
  }
  if (profile.packetBytes !== PACKET || magic !== dataMagic(known)) return null;
  const index = fields.getUint16(8, true)+(magic===CUSTOM_MAGIC?packet[14]*65536:0);
  const count = fields.getUint16(10, true)+(magic===CUSTOM_MAGIC?packet[15]*65536:0);
  const length = fields.getUint16(12, true);
  if (!count || count > MAX_PACKETS || index >= count || !length || length > PAYLOAD ||
      (index < count - 1 && length !== PAYLOAD)) return null;
  return {id, index, count, block: packet.subarray(HEADER, HEADER + length), profile: known};
}

class Receiver {
  constructor(onPacket, expectedProfile = null) {
    this.onPacket = onPacket;
    this.expectedProfile = expectedProfile;
    this.chirp = expectedProfile?.chirp || chirp;
    this.chirpPower = this.chirp.reduce((sum, x, i) => sum + (i % 4 === 0 ? x * x : 0), 0);
    this.buffer = new Float32Array((expectedProfile?.frame || MAX_FRAME) + 32768);
    this.length = 0;
    this.cursor = 0;
    this.candidate = -1;
    this.profile = null;
    this.rejected = 0;
  }
  correlation(start) {
    let sum = 0, power = 0;
    for (let i = 0; i < CHIRP_SIZE; i += 4) {
      const x = this.buffer[start + i];
      sum += x * this.chirp[i];
      power += x * x;
    }
    return power > 1e-8 ? Math.abs(sum) / Math.sqrt(power * this.chirpPower) : 0;
  }
  push(samples) {
    // Callers supply small PCM chunks; keep just the unprocessed tail.
    if (this.length + samples.length > this.buffer.length) {
      const expanded = new Float32Array(this.length + samples.length + 32768);
      expanded.set(this.buffer.subarray(0, this.length)); this.buffer = expanded;
    }
    this.buffer.set(samples, this.length);
    this.length += samples.length;
    while (true) {
      if (this.candidate < 0) {
        if (this.cursor + CHIRP_SIZE + 64 > this.length) break;
        if (this.correlation(this.cursor) < 0.33) {
          this.cursor += 4;
          continue;
        }
        let best = 0;
        for (let i = Math.max(0, this.cursor - 16); i <= this.cursor + 64; i++) {
          const score = this.correlation(i);
          if (score <= best) continue;
          best = score;
          this.candidate = i;
        }
      }
      if (!this.profile) {
        if (this.expectedProfile) this.profile = this.expectedProfile;
        else {
          if (this.candidate + TRAINING + CONFIG_SAMPLES > this.length) break;
          this.profile = readConfig(this.buffer, this.candidate);
        }
      }
      if (this.candidate + this.profile.window > this.length) break;
      const packet = demodulatePacket(this.buffer, this.candidate, this.profile);
      if (packet) {
        this.cursor = this.candidate + this.profile.window;
        if (this.onPacket(packet)) return true;
      } else {
        this.cursor = this.candidate + 128;
        this.rejected++;
      }
      this.candidate = -1;
      this.profile = null;
    }
    const consumed = this.candidate < 0 ? Math.max(0, this.cursor - 16) : this.candidate;
    this.buffer.copyWithin(0, consumed, this.length);
    this.length -= consumed;
    this.cursor = Math.max(0, this.cursor - consumed);
    if (this.candidate >= 0) this.candidate -= consumed;
    return false;
  }
}

class FileAssembler {
  constructor() {
    this.transfers = new Map();
    this.completed = new Map();
  }
  isComplete(id, count) { return this.completed.get(id) === count; }
  accept(packet) {
    if (this.isComplete(packet.id, packet.count)) return null;
    let transfer = this.transfers.get(packet.id);
    if (!transfer) {
      if (this.transfers.size === 4) this.transfers.delete(this.transfers.keys().next().value);
      transfer = {
        blocks: new Map(), count: packet.count,
        chunkPackets: new Uint8Array(Math.ceil(packet.count / PACKETS_PER_CHUNK)),
        completeChunks: 0
      };
      this.transfers.set(packet.id, transfer);
    }
    if (transfer.count !== packet.count) return null;
    const chunk = Math.floor(packet.index / PACKETS_PER_CHUNK);
    const needed = Math.min(PACKETS_PER_CHUNK, transfer.count - chunk * PACKETS_PER_CHUNK);
    if (!transfer.blocks.has(packet.index)) {
      transfer.blocks.set(packet.index, packet.block);
      if (++transfer.chunkPackets[chunk] === needed) transfer.completeChunks++;
    }
    const result = {
      received: transfer.blocks.size, total: transfer.count,
      completeChunks: transfer.completeChunks, chunkPackets: transfer.chunkPackets
    };
    if (result.received !== result.total) return result;
    const last = transfer.blocks.get(transfer.count - 1);
    const recordLength=(transfer.count-1)*PAYLOAD+last.length;
    if (recordLength < FILE_HEADER) throw new Error('文件头不完整。');
    const prefix=new Uint8Array(Math.min(FILE_HEADER+MAX_NAME,recordLength));
    for(let i=0;i*PAYLOAD<prefix.length;i++)prefix.set(transfer.blocks.get(i).subarray(0,prefix.length-i*PAYLOAD),i*PAYLOAD);
    const fields = view(prefix);
    const nameLength = fields.getUint16(0, true);
    const size = fields.getUint32(2, true);
    const start = FILE_HEADER + nameLength;
    if (nameLength > MAX_NAME || size > MAX_FILE || start + size !== recordLength)throw new Error('文件校验失败。');
    const parts=[];let checksum=0;
    for(let i=0;i<transfer.count;i++) {
      const part=transfer.blocks.get(i).subarray(Math.max(0,start-i*PAYLOAD));
      if(part.length){checksum=crc32(part,checksum);parts.push(part);}
    }
    if(fields.getUint32(6,true)!==checksum)throw new Error('文件校验失败。');
    // Large receipts avoid allocating another contiguous full-file record.
    let content;
    if(size>8*1024*1024&&typeof Blob!=='undefined')content=new Blob(parts);
    else {content=new Uint8Array(size);let at=0;for(const part of parts){content.set(part,at);at+=part.length;}}
    this.transfers.delete(packet.id);
    if (this.completed.size === 4) this.completed.delete(this.completed.keys().next().value);
    this.completed.set(packet.id, packet.count);
    const name = new TextDecoder().decode(prefix.subarray(FILE_HEADER, start));
    return {...result, name: name.replace(/[\\/\u0000-\u001f\u007f]/g, '_') || 'received.bin', content};
  }

  // Report on one poll window: only packets the sender asked about are judged.
  windowStatus(id, start, size, polled) {
    const complete = this.completed.has(id);
    const transfer = this.transfers.get(id);
    const bitmap = new Uint8Array(Math.ceil(size / 8));
    let asked = 0, received = 0;
    for (let i = 0; i < size; i++) {
      if (!getBit(polled, i)) continue;
      asked++;
      if (complete || (transfer && transfer.blocks.has(start + i))) received++;
      else setBit(bitmap, i);
    }
    return {bitmap, asked, received};
  }
}

function transferCode(id) {
  return id.toString(16).toUpperCase().padStart(8, '0');
}

// Keeps chunk WAVs for the same named file compatible even if the sender reopens the page.
function transferId(record) {
  let hash = 0x811c9dc5;
  for (const byte of record) hash = Math.imul(hash ^ byte, 0x01000193);
  return hash >>> 0;
}

function chunkRanges(numbers) {
  const ranges = [];
  for (let i = 0; i < numbers.length; i++) {
    const first = numbers[i];
    while (numbers[i + 1] === numbers[i] + 1) i++;
    ranges.push(first === numbers[i] ? String(first) : first + '-' + numbers[i]);
  }
  return ranges.join(',');
}

function requestedChunks(input, transfer) {
  const total = Math.ceil(transfer.count / PACKETS_PER_CHUNK);
  if (!input) return Array.from({length: total}, (_, i) => i + 1);
  if (input.includes(':')) {
    const feedback = /^SC1-([0-9a-f]{8}):(.+)$/i.exec(input);
    if (!feedback) throw new Error('反馈码格式有误。请粘贴接收端生成的完整反馈码。');
    if (feedback[1].toUpperCase() !== transferCode(transfer.id)) {
      throw new Error('反馈码与当前文件不匹配。请选择原文件后再补发。');
    }
    input = feedback[2];
  }
  const selected = new Set();
  for (const range of input.replaceAll('，', ',').replaceAll('－', '-').split(',')) {
    const match = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(range.trim());
    if (!match) throw new Error('请输入分块编号，例如 2,5-7。');
    const first = Number(match[1]);
    const last = Number(match[2] ?? match[1]);
    if (first < 1 || last < first || last > total) {
      throw new Error('分块编号必须在 1–' + total + ' 范围内。');
    }
    for (let number = first; number <= last; number++) selected.add(number);
  }
  return [...selected].sort((a, b) => a - b);
}

function packetIndexes(chunks, count) {
  const indexes = [];
  for (const number of chunks) {
    const start = (number - 1) * PACKETS_PER_CHUNK;
    const end = Math.min(start + PACKETS_PER_CHUNK, count);
    for (let i = start; i < end; i++) indexes.push(i);
  }
  return indexes;
}


// Protocol v3 uses explicitly negotiated profiles; all preamble, training and payload
// carriers stay inside the requested band. Legacy self-describing WAVs still decode.
const customProfiles = new Map();
function validateSpec(value) {
  if (!value || typeof value !== 'object') throw new Error('调制参数缺失。');
  const {low, high, fft, cp, mode, fec} = value;
  if (![low, high, fft, cp, mode, fec].every(Number.isInteger) || low < 100 ||
      high > 22000 || low >= high || !FFT_SIZES.includes(fft) || cp < 0 || cp > 3 ||
      mode < 0 || mode >= MODES.length || fec < 0 || fec > 3) throw new Error('调制参数无效：频率需在 100–22000 Hz 内，且下限小于上限。');
  const bins = Math.floor(high * fft / RATE) - Math.ceil(low * fft / RATE) + 1;
  if (bins < 32) throw new Error('当前频带太窄，至少需要 32 个子载波；请加宽频带或增加 FFT 点数。');
  return {low, high, fft, cp, mode, fec};
}
function profileKey(spec, short = false, packetBytes = short ? SHORT_PACKET : PACKET) {
  const s = validateSpec(spec);
  return [s.low, s.high, s.fft, s.cp, s.mode, s.fec, packetBytes].join(':');
}
function customProfile(value, short = false, packetBytes = short ? SHORT_PACKET : PACKET) {
  if(![SHORT_PACKET,RPC_PACKET,PACKET].includes(packetBytes)||(short&&packetBytes!==SHORT_PACKET)||(!short&&packetBytes===SHORT_PACKET))throw new Error('帧长度无效。');
  const spec = validateSpec(value), key = profileKey(spec, short,packetBytes);
  if (customProfiles.has(key)) return customProfiles.get(key);
  const {low, high, fft: fftSize, cp, mode, fec} = spec;
  const spacing = RATE / fftSize, first = Math.ceil(low / spacing), last = Math.floor(high / spacing);
  const count = last - first + 1, pilotCount = Math.max(2, Math.round(count / 16));
  const pilots = Array.from({length: pilotCount}, (_, i) => first + Math.floor((i + 0.5) * count / pilotCount) - 1);
  const nulls = pilots.map(bin => bin + 1);
  const data = Array.from({length: count}, (_, i) => first + i).filter(bin => !pilots.includes(bin) && !nulls.includes(bin));
  const random = sequence(0x10a44c79);
  const signs = Float64Array.from({length: count}, () => random() & 1 ? -1 : 1);
  const prefix = fftSize * PREFIX_RATIOS[cp];
  const geometry = {fftSize, spacing, first, last, pilots, nulls, data, signs, prefix,
    symbol: fftSize + prefix, lead: Math.min(96, Math.floor(prefix / 4))};
  const steps = packetBytes * 8 + 6;
  const coding = codingPositions(steps, PUNCTURE[fec]);
  const bitsPerCarrier = BITS_PER_CARRIER[mode], slots = data.length * bitsPerCarrier;
  const dataSymbols = Math.ceil(coding.count / slots), frameBits = dataSymbols * slots;
  let interleave = 109; while (gcd(interleave, frameBits) !== 1) interleave += 2;
  const frame = TRAINING + (2 + dataSymbols) * geometry.symbol + TRAILING;
  if (frame / RATE > 30) throw new Error('当前参数单包超过 30 秒，请加宽频带或提高码率。');
  const sweep = Float32Array.from({length: CHIRP_SIZE}, (_, i) => {
    const t = i / RATE, from = short ? high : low, to = short ? low : high;
    return 0.32 * Math.sin(Math.PI * i / CHIRP_SIZE) ** 2 *
      Math.sin(2 * Math.PI * (from * t + (to - from) * t * i / (2 * CHIRP_SIZE)));
  });
  const p = {key, spec, custom: true, short, legacy: false, mode, fec, geometry, packetBytes, steps,
    coding, bitsPerCarrier, slots, dataSymbols, frameBits, interleave, frame, trainingStart: TRAINING,
    window: frame - TRAILING - geometry.lead, differential: mode===1||mode===3, chirp: sweep};
  // Bounded profile cache: requests can advertise arbitrary legal profiles.
  if (customProfiles.size >= 64) customProfiles.delete(customProfiles.keys().next().value);
  customProfiles.set(key, p);
  return p;
}
function transferProfiles(spec, adaptive) {
  const specs = [validateSpec(spec)];
  if (adaptive) {
    if(specs[0].mode>=4) {
      const modes=[7,6,5,4,2,0].filter(mode=>mode<specs[0].mode);
      for(const mode of modes)specs.push({...specs[0],cp:3,mode,fec:0});
    } else specs.push({...specs[0],fec:0},{...specs[0],cp:3,mode:specs[0].mode&1,fec:0});
  }
  return specs.map(s => customProfile(s));
}
function tunePacket(message) {
  if(!message.compact||message.error||message.ok===false)return null;
  const method=TUNE_METHODS.indexOf(message.method),response=message.type==='response';
  if(method<0||(!response&&message.type!=='request')||!Number.isInteger(message.v)||message.v<1||message.v>255||
    !/^[0-9a-f]{16}$/.test(message.sid)||!Number.isInteger(message.rid)||message.rid<0||message.rid>0xffffffff)throw new Error('探测消息无效。');
  const body=new Uint8Array(26),f=view(body);body[0]=message.v;body[1]=method;
  body[2]=(response?1:0)|(message.fast?2:0);
  f.setUint32(4,parseInt(message.sid.slice(0,8),16),true);f.setUint32(8,parseInt(message.sid.slice(8),16),true);
  const p=message.params||{},data=message.data||{};
  if(method===0) {
    const duplex=(response?data:p).duplex??'half';
    if(!['half','full'].includes(duplex))throw new Error('双工模式无效。');
    body[14]=duplex==='full'?1:0;
    body[15]=(response?data:p).noise?1:0;
  }
  if(response) {
    if(method===0){if(!Number.isInteger(data.maxFrequency)||data.maxFrequency<10000||data.maxFrequency>22000)throw new Error('频率能力无效。');f.setUint16(12,data.maxFrequency,true);}
    if(method===2||method===7){if(!Number.isInteger(data.received)||data.received<0||data.received>8)throw new Error('测试结果无效。');body[12]=data.received;}
  } else if(method===1) {
    const spec=validateSpec(p.spec),direction=['both','upload','download'].indexOf(p.direction??'both');
    if(![2,3,8].includes(p.count)||direction<0)throw new Error('测试包参数无效。');
    f.setUint16(12,spec.low,true);f.setUint16(14,spec.high,true);body[16]=FFT_SIZES.indexOf(spec.fft);
    body[17]=spec.cp;body[18]=spec.mode;body[19]=spec.fec;body[20]=p.count;body[21]=direction;
    if(!Number.isInteger(p.id)||p.id<0||p.id>0xffffffff)throw new Error('测试标识无效。');f.setUint32(22,p.id,true);
  } else if(method===2||method===7) {
    if(!Number.isInteger(p.id)||p.id<0||p.id>0xffffffff)throw new Error('测试标识无效。');f.setUint32(12,p.id,true);
  }
  return buildPacket(TUNE_MAGIC,message.rid,0,1,body,SHORT_PACKET);
}
function parseTunePacket(packet) {
  if(packet.length!==SHORT_PACKET)return null;const h=view(packet);
  if(h.getUint32(0,true)!==TUNE_MAGIC||h.getUint32(SHORT_PACKET-4,true)!==crc32(packet.subarray(0,SHORT_PACKET-4))||
    h.getUint16(8,true)!==0||h.getUint16(10,true)!==1||h.getUint16(12,true)!==26)return null;
  const b=packet.subarray(HEADER),f=view(b),method=TUNE_METHODS[b[1]];
  if(!b[0]||!method||(b[2]&~3)||b[3])return null;
  const sid=[f.getUint32(4,true),f.getUint32(8,true)].map(n=>n.toString(16).padStart(8,'0')).join('');
  const m={v:b[0],type:b[2]&1?'response':'request',sid,rid:h.getUint32(4,true),method,compact:true,fast:Boolean(b[2]&2)};
  if(m.type==='response') {
    m.ok=true;m.data=method==='TUNE_BEGIN'?{maxFrequency:f.getUint16(12,true)}:
      method==='TUNE_PREPARE'?{ready:true}:['TUNE_DOWN','TUNE_RESULT'].includes(method)?{sent:true,received:b[12]}:method==='CLOSE'?{closing:true}:{closed:true};
  } else {
    m.params={};
    if(method==='TUNE_PREPARE') {
      try{m.params.spec=validateSpec({low:f.getUint16(12,true),high:f.getUint16(14,true),fft:FFT_SIZES[b[16]],cp:b[17],mode:b[18],fec:b[19]});}catch{return null;}
      if(![2,3,8].includes(b[20])||b[21]>2)return null;
      Object.assign(m.params,{count:b[20],direction:['both','upload','download'][b[21]],id:f.getUint32(22,true)});
    } else if(['TUNE_DOWN','TUNE_RESULT'].includes(method))m.params.id=f.getUint32(12,true);
  }
  if(method==='TUNE_BEGIN') {
    if(b[14]>1||b[15]>1)return null;
    const data=m.type==='response'?m.data:m.params;
    if(b[14])data.duplex='full';if(b[15])data.noise=true;
  }
  return m;
}
function rpcPackets(message,packetBytes=PACKET) {
  if(![RPC_PACKET,PACKET].includes(packetBytes))throw new Error('请求帧长度无效。');
  const bytes = new TextEncoder().encode(JSON.stringify(message));
  if (!bytes.length || bytes.length > 16384) throw new Error('请求过长。');
  const payload=packetBytes-HEADER-4,count = Math.ceil(bytes.length / payload), id = randomId();
  return Array.from({length: count}, (_, index) => buildPacket(MESSAGE_MAGIC, id, index, count,
    bytes.subarray(index * payload, (index + 1) * payload),packetBytes));
}
function randomId() {
  if (globalThis.crypto?.getRandomValues) return crypto.getRandomValues(new Uint32Array(1))[0];
  return Math.floor(Math.random() * 0x100000000);
}
class MessageAssembler {
  constructor() { this.pending = new Map(); this.done = new Map(); }
  accept(packet) {
    const now = Date.now();
    for (const [id, value] of this.pending) if (now - value.at > 120000) this.pending.delete(id);
    for (const [id, at] of this.done) if (now - at > 120000) this.done.delete(id);
    if (this.done.has(packet.id)) return null;
    if (!this.pending.has(packet.id)) {
      if (this.pending.size >= 8) this.pending.delete(this.pending.keys().next().value);
      this.pending.set(packet.id, {at: now, count: packet.count, parts: new Map()});
    }
    const item = this.pending.get(packet.id);
    if (item.count !== packet.count) return null;
    item.parts.set(packet.index, packet.block);
    if (item.parts.size !== item.count) return null;
    const bytes = new Uint8Array([...item.parts.values()].reduce((sum, b) => sum + b.length, 0));
    let offset = 0;
    for (let i = 0; i < item.count; i++) { bytes.set(item.parts.get(i), offset); offset += item.parts.get(i).length; }
    this.pending.delete(packet.id);
    if (this.done.size >= 64) this.done.delete(this.done.keys().next().value);
    this.done.set(packet.id, now);
    try { return JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes)); } catch { return null; }
  }
}

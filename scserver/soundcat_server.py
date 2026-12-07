#!/usr/bin/env python3
"""Standalone SoundCat server for Windows and Linux; requires only NumPy.

Run without arguments for silent background operation, or use -v for the
foreground dashboard. Files and settings are stored beside this script.
"""

from collections import OrderedDict
from functools import lru_cache
from pathlib import Path
import argparse
import contextlib
import ctypes as C
import ctypes.util
import errno
import hashlib
import io
import json
import math
import os
import queue
import re
import secrets
import select
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import zlib

try:
    import numpy as np
except ModuleNotFoundError as error:
    if error.name != 'numpy':
        raise
    np = None


# OFDM modem and wire format

RATE = 48000
PAYLOAD = 1024
PACKET = 1044
SHORT_PACKET = 64
RPC_PACKET = 192
MAX_FILE = 0xffffffff
MAX_PACKETS = math.ceil((MAX_FILE + 522) / PAYLOAD)
CHUNK = 16
TRAINING = 1792
PREFIXES = (1 / 8, 1 / 4, 3 / 8, 1 / 2, 1 / 16, 1 / 32)
MODES = {0: 'bpsk', 2: 'qpsk', 4: '16-qam', 5: '64-qam',
         6: '256-qam', 7: '1024-qam', 8: '4096-qam'}
BITS = {0: 1, 2: 2, 4: 4, 5: 6, 6: 8, 7: 10, 8: 12}
FEC = ('1/2', '2/3', '3/4', '5/6')
PUNCTURE = ((1, 1), (1, 1, 1, 0), (1, 1, 1, 0, 0, 1),
            (1, 1, 1, 0, 0, 1, 1, 0, 0, 1))
DATA_MAGIC = 0x35544353
MESSAGE_MAGIC = 0x33524353
CONTROL_MAGIC = 0x31434353
TUNE_MAGIC = 0x39544353
METHODS = ('TUNE_BEGIN', 'TUNE_PREPARE', 'TUNE_DOWN', 'CLOSE', 'ABORT',
           'CLOSE_ACK', 'CLOSE_FIN', 'TUNE_RESULT', 'ABORT_FIN', 'ABORT_ACK')
CONTACT = dict(low=2000, high=8000, fft=2048, cp=3, mode=0, fec=0)
# Build this small table once, including on Python versions before int.bit_count.
BRANCH = np.array([(bin(i & 0o171).count('1') % 2) * 2 +
                   bin(i & 0o133).count('1') % 2 for i in range(128)]) if np is not None else None


def random_bytes(seed, count):
    for _ in range(count):
        seed ^= (seed << 13) & 0xffffffff
        seed ^= seed >> 17
        seed ^= (seed << 5) & 0xffffffff
        yield seed & 255


def validate_spec(spec):
    if not isinstance(spec, dict):
        raise ValueError('Missing modulation profile.')
    keys = ('low', 'high', 'fft', 'cp', 'mode', 'fec')
    if any(type(spec.get(k)) is not int for k in keys):
        raise ValueError('Profile values must be integers.')
    low, high, fft, cp, mode, fec = (spec[k] for k in keys)
    if not (100 <= low < high <= 22000 and fft in (512, 1024, 2048, 4096)
            and 0 <= cp < len(PREFIXES) and mode in MODES and 0 <= fec < 4):
        raise ValueError('Invalid modulation profile.')
    if math.floor(high * fft / RATE) - math.ceil(low * fft / RATE) + 1 < 32:
        raise ValueError('The frequency band must contain at least 32 carriers.')
    return {k: spec[k] for k in keys}


def profile(spec, packet_bytes=PACKET):
    return _profile(tuple(validate_spec(spec).values()), packet_bytes)


@lru_cache(maxsize=64)
def _profile(values, packet_bytes):
    return Profile(dict(zip(('low', 'high', 'fft', 'cp', 'mode', 'fec'), values)), packet_bytes)


class Profile:
    def __init__(self, spec, packet_bytes):
        if packet_bytes not in (PACKET, SHORT_PACKET, RPC_PACKET):
            raise ValueError('Invalid frame size.')
        self.spec, self.packet_bytes = spec, packet_bytes
        self.key = tuple(spec.values()) + (packet_bytes,)
        self.n = spec['fft']
        self.prefix = int(self.n * PREFIXES[spec['cp']])
        self.symbol = self.n + self.prefix
        self.lead = min(96, self.prefix // 4)
        self.first = math.ceil(spec['low'] * self.n / RATE)
        self.last = math.floor(spec['high'] * self.n / RATE)
        count = self.last - self.first + 1
        pilot_count = max(2, math.floor(count / 16 + .5))
        self.pilots = np.array([self.first + math.floor((i + .5) * count / pilot_count) - 1
                                for i in range(pilot_count)])
        self.nulls = self.pilots + 1
        self.data = np.array(sorted(set(range(self.first, self.last + 1)) -
                                    set(self.pilots) - set(self.nulls)))
        self.signs = np.array([(-1 if x & 1 else 1)
                               for x in random_bytes(0x10a44c79, count)])
        self.bits = BITS[spec['mode']]
        self.slots = len(self.data) * self.bits
        self.steps = packet_bytes * 8 + 6
        mask = np.resize(PUNCTURE[spec['fec']], self.steps * 2).astype(bool)
        self.positions = np.full(self.steps * 2, -1, dtype=np.int32)
        self.positions[mask] = np.arange(mask.sum())
        self.symbols = math.ceil(mask.sum() / self.slots)
        self.frame_bits = self.symbols * self.slots
        self.interleave = 109
        while math.gcd(self.interleave, self.frame_bits) != 1:
            self.interleave += 2
        self.positions[mask] = self.positions[mask] * self.interleave % self.frame_bits
        self.frame = TRAINING + (2 + self.symbols) * self.symbol + 1024
        self.window = self.frame - 1024 - self.lead
        if self.frame > 30 * RATE:
            raise ValueError('A packet exceeds 30 seconds; widen the band or raise the rate.')
        i = np.arange(1024)
        low, high = spec['low'], spec['high']
        if packet_bytes == SHORT_PACKET:
            low, high = high, low
        self.chirp = (.32 * np.sin(np.pi * i / 1024) ** 2 *
                      np.sin(2 * np.pi * (low * i / RATE + (high - low) * i * i / (2 * RATE * 1024)))).astype(np.float32)
        bins = np.zeros(self.n // 2 + 1, dtype=complex)
        used = np.concatenate((self.data, self.pilots))
        bins[used] = self.signs[used - self.first]
        self.training = np.fft.irfft(bins, n=self.n)
        self.gain = 5 * (self.n / 1024) * math.sqrt(120 / len(used))
        self.levels = None
        if self.bits >= 4:
            order = 1 << (self.bits // 2)
            self.levels = np.empty(order)
            for j in range(order):
                self.levels[j ^ (j >> 1)] = (2 * j + 1 - order) / math.sqrt(2 * (order * order - 1) / 3)


def transfer_profiles(spec, adaptive):
    specs = [validate_spec(spec)]
    if adaptive:
        if spec['mode'] >= 4:
            specs += [dict(spec, cp=3, mode=m, fec=0) for m in (7, 6, 5, 4, 2, 0) if m < spec['mode']]
        else:
            specs += [dict(spec, fec=0), dict(spec, cp=3, mode=0, fec=0)]
    return [profile(s) for s in specs]


def encode_bits(packet, p):
    bits = np.unpackbits(np.frombuffer(packet, dtype=np.uint8))
    encoded = np.zeros(p.frame_bits, dtype=np.uint8)
    state = 0
    for i in range(p.steps):
        register = (state << 1) | (int(bits[i]) if i < len(bits) else 0)
        state = register & 63
        a, b = p.positions[2 * i:2 * i + 2]
        if a >= 0:
            encoded[a] = BRANCH[register] >> 1
        if b >= 0:
            encoded[b] = BRANCH[register] & 1
    return encoded


def decode_bits(soft, p):
    metrics = np.append(soft, 0)[p.positions].reshape(-1, 2)
    previous = np.full(64, -np.inf)
    previous[0] = 0
    path = np.empty((p.steps, 64), dtype=np.uint8)
    lower = np.arange(64) >> 1
    upper = lower + 32
    b0, b1 = BRANCH[:64], BRANCH[64:]
    for i, (a, b) in enumerate(metrics):
        scores = np.array((a + b, a - b, b - a, -a - b))
        lo, hi = previous[lower] + scores[b0], previous[upper] + scores[b1]
        choose = hi > lo
        previous = np.maximum(lo, hi)
        path[i] = lower + choose * 32
    decoded = np.empty(p.steps, dtype=np.uint8)
    state = 0
    for i in range(p.steps - 1, -1, -1):
        decoded[i] = state & 1
        state = path[i, state]
    return np.packbits(decoded[:p.packet_bytes * 8]).tobytes()


def build_packet(magic, id, index, count, block, packet_bytes=PACKET):
    limit = MAX_PACKETS if magic == DATA_MAGIC else 65535
    if not (0 <= index <= limit and 1 <= count <= limit and len(block) <= packet_bytes - 20):
        raise ValueError('Invalid packet bounds.')
    out = bytearray(packet_bytes)
    struct.pack_into('<IIHHH', out, 0, magic, id, index & 65535, count & 65535, len(block))
    if magic == DATA_MAGIC:
        out[14:16] = bytes((index >> 16, count >> 16))
    out[16:16 + len(block)] = block
    struct.pack_into('<I', out, packet_bytes - 4, zlib.crc32(out[:-4]))
    return bytes(out)


def control_packet(frame):
    start, size, count = (frame[k] for k in ('start', 'size', 'count'))
    received = frame.get('received', 0)
    if not (0 <= start < count <= MAX_PACKETS and 1 <= size <= 256
            and start + size <= count and 0 <= received <= size):
        raise ValueError('Invalid control window.')
    body = bytearray(44)
    body[0:2] = bytes((('poll', 'report', 'complete', 'ack', 'reject').index(frame['kind']) + 1, 3))
    struct.pack_into('<H', body, 2, frame['seq'])
    body[4:7] = start.to_bytes(3, 'little')
    struct.pack_into('<H', body, 7, size)
    body[9:12] = count.to_bytes(3, 'little')
    bitmap = bytes(frame['bitmap'])
    if len(bitmap) != math.ceil(size / 8):
        raise ValueError('Invalid control bitmap.')
    body[12:12 + len(bitmap)] = bitmap
    out = bytearray(build_packet(CONTROL_MAGIC, frame['id'], frame['seq'], size, body, SHORT_PACKET))
    out[14:16] = bytes((1 | ((received >> 8) << 1), received & 255))
    struct.pack_into('<I', out, 60, zlib.crc32(out[:60]))
    return bytes(out)


def compact_packet(m):
    if not m.get('compact') or m.get('ok') is False or m.get('error'):
        return None
    method = METHODS.index(m['method'])
    response = m['type'] == 'response'
    body = bytearray(26)
    body[:3] = bytes((m['v'], method, int(response) | (int(bool(m.get('fast'))) << 1)))
    struct.pack_into('<II', body, 4, int(m['sid'][:8], 16), int(m['sid'][8:], 16))
    data = m.get('data', {}) if response else m.get('params', {})
    if method == 0:
        body[14] = int(data.get('duplex', 'half') == 'full')
    if response:
        if method == 0:
            struct.pack_into('<H', body, 12, data['maxFrequency'])
        elif method in (2, 7):
            body[12] = data['received']
    elif method == 1:
        s = validate_spec(data['spec'])
        struct.pack_into('<HHBBBBBBI', body, 12, s['low'], s['high'],
                         (512, 1024, 2048, 4096).index(s['fft']), s['cp'], s['mode'], s['fec'],
                         data['count'], ('both', 'upload', 'download').index(data.get('direction', 'both')), data['id'])
    elif method in (2, 7):
        struct.pack_into('<I', body, 12, data['id'])
    return build_packet(TUNE_MAGIC, m['rid'], 0, 1, body, SHORT_PACKET)


def parse_compact(raw):
    b = raw[16:42]
    if len(raw) != 64 or struct.unpack_from('<HHH', raw, 8) != (0, 1, 26):
        return None
    if not b[0] or b[1] >= len(METHODS) or b[2] & ~3 or b[3]:
        return None
    method = METHODS[b[1]]
    a, c = struct.unpack_from('<II', b, 4)
    m = dict(v=b[0], type='response' if b[2] & 1 else 'request', sid=f'{a:08x}{c:08x}',
             rid=struct.unpack_from('<I', raw, 4)[0], method=method, compact=True, fast=bool(b[2] & 2))
    d = {}
    if m['type'] == 'response':
        m['ok'] = True
        if method == 'TUNE_BEGIN':
            d = dict(maxFrequency=struct.unpack_from('<H', b, 12)[0])
        elif method == 'TUNE_PREPARE':
            d = dict(ready=True)
        elif method in ('TUNE_DOWN', 'TUNE_RESULT'):
            d = dict(sent=True, received=b[12])
        else:
            d = {'closing' if method == 'CLOSE' else 'closed': True}
        m['data'] = d
    else:
        if method == 'TUNE_PREPARE':
            if b[16] > 3 or b[20] not in (1, 2, 3, 4, 8) or b[21] > 2:
                return None
            d = dict(spec=validate_spec(dict(low=int.from_bytes(b[12:14], 'little'),
                     high=int.from_bytes(b[14:16], 'little'), fft=(512, 1024, 2048, 4096)[b[16]],
                     cp=b[17], mode=b[18], fec=b[19])), count=b[20],
                     direction=('both', 'upload', 'download')[b[21]], id=int.from_bytes(b[22:26], 'little'))
        elif method in ('TUNE_DOWN', 'TUNE_RESULT'):
            d = dict(id=int.from_bytes(b[12:16], 'little'))
        m['params'] = d
    if method == 'TUNE_BEGIN':
        if b[14] > 1 or b[15] > 1:
            return None
        if b[14]:
            d['duplex'] = 'full'
    return m


def rpc_packets(message):
    data = json.dumps(message, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    if not 0 < len(data) <= 16384:
        raise ValueError('RPC message exceeds 16 KiB.')
    count, id = math.ceil(len(data) / 172), secrets.randbits(32)
    return [build_packet(MESSAGE_MAGIC, id, i, count, data[i * 172:(i + 1) * 172], RPC_PACKET)
            for i in range(count)]


def modulate(raw, p):
    out = np.zeros(p.frame, dtype=np.float32)
    out[:1024] = p.chirp

    def put(at, values):
        out[at:at + p.symbol] = np.concatenate((values[-p.prefix:], values)) * p.gain

    put(TRAINING, p.training)
    put(TRAINING + p.symbol, p.training)
    bits = encode_bits(raw, p).reshape(p.symbols, len(p.data), p.bits)
    for i, row in enumerate(bits):
        bins = np.zeros(p.n // 2 + 1, dtype=complex)
        bins[p.pilots] = 1 - 2 * ((i + np.arange(len(p.pilots))) % 2)
        if p.levels is not None:
            axis = p.bits // 2
            weights = 1 << np.arange(axis - 1, -1, -1)
            bins[p.data] = p.levels[row[:, :axis] @ weights] + 1j * p.levels[row[:, axis:] @ weights]
        else:
            signed = 1 - 2 * row.astype(float)
            bins[p.data] = signed[:, 0] if p.bits == 1 else (signed[:, 0] + 1j * signed[:, 1]) / math.sqrt(2)
        put(TRAINING + (i + 2) * p.symbol, np.fft.irfft(bins, n=p.n))
    return out


def parse_packet(raw, p):
    if len(raw) != p.packet_bytes or zlib.crc32(raw[:-4]) != int.from_bytes(raw[-4:], 'little'):
        return None
    magic, id, index, count, length = struct.unpack_from('<IIHHH', raw)
    if magic == TUNE_MAGIC and p.packet_bytes == SHORT_PACKET:
        try:
            m = parse_compact(raw)
            return {'rpc': m} if m else None
        except (ValueError, KeyError, IndexError):
            return None
    if magic == CONTROL_MAGIC and p.packet_bytes == SHORT_PACKET:
        b = raw[16:60]
        if b[0] not in range(1, 6) or b[1] != 3:
            return None
        seq = int.from_bytes(b[2:4], 'little')
        start, size, total = int.from_bytes(b[4:7], 'little'), int.from_bytes(b[7:9], 'little'), int.from_bytes(b[9:12], 'little')
        received = raw[15] + ((raw[14] >> 1) & 1) * 256
        if not (0 < size <= 256 and start + size <= total <= MAX_PACKETS and
                index == seq and count == size and received <= size and length == 44):
            return None
        bitmap = b[12:12 + math.ceil(size / 8)]
        kind = ('poll', 'report', 'complete', 'ack', 'reject')[b[0] - 1]
        if kind == 'complete' and any(bitmap):
            return None
        if kind in ('ack', 'reject') and (size != 1 or seq != (start & 65535) or any(bitmap) or received != (kind == 'ack')):
            return None
        return dict(control=True, short=True, kind=kind, id=id, seq=seq, start=start,
                    size=size, count=total, received=received, bitmap=bitmap)
    if magic == DATA_MAGIC and p.packet_bytes == PACKET:
        index += raw[14] * 65536
        count += raw[15] * 65536
        if not (0 <= index < count <= MAX_PACKETS and 0 < length <= PAYLOAD
                and (index == count - 1 or length == PAYLOAD)):
            return None
    elif magic == MESSAGE_MAGIC and p.packet_bytes != SHORT_PACKET:
        if not (0 <= index < count <= math.ceil(16384 / (p.packet_bytes - 20)) and 0 < length <= p.packet_bytes - 20):
            return None
    else:
        return None
    return dict(id=id, index=index, count=count, block=raw[16:16 + length],
                message=magic == MESSAGE_MAGIC, profile=p)


def demodulate(samples, start, p):
    training = start + TRAINING + p.prefix - p.lead

    def fft(at):
        return np.fft.rfft(samples[at:at + p.n])

    a, b = fft(training), fft(training + p.symbol)
    channel = np.zeros(len(a), dtype=complex)
    channel[p.first:p.last + 1] = (a[p.first:p.last + 1] + b[p.first:p.last + 1]) * p.signs / 2
    power = np.abs(channel) ** 2
    noise = np.maximum((np.mean(abs(a[p.nulls]) ** 2) + np.mean(abs(b[p.nulls]) ** 2)) / 2,
                       abs(a - b) ** 2 / 2)
    noise = np.maximum(noise, 1e-12)
    soft = np.empty((p.symbols, len(p.data), p.bits), dtype=np.float32)
    for i in range(p.symbols):
        received = fft(training + (i + 2) * p.symbol)
        matched = received * np.conj(channel)
        weights = np.minimum(100, power[p.pilots] / noise[p.pilots])
        good = weights >= 2
        pilot_sign = 1 - 2 * ((i + np.arange(len(p.pilots))) % 2)
        phase = slope = 0.
        if good.any():
            x = p.pilots[good].astype(float)
            y = np.unwrap(np.angle(matched[p.pilots][good] * pilot_sign[good]))
            w = weights[good]
            xm, ym = np.average(x, weights=w), np.average(y, weights=w)
            denominator = np.sum(w * (x - xm) ** 2)
            slope = np.sum(w * (x - xm) * (y - ym)) / denominator if denominator > 0 else 0
            phase = ym - slope * xm
        corrected = matched * np.exp(-1j * (phase + slope * np.arange(len(matched))))
        floor = np.maximum(noise[p.data], power[p.data] / (10000 if p.levels is not None else 100))
        floor = np.maximum(floor, np.mean(abs(received[p.nulls]) ** 2))
        if p.levels is None:
            soft[i, :, 0] = corrected[p.data].real / floor
            if p.bits == 2:
                soft[i, :, 1] = corrected[p.data].imag / floor
        else:
            gain = 1.
            if good.any():
                gain = np.clip(np.sum(pilot_sign[good] * corrected[p.pilots][good].real) /
                               np.sum(power[p.pilots][good]), .001, 100)
            values = corrected[p.data] / (np.maximum(power[p.data], 1e-12) * gain)
            confidence = power[p.data] * gain * gain / floor
            axis = p.bits // 2
            for offset, v in ((0, values.real), (axis, values.imag)):
                distances = (v[:, None] - p.levels) ** 2
                for bit in range(axis):
                    mask = (np.arange(len(p.levels)) & (1 << (axis - bit - 1))) != 0
                    soft[i, :, offset + bit] = (distances[:, mask].min(axis=1) -
                                               distances[:, ~mask].min(axis=1)) * confidence
    return parse_packet(decode_bits(soft.ravel(), p), p)


class Receiver:
    """Bounded streaming synchronizer for one negotiated custom profile."""
    def __init__(self, p):
        self.profile = p
        self.buffer = np.empty(0, dtype=np.float32)
        self.cursor = 0
        self.candidate = None
        self.reference = p.chirp[::4].astype(float)
        self.power = self.reference @ self.reference

    def correlation(self, at):
        x = self.buffer[at:at + 1024:4].astype(float)
        return abs(x @ self.reference) / math.sqrt(max(1e-20, (x @ x) * self.power))

    def push(self, samples):
        self.buffer = np.concatenate((self.buffer, samples))
        found = []
        while True:
            if self.candidate is None:
                if self.cursor + 1088 > len(self.buffer):
                    break
                # Search every fourth sample using vectorized correlation.
                end = len(self.buffer) - 1088
                down = self.buffer[self.cursor:end + 1024:4].astype(float)
                sums = np.correlate(down, self.reference, mode='valid')
                energy = np.concatenate(([0.], np.cumsum(down * down)))
                energy = energy[256:] - energy[:-256]
                score = abs(sums) / np.sqrt(np.maximum(1e-20, energy * self.power))
                hits = np.flatnonzero(score >= .33)
                if not len(hits):
                    self.cursor += len(score) * 4
                    break
                at = self.cursor + int(hits[0]) * 4
                self.candidate = max(range(max(0, at - 16), at + 65), key=self.correlation)
            if self.candidate + self.profile.window > len(self.buffer):
                break
            packet = demodulate(self.buffer, self.candidate, self.profile)
            self.cursor = self.candidate + (self.profile.window if packet else 128)
            self.candidate = None
            if packet:
                found.append(packet)
        consumed = max(0, self.cursor - 16) if self.candidate is None else self.candidate
        self.buffer = self.buffer[consumed:].copy()
        self.cursor = max(0, self.cursor - consumed)
        if self.candidate is not None:
            self.candidate -= consumed
        return found


class MessageAssembler:
    def __init__(self):
        self.pending = {}
        self.done = {}

    def accept(self, packet):
        now = time.monotonic()
        self.pending = {k: v for k, v in self.pending.items() if now - v[0] < 120}
        self.done = {k: v for k, v in self.done.items() if now - v < 120}
        id = packet['id']
        if id in self.done:
            return None
        if id not in self.pending:
            if len(self.pending) >= 8:
                del self.pending[next(iter(self.pending))]
            self.pending[id] = (now, packet['count'], {})
        _, count, parts = self.pending[id]
        if count != packet['count']:
            return None
        parts[packet['index']] = packet['block']
        if len(parts) != count:
            return None
        del self.pending[id]
        if len(self.done) >= 64:
            del self.done[next(iter(self.done))]
        self.done[id] = now
        try:
            raw = b''.join(parts[i] for i in range(count))
            return json.loads(raw) if len(raw) <= 16384 else None
        except (ValueError, UnicodeError):
            return None


def requested_chunks(text, id, count):
    total = math.ceil(count / CHUNK)
    if not text:
        return range(1, total + 1)
    if ':' in text:
        match = re.fullmatch(r'SC1-([0-9a-f]{8}):(.+)', text, re.I)
        if not match or int(match[1], 16) != id:
            raise ValueError('Feedback code does not match this file.')
        text = match[2]
    selected = set()
    for item in text.split(','):
        match = re.fullmatch(r'\s*(\d+)(?:\s*-\s*(\d+))?\s*', item)
        if not match:
            raise ValueError('Use a feedback code or chunk ranges such as 2,5-7.')
        first, last = int(match[1]), int(match[2] or match[1])
        if not 1 <= first <= last <= total:
            raise ValueError(f'Chunk numbers must be between 1 and {total}.')
        selected.update(range(first, last + 1))
    return sorted(selected)


def chunk_ranges(numbers):
    result = []
    first = last = None
    for n in numbers:
        if last is not None and n != last + 1:
            result.append(str(first) if first == last else f'{first}-{last}')
            first = None
        if first is None:
            first = n
        last = n
    if first is not None:
        result.append(str(first) if first == last else f'{first}-{last}')
    return ','.join(result)


# File records and receive storage

def validate_name(name):
    if (not isinstance(name, str) or not name or len(name.encode('utf-8')) > 512
            or name in ('.', '..') or re.search(r'[\\/\x00-\x1f\x7f]', name)):
        raise ValueError('Invalid file name.')
    return name


def disk_name(name):
    """Preserve ordinary names while making received names portable on Windows."""
    validate_name(name)
    name = re.sub(r'[<>:"|?*]', '_', name).rstrip(' .') or 'received.bin'
    if name.split('.')[0].upper() in {'CON', 'PRN', 'AUX', 'NUL',
                                       *(f'COM{i}' for i in range(1, 10)),
                                       *(f'LPT{i}' for i in range(1, 10))}:
        name = '_' + name
    # Leave room for a collision suffix on common 255-byte filesystems.
    while len(name.encode('utf-8')) > 220:
        name = name[:-1]
    return name


def transfer_id(header):
    value = 0x811c9dc5
    for b in header:
        value = ((value ^ b) * 0x01000193) & 0xffffffff
    return value


def start_offset(block, count):
    if type(block) is not int or not 1 <= block <= math.ceil(count / CHUNK):
        raise ValueError('Start block is outside this file. Blocks are numbered from 1.')
    return (block - 1) * CHUNK


class Record:
    def __init__(self, source, name=None):
        self.path = Path(source) if not hasattr(source, 'read') else None
        self.file = self.path.open('rb') if self.path else source
        try:
            self.name = validate_name(name or self.path.name)
            self.file.seek(0, os.SEEK_END)
            self.size = self.file.tell()
            if not 0 <= self.size <= MAX_FILE:
                raise ValueError('Files must be smaller than 4 GiB.')
            self.file.seek(0)
            crc = 0
            while data := self.file.read(1024 * 1024):
                crc = zlib.crc32(data, crc)
            encoded = self.name.encode('utf-8')
            self.header = struct.pack('<HII', len(encoded), self.size, crc) + encoded
            self.checksum = crc
            self.length = len(self.header) + self.size
            self.count = math.ceil(self.length / PAYLOAD)
            self.id = transfer_id(self.header)
            self.stamp = self._stamp()
        except BaseException:
            self.close()
            raise

    @classmethod
    def from_bytes(cls, name, content):
        return cls(io.BytesIO(content), name)

    def _stamp(self):
        if self.path:
            stat = os.fstat(self.file.fileno())
            return stat.st_size, stat.st_mtime_ns
        return None

    def block(self, index):
        if not 0 <= index < self.count:
            raise ValueError('Invalid packet index.')
        if self._stamp() != self.stamp:
            raise ValueError('Source file changed during transmission.')
        at, end = index * PAYLOAD, min(self.length, (index + 1) * PAYLOAD)
        prefix = self.header[at:min(end, len(self.header))] if at < len(self.header) else b''
        self.file.seek(max(0, at - len(self.header)))
        result = prefix + self.file.read(end - at - len(prefix))
        if len(result) != end - at:
            raise ValueError('Source file was truncated during transmission.')
        return result

    def info(self, id=None):
        return dict(id=self.id if id is None else id, name=self.name, size=self.size, count=self.count,
                    checksum=self.checksum)

    def close(self):
        self.file.close()


class DirectoryFiles:
    def __init__(self, root):
        self.root = Path(root).resolve()
        self.incoming, self.outgoing = self.root / 'in', self.root / 'out'
        self.incoming.mkdir(exist_ok=True)
        self.outgoing.mkdir(exist_ok=True)

    def list(self):
        entries = []
        for path in sorted(self.outgoing.iterdir(), key=lambda p: p.name):
            if path.is_symlink() or not path.is_file():
                continue
            validate_name(path.name)
            stat = path.stat()
            if stat.st_size > MAX_FILE:
                continue
            entries.append(dict(path=path.name, name=path.name, size=stat.st_size,
                                modified=stat.st_mtime_ns // 1000000, available=True))
        if len(entries) > 10000:
            raise ValueError('The out directory contains more than 10000 files.')
        return entries

    def record(self, name):
        validate_name(name)
        path = self.outgoing / name
        if path.is_symlink() or not path.is_file() or path.resolve().parent != self.outgoing.resolve():
            raise ValueError('The requested file is not available in out/.')
        return Record(path)


class Assembly:
    """Store packets on disk and keep only a small presence bitmap in memory."""
    def __init__(self, directory, id, count, expected=None, *, retain=False, start_block=1):
        if not 1 <= count <= MAX_PACKETS:
            raise ValueError('Invalid packet count.')
        self.directory = Path(directory)
        self.id, self.count, self.expected = id, count, expected
        self.seen = bytearray(count)
        self.received = 0
        self.last_size = None
        self.result = None
        self.prefix = 0
        self.saved_prefix = -1
        self.record_path = self.checkpoint_path = None
        self.retained = retain
        offset = start_offset(start_block, count)
        if retain:
            if not expected or type(expected.get('checksum')) is not int or not 0 <= expected['checksum'] <= 0xffffffff:
                raise ValueError('A file checksum is required for resume.')
            self.identity = {k: expected[k] for k in ('name', 'size', 'count', 'checksum')}
            key = hashlib.sha256(json.dumps(self.identity, sort_keys=True).encode('ascii')).hexdigest()
            cache = self.directory / '.soundcat-partials'
            if cache.is_symlink():
                raise ValueError('The partial-file directory must not be a symbolic link.')
            cache.mkdir(exist_ok=True)
            self.record_path, self.checkpoint_path = cache / (key + '.record'), cache / (key + '.json')
            if self.record_path.is_symlink() or self.checkpoint_path.is_symlink():
                raise ValueError('Partial-file records must not be symbolic links.')
            if offset:
                try:
                    if self.checkpoint_path.stat().st_size > 4096:
                        raise ValueError('Invalid checkpoint.')
                    checkpoint = json.loads(self.checkpoint_path.read_text(encoding='ascii'))
                    prefix = checkpoint.get('prefix')
                    if (checkpoint.get('file') != self.identity or type(prefix) is not int
                            or not offset <= prefix < count or self.record_path.stat().st_size < offset * PAYLOAD):
                        raise ValueError('Missing prefix data.')
                    self.file = self.record_path.open('r+b')
                    try:
                        self._check_prefix()
                        self.file.truncate(offset * PAYLOAD)
                    except BaseException:
                        self.file.close()
                        raise
                except (OSError, ValueError, UnicodeError) as error:
                    raise ValueError('No matching complete prefix for this start block. Select an earlier block or start from block 1.') from error
                self.seen[:offset] = b'\1' * offset
                self.received = self.prefix = offset
                try:
                    self.checkpoint()
                except BaseException:
                    self.file.close()
                    raise
            else:
                # Invalidate the old checkpoint before replacing its data.
                self.checkpoint_path.unlink(missing_ok=True)
                self.file = self.record_path.open('w+b')
        else:
            if offset:
                raise ValueError('A retained partial file and checksum are required for resume.')
            self.file = tempfile.TemporaryFile(mode='w+b', dir=self.directory)

    def _check_prefix(self):
        self.file.seek(0)
        head = self.file.read(10)
        if len(head) != 10:
            raise ValueError('Incomplete retained header.')
        length, size, crc = struct.unpack('<HII', head)
        if not 0 < length <= 512:
            raise ValueError('Invalid retained header.')
        name = self.file.read(length).decode('utf-8')
        if (name, size, crc) != (self.expected['name'], self.expected['size'], self.expected['checksum']):
            raise ValueError('Retained prefix does not match the negotiated file.')

    def checkpoint(self):
        if not self.retained or self.file.closed or self.result or self.saved_prefix == self.prefix:
            return
        self.file.flush()
        os.fsync(self.file.fileno())
        if self.prefix:
            self._check_prefix()
        value = dict(file=self.identity, prefix=self.prefix)
        fd, temporary = tempfile.mkstemp(prefix='.checkpoint-', dir=self.checkpoint_path.parent)
        try:
            with os.fdopen(fd, 'w', encoding='ascii') as output:
                json.dump(value, output, ensure_ascii=True)
                output.flush()
                os.fsync(output.fileno())
            os.replace(temporary, self.checkpoint_path)
            self.saved_prefix = self.prefix
        finally:
            Path(temporary).unlink(missing_ok=True)

    def discard(self):
        self.retained = False
        self.file.close()
        for path in (self.checkpoint_path, self.record_path):
            if path:
                path.unlink(missing_ok=True)

    def accept(self, packet):
        index, block = packet['index'], packet['block']
        if packet['id'] != self.id or packet['count'] != self.count:
            raise ValueError('Transfer identification mismatch.')
        if not 0 <= index < self.count or not 0 < len(block) <= PAYLOAD or (index < self.count - 1 and len(block) != PAYLOAD):
            raise ValueError('Invalid data packet.')
        if self.result or self.seen[index]:
            return self.result
        self.file.seek(index * PAYLOAD)
        self.file.write(block)
        self.seen[index] = 1
        self.received += 1
        while self.prefix < self.count and self.seen[self.prefix]:
            self.prefix += 1
        if index == self.count - 1:
            self.last_size = len(block)
        if self.received == self.count:
            self.result = self.finish()
        return self.result

    def finish(self):
        self.file.seek(0)
        head = self.file.read(10)
        if len(head) != 10:
            raise ValueError('Incomplete file header.')
        length, size, crc = struct.unpack('<HII', head)
        if not 0 < length <= 512 or 10 + length + size != (self.count - 1) * PAYLOAD + self.last_size:
            raise ValueError('Invalid file length.')
        name = validate_name(self.file.read(length).decode('utf-8'))
        if self.expected and (self.expected['name'] != name or self.expected['size'] != size or
                              self.expected.get('checksum', crc) != crc):
            raise ValueError('The received file does not match the negotiated metadata.')
        checksum = 0
        while block := self.file.read(1024 * 1024):
            checksum = zlib.crc32(block, checksum)
        if checksum != crc:
            raise ValueError('File CRC verification failed.')
        # Copy only verified content; reserve the final name without overwriting.
        safe = disk_name(name)
        stem, suffix = Path(safe).stem, Path(safe).suffix
        for number in range(100000):
            destination = self.directory / (safe if number == 0 else f'{stem} ({number}){suffix}')
            try:
                output = destination.open('xb')
                break
            except FileExistsError:
                continue
        else:
            raise ValueError('Cannot allocate a received file name.')
        try:
            with output:
                self.file.seek(10 + length)
                while block := self.file.read(1024 * 1024):
                    output.write(block)
                output.flush()
                os.fsync(output.fileno())
        except BaseException:
            destination.unlink(missing_ok=True)
            raise
        self.file.close()
        if self.retained:
            self.discard()
        return dict(received=name, saved=destination.name, size=size)

    def window(self, start, size, polled):
        bitmap = bytearray(math.ceil(size / 8))
        received = 0
        for i in range(size):
            if polled[i // 8] & (0x80 >> (i % 8)):
                if self.seen[start + i]:
                    received += 1
                else:
                    bitmap[i // 8] |= 0x80 >> (i % 8)
        return bitmap, received

    def feedback(self):
        missing = (i // CHUNK + 1 for i in range(0, self.count, CHUNK)
                   if not all(self.seen[i:i + CHUNK]))
        ranges = chunk_ranges(missing)
        return f'SC1-{self.id:08X}:{ranges}' if ranges else ''

    def close(self):
        try:
            self.checkpoint()
        finally:
            self.file.close()


# Terminal dashboard and feedback input

SPECTRUM_SIZE = 4096
SPECTRUM_HOP = RATE // 20
SPECTRUM_SMOOTHING = .65
# Web Audio AnalyserNode uses a periodic Blackman window and FFT / N scaling.
_phase = 2 * np.pi * np.arange(SPECTRUM_SIZE) / SPECTRUM_SIZE if np is not None else None
SPECTRUM_WINDOW = (.42 - .5 * np.cos(_phase) + .08 * np.cos(2 * _phase)) if np is not None else None


def ascii_text(value):
    text = str(value).encode('ascii', 'backslashreplace').decode('ascii')
    return ''.join(c if 32 <= ord(c) < 127 else ' ' for c in text)


def duration(seconds):
    if seconds is None or not math.isfinite(seconds):
        return '--:--'
    seconds = max(0, math.ceil(seconds))
    return f'{seconds // 3600:02d}:{seconds // 60 % 60:02d}:{seconds % 60:02d}'


class Terminal:
    def __init__(self, mode, refresh=.15, stream=None, enabled=True):
        self.stream = stream or sys.stdout
        self.bar = '\u2588'
        try:
            self.bar.encode(getattr(self.stream, 'encoding', None) or 'utf-8')
        except (UnicodeError, LookupError):
            self.bar = '#'
        self.enabled = enabled
        self.tty = self.stream.isatty() and os.environ.get('TERM') != 'dumb'
        self.mode, self.refresh = mode, refresh
        self.lock = threading.RLock()
        self.stopped = threading.Event()
        self.thread = None
        self.note = 'Opening default audio input and output.'
        self.warning_note, self.warning_until = '', 0
        self.phase, self.name = 'Listening', ''
        self.total = self.target = self.done = self.current = 0
        self.initial = 0
        self.frame_seconds = 0
        self.started = self.updated = time.monotonic()
        self.feedback = ''
        self.audio_format = ''
        self.input_device = ''
        self.capture_note = ''
        self.prompt = None
        self.samples = {key: np.zeros(SPECTRUM_SIZE) for key in ('IN', 'OUT')}
        self.magnitudes = {key: np.zeros(SPECTRUM_SIZE // 2) for key in ('IN', 'OUT')}
        self.spectrum_pending = {'IN': 0, 'OUT': 0}
        self.sample_times = {'IN': 0, 'OUT': 0}
        self.console = None

    def start(self):
        if not self.enabled:
            return
        if self.tty and sys.platform == 'win32':
            import ctypes as C
            kernel = C.WinDLL('kernel32', use_last_error=True)
            kernel.GetStdHandle.argtypes, kernel.GetStdHandle.restype = [C.c_uint32], C.c_void_p
            kernel.GetConsoleMode.argtypes = [C.c_void_p, C.POINTER(C.c_uint32)]
            kernel.SetConsoleMode.argtypes = [C.c_void_p, C.c_uint32]
            handle, mode = kernel.GetStdHandle(0xfffffff5), C.c_uint32()
            if kernel.GetConsoleMode(handle, C.byref(mode)) and kernel.SetConsoleMode(handle, mode.value | 4):
                self.console = kernel, handle, mode.value
            else:
                self.tty = False
        if self.tty:
            self.stream.write('\x1b[?1049h\x1b[?25l')
            self.stream.flush()
        self.thread = threading.Thread(target=self._run, name='terminal', daemon=True)
        self.thread.start()

    def status(self, text):
        with self.lock:
            self.note = ascii_text(text)
            self.warning_until = 0

    def warning(self, text, seconds=2):
        with self.lock:
            self.warning_note = ascii_text(text)
            self.warning_until = time.monotonic() + seconds

    def set_audio_format(self, text):
        with self.lock:
            self.audio_format = ascii_text(text)

    def set_input_device(self, text):
        with self.lock:
            self.input_device = ascii_text(text)

    def set_capture_note(self, text):
        with self.lock:
            self.capture_note = ascii_text(text)

    def begin(self, phase, name, total, frame_seconds, target=None, initial=0):
        with self.lock:
            self.phase, self.name = phase, ascii_text(name)
            self.total, self.target = total, total if target is None else target
            self.initial = self.done = self.current = initial
            self.frame_seconds = frame_seconds
            self.started = self.updated = time.monotonic()
            self.feedback = ''

    def progress(self, index, done):
        with self.lock:
            self.current, self.done = index + 1, min(done, self.target)
            self.updated = time.monotonic()

    def set_feedback(self, text):
        with self.lock:
            self.feedback = text

    def spectrum(self, direction, samples):
        if not self.enabled:
            return
        with self.lock:
            now = time.monotonic()
            if now - self.sample_times[direction] > .4:
                self.samples[direction].fill(0)
                self.magnitudes[direction].fill(0)
                self.spectrum_pending[direction] = 0
            samples = np.asarray(samples)
            at = 0
            # Advance at 20 Hz of audio time, independent of capture packet sizes
            # and terminal refreshes. This is display analysis only.
            while at < len(samples):
                count = min(SPECTRUM_HOP - self.spectrum_pending[direction], len(samples) - at)
                self.samples[direction] = np.concatenate((self.samples[direction], samples[at:at + count]))[-SPECTRUM_SIZE:]
                self.spectrum_pending[direction] += count
                at += count
                if self.spectrum_pending[direction] == SPECTRUM_HOP:
                    amplitude = abs(np.fft.rfft(self.samples[direction] * SPECTRUM_WINDOW))[:-1] / SPECTRUM_SIZE
                    self.magnitudes[direction] *= SPECTRUM_SMOOTHING
                    self.magnitudes[direction] += (1 - SPECTRUM_SMOOTHING) * amplitude
                    np.nan_to_num(self.magnitudes[direction], copy=False, nan=0, posinf=0, neginf=0)
                    self.spectrum_pending[direction] = 0
            self.sample_times[direction] = now

    def _spectrum_lines(self, direction, width, now, rows=5):
        columns = max(2, width - 7)
        amplitude = self.magnitudes[direction] if now - self.sample_times[direction] <= .4 else np.zeros(SPECTRUM_SIZE // 2)
        frequencies = np.fft.rfftfreq(SPECTRUM_SIZE, 1 / RATE)[:-1]
        indexes = np.rint(frequencies / (RATE / 2) * (columns - 1)).astype(int)
        peaks = np.zeros(columns)
        np.maximum.at(peaks, indexes, amplitude)
        db = 20 * np.log10(np.maximum(peaks, 1e-6))
        positions = np.rint(np.clip(-db / 100, 0, 1) * (rows - 1)).astype(int)
        visible = db > -100
        grid = [['.'] * columns for _ in range(rows)]
        for x in range(columns):
            if visible[x]:
                for y in range(positions[x], rows):
                    grid[y][x] = self.bar
        ticks = np.linspace(0, columns - 1, 5 if columns >= 25 else 3 if columns >= 13 else 2).round().astype(int)
        axis, labels = ['-'] * columns, [' '] * columns
        for x in ticks:
            axis[x] = '+'
            label = f'{x / (columns - 1) * RATE / 2000:.0f}'
            start = min(columns - len(label), max(0, x - len(label) // 2))
            labels[start:start + len(label)] = label
        lines = [direction + (' (Input)' if direction == 'IN' else ' (Output)') + ' | Level (dBFS)']
        lines += [f'{level:4.0f} |' + ''.join(row)
                  for level, row in zip(np.linspace(0, -100, rows), grid)]
        lines += ['     +' + ''.join(axis), 'kHz   ' + ''.join(labels)]
        return lines

    def lines(self, width=88, height=None):
        with self.lock:
            now = time.monotonic()
            percent = 100 * self.done / self.target if self.target else 0
            left = self.target - self.done
            progressed = self.done - self.initial
            eta = max(left * self.frame_seconds,
                      left * (self.updated - self.started) / progressed if progressed else 0)
            eta = max(0, eta - (now - self.updated))
            stale = now - self.updated > max(12, 3 * self.frame_seconds + 6)
            eta_text = 'waiting' if left and stale else duration(eta) if self.target else '--:--'
            block = math.ceil(self.current / CHUNK)
            blocks = math.ceil(self.total / CHUNK)
            lines = [f'SoundCat | {self.mode} | {self.phase} | Ctrl+C to stop',
                     f'{percent:6.2f}%  ETA {eta_text}  Block {block}/{blocks}  Packet {self.current}/{self.total}',
                     'File: ' + (self.name or '--')]
            if self.audio_format:
                lines.append(self.audio_format)
            if self.input_device:
                lines.append('Input device: ' + self.input_device)
            if self.capture_note:
                lines.append(self.capture_note)
            tail = [self.warning_note if now < self.warning_until else self.note]
            if self.feedback:
                tail.append('Feedback: ' + self.feedback)
            if self.prompt is not None:
                entered = ascii_text(self.prompt)
                room = max(8, width - 39)
                if len(entered) > room:
                    entered = '<' + entered[-room + 1:]
                tail.append('[ Feedback code (Enter to finish): ' + entered + ' ]')
            available = (height - 1 - len(lines) - len(tail)) if height is not None else 10
            panel_width = min(44, (width - 4) // 2)
            if panel_width >= 28 and available >= 6:
                rows = max(n for n in (3, 5, 7, 9) if n + 3 <= available)
                incoming = self._spectrum_lines('IN', panel_width + 1, now, rows)
                outgoing = self._spectrum_lines('OUT', panel_width + 1, now, rows)
                lines += [left.ljust(panel_width) + '   ' + right
                          for left, right in zip(incoming, outgoing)]
            else:
                lines.append('Enlarge terminal for spectra.')
            lines += tail
            return [line[:max(1, width - 1)] for line in lines]

    def _run(self):
        while not self.stopped.is_set():
            width, height = shutil.get_terminal_size((100, 24))
            lines = self.lines(width, height)
            with self.lock:
                if self.tty:
                    # Retain the prompt/status in short terminals.
                    if len(lines) >= height:
                        lines = lines[:3] + lines[-max(1, height - 4):]
                    self.stream.write('\x1b[H' + '\n'.join(line + '\x1b[K' for line in lines) + '\x1b[J')
                else:
                    self.stream.write('\n'.join(lines) + '\n')
                self.stream.flush()
            self.stopped.wait(self.refresh if self.tty else max(1, self.refresh))

    def input_feedback(self, check=lambda: None):
        if not self.enabled or not sys.stdin.isatty():
            with self.lock:
                self.stream.write('Feedback code (empty line or EOF to finish): ')
                self.stream.flush()
            return sys.stdin.readline().strip()
        with self.lock:
            self.prompt = ''
        try:
            with self._raw_input():
                while True:
                    check()
                    char = self._key()
                    if char is None:
                        continue
                    if char in ('\r', '\n'):
                        return self.prompt.strip()
                    if char in ('\x03', '\x04', '\x1a'):
                        raise KeyboardInterrupt
                    with self.lock:
                        if char in ('\b', '\x7f'):
                            self.prompt = self.prompt[:-1]
                        elif char == '\x15':
                            self.prompt = ''
                        elif char in '0123456789abcdefABCDEFsS:-, ' and len(self.prompt) < 65536:
                            self.prompt += char
        finally:
            with self.lock:
                self.prompt = None

    @contextlib.contextmanager
    def _raw_input(self):
        if sys.platform == 'win32':
            yield
        else:
            import termios
            fd = sys.stdin.fileno()
            previous = termios.tcgetattr(fd)
            current = termios.tcgetattr(fd)
            current[3] &= ~(termios.ICANON | termios.ECHO)
            current[6][termios.VMIN] = 1
            current[6][termios.VTIME] = 0
            termios.tcsetattr(fd, termios.TCSANOW, current)
            try:
                yield
            finally:
                termios.tcsetattr(fd, termios.TCSADRAIN, previous)

    @staticmethod
    def _key():
        if sys.platform == 'win32':
            import msvcrt
            if not msvcrt.kbhit():
                time.sleep(.03)
                return None
            value = msvcrt.getwch()
            if value in ('\x00', '\xe0'):
                msvcrt.getwch()
                return None
            return value
        if select.select([sys.stdin], [], [], .05)[0]:
            value = os.read(sys.stdin.fileno(), 1).decode('ascii', 'ignore')
            if value == '\x1b':
                # Consume terminal key sequences without adding their letters.
                for _ in range(16):
                    if not select.select([sys.stdin], [], [], .01)[0]:
                        break
                    code = os.read(sys.stdin.fileno(), 1)
                    if code not in (b'[', b'O') and b'@' <= code <= b'~':
                        break
                return None
            return value
        return None

    def close(self):
        self.stopped.set()
        if not self.enabled:
            return
        if self.thread:
            self.thread.join(2)
        if self.tty:
            self.stream.write('\x1b[?25h\x1b[?1049l')
        self.stream.write(ascii_text(self.note) + '\n')
        if self.feedback:
            self.stream.write('Feedback: ' + self.feedback + '\n')
        self.stream.flush()
        if self.console:
            kernel, handle, mode = self.console
            kernel.SetConsoleMode(handle, mode)


# Configuration

DEFAULTS = dict(spec=dict(CONTACT, mode=2), gain=.77, direction='send', file='',
                input_device='default', output_device='default',
                capture_backend='wasapi' if sys.platform == 'win32' else 'auto', refresh=.15)


def validate_config(value):
    if not isinstance(value, dict) or set(value) - set(DEFAULTS):
        raise ValueError('Configuration must be an object with supported settings only.')
    config = dict(DEFAULTS, **value)
    config['spec'] = validate_spec(config['spec'])
    profile(config['spec'])
    if config['direction'] not in ('send', 'receive'):
        raise ValueError('Simplex direction must be send or receive.')
    if config['capture_backend'] not in ('auto', 'wasapi', 'winmm'):
        raise ValueError('Capture backend must be auto, wasapi or winmm.')
    if (type(config['gain']) not in (float, int) or not math.isfinite(config['gain']) or not 0 < config['gain'] <= 1
            or type(config['refresh']) not in (float, int) or not math.isfinite(config['refresh']) or not .05 <= config['refresh'] <= 5):
        raise ValueError('Gain must be in (0, 1]; refresh must be 0.05 to 5 seconds.')
    for key in ('input_device', 'output_device'):
        if not isinstance(config[key], str) or not config[key] or '\0' in config[key]:
            raise ValueError('Audio device identifiers must be nonempty strings.')
    if not isinstance(config['file'], str):
        raise ValueError('The file setting must be a file name from out/.')
    if config['file']:
        validate_name(config['file'])
    return config


def load_config(path):
    if not path.exists():
        return validate_config({})
    if path.stat().st_size > 65536:
        raise ValueError('Configuration exceeds 64 KiB.')
    with path.open(encoding='utf-8') as source:
        return validate_config(json.load(source))


def save_config(path, config):
    content = json.dumps(validate_config(config), indent=2, ensure_ascii=True) + '\n'
    fd, temporary = tempfile.mkstemp(prefix='.soundcat-config-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w', encoding='ascii', newline='\n') as output:
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def configure(config, files):
    if not __import__('sys').stdin.isatty():
        raise ValueError('Interactive --config requires a terminal; use --config settings.json instead.')
    print('SoundCat configuration. Press Enter to keep a value.')

    def ask(label, current, parse=str):
        while True:
            value = input(f'{label} [{ascii_text(current)}]: ').strip()
            if not value:
                return current
            try:
                return parse(value)
            except (ValueError, KeyError):
                print('Invalid value. Please try again.')

    config = dict(config, spec=dict(config['spec']))
    config['direction'] = ask('Simplex direction (send/receive)', config['direction'])
    entries = files.list()
    for i, entry in enumerate(entries, 1):
        print(f'  {i}. {ascii_text(entry["name"])} ({entry["size"]} bytes)')
    if entries:
        def choose(value):
            if value.isdigit() and 1 <= int(value) <= len(entries):
                return entries[int(value) - 1]['name']
            if value == '-':
                return ''
            if value not in {e['name'] for e in entries}:
                raise ValueError('Select a listed file.')
            return value
        config['file'] = ask('File number/name (- for automatic selection)', config['file'], choose)
    spec = config['spec']
    for key, label in (('low', 'Low frequency in Hz'), ('high', 'High frequency in Hz'), ('fft', 'FFT size (512/1024/2048/4096)')):
        spec[key] = ask(label, spec[key], int)
    cp_names = dict(zip(('1/8', '1/4', '3/8', '1/2', '1/16', '1/32'), range(6)))
    selected = ask('Cyclic prefix (' + ','.join(cp_names) + ')', list(cp_names)[spec['cp']], lambda v: v if v in cp_names else cp_names[v])
    spec['cp'] = cp_names[selected]
    modes = {v: k for k, v in MODES.items()}
    selected = ask('Modulation (' + ','.join(modes) + ')', MODES[spec['mode']], lambda v: v if v in modes else modes[v])
    spec['mode'] = modes[selected]
    selected = ask('FEC (' + ','.join(FEC) + ')', FEC[spec['fec']], lambda v: v if v in FEC else int('invalid'))
    spec['fec'] = FEC.index(selected)
    config['gain'] = ask('Output gain (0 < gain <= 1)', config['gain'], float)
    config['input_device'] = ask('Input device (default, ALSA name, or Windows ID/unique name)', config['input_device'])
    config['output_device'] = ask('Output device (default, ALSA name, or Windows ID/unique name)', config['output_device'])
    config['capture_backend'] = ask('Windows capture backend (auto, wasapi, winmm)', config['capture_backend'])
    config['refresh'] = ask('Display refresh interval in seconds', config['refresh'], float)
    return validate_config(config)


# Native audio and modem transport

class AudioError(RuntimeError):
    pass


class AlsaAudio:
    def __init__(self, capture, stop, input_device='default', output_device='default'):
        self.capture, self.stop = capture, stop
        self.input = C.c_void_p()
        self.output = C.c_void_p()
        self.thread = None
        library = ctypes.util.find_library('asound')
        if not library:
            raise AudioError('ALSA libasound is required. Install the system ALSA runtime library.')
        self.lib = C.CDLL(library)
        signatures = {
            'snd_pcm_open': ([C.POINTER(C.c_void_p), C.c_char_p, C.c_int, C.c_int], C.c_int),
            'snd_pcm_close': ([C.c_void_p], C.c_int),
            'snd_pcm_set_params': ([C.c_void_p, C.c_int, C.c_int, C.c_uint, C.c_uint, C.c_int, C.c_uint], C.c_int),
            'snd_pcm_readi': ([C.c_void_p, C.c_void_p, C.c_ulong], C.c_long),
            'snd_pcm_writei': ([C.c_void_p, C.c_void_p, C.c_ulong], C.c_long),
            'snd_pcm_recover': ([C.c_void_p, C.c_int, C.c_int], C.c_int),
            'snd_pcm_wait': ([C.c_void_p, C.c_int], C.c_int),
            'snd_pcm_drain': ([C.c_void_p], C.c_int),
            'snd_pcm_prepare': ([C.c_void_p], C.c_int),
            'snd_pcm_drop': ([C.c_void_p], C.c_int),
        }
        for name, (args, result) in signatures.items():
            fn = getattr(self.lib, name)
            fn.argtypes, fn.restype = args, result
        try:
            for handle, device, stream in ((self.input, input_device, 1), (self.output, output_device, 0)):
                self.check(self.lib.snd_pcm_open(C.byref(handle), os.fsencode(device), stream, 1), 'open device')
                # Preserve capture precision; retain S16_LE for playback.
                formats = ((14, '<f4', 1., 'Float32'), (10, '<i4', 2147483648., 'PCM32'),
                           (2, '<i2', 32768., 'PCM16')) if stream else ((2, '<i2', 32768., 'PCM16'),)
                for code, dtype, scale, label in formats:
                    result = self.lib.snd_pcm_set_params(handle, code, 3, 1, RATE, 1, 100000)
                    if result >= 0:
                        if stream:
                            self.input_dtype, self.input_scale, self.input_format = np.dtype(dtype), scale, label
                        break
                self.check(result, 'configure 48 kHz audio')
        except BaseException:
            self.close()
            raise

    @staticmethod
    def check(code, action):
        if code < 0:
            raise AudioError(f'ALSA could not {action} (error {code}). Check the default device and permissions.')
        return code

    def start(self):
        self.thread = threading.Thread(target=self._capture, name='alsa-capture', daemon=True)
        self.thread.start()

    def _capture(self):
        data = np.empty(2048, dtype=self.input_dtype)
        try:
            while not self.stop.is_set():
                n = self.lib.snd_pcm_readi(self.input, data.ctypes.data, len(data))
                if n == -errno.EAGAIN or n == 0:
                    self.lib.snd_pcm_wait(self.input, 50)
                elif n < 0:
                    self.check(self.lib.snd_pcm_recover(self.input, n, 1), 'recover capture')
                    self.capture(None)
                else:
                    self.capture(data[:n].astype(np.float32) / self.input_scale)
        except Exception as error:
            if not self.stop.is_set():
                self.capture(error)

    def write(self, pcm, observe):
        self.check(self.lib.snd_pcm_prepare(self.output), 'prepare playback')
        at = 0
        deadline = time.monotonic() + len(pcm) / RATE + 10
        while at < len(pcm) and not self.stop.is_set():
            if time.monotonic() > deadline:
                raise AudioError('Audio playback timed out.')
            n = self.lib.snd_pcm_writei(self.output, pcm.ctypes.data + at * 2, min(2048, len(pcm) - at))
            if n == -errno.EAGAIN or n == 0:
                self.lib.snd_pcm_wait(self.output, 50)
            elif n < 0:
                self.check(self.lib.snd_pcm_recover(self.output, n, 1), 'recover playback')
            else:
                observe(pcm[at:at + n].astype(np.float32) / 32768)
                at += n
        while not self.stop.is_set():
            result = self.lib.snd_pcm_drain(self.output)
            if result != -errno.EAGAIN:
                self.check(result, 'finish playback')
                break
            if time.monotonic() > deadline:
                raise AudioError('Audio playback timed out.')
            self.stop.wait(.01)

    def close(self):
        self.stop.set()
        if self.thread:
            self.thread.join(2)
        for handle in (self.input, self.output):
            if handle.value:
                self.lib.snd_pcm_drop(handle)
                self.lib.snd_pcm_close(handle)
                handle.value = None


class WaveFormat(C.Structure):
    _pack_ = 1
    _fields_ = [('tag', C.c_uint16), ('channels', C.c_uint16), ('rate', C.c_uint32),
                ('bytes_per_second', C.c_uint32), ('align', C.c_uint16),
                ('bits', C.c_uint16), ('extra', C.c_uint16)]


class WaveHeader(C.Structure):
    _fields_ = [('data', C.c_void_p), ('length', C.c_uint32), ('recorded', C.c_uint32),
                ('user', C.c_size_t), ('flags', C.c_uint32), ('loops', C.c_uint32),
                ('next', C.c_void_p), ('reserved', C.c_size_t)]


class WaveInCaps(C.Structure):
    _fields_ = [('manufacturer', C.c_uint16), ('product', C.c_uint16), ('version', C.c_uint32),
                ('name', C.c_uint16 * 32), ('formats', C.c_uint32),
                ('channels', C.c_uint16), ('reserved', C.c_uint16)]


class WaveOutCaps(C.Structure):
    _fields_ = WaveInCaps._fields_ + [('support', C.c_uint32)]


def wave_device_name(lib, direction, number):
    caps = (WaveInCaps if direction == 'In' else WaveOutCaps)()
    query = getattr(lib, 'wave' + direction + 'GetDevCapsW')
    query.argtypes = [C.c_size_t, C.POINTER(type(caps)), C.c_uint32]
    query.restype = C.c_uint32
    if query(number, C.byref(caps), C.sizeof(caps)):
        return 'Name unavailable'
    return bytes(caps.name).decode('utf-16-le', errors='replace').split('\0', 1)[0] or 'Name unavailable'


def windows_devices():
    lib = C.WinDLL('winmm')
    devices = []
    for direction in ('In', 'Out'):
        count = getattr(lib, 'wave' + direction + 'GetNumDevs')
        count.argtypes, count.restype = [], C.c_uint32
        for number in range(count()):
            devices.append(dict(direction='Input' if direction == 'In' else 'Output', id=number,
                                name=wave_device_name(lib, direction, number)))
    return devices


def resolve_wave_device(lib, direction, selection):
    selection = selection.strip()
    if selection.casefold() == 'default':
        return 0xffffffff
    count = getattr(lib, 'wave' + direction + 'GetNumDevs')
    count.argtypes, count.restype = [], C.c_uint32
    total = count()
    kind = 'input' if direction == 'In' else 'output'
    if selection.isascii() and selection.isdecimal():
        number = int(selection)
        if number < total:
            return number
        raise AudioError(f'Invalid {kind} device ID {number}. Run --list-devices to select an available device.')
    names = [(i, wave_device_name(lib, direction, i)) for i in range(total)]
    key = selection.casefold()
    matches = [(i, name) for i, name in names if name.casefold() == key]
    if not matches and key:
        matches = [(i, name) for i, name in names if key in name.casefold()]
    if len(matches) == 1:
        return matches[0][0]
    if matches:
        choices = '; '.join(f'[{i}] {name}' for i, name in matches)
        raise AudioError(f'Ambiguous {kind} device name. Select a device ID from --list-devices: {choices}')
    raise AudioError(f'No matching {kind} device. Run --list-devices and use a listed ID or unique name.')


class WinAudio:
    def __init__(self, capture, stop, input_device='default', output_device='default', capture_enabled=True):
        self.capture, self.stop = capture, stop
        self.input, self.output = C.c_void_p(), C.c_void_p()
        self.buffers, self.thread = [], None
        self.lib = C.WinDLL('winmm')
        for direction in ('In', 'Out'):
            for operation in ('PrepareHeader', 'UnprepareHeader', 'AddBuffer' if direction == 'In' else 'Write'):
                fn = getattr(self.lib, f'wave{direction}{operation}')
                fn.argtypes = [C.c_void_p, C.POINTER(WaveHeader), C.c_uint32]
                fn.restype = C.c_uint32
            fn = getattr(self.lib, f'wave{direction}Open')
            fn.argtypes = [C.POINTER(C.c_void_p), C.c_uint32, C.POINTER(WaveFormat), C.c_size_t, C.c_size_t, C.c_uint32]
            fn.restype = C.c_uint32
            for operation in ('Reset', 'Close'):
                fn = getattr(self.lib, f'wave{direction}{operation}')
                fn.argtypes, fn.restype = [C.c_void_p], C.c_uint32
        self.lib.waveInStart.argtypes, self.lib.waveInStart.restype = [C.c_void_p], C.c_uint32
        try:
            devices = [('Out', self.output, output_device)]
            if capture_enabled:
                devices.insert(0, ('In', self.input, input_device))
            for direction, handle, device in devices:
                number = resolve_wave_device(self.lib, direction, device)
                formats = ((3, 32, '<f4', 1., 'Float32'), (1, 16, '<i2', 32768., 'PCM16')) \
                    if direction == 'In' else ((1, 16, '<i2', 32768., 'PCM16'),)
                for tag, bits, dtype, scale, label in formats:
                    size = bits // 8
                    fmt = WaveFormat(tag, 1, RATE, RATE * size, size, bits, 0)
                    # WAVE_FORMAT_DIRECT avoids ACM conversion via a lower-precision format.
                    flags = 8 if tag == 3 else 0
                    result = getattr(self.lib, f'wave{direction}Open')(C.byref(handle), number, C.byref(fmt), 0, 0, flags)
                    if result == 0:
                        if direction == 'In':
                            self.input_dtype, self.input_scale, self.input_format = np.dtype(dtype), scale, label
                        break
                    if result not in (8, 32):  # MMSYSERR_NOTSUPPORTED, WAVERR_BADFORMAT
                        self.check(result, 'open device')
                self.check(result, 'open device')
            if capture_enabled:
                get_id = self.lib.waveInGetID
                get_id.argtypes, get_id.restype = [C.c_void_p, C.POINTER(C.c_uint32)], C.c_uint32
                actual_id = C.c_uint32()
                if get_id(self.input, C.byref(actual_id)) == 0:
                    self.input_description = f'WinMM [{actual_id.value}] ' + wave_device_name(self.lib, 'In', actual_id.value)
                else:
                    self.input_description = 'WinMM actual device unavailable (requested ' + input_device + ')'
                capture_bytes = 2048 * self.input_dtype.itemsize
                for _ in range(8):
                    data = C.create_string_buffer(capture_bytes)
                    header = WaveHeader(C.cast(data, C.c_void_p), capture_bytes, 0, 0, 0, 0, None, 0)
                    self.check(self.lib.waveInPrepareHeader(self.input, C.byref(header), C.sizeof(header)), 'prepare capture')
                    self.buffers.append((header, data))
                    self.check(self.lib.waveInAddBuffer(self.input, C.byref(header), C.sizeof(header)), 'queue capture')
        except BaseException:
            self.close()
            raise

    @staticmethod
    def check(code, action):
        if code:
            raise AudioError(f'WinMM could not {action} (error {code}). Check the default device and microphone permissions.')

    def start(self):
        if not self.input.value:
            return
        self.check(self.lib.waveInStart(self.input), 'start capture')
        self.thread = threading.Thread(target=self._capture, name='winmm-capture', daemon=True)
        self.thread.start()

    def _capture(self):
        at = 0
        try:
            while not self.stop.is_set():
                header, data = self.buffers[at]
                if not header.flags & 1:
                    self.stop.wait(.005)
                    continue
                if header.recorded:
                    self.capture(np.frombuffer(data.raw[:header.recorded], dtype=self.input_dtype).astype(np.float32) / self.input_scale)
                header.recorded = 0
                self.check(self.lib.waveInAddBuffer(self.input, C.byref(header), C.sizeof(header)), 'queue capture')
                at = (at + 1) % len(self.buffers)
        except Exception as error:
            if not self.stop.is_set():
                self.capture(error)

    def write(self, pcm, observe):
        # Keep multiple headers queued so Python scheduling cannot create gaps.
        pending = []
        at = 0
        deadline = time.monotonic() + len(pcm) / RATE + 10
        try:
            while (at < len(pcm) or pending) and not self.stop.is_set():
                while at < len(pcm) and len(pending) < 4:
                    part = pcm[at:at + 2048]
                    data = C.create_string_buffer(part.tobytes())
                    h = WaveHeader(C.cast(data, C.c_void_p), len(part) * 2, 0, 0, 0, 0, None, 0)
                    self.check(self.lib.waveOutPrepareHeader(self.output, C.byref(h), C.sizeof(h)), 'prepare playback')
                    pending.append((h, data, part))
                    self.check(self.lib.waveOutWrite(self.output, C.byref(h), C.sizeof(h)), 'queue playback')
                    at += len(part)
                if pending and pending[0][0].flags & 1:
                    h, data, part = pending[0]
                    self.check(self.lib.waveOutUnprepareHeader(self.output, C.byref(h), C.sizeof(h)), 'release playback buffer')
                    pending.pop(0)
                    observe(part.astype(np.float32) / 32768)
                else:
                    if time.monotonic() > deadline:
                        raise AudioError('Audio playback timed out.')
                    self.stop.wait(.005)
        finally:
            if pending:
                self.lib.waveOutReset(self.output)
                for h, _, _ in pending:
                    self.lib.waveOutUnprepareHeader(self.output, C.byref(h), C.sizeof(h))

    def close(self):
        self.stop.set()
        if self.thread:
            self.thread.join(2)
        if self.input.value:
            self.lib.waveInReset(self.input)
            for header, _ in self.buffers:
                self.lib.waveInUnprepareHeader(self.input, C.byref(header), C.sizeof(header))
            self.lib.waveInClose(self.input)
            self.input.value = None
        if self.output.value:
            self.lib.waveOutReset(self.output)
            self.lib.waveOutClose(self.output)
            self.output.value = None


class WindowsAudio:
    def __init__(self, capture, stop, input_device='default', output_device='default', backend='wasapi'):
        self.stop, self.input, self.output = stop, None, None
        self.capture_note = 'WinMM explicitly selected; RAW mode is not requested.'
        if backend != 'winmm':
            try:
                self.input = WasapiCapture(capture, stop, input_device)
            except (AudioError, OSError) as error:
                if backend == 'wasapi':
                    raise
                self.capture_note = 'WinMM fallback: ' + str(error)
        try:
            self.output = WinAudio(capture, stop, input_device, output_device, capture_enabled=self.input is None)
        except BaseException:
            self.close()
            raise
        source = self.input or self.output
        self.input_format, self.input_description = source.input_format, source.input_description
        if self.input:
            self.capture_note = 'WASAPI RAW enabled; native 48 kHz capture.'

    def start(self):
        (self.input or self.output).start()

    def write(self, pcm, observe):
        self.output.write(pcm, observe)

    def close(self):
        self.stop.set()
        if self.input:
            self.input.close()
        if self.output:
            self.output.close()


class Transport:
    def __init__(self, ui, gain=.77, input_device='default', output_device='default', capture_backend=None):
        self.ui, self.gain = ui, gain
        self.stop = threading.Event()
        self.lock = threading.Lock()
        self.events = queue.Queue(maxsize=1024)
        self.samples = queue.Queue(maxsize=96)
        self.profiles = []
        self.generation = 0
        self.input_discontinuities = 0
        self.transmitting = False
        self.error = None
        self.decoder = None
        if capture_backend is None:
            capture_backend = 'wasapi' if sys.platform == 'win32' else 'auto'
        if sys.platform == 'win32':
            self.audio = WindowsAudio(self.capture, self.stop, input_device, output_device, capture_backend)
        elif sys.platform.startswith('linux'):
            if capture_backend != 'auto':
                raise AudioError('WASAPI and WinMM capture backends are available only on Windows.')
            self.audio = AlsaAudio(self.capture, self.stop, input_device, output_device)
        else:
            raise AudioError('Only Windows and Linux audio backends are supported.')
        self.ui.set_audio_format('Input: ' + self.audio.input_format + ' / 48 kHz | Output: PCM16')
        self.ui.set_input_device(getattr(self.audio, 'input_description', 'ALSA ' + input_device))
        self.ui.set_capture_note(getattr(self.audio, 'capture_note', 'ALSA capture.'))

    def set_profiles(self, profiles):
        with self.lock:
            self.profiles = list({p.key: p for p in profiles}.values())
            self.generation += 1

    def capture(self, data):
        if isinstance(data, Exception):
            self.error = data
            self.stop.set()
            return
        if data is None:
            with self.lock:
                self.generation += 1
                self.input_discontinuities += 1
                count = self.input_discontinuities
            self.ui.warning(f'Input discontinuity #{count}; resynchronizing.')
            return
        self.ui.spectrum('IN', data)
        with self.lock:
            if self.transmitting:
                return
            generation = self.generation
        try:
            self.samples.put_nowait((generation, data))
        except queue.Full:
            with self.lock:
                self.generation += 1
            self.ui.status('Decoder backlog; synchronizing again.')

    def start(self):
        self.decoder = threading.Thread(target=self._decode, name='ofdm-decoder', daemon=True)
        self.decoder.start()
        self.audio.start()

    def _decode(self):
        generation, receivers = -1, []
        try:
            while not self.stop.is_set():
                try:
                    stamp, samples = self.samples.get(timeout=.1)
                except queue.Empty:
                    continue
                with self.lock:
                    if stamp != self.generation or self.transmitting:
                        continue
                    if stamp != generation:
                        generation = stamp
                        receivers = [Receiver(p) for p in self.profiles]
                for receiver in receivers:
                    for packet in receiver.push(samples):
                        # A completed decode may belong to a previous TX epoch.
                        with self.lock:
                            if generation != self.generation or self.transmitting:
                                break
                        try:
                            self.events.put_nowait(packet)
                        except queue.Full:
                            self.ui.status('Packet queue full; awaiting retransmission.')
        except Exception as error:
            self.error = error
            self.stop.set()

    def check(self):
        if self.error:
            raise AudioError(str(self.error))
        if self.stop.is_set():
            raise KeyboardInterrupt

    def receive(self, timeout=.1):
        self.check()
        try:
            return self.events.get(timeout=timeout)
        except queue.Empty:
            return None

    def send(self, packets, p, lead=.7, tail=.25, played=None):
        self.check()
        with self.lock:
            self.transmitting = True
            self.generation += 1
        try:
            self.stop.wait(lead)
            for index, raw in packets:
                self.check()
                wave = modulate(raw, p)
                peak = np.max(abs(wave))
                wave *= min(1., .65 / max(peak, 1e-12)) * self.gain
                pcm = (np.clip(wave, -1, 1) * 32767).astype('<i2')
                self.audio.write(pcm, lambda x: self.ui.spectrum('OUT', x))
                self.check()
                if played:
                    played(index)
            self.stop.wait(tail)
            self.check()
        finally:
            with self.lock:
                self.transmitting = False
                self.generation += 1
            self.ui.spectrum('OUT', np.zeros(2048))

    def message(self, message):
        compact = compact_packet(message)
        if compact:
            fast = message.get('fast', False)
            self.send([(0, compact)], profile(CONTACT, SHORT_PACKET),
                      lead=.25 if fast else .7, tail=.1 if fast else .25)
        else:
            self.send(enumerate(rpc_packets(message)), profile(CONTACT, RPC_PACKET))

    def control(self, frame):
        self.send([(0, control_packet(frame))], profile(CONTACT, SHORT_PACKET))

    def data(self, record, info, indexes, p, played=None, lead=.8):
        packets = ((i, build_packet(DATA_MAGIC, info['id'], i, info['count'], record.block(i))) for i in indexes)
        self.send(packets, p, lead=lead, tail=0, played=played)

    def close(self):
        self.stop.set()
        self.audio.close()
        if self.decoder:
            self.decoder.join(3)


# Windows WASAPI shared RAW capture

class Guid(C.Structure):
    _fields_ = [('a', C.c_uint32), ('b', C.c_uint16), ('c', C.c_uint16), ('d', C.c_ubyte * 8)]

    @classmethod
    def parse(cls, text):
        return cls.from_buffer_copy(uuid.UUID(text).bytes_le)


class ClientProperties(C.Structure):
    _fields_ = [('size', C.c_uint32), ('offload', C.c_int32),
                ('category', C.c_int32), ('options', C.c_uint32)]


ENUMERATOR_CLASS = Guid.parse('bcde0395-e52f-467c-8e3d-c4579291692e')
ENUMERATOR = Guid.parse('a95664d2-9614-4f35-a746-de8db63617e6')
CLIENT2 = Guid.parse('726778cd-f60a-4eda-82de-e47610cd78aa')
CAPTURE = Guid.parse('c8adbd64-e71e-48a0-a4de-185c395cd317')


def check(result, action):
    if result & 0x80000000:
        raise AudioError(f'WASAPI {action} failed (HRESULT 0x{result & 0xffffffff:08X}).')


def method(pointer, index, *types, result=C.c_int32):
    table = C.cast(pointer, C.POINTER(C.POINTER(C.c_void_p))).contents
    factory = getattr(C, 'WINFUNCTYPE', C.CFUNCTYPE)
    return factory(result, C.c_void_p, *types)(table[index])


def call(pointer, index, types, *args):
    return method(pointer, index, *types)(pointer, *args)


def endpoint_id(lib, number):
    query = lib.waveInMessage
    query.argtypes, query.restype = [C.c_void_p, C.c_uint32, C.c_size_t, C.c_size_t], C.c_uint32
    size = C.c_uint32()
    if query(number, 0x0812, C.addressof(size), 0) or not 2 <= size.value <= 65536 or size.value % 2:
        raise AudioError('Cannot map the selected WinMM input to a WASAPI endpoint.')
    buffer = C.create_string_buffer(size.value)
    if query(number, 0x0811, C.addressof(buffer), size.value):
        raise AudioError('Cannot read the selected WASAPI endpoint ID.')
    value = buffer.raw.decode('utf-16-le').split('\0', 1)[0]
    if not value:
        raise AudioError('The selected WASAPI endpoint ID is empty.')
    return value


class CaptureFormat:
    def __init__(self, raw):
        if len(raw) < 18:
            raise AudioError('Incomplete WASAPI capture format.')
        self.wave = WaveFormat.from_buffer_copy(raw[:18])
        fmt = self.wave
        tag = fmt.tag
        if tag == 0xfffe:
            if fmt.extra < 22 or len(raw) < 40:
                raise AudioError('Incomplete WASAPI extensible format.')
            subtype = uuid.UUID(bytes_le=raw[24:40])
            if subtype == uuid.UUID('00000003-0000-0010-8000-00aa00389b71'):
                tag = 3
            elif subtype == uuid.UUID('00000001-0000-0010-8000-00aa00389b71'):
                tag = 1
        if fmt.rate != RATE:
            raise AudioError(f'WASAPI native input is {fmt.rate} Hz. Set the Windows microphone default format to 48000 Hz.')
        if not 1 <= fmt.channels <= 32 or fmt.bits % 8 or fmt.align != fmt.channels * (fmt.bits // 8):
            raise AudioError('Invalid WASAPI channel layout.')
        if not ((tag == 3 and fmt.bits in (32, 64)) or (tag == 1 and fmt.bits in (8, 16, 24, 32))):
            raise AudioError('Unsupported WASAPI capture sample format.')
        self.tag = tag
        self.label = ('Float' if tag == 3 else 'PCM') + str(fmt.bits)

    def decode(self, raw, frames, silent=False):
        if silent:
            return np.zeros(frames, dtype=np.float32)
        fmt = self.wave
        if len(raw) != frames * fmt.align:
            raise AudioError('Incomplete WASAPI capture packet.')
        if self.tag == 3:
            samples = np.frombuffer(raw, dtype='<f4' if fmt.bits == 32 else '<f8').astype(np.float32)
        elif fmt.bits == 24:
            b = np.frombuffer(raw, dtype=np.uint8).reshape(-1, 3).astype(np.int32)
            values = b[:, 0] | (b[:, 1] << 8) | (b[:, 2] << 16)
            samples = ((values ^ 0x800000) - 0x800000).astype(np.float32) / 8388608
        elif fmt.bits == 8:
            samples = (np.frombuffer(raw, dtype=np.uint8).astype(np.float32) - 128) / 128
        else:
            samples = np.frombuffer(raw, dtype='<i2' if fmt.bits == 16 else '<i4').astype(np.float32) / (2 ** (fmt.bits - 1))
        return samples.reshape(-1, fmt.channels).mean(axis=1, dtype=np.float32)


class RawSession:
    """Own the COM objects on the capture thread, including startup and cleanup."""

    def __init__(self, selection):
        self.ole = C.WinDLL('ole32')
        self.ole.CoInitializeEx.argtypes, self.ole.CoInitializeEx.restype = [C.c_void_p, C.c_uint32], C.c_int32
        self.ole.CoUninitialize.argtypes, self.ole.CoUninitialize.restype = [], None
        self.ole.CoTaskMemFree.argtypes, self.ole.CoTaskMemFree.restype = [C.c_void_p], None
        self.ole.CoCreateInstance.argtypes = [C.POINTER(Guid), C.c_void_p, C.c_uint32, C.POINTER(Guid), C.POINTER(C.c_void_p)]
        self.ole.CoCreateInstance.restype = C.c_int32
        self.objects, self.initialized, self.started = [], False, False
        self.have_packet = False
        self.client = self.capture = None
        try:
            check(self.ole.CoInitializeEx(None, 0), 'COM initialization')
            self.initialized = True
            enumerator = self.new_object()
            check(self.ole.CoCreateInstance(C.byref(ENUMERATOR_CLASS), None, 1, C.byref(ENUMERATOR), C.byref(enumerator)), 'device enumeration')
            lib = C.WinDLL('winmm')
            number = resolve_wave_device(lib, 'In', selection)
            device = self.new_object()
            if number == 0xffffffff:
                check(call(enumerator, 4, [C.c_int32, C.c_int32, C.POINTER(C.c_void_p)], 1, 0, C.byref(device)), 'default input selection')
            else:
                identifier = endpoint_id(lib, number)
                check(call(enumerator, 5, [C.c_wchar_p, C.POINTER(C.c_void_p)], identifier, C.byref(device)), 'input selection')
            identifier = C.c_void_p()
            try:
                check(call(device, 5, [C.POINTER(C.c_void_p)], C.byref(identifier)), 'input identification')
                actual = C.wstring_at(identifier)
            finally:
                if identifier.value:
                    self.ole.CoTaskMemFree(identifier)
            self.description = 'WASAPI RAW ' + actual
            if number == 0xffffffff:
                count = lib.waveInGetNumDevs
                count.argtypes, count.restype = [], C.c_uint32
                for candidate in range(count()):
                    try:
                        if endpoint_id(lib, candidate) == actual:
                            number = candidate
                            break
                    except AudioError:
                        continue
            if number != 0xffffffff:
                self.description = f'WASAPI RAW [{number}] ' + wave_device_name(lib, 'In', number)
            self.client = self.new_object()
            check(call(device, 3, [C.POINTER(Guid), C.c_uint32, C.c_void_p, C.POINTER(C.c_void_p)],
                       C.byref(CLIENT2), 1, None, C.byref(self.client)), 'IAudioClient2 activation')
            properties = ClientProperties(C.sizeof(ClientProperties), 0, 0, 1)
            check(call(self.client, 16, [C.POINTER(ClientProperties)], C.byref(properties)), 'RAW mode request')
            mix = C.c_void_p()
            try:
                check(call(self.client, 8, [C.POINTER(C.c_void_p)], C.byref(mix)), 'native format query')
                fmt = C.cast(mix, C.POINTER(WaveFormat)).contents
                self.format = CaptureFormat(C.string_at(mix, 18 + fmt.extra))
                check(call(self.client, 3, [C.c_int32, C.c_uint32, C.c_int64, C.c_int64, C.c_void_p, C.c_void_p],
                           0, 0, 1000000, 0, mix, None), 'RAW stream initialization')
            finally:
                if mix.value:
                    self.ole.CoTaskMemFree(mix)
            self.capture = self.new_object()
            check(call(self.client, 14, [C.POINTER(Guid), C.POINTER(C.c_void_p)], C.byref(CAPTURE), C.byref(self.capture)), 'capture service')
        except BaseException:
            self.close()
            raise

    def new_object(self):
        value = C.c_void_p()
        self.objects.append(value)
        return value

    def start(self):
        check(call(self.client, 10, []), 'capture start')
        self.started = True
        self.have_packet = False

    def read(self):
        size = C.c_uint32()
        check(call(self.capture, 5, [C.POINTER(C.c_uint32)], C.byref(size)), 'packet query')
        if not size.value:
            return None
        pointer, frames, flags = C.c_void_p(), C.c_uint32(), C.c_uint32()
        check(call(self.capture, 3, [C.POINTER(C.c_void_p), C.POINTER(C.c_uint32), C.POINTER(C.c_uint32), C.c_void_p, C.c_void_p],
                   C.byref(pointer), C.byref(frames), C.byref(flags), None, None), 'packet acquisition')
        try:
            silent = bool(flags.value & 2)
            if frames.value and not silent and not pointer.value:
                raise AudioError('WASAPI returned an empty capture buffer.')
            raw = b'' if silent else C.string_at(pointer, frames.value * self.format.wave.align)
            samples = self.format.decode(raw, frames.value, silent)
            # A first packet has no preceding audio to resynchronize against.
            # Preserve its samples; later discontinuities must still reset decoding.
            discontinuity = self.have_packet and bool(flags.value & 1)
            self.have_packet = self.have_packet or frames.value > 0
            return samples, discontinuity
        finally:
            check(call(self.capture, 4, [C.c_uint32], frames.value), 'packet release')

    def close(self):
        if self.started:
            call(self.client, 11, [])
            self.started = False
        for value in reversed(self.objects):
            if value.value:
                method(value, 2, result=C.c_uint32)(value)
                value.value = None
        if self.initialized:
            self.ole.CoUninitialize()
            self.initialized = False


class WasapiCapture:
    def __init__(self, capture, stop, selection='default'):
        self.callback, self.stop, self.selection = capture, stop, selection
        self.closed, self.ready, self.running = threading.Event(), threading.Event(), threading.Event()
        self.error = None
        self.thread = threading.Thread(target=self._run, name='wasapi-raw-capture', daemon=True)
        self.thread.start()
        if not self.ready.wait(10):
            self.close()
            raise AudioError('WASAPI RAW initialization timed out.')
        if self.error:
            self.close()
            raise AudioError(str(self.error))

    def _run(self):
        session = None
        try:
            session = RawSession(self.selection)
            self.input_format = session.format.label
            self.input_description = session.description
            self.ready.set()
            while not self.running.wait(.02):
                if self.closed.is_set() or self.stop.is_set():
                    return
            if self.closed.is_set() or self.stop.is_set():
                return
            session.start()
            while not self.closed.is_set() and not self.stop.is_set():
                packet = session.read()
                if packet is None:
                    self.closed.wait(.003)
                    continue
                samples, discontinuity = packet
                if discontinuity:
                    self.callback(None)
                self.callback(samples)
        except Exception as error:
            self.error = error
            if self.ready.is_set() and not self.closed.is_set() and not self.stop.is_set():
                self.callback(error)
        finally:
            if session:
                session.close()
            self.ready.set()

    def start(self):
        self.running.set()

    def close(self):
        self.closed.set()
        self.thread.join(3)


# Background process management

class AlreadyRunning(Exception):
    pass


class ServerInstance:
    """Hold an OS lock for the lifetime of a half-duplex server."""

    def __init__(self, root):
        self.root = Path(root)
        self.state = self.root / '.soundcat-server.json'
        self.request = self.root / '.soundcat-server.stop'
        self.token = secrets.token_hex(16)
        self.lock = None
        self.closed = threading.Event()
        self.thread = None

    def acquire(self):
        self.lock = (self.root / '.soundcat-server.lock').open('a+b')
        self.lock.seek(0, os.SEEK_END)
        if not self.lock.tell():
            self.lock.write(b'0')
            self.lock.flush()
        self.lock.seek(0)
        try:
            if sys.platform == 'win32':
                import msvcrt
                msvcrt.locking(self.lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(self.lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            self.lock.close()
            self.lock = None
            raise AlreadyRunning('A server is already running. Use --stop before starting with -v.') from error
        temporary = self.root / ('.soundcat-server.' + self.token + '.tmp')
        try:
            temporary.write_text(json.dumps(dict(pid=os.getpid(), token=self.token)), encoding='ascii')
            os.replace(temporary, self.state)
        except BaseException:
            self.close()
            raise
        finally:
            temporary.unlink(missing_ok=True)

    def monitor(self, stop):
        def watch():
            while not self.closed.wait(.1):
                try:
                    requested = self.request.read_text(encoding='ascii')
                except (OSError, UnicodeError):
                    continue
                if requested == self.token:
                    stop.set()
                    return
        self.thread = threading.Thread(target=watch, name='server-control', daemon=True)
        self.thread.start()

    def close(self):
        self.closed.set()
        if self.thread:
            self.thread.join(1)
        if self.lock is not None:
            try:
                if json.loads(self.state.read_text(encoding='ascii')).get('token') == self.token:
                    self.state.unlink(missing_ok=True)
                    self.request.unlink(missing_ok=True)
            except (OSError, ValueError):
                pass
            self.lock.close()
            self.lock = None


def request_stop(root):
    root = Path(root)
    # A stale state file must not target an unrelated process after PID reuse.
    probe = ServerInstance(root)
    try:
        probe.acquire()
    except AlreadyRunning:
        state = json.loads((root / '.soundcat-server.json').read_text(encoding='ascii'))
        token = state['token']
        temporary = root / ('.soundcat-server.stop-' + secrets.token_hex(8) + '.tmp')
        try:
            temporary.write_text(token, encoding='ascii')
            os.replace(temporary, root / '.soundcat-server.stop')
        finally:
            temporary.unlink(missing_ok=True)
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            try:
                probe.acquire()
            except AlreadyRunning:
                time.sleep(.05)
            else:
                probe.close()
                return True
        raise TimeoutError('The server has not stopped yet. Retry --stop -v or check soundcat_server.log.')
    else:
        probe.close()
        return False


def launch(script, input_device=None, capture_backend=None):
    script = Path(script).resolve()
    probe = ServerInstance(script.parent)
    try:
        probe.acquire()
    except AlreadyRunning:
        return
    probe.close()
    kwargs = dict(cwd=str(script.parent), stdin=subprocess.DEVNULL,
                  stdout=subprocess.DEVNULL, close_fds=True)
    if sys.platform == 'win32':
        kwargs['creationflags'] = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
    else:
        kwargs['start_new_session'] = True
    frozen = getattr(sys, 'frozen', False)
    command = [sys.executable] if frozen else [sys.executable, str(script)]
    command.append('--background-worker')
    if frozen:
        kwargs['env'] = dict(os.environ, PYINSTALLER_RESET_ENVIRONMENT='1')
    if input_device is not None:
        command += ['--input-device', input_device]
    if capture_backend is not None:
        command += ['--capture-backend', capture_backend]
    error_path = Path(os.devnull) if frozen else script.parent / 'soundcat_server.log'
    with error_path.open('ab', buffering=0) as errors:
        subprocess.Popen(command, stderr=errors, **kwargs)


# Half-duplex and simplex sessions

def validate_options(value):
    if not isinstance(value, dict):
        raise ValueError('Invalid transfer options.')
    spec = validate_spec(value.get('spec'))
    if value.get('duplex', 'half') != 'half':
        raise ValueError('This server supports half-duplex sessions only.')
    if type(value.get('window')) is not int or value['window'] not in (4, 8, 16, 32) or type(value.get('adaptive')) is not bool:
        raise ValueError('Invalid window or adaptive setting.')
    transfer_profiles(spec, value['adaptive'])
    start = value.get('startBlock', 1)
    if type(start) is not int or not 1 <= start <= math.ceil(MAX_PACKETS / CHUNK):
        raise ValueError('Start block must be a positive integer.')
    return dict(spec=spec, window=value['window'], adaptive=value['adaptive'], duplex='half',
                **({'startBlock': start} if start > 1 else {}))


def validate_info(info):
    if not isinstance(info, dict):
        raise ValueError('Missing file metadata.')
    name = validate_name(info.get('name'))
    if 'checksum' in info and (type(info['checksum']) is not int or not 0 <= info['checksum'] <= 0xffffffff):
        raise ValueError('Invalid file checksum.')
    if (type(info.get('id')) is not int or not 0 <= info['id'] <= 0xffffffff
            or type(info.get('size')) is not int or not 0 <= info['size'] <= MAX_FILE
            or type(info.get('count')) is not int
            or info['count'] != math.ceil((10 + len(name.encode('utf-8')) + info['size']) / PAYLOAD)):
        raise ValueError('Invalid file metadata.')
    return info


class AdaptiveRate:
    def __init__(self, profiles):
        self.profiles = profiles
        self.stage = self.generation = self.samples = self.lost = self.bad = self.good = 0
        self.pending = {}

    def begin(self, indexes):
        self.pending.update((i, self.generation) for i in indexes)

    def outcome(self, index, lost):
        if self.pending.pop(index, None) != self.generation:
            return
        self.samples += 1
        self.lost += bool(lost)
        if self.samples < 32:
            return
        loss = self.lost / self.samples
        self.bad = self.bad + 1 if loss >= .25 else 0
        self.good = self.good + 1 if loss <= .05 else 0
        self.samples = self.lost = 0
        direction = 1 if self.bad >= 2 else -1 if self.good >= 4 else 0
        if not direction:
            return
        self.bad = self.good = 0
        next_stage = self.stage + direction
        while 0 <= next_stage < len(self.profiles) and self.profiles[next_stage].key == self.profiles[self.stage].key:
            next_stage += direction
        if not 0 <= next_stage < len(self.profiles):
            return
        if direction < 0:
            while next_stage > 0 and self.profiles[next_stage - 1].key == self.profiles[next_stage].key:
                next_stage -= 1
        self.stage, self.generation = next_stage, self.generation + 1


class Sender:
    """One window at a time; incoming RPC remains serviced between actions."""
    def __init__(self, server, session):
        self.server, self.s = server, session
        self.profiles = transfer_profiles(session['options']['spec'], session['options']['adaptive'])
        self.rate = AdaptiveRate(self.profiles)
        self.window = session['options']['window']
        self.count = session['info']['count']
        self.known = bytearray(self.count)
        self.stages = bytearray(self.count)
        self.offset = start_offset(session['options'].get('startBlock', 1), self.count)
        self.confirmed = self.sent = self.offset
        self.known[:self.offset] = b'\1' * self.offset
        self.good = self.bad = self.window_loss = 0
        self.seq = secrets.randbits(16)
        self.action = 'window'
        self.waiting = None
        self.deadline = 0
        self.indexes = []
        self.span_start = self.span_end = self.window_end = 0
        self.first_missing = None

    def send_data(self, indexes, retry=False):
        stage = self.rate.stage
        if retry:
            stage = min(len(self.profiles) - 1, max(stage, 1 + max(self.stages[i] for i in indexes)))
        else:
            self.rate.begin(indexes)
        for i in indexes:
            self.stages[i] = stage
        p = self.profiles[stage]
        self.server.ui.status('Retransmitting missing packets.' if retry else 'Sending a data window.')

        def played(index):
            self.sent += 1
            self.server.ui.progress(index, self.confirmed)

        self.server.transport.data(self.s['record'], self.s['info'], indexes, p, played)

    def poll(self):
        bitmap = bytearray(math.ceil((self.span_end - self.span_start) / 8))
        for i in self.indexes:
            bit = i - self.span_start
            bitmap[bit // 8] |= 0x80 >> (bit % 8)
        self.seq = (self.seq + 1) & 65535
        self.waiting = dict(kind='poll', id=self.s['info']['id'], count=self.count, seq=self.seq,
                            start=self.span_start, size=self.span_end - self.span_start, bitmap=bitmap)
        self.server.transport.control(self.waiting)
        self.deadline = time.monotonic() + profile(CONTACT, SHORT_PACKET).frame / RATE + 3
        self.action = 'wait'
        self.server.ui.status('Waiting for packet confirmation.')

    def tick(self):
        if self.action == 'done':
            return
        if self.action == 'wait':
            if time.monotonic() >= self.deadline:
                self.server.ui.status('Waiting for peer; repeating the current poll.')
                self.server.transport.control(self.waiting)
                self.deadline = time.monotonic() + profile(CONTACT, SHORT_PACKET).frame / RATE + 4
            return
        if self.action == 'window':
            if self.offset >= self.count:
                self.s['status'] = 'unconfirmed'
                self.action = 'done'
                return
            self.window_end = min(self.count, self.offset + self.window * CHUNK)
            self.send_data(range(self.offset, self.window_end))
            self.span_start = self.offset
            self.span_end = min(self.window_end, self.span_start + 256)
            self.indexes = list(range(self.span_start, self.span_end))
            self.window_loss = 0
            self.first_missing = None
        elif self.action == 'repair':
            self.send_data(self.indexes, retry=True)
        self.poll()

    def report(self, frame):
        w = self.waiting
        if not w or frame['kind'] not in ('report', 'complete') or any(frame[k] != w[k] for k in ('id', 'count', 'seq', 'start', 'size')):
            return
        self.waiting = None
        if frame['kind'] == 'complete':
            self.confirmed = self.count
            self.known[:] = b'\1' * self.count
            self.s['status'] = 'complete'
            self.action = 'done'
            self.server.ui.progress(self.count - 1, self.count)
            self.server.ui.status('File confirmed; waiting for session close.')
            return
        missing = []
        for i in self.indexes:
            bit = i - self.span_start
            lost = bool(frame['bitmap'][bit // 8] & (0x80 >> (bit % 8)))
            self.rate.outcome(i, lost)
            if not lost and not self.known[i]:
                self.known[i] = 1
                self.confirmed += 1
            if lost:
                if self.known[i]:
                    self.known[i] = 0
                    self.confirmed -= 1
                missing.append(i)
        if self.first_missing is None:
            self.first_missing = len(missing)
            self.window_loss += len(missing)
        self.server.ui.progress(self.span_end - 1, self.confirmed)
        if missing:
            self.indexes = missing
            self.action = 'repair'
        elif self.span_end < self.window_end:
            self.span_start = self.span_end
            self.span_end = min(self.window_end, self.span_start + 256)
            self.indexes = list(range(self.span_start, self.span_end))
            self.first_missing = None
            self.action = 'poll'
        else:
            if self.s['options']['adaptive']:
                size = self.window_end - self.offset
                self.good = self.good + 1 if self.window_loss * 100 < size * 5 else 0
                self.bad = self.bad + 1 if self.window_loss * 100 > size * 15 else 0
                direction = 1 if self.good >= 2 else -1 if self.bad >= 2 else 0
                if direction:
                    windows = (4, 8, 16, 32)
                    self.window = windows[max(0, min(3, windows.index(self.window) + direction))]
                    self.good = self.bad = 0
            self.offset = self.window_end
            self.action = 'window'


class ProbeRecord:
    def __init__(self, id, count):
        self.data = bytes(random_bytes(id or 1, count * PAYLOAD))

    def block(self, index):
        return self.data[index * PAYLOAD:(index + 1) * PAYLOAD]


class HalfDuplexServer:
    def __init__(self, transport, files, ui):
        self.transport, self.files, self.ui = transport, files, ui
        self.active = None
        self.messages = MessageAssembler()
        self.responses = OrderedDict()
        self.closed = OrderedDict()
        self.cancellations = OrderedDict()
        self.set_profiles()

    def set_profiles(self):
        profiles = [profile(CONTACT, RPC_PACKET), profile(CONTACT, SHORT_PACKET)]
        if self.active:
            options = self.active['options']
            profiles += transfer_profiles(options['spec'], options['adaptive'])
        self.transport.set_profiles(profiles)

    @staticmethod
    def remember(cache, key, value, limit=64):
        cache[key] = value
        while len(cache) > limit:
            cache.popitem(last=False)

    def release(self, note='Listening for client requests.'):
        s = self.active
        if s:
            for field in ('record', 'assembler'):
                if s.get(field):
                    s[field].close()
            assembly = s.get('assembler')
            if assembly and assembly.retained and assembly.prefix and not assembly.result:
                block = min(math.ceil(assembly.count / CHUNK), assembly.prefix // CHUNK + 1)
                note += f' Retained {assembly.expected["name"]}; resume from block {block}.'
            self.remember(self.closed, s['sid'], dict(closed=True), 64)
        self.active = None
        self.set_profiles()
        self.ui.status(note)

    def run(self):
        self.ui.status('Listening on default audio devices. Files are shared from out/.')
        try:
            while True:
                packet = self.transport.receive(.05)
                if packet:
                    self.receive(packet)
                # Drain decoded input before starting the next audio train.
                if self.transport.events.empty():
                    self.tick()
        finally:
            self.release('Server stopped.')

    def receive(self, packet):
        if packet.get('rpc'):
            self.message(packet['rpc'])
            return
        if packet.get('message'):
            m = self.messages.accept(packet)
            if m is not None:
                self.message(m)
            return
        s = self.active
        if not s or s.get('closing') or s.get('cancelled'):
            return
        s['touched'] = time.monotonic()
        if s['op'] == 'tune':
            probe = s.get('probe')
            if (probe and not packet.get('control') and packet['id'] == probe['id'] and packet['count'] == probe['count']
                    and packet['profile'].key == profile(probe['spec']).key
                    and packet['block'] == probe['record'].block(packet['index'])):
                probe['seen'].add(packet['index'])
                self.ui.progress(packet['index'], len(probe['seen']))
            return
        info = s['info']
        if packet['id'] != info['id'] or packet['count'] != info['count']:
            return
        if packet.get('control'):
            if s.get('sender'):
                s['sender'].report(packet)
            elif packet['kind'] == 'poll' and s['direction'] == 'receive' and s['started']:
                if packet['start'] + packet['size'] <= info['count']:
                    # Make acknowledged prefix data durable before replying.
                    s['assembler'].checkpoint()
                    bitmap, received = s['assembler'].window(packet['start'], packet['size'], packet['bitmap'])
                    self.transport.control(dict(packet, kind='complete' if s['status'] == 'complete' else 'report',
                                                bitmap=bitmap, received=received))
            return
        if s['direction'] != 'receive' or not s['started'] or s['status'] in ('complete', 'failed'):
            return
        try:
            result = s['assembler'].accept(packet)
            self.ui.progress(packet['index'], s['assembler'].received)
            if result:
                s['result'], s['status'] = result, 'complete'
                self.ui.status('Verified and saved to in/' + result['saved'])
        except (ValueError, OSError, UnicodeError) as error:
            s['error'], s['status'] = str(error), 'failed'
            # Do not acknowledge corrupt or unsaved data as present.
            s['assembler'].discard()
            s['assembler'] = Assembly(self.files.incoming, info['id'], info['count'], info)
            self.ui.status('File validation or save failed; cancel and retry the transfer.')

    def message(self, m):
        if (not isinstance(m, dict) or m.get('v') != 14 or not isinstance(m.get('sid'), str)
                or not re.fullmatch('[0-9a-f]{16}', m['sid']) or type(m.get('rid')) is not int
                or not 0 <= m['rid'] <= 0xffffffff or not isinstance(m.get('method', ''), str)):
            return
        method = m.get('method')
        if method in ('ABORT', 'ABORT_ACK', 'ABORT_FIN'):
            self.abort_message(m)
            return
        if m.get('type') != 'request' or m['sid'] in self.cancellations:
            return
        s = self.active
        if method == 'CLOSE_ACK':
            if s and s['sid'] == m['sid'] and s.get('closing', {}).get('rid') == m['rid']:
                self.release()
            return
        key = (m['sid'], m['rid'])
        after = None
        if key in self.responses:
            reply = self.responses[key]
        else:
            reply = dict(v=14, type='response', sid=m['sid'], rid=m['rid'], ok=True)
            if m.get('compact'):
                reply.update(method=method, compact=True, fast=bool(m.get('fast')))
            try:
                data, after = self.request(m)
                reply['data'] = data
            except (ValueError, OSError, KeyError, TypeError, UnicodeError) as error:
                reply.update(ok=False, error=str(error) or 'Invalid request.')
                self.ui.status('Request rejected: ' + reply['error'])
            self.remember(self.responses, key, reply)
        self.transport.message(reply)
        s = self.active
        if method == 'CLOSE' and reply['ok'] and s and s['sid'] == m['sid'] and s.get('closing'):
            self.send_fin(s['closing'])
        if after:
            after()

    def request(self, m):
        method, sid = m['method'], m['sid']
        params = m.get('params') or {}
        if not isinstance(params, dict):
            raise ValueError('Invalid request parameters.')
        s = self.active
        if method in ('HELLO', 'TUNE_BEGIN'):
            if s and (s['sid'] != sid or (s['op'] == 'tune') != (method == 'TUNE_BEGIN')):
                raise ValueError('The server is busy with another session.')
            if not s:
                if sid in self.closed:
                    raise ValueError('This session has already ended.')
                if method == 'TUNE_BEGIN':
                    if params.get('duplex', 'half') != 'half':
                        raise ValueError('Select half-duplex on both devices.')
                    options, op = dict(spec=dict(CONTACT), window=4, adaptive=False, duplex='half'), 'tune'
                else:
                    options, op = validate_options(params), params.get('op')
                    if op not in ('list', 'get', 'put'):
                        raise ValueError('Unsupported file operation.')
                    if op == 'list' and options.get('startBlock'):
                        raise ValueError('File listings must start from block 1.')
                s = dict(sid=sid, options=options, op=op, started=False, status='ready',
                         result=None, error=None, touched=time.monotonic())
                self.active = s
                try:
                    if op == 'put':
                        file = params.get('file')
                        if not isinstance(file, dict):
                            raise ValueError('Missing upload metadata.')
                        s['info'] = validate_info(dict(file, id=secrets.randbits(32)))
                        s['direction'] = 'receive'
                        s['assembler'] = Assembly(self.files.incoming, s['info']['id'], s['info']['count'], s['info'],
                                                  retain='checksum' in s['info'], start_block=options.get('startBlock', 1))
                    elif op in ('list', 'get'):
                        if op == 'list':
                            manifest = json.dumps(dict(v=1, files=self.files.list()), ensure_ascii=False, separators=(',', ':')).encode('utf-8')
                            s['record'] = Record.from_bytes('files.json', manifest)
                        else:
                            self.ui.status('Preparing the requested file and checksum.')
                            s['record'] = self.files.record(params.get('path'))
                        s['info'] = s['record'].info(secrets.randbits(32))
                        s['direction'] = 'send'
                    if op != 'tune':
                        start_offset(options.get('startBlock', 1), s['info']['count'])
                    self.set_profiles()
                except BaseException:
                    self.release('Request preparation failed; listening.')
                    raise
            s['touched'] = time.monotonic()
            if method == 'TUNE_BEGIN':
                return dict(maxFrequency=22000, duplex='half'), None
            return dict(info=s['info'], options=s['options']), None
        if not s or s['sid'] != sid:
            if sid in self.closed and method in ('STATUS', 'CLOSE'):
                return self.closed[sid], None
            raise ValueError('The session does not exist or has ended.')
        s['touched'] = time.monotonic()
        if s.get('closing') and method not in ('CLOSE', 'STATUS'):
            raise ValueError('The session is closing.')
        if method.startswith('TUNE_'):
            if s['op'] != 'tune':
                raise ValueError('Not a tuning session.')
            if method == 'TUNE_PREPARE':
                spec = validate_spec(params.get('spec'))
                p = profile(spec)
                count, id, direction = params.get('count'), params.get('id'), params.get('direction', 'both')
                if type(count) is not int or count not in (1, 2, 3, 4, 8) or type(id) is not int or not 0 <= id <= 0xffffffff or direction not in ('both', 'upload', 'download'):
                    raise ValueError('Invalid probe parameters.')
                s['probe'] = dict(spec=spec, count=count, id=id, direction=direction,
                                  record=ProbeRecord(id, count), seen=set(), sent=False)
                s['options'] = dict(spec=spec, window=4, adaptive=False, duplex='half')
                self.set_profiles()
                self.ui.begin('Tuning', 'Probe', count, p.frame / RATE)
                self.ui.status(f'Probe {direction}: {spec["low"]}-{spec["high"]} Hz, FFT {spec["fft"]}, '
                               f'{MODES[spec["mode"]].upper()}, FEC {FEC[spec["fec"]]}, '
                               f'CP {PREFIXES[spec["cp"]]:g}; {count} packets.')
                return dict(ready=True), None
            probe = s.get('probe')
            if not probe or params.get('id') != probe['id']:
                raise ValueError('Probe identification mismatch.')
            if method == 'TUNE_DOWN':
                if not probe['sent']:
                    if probe['direction'] != 'upload':
                        self.transport.data(probe['record'], probe, range(probe['count']), profile(probe['spec']),
                                            lambda i: self.ui.progress(i, i + 1), lead=.25 if m.get('fast') else .8)
                    probe['sent'] = True
                self.ui.status(f'Probe upload: {len(probe["seen"])}/{probe["count"]} packets verified.')
                return dict(sent=True, received=len(probe['seen'])), None
            raise ValueError('Unsupported tuning request.')
        if method == 'START':
            if s['op'] == 'tune':
                raise ValueError('A tuning session cannot start a file transfer.')
            if not s['started']:
                s['started'], s['status'] = True, 'transferring'
                p = profile(s['options']['spec'])
                overhead = (2 * profile(CONTACT, SHORT_PACKET).frame / RATE + 2.7) / min(256, s['options']['window'] * CHUNK)
                self.ui.begin('Sending' if s['direction'] == 'send' else 'Receiving',
                              s['info']['name'], s['info']['count'], p.frame / RATE + overhead,
                              initial=start_offset(s['options'].get('startBlock', 1), s['info']['count']))
                if s['direction'] == 'send':
                    s['sender'] = Sender(self, s)
            return dict(started=True), None
        if method == 'STATUS':
            return dict(status=s['status'], error=s['error'], result=s['result']), None
        if method == 'CLOSE':
            if s.get('direction') == 'receive' and s['status'] != 'complete':
                raise ValueError(s['error'] or 'The file has not been received completely.')
            if s.get('closing') and s['closing']['rid'] != m['rid']:
                raise ValueError('Close identification mismatch.')
            if not s.get('closing'):
                s['closing'] = dict(sid=sid, rid=m['rid'], method='CLOSE_FIN', compact=True,
                                    fast=bool(m.get('fast')), v=14, type='request', params={})
            self.ui.status('Waiting for final close acknowledgement.')
            return dict(closing=True), None
        raise ValueError('Unsupported request.')

    def send_fin(self, frame):
        self.transport.message({k: v for k, v in frame.items() if k != 'deadline'})
        frame['deadline'] = time.monotonic() + profile(CONTACT, SHORT_PACKET).frame / RATE + 1.45

    def abort_message(self, m):
        if m.get('type') != 'request':
            return
        sid, rid, method = m['sid'], m['rid'], m['method']
        if method == 'ABORT':
            c = self.cancellations.get(sid)
            if c and c['rid'] != rid:
                return
            if not c:
                c = dict(v=14, type='request', method='ABORT_FIN', sid=sid, rid=rid,
                         compact=True, fast=bool(m.get('fast')), params={})
                self.remember(self.cancellations, sid, c, 64)
            if self.active and self.active['sid'] == sid:
                self.active['cancelled'] = True
            self.transport.message(dict(v=14, type='response', method='ABORT', sid=sid, rid=rid,
                                        compact=True, fast=bool(m.get('fast')), ok=True, data=dict(closed=True)))
            self.send_fin(c)
            self.ui.status('Cancellation acknowledged; waiting for final confirmation.')
        elif method == 'ABORT_ACK':
            c = self.cancellations.get(sid)
            if c and c['rid'] == rid:
                c['deadline'] = float('inf')
                if self.active and self.active['sid'] == sid:
                    self.release('Transfer cancelled; listening.')

    def tick(self):
        now = time.monotonic()
        for c in self.cancellations.values():
            if now >= c.get('deadline', float('inf')):
                c['fast'] = False
                self.send_fin(c)
                return
        s = self.active
        if not s or s.get('cancelled'):
            return
        if s.get('closing'):
            if now >= s['closing'].get('deadline', float('inf')):
                s['closing']['fast'] = False
                self.send_fin(s['closing'])
            return
        if s.get('sender') and s['status'] == 'transferring':
            try:
                s['sender'].tick()
            except (ValueError, OSError) as error:
                s['status'], s['error'] = 'failed', str(error)
                self.ui.status('Transmission failed: ' + str(error))
        elif not s['started'] or s['op'] == 'tune':
            longest = max(p.frame / RATE for p in transfer_profiles(s['options']['spec'], s['options']['adaptive']))
            if now - s['touched'] > max(180, longest * (12 if s['op'] == 'tune' else 4)):
                self.release('Idle session expired; listening.')


def simplex_send(transport, ui, record, spec, feedback=''):
    p, info = profile(spec), record.info()
    while True:
        try:
            chunks = requested_chunks(feedback, info['id'], info['count'])
        except ValueError as error:
            ui.status(str(error))
            feedback = ui.input_feedback(transport.check)
            if not feedback:
                return
            continue
        target = sum(min(CHUNK, info['count'] - (chunk - 1) * CHUNK) for chunk in chunks)
        indexes = (i for chunk in chunks for i in range((chunk - 1) * CHUNK, min(chunk * CHUNK, info['count'])))
        ui.begin('Simplex send', record.name, info['count'], p.frame / RATE, target=target)
        ui.status(f'Transfer SC1-{info["id"]:08X}; sending {target} packets.')
        sent = 0

        def played(index):
            nonlocal sent
            sent += 1
            ui.progress(index, sent)

        transport.data(record, info, indexes, p, played)
        ui.status('Playback complete. Enter receiver feedback to resend missing chunks.')
        feedback = ui.input_feedback(transport.check)
        if not feedback:
            ui.status('Simplex playback finished.')
            return


def simplex_receive(transport, ui, files, spec):
    p = profile(spec)
    transport.set_profiles([p])
    transfers, completed = OrderedDict(), OrderedDict()
    ui.status('Simplex receive: listening without acknowledgements.')
    active = None
    try:
        while True:
            packet = transport.receive()
            if not packet or packet.get('rpc') or packet.get('message') or packet.get('control'):
                continue
            key = packet['id'], packet['count']
            if key in completed:
                continue
            if key not in transfers:
                if len(transfers) >= 4:
                    transfers.popitem(last=False)[1].close()
                transfers[key] = Assembly(files.incoming, *key)
            assembly = transfers[key]
            if active != key:
                active = key
                ui.begin('Simplex receive', f'Transfer {key[0]:08X}', key[1], p.frame / RATE)
            try:
                result = assembly.accept(packet)
                ui.progress(packet['index'], assembly.received)
                ui.set_feedback(assembly.feedback())
                if result:
                    HalfDuplexServer.remember(completed, key, True, 64)
                    del transfers[key]
                    ui.status('Verified and saved to in/' + result['saved'])
            except (ValueError, OSError, UnicodeError):
                assembly.close()
                transfers[key] = Assembly(files.incoming, *key)
                ui.set_feedback(transfers[key].feedback())
                ui.status('File validation or save failed. Request all chunks again.')
                active = None
    finally:
        for assembly in transfers.values():
            assembly.close()


# Command-line entry point

def parser():
    result = argparse.ArgumentParser(description='SoundCat acoustic file server for Windows and Linux.')
    result.add_argument('-v', '--verbose', action='store_true',
                        help='run in the foreground with live spectra and transfer status')
    result.add_argument('--stop', action='store_true', help='request shutdown of the running half-duplex server')
    result.add_argument('--list-devices', action='store_true', help='list Windows input/output device IDs and names')
    result.add_argument('--input-device', metavar='DEVICE', help='override the input device (Windows ID/unique name or ALSA PCM name)')
    result.add_argument('--capture-backend', choices=('auto', 'wasapi', 'winmm'),
                        help='Windows default: wasapi (requires RAW); auto allows WinMM fallback; winmm uses legacy capture; Linux default: auto (ALSA)')
    result.add_argument('--background-worker', action='store_true', help=argparse.SUPPRESS)
    result.add_argument('--config', nargs='?', const='', metavar='JSON',
                        help='configure interactively, or load and save settings from a JSON file')
    result.add_argument('--simplex', nargs='?', const='', metavar='FEEDBACK',
                        help='start simplex transfer; optionally resend chunks from a feedback code')
    direction = result.add_mutually_exclusive_group()
    direction.add_argument('--receive', action='store_const', const='receive', dest='direction',
                           help='receive simplex files into in/')
    direction.add_argument('--send', action='store_const', const='send', dest='direction',
                           help='send a simplex file from out/')
    result.add_argument('--file', metavar='NAME', help='select a file from out/ for simplex transmission')
    result.add_argument('--version', action='version', version='SoundCat Python server 1.0 (protocol 14)')
    return result


def select_record(files, name, feedback):
    if name:
        record = files.record(name)
        try:
            requested_chunks(feedback, record.id, record.count)
        except BaseException:
            record.close()
            raise
        return record
    entries = files.list()
    if not entries:
        raise ValueError('No files to send. Place a file in out/.')
    match = re.fullmatch(r'SC1-([0-9a-f]{8}):(.+)', feedback, re.I)
    if feedback and ':' in feedback and not match:
        raise ValueError('Invalid feedback code.')
    if match:
        for entry in entries:
            record = files.record(entry['name'])
            if record.id == int(match[1], 16):
                try:
                    requested_chunks(feedback, record.id, record.count)
                    return record
                except BaseException:
                    record.close()
                    raise
            record.close()
        raise ValueError('No file in out/ matches this feedback code.')
    if len(entries) == 1:
        return files.record(entries[0]['name'])
    if not sys.stdin.isatty():
        raise ValueError('Multiple files are available. Select one with --file NAME or --config.')
    for i, entry in enumerate(entries, 1):
        print(f'{i}. {ascii_text(entry["name"])} ({entry["size"]} bytes)')
    while True:
        value = input('Select file number: ').strip()
        if value.isdigit() and 1 <= int(value) <= len(entries):
            return files.record(entries[int(value) - 1]['name'])
        print('Invalid file number.')


def main(argv=None):
    args = parser().parse_args(argv)
    if (args.direction or args.file is not None) and args.simplex is None:
        parser().error('--receive, --send and --file require --simplex')
    if args.stop and (args.simplex is not None or args.config is not None or args.background_worker
                      or args.list_devices or args.input_device is not None or args.capture_backend is not None):
        parser().error('--stop cannot be combined with transfer, configuration or device options')
    if args.list_devices and (args.simplex is not None or args.config is not None or args.background_worker):
        parser().error('--list-devices cannot be combined with transfer or configuration options')
    entry = Path(sys.executable if getattr(sys, 'frozen', False) else __file__).resolve()
    root = entry.parent
    if args.stop:
        try:
            requested = request_stop(root)
            if args.verbose:
                print('Shutdown requested.' if requested else 'No server is running.')
            return 0
        except (OSError, ValueError, KeyError) as error:
            if args.verbose:
                print('Error: ' + str(error).encode('ascii', 'backslashreplace').decode('ascii'), file=sys.stderr)
            return 1
    if not args.verbose and not args.background_worker and not args.list_devices and args.config is None and args.simplex is None:
        try:
            launch(entry, input_device=args.input_device, capture_backend=args.capture_backend)
            return 0
        except OSError as error:
            if getattr(sys, 'frozen', False):
                return 1
            try:
                with (root / 'soundcat_server.log').open('a', encoding='ascii', errors='backslashreplace') as log:
                    log.write('Startup error: ' + str(error) + '\n')
            except OSError:
                pass
            return 1
    if np is None:
        print('Error: NumPy is required. Install it with: python -m pip install numpy', file=sys.stderr)
        return 1
    ui = transport = record = instance = None
    previous_sigterm = None
    try:
        if args.list_devices:
            if sys.platform != 'win32':
                raise ValueError('Device listing is available on Windows; on Linux use ALSA PCM names.')
            for device in windows_devices():
                print(f'{device["direction"]} [{device["id"]}]: ' + ascii_text(device['name']))
            return 0
        if args.simplex is None and args.config is None:
            instance = ServerInstance(root)
            instance.acquire()
        files = DirectoryFiles(root)
        path = root / 'soundcat_config.json'
        config = load_config(path)
        if args.input_device is not None:
            config['input_device'] = args.input_device
        if args.capture_backend is not None:
            config['capture_backend'] = args.capture_backend
        if args.config is not None:
            if args.config:
                source = Path(args.config)
                if not source.is_file():
                    raise ValueError('The specified configuration file does not exist.')
                config = load_config(source)
                if args.input_device is not None:
                    config['input_device'] = args.input_device
                if args.capture_backend is not None:
                    config['capture_backend'] = args.capture_backend
            else:
                config = configure(config, files)
            save_config(path, config)
            print('Configuration saved to soundcat_config.json.')
            if args.simplex is None:
                return 0
        direction = args.direction or config['direction']
        if args.simplex is not None:
            if direction == 'receive' and (args.simplex or args.file):
                raise ValueError('Feedback codes and --file apply to simplex sending only.')
            if direction == 'send':
                record = select_record(files, args.file if args.file is not None else config['file'], args.simplex)
        ui = Terminal('Half-duplex server' if args.simplex is None else 'Simplex ' + direction,
                      config['refresh'], enabled=args.verbose)
        ui.start()
        transport = Transport(ui, config['gain'], config['input_device'], config['output_device'],
                              capture_backend=config['capture_backend'])
        if instance:
            instance.monitor(transport.stop)
            previous_sigterm = signal.signal(signal.SIGTERM, lambda *_: transport.stop.set())
        if args.simplex is None:
            server = HalfDuplexServer(transport, files, ui)
            transport.start()
            server.run()
        else:
            transport.start()
            if direction == 'receive':
                simplex_receive(transport, ui, files, config['spec'])
            else:
                simplex_send(transport, ui, record, config['spec'], args.simplex)
        return 0
    except AlreadyRunning as error:
        if args.verbose:
            print(str(error), file=sys.stderr)
        return 0 if args.background_worker else 1
    except (KeyboardInterrupt, EOFError):
        if ui:
            if not ui.note.startswith('Server stopped.'):
                ui.status('Stopped.')
        else:
            print('Stopped.')
        return 0
    except (ValueError, OSError, AudioError) as error:
        if ui:
            ui.status('Error: ' + ascii_text(error))
        if not ui or not args.verbose:
            print('Error: ' + ascii_text(error), file=sys.stderr)
        return 1
    finally:
        if transport:
            transport.close()
        if record:
            record.close()
        if ui:
            ui.close()
        if previous_sigterm is not None:
            signal.signal(signal.SIGTERM, previous_sigterm)
        if instance:
            instance.close()


if __name__ == '__main__':
    sys.exit(main())

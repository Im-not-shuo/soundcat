"""Wire-oracle, protocol, file-safety, and command-line regression tests."""

import base64
import contextlib
import ctypes
import io
import json
import math
import os
from pathlib import Path
import queue
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from scserver.soundcat_server import (AlsaAudio, AudioError, WaveFormat, WaveHeader, WaveInCaps,
                            WaveOutCaps, WinAudio, resolve_wave_device, windows_devices)
from scserver.soundcat_server import load_config, save_config, validate_config
from scserver.soundcat_server import (CHUNK, CONTACT, DATA_MAGIC, MODES, PACKET, PAYLOAD,
                            RPC_PACKET, SHORT_PACKET, MessageAssembler, Receiver,
                            build_packet, compact_packet, control_packet, demodulate,
                            modulate, parse_packet, profile, requested_chunks, rpc_packets)
from scserver.soundcat_server import HalfDuplexServer, simplex_send
from scserver.soundcat_server import Assembly, DirectoryFiles, Record, disk_name
from scserver.soundcat_server import Terminal, ascii_text
from scserver.soundcat_server import parser, select_record


class ModemTests(unittest.TestCase):
    def test_round_trip_all_modes_fec_and_prefixes(self):
        rng = np.random.default_rng(15)
        payload = rng.integers(0, 256, 1024, dtype=np.uint8).tobytes()
        raw = build_packet(DATA_MAGIC, 123, 0, 1, payload)
        for mode in MODES:
            for fec in range(4):
                spec = dict(CONTACT, mode=mode, fec=fec, cp=(mode + fec) % 6)
                p = profile(spec)
                with self.subTest(mode=mode, fec=fec):
                    wave = modulate(raw, p)
                    decoded = demodulate(wave * .43, 0, p)
                    self.assertEqual(decoded['block'], payload)

    def test_noise_streaming_and_duplicate_frames(self):
        p = profile(dict(CONTACT, mode=2))
        raw = build_packet(DATA_MAGIC, 11, 0, 1, b'streaming')
        wave = modulate(raw, p)
        samples = np.concatenate((np.zeros(139), wave, np.zeros(121), wave, np.zeros(2048)))
        samples += np.random.default_rng(4).normal(0, .0005, len(samples))
        receiver, packets = Receiver(p), []
        for at in range(0, len(samples), 2048):
            packets += receiver.push(samples[at:at + 2048])
        self.assertEqual([p['block'] for p in packets], [b'streaming'] * 2)
        self.assertLess(len(receiver.buffer), p.frame + 4096)

    def test_extended_control_and_crc(self):
        frame = dict(kind='report', id=9, seq=65535, start=70000, size=256,
                     count=80000, received=255, bitmap=bytes([1] + [0] * 31))
        raw = control_packet(frame)
        parsed = parse_packet(raw, profile(CONTACT, SHORT_PACKET))
        for field in frame:
            self.assertEqual(parsed[field], frame[field])
        damaged = bytearray(raw)
        damaged[22] ^= 1
        self.assertIsNone(parse_packet(damaged, profile(CONTACT, SHORT_PACKET)))

    def test_feedback_validation(self):
        self.assertEqual(requested_chunks('SC1-1234ABCD:3,1-2,2', 0x1234abcd, 41), [1, 2, 3])
        for text in ('SC1-00000000:1', '0', '4', '3-2', '1,,2', 'SC1-nope:1'):
            with self.subTest(text=text), self.assertRaises(ValueError):
                requested_chunks(text, 0x1234abcd, 41)

    def test_message_reordering_duplicates_and_count(self):
        value = dict(v=14, data='long text' * 80)
        packets = [parse_packet(p, profile(CONTACT, RPC_PACKET)) for p in rpc_packets(value)]
        assembler = MessageAssembler()
        result = None
        for packet in reversed(packets):
            result = assembler.accept(packet) or result
        self.assertEqual(result, value)
        self.assertIsNone(assembler.accept(packets[0]))


@unittest.skipUnless(shutil.which('node'), 'Node.js is required for the browser wire oracle')
class BrowserWireTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.peer = subprocess.Popen(['node', str(ROOT / 'tests/python_wire_peer.cjs'), 'modem'],
                                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

    @classmethod
    def tearDownClass(cls):
        cls.peer.stdin.close()
        cls.peer.wait(timeout=5)
        cls.peer.stdout.close()
        cls.peer.stderr.close()

    def query(self, task):
        self.peer.stdin.write(json.dumps(task) + '\n')
        self.peer.stdin.flush()
        result = json.loads(self.peer.stdout.readline())
        self.assertNotIn('error', result)
        return result

    def test_bidirectional_waveform_compatibility(self):
        block = bytes(range(256)) * 4
        for mode in MODES:
            for fec in range(4):
                spec = dict(CONTACT, mode=mode, fec=fec, cp=(mode + fec) % 6)
                p = profile(spec)
                with self.subTest(mode=mode, fec=fec):
                    expected = self.query(dict(op='encode', spec=spec, bytes=PACKET, block=list(block)))
                    raw = build_packet(DATA_MAGIC, 123, 0, 1, block)
                    self.assertEqual(base64.b64decode(expected['raw']), raw)
                    browser_wave = np.frombuffer(base64.b64decode(expected['wave']), dtype='<f4')
                    python_wave = modulate(raw, p)
                    np.testing.assert_allclose(python_wave, browser_wave, atol=1e-6)
                    self.assertEqual(demodulate(browser_wave, 0, p)['block'], block)
                    decoded = self.query(dict(op='decode', spec=spec, bytes=PACKET,
                                              wave=base64.b64encode(python_wave.astype('<f4').tobytes()).decode()))
                    self.assertEqual(base64.b64decode(decoded['packet']['block']), block)

    def test_short_control_and_compact_rpc_wire(self):
        frame = dict(kind='report', id=8, seq=31, start=70000, size=256, count=90000,
                     received=256, bitmap=[0] * 32)
        cases = [(dict(control=frame), control_packet(frame))]
        methods = ('TUNE_BEGIN', 'TUNE_PREPARE', 'TUNE_DOWN', 'CLOSE', 'ABORT', 'CLOSE_ACK', 'CLOSE_FIN', 'TUNE_RESULT', 'ABORT_FIN', 'ABORT_ACK')
        for method in methods:
            m = dict(v=14, type='request', method=method, sid='12345678aabbccdd', rid=37,
                     compact=True, fast=True, params=dict(spec=CONTACT, count=3, id=123, direction='both'))
            cases.append((dict(message=m), compact_packet(m)))
        for task, raw in cases:
            with self.subTest(task=task):
                expected = self.query(dict(op='encode', spec=CONTACT, bytes=SHORT_PACKET, **task))
                self.assertEqual(base64.b64decode(expected['raw']), raw)
                p = profile(CONTACT, SHORT_PACKET)
                np.testing.assert_allclose(modulate(raw, p), np.frombuffer(base64.b64decode(expected['wave']), '<f4'), atol=1e-6)
                self.assertIsNotNone(demodulate(np.frombuffer(base64.b64decode(expected['wave']), '<f4'), 0, p))

    def test_weak_high_rate_probe_preserves_browser_precision(self):
        spec = dict(low=2000, high=22000, fft=512, cp=5, mode=8, fec=3)
        p = profile(spec)
        block = np.random.default_rng(19).bytes(PAYLOAD)
        samples = modulate(build_packet(DATA_MAGIC, 123, 0, 1, block), p) * .01
        self.assertEqual(demodulate(samples, 0, p)['block'], block)
        browser = self.query(dict(op='decode', spec=spec, bytes=PACKET,
                                 wave=base64.b64encode(samples.astype('<f4').tobytes()).decode()))
        self.assertEqual(base64.b64decode(browser['packet']['block']), block)
        # Reproduce the old capture path's loss before decoding even begins.
        pcm16 = (samples * 32767).astype('<i2').astype(np.float32) / 32768
        self.assertIsNone(demodulate(pcm16, 0, p))


class FileTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.files = DirectoryFiles(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def transfer(self, record, directory=None, indexes=None):
        a = Assembly(directory or self.files.incoming, record.id, record.count)
        for index in indexes if indexes is not None else reversed(range(record.count)):
            result = a.accept(dict(id=record.id, count=record.count, index=index, block=record.block(index)))
        return a, result

    def test_streaming_assembly_and_collision(self):
        content = bytes(range(256)) * 200
        with contextlib.closing(Record.from_bytes('sample.bin', content)) as record:
            assembly, result = self.transfer(record)
            self.assertEqual(assembly.received, record.count)
            self.assertEqual((self.files.incoming / result['saved']).read_bytes(), content)
            _, second = self.transfer(record)
            self.assertEqual(second['saved'], 'sample (1).bin')
            self.assertEqual((self.files.incoming / 'sample.bin').read_bytes(), content)

    def test_empty_file_and_partial_feedback(self):
        with contextlib.closing(Record.from_bytes('empty.txt', b'')) as record:
            a, result = self.transfer(record)
            self.assertEqual(result['size'], 0)
            self.assertEqual(a.feedback(), '')
        with contextlib.closing(Record.from_bytes('test.bin', bytes(40 * PAYLOAD))) as record:
            a, result = self.transfer(record, indexes=range(16, 32))
            self.assertIsNone(result)
            self.assertEqual(a.feedback(), f'SC1-{record.id:08X}:1,3')
            a.close()

    def test_crc_failure_never_saves(self):
        with contextlib.closing(Record.from_bytes('bad.bin', b'content')) as record:
            a = Assembly(self.files.incoming, record.id, record.count)
            damaged = bytearray(record.block(0))
            damaged[-1] ^= 1
            with self.assertRaises(ValueError):
                a.accept(dict(id=record.id, count=1, index=0, block=damaged))
            a.close()
            self.assertEqual(list(self.files.incoming.glob('bad*')), [])

    def test_paths_manifest_refresh_and_portable_names(self):
        for name in ('../outside', '/absolute', '..', 'a\\b', 'a\x00b'):
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.files.record(name)
        (self.files.outgoing / 'a.bin').write_bytes(b'a')
        self.assertEqual([e['name'] for e in self.files.list()], ['a.bin'])
        (self.files.outgoing / 'b.bin').write_bytes(b'b')
        self.assertEqual(len(self.files.list()), 2)
        if os.name != 'nt':
            (self.files.outgoing / 'link').symlink_to(self.files.outgoing / 'a.bin')
            self.assertEqual(len(self.files.list()), 2)
            with self.assertRaises(ValueError):
                self.files.record('link')
        self.assertEqual(disk_name('CON.txt'), '_CON.txt')
        self.assertEqual(disk_name('a:b?.txt'), 'a_b_.txt')

    def test_source_mutation_and_feedback_auto_selection(self):
        (self.files.outgoing / 'one').write_bytes(b'one')
        (self.files.outgoing / 'two').write_bytes(b'two')
        with contextlib.closing(self.files.record('two')) as record:
            code = f'SC1-{record.id:08X}:1'
        with contextlib.closing(select_record(self.files, '', code)) as record:
            self.assertEqual(record.name, 'two')
            (self.files.outgoing / 'two').write_bytes(b'changed')
            with self.assertRaises(ValueError):
                record.block(0)

    def test_durable_prefix_reopens_under_new_session_and_saves_full_file(self):
        content = bytes(range(256)) * 300
        with contextlib.closing(Record.from_bytes('resume.bin', content)) as record:
            first = Assembly(self.files.incoming, 1, record.count, record.info(1), retain=True)
            for index in range(40):
                first.accept(dict(id=1, count=record.count, index=index, block=record.block(index)))
            first.close()
            second = Assembly(self.files.incoming, 999, record.count, record.info(999), retain=True, start_block=3)
            self.assertEqual(second.received, 32)
            self.assertEqual(second.file.seek(0, os.SEEK_END), 32 * PAYLOAD)
            for index in reversed(range(32, record.count)):
                result = second.accept(dict(id=999, count=record.count, index=index, block=record.block(index)))
            self.assertEqual((self.files.incoming / result['saved']).read_bytes(), content)
            self.assertEqual(list((self.files.incoming / '.soundcat-partials').iterdir()), [])
            second.close()

    def test_resume_rejects_missing_changed_and_corrupt_prefix_without_destroying_checkpoint(self):
        with contextlib.closing(Record.from_bytes('resume.bin', bytes(PAYLOAD * 40))) as record:
            first = Assembly(self.files.incoming, 1, record.count, record.info(1), retain=True)
            for index in range(31):
                first.accept(dict(id=1, count=record.count, index=index, block=record.block(index)))
            first.checkpoint()
            with self.assertRaisesRegex(ValueError, 'prefix'):
                Assembly(self.files.incoming, 2, record.count, record.info(2), retain=True, start_block=3)
            first.accept(dict(id=1, count=record.count, index=31, block=record.block(31)))
            first.close()
            with self.assertRaisesRegex(ValueError, 'prefix'):
                Assembly(self.files.incoming, 2, record.count, dict(record.info(2), checksum=record.checksum ^ 1), retain=True, start_block=3)
            restored = Assembly(self.files.incoming, 2, record.count, record.info(2), retain=True, start_block=3)
            self.assertEqual(restored.received, 32)
            restored.close()
            with first.record_path.open('r+b') as output:
                output.write(b'\0' * 10)
            with self.assertRaisesRegex(ValueError, 'prefix'):
                Assembly(self.files.incoming, 3, record.count, record.info(3), retain=True, start_block=3)

    def test_resumed_file_checks_crc_of_retained_content_not_just_new_tail(self):
        with contextlib.closing(Record.from_bytes('crc-resume.bin', bytes(PAYLOAD * 20))) as record:
            first = Assembly(self.files.incoming, 1, record.count, record.info(1), retain=True)
            for index in range(16):
                first.accept(dict(id=1, count=record.count, index=index, block=record.block(index)))
            first.close()
            with first.record_path.open('r+b') as output:
                output.seek(1000)
                output.write(b'\xff')
            second = Assembly(self.files.incoming, 2, record.count, record.info(2), retain=True, start_block=2)
            with self.assertRaisesRegex(ValueError, 'CRC'):
                for index in range(16, record.count):
                    second.accept(dict(id=2, count=record.count, index=index, block=record.block(index)))
            second.discard()
            self.assertFalse((self.files.incoming / 'crc-resume.bin').exists())


class FakeTransport:
    def __init__(self):
        self.events = queue.Queue()
        self.messages = []
        self.controls = []
        self.trains = []

    def set_profiles(self, profiles):
        self.profiles = profiles

    def message(self, message):
        self.messages.append(message.copy())

    def control(self, frame):
        self.controls.append(frame.copy())

    def data(self, record, info, indexes, p, played=None, lead=.8):
        indexes = list(indexes)
        self.trains.append(indexes)
        for i in indexes:
            record.block(i)
            if played:
                played(i)

    def check(self):
        pass


class ProtocolTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.files = DirectoryFiles(self.temp.name)
        self.transport = FakeTransport()
        self.ui = Terminal('test', stream=io.StringIO())
        self.server = HalfDuplexServer(self.transport, self.files, self.ui)
        self.sid = '1234567812345678'
        self.rid = 0

    def tearDown(self):
        self.server.release()
        self.temp.cleanup()

    def request(self, method, params=None, rid=None):
        self.rid += 1
        m = dict(v=14, type='request', sid=self.sid, rid=self.rid if rid is None else rid,
                 method=method, params=params or {})
        self.server.message(m)
        return self.transport.messages[-1]

    def test_upload_duplicate_hello_start_poll_and_close(self):
        content = b'upload data' * 500
        with contextlib.closing(Record.from_bytes('upload.txt', content)) as record:
            params = dict(op='put', spec=CONTACT, window=4, adaptive=False, file=record.info())
            reply = self.request('HELLO', params)
            info = reply['data']['info']
            duplicate = self.request('HELLO', params, rid=1)
            self.assertEqual(duplicate, reply)
            self.request('START')
            for index in reversed(range(record.count)):
                packet = dict(id=info['id'], count=info['count'], index=index, block=record.block(index))
                self.server.receive(packet)
                self.server.receive(packet)
            self.assertEqual((self.files.incoming / 'upload.txt').read_bytes(), content)
            poll = dict(control=True, kind='poll', id=info['id'], count=info['count'], seq=3,
                        start=0, size=info['count'], bitmap=bytes([255] * math.ceil(info['count'] / 8)))
            self.server.receive(poll)
            self.assertEqual(self.transport.controls[-1]['kind'], 'complete')
            self.assertFalse(any(self.transport.controls[-1]['bitmap']))
            self.request('CLOSE')
            fin = self.transport.messages[-1]
            self.assertEqual(fin['method'], 'CLOSE_FIN')
            self.server.message(dict(fin, method='CLOSE_ACK'))
            self.assertIsNone(self.server.active)

    def test_download_repairs_only_requested_packets_and_retries_poll(self):
        (self.files.outgoing / 'data.bin').write_bytes(bytes(PAYLOAD * 300))
        reply = self.request('HELLO', dict(op='get', path='data.bin', spec=CONTACT, window=32, adaptive=True))
        self.request('START')
        self.server.tick()
        self.assertEqual(len(self.transport.trains[0]), 301)
        poll = self.transport.controls[-1]
        self.assertEqual(poll['size'], 256)
        sender = self.server.active['sender']
        sender.deadline = 0
        self.server.tick()
        self.assertEqual(self.transport.controls[-1], poll)
        bitmap = bytearray(32)
        bitmap[0] = 0x40
        self.server.receive(dict(poll, control=True, kind='report', bitmap=bitmap, received=255))
        self.server.tick()
        self.assertEqual(self.transport.trains[-1], [1])
        poll = self.transport.controls[-1]
        self.server.receive(dict(poll, control=True, kind='report', bitmap=bytes(32), received=1))
        self.server.tick()
        self.assertEqual(self.transport.controls[-1]['start'], 256)
        self.assertEqual(self.transport.controls[-1]['size'], 45)
        poll = self.transport.controls[-1]
        self.server.receive(dict(poll, control=True, kind='complete', bitmap=bytes(6), received=45))
        self.assertEqual(self.server.active['status'], 'complete')
        self.assertEqual(self.ui.done, 301)

    def test_tuning_abort_and_busy_sessions(self):
        self.request('TUNE_BEGIN')
        self.request('TUNE_PREPARE', dict(spec=CONTACT, count=2, id=123, direction='both'))
        probe = self.server.active['probe']
        self.server.receive(dict(id=123, count=2, index=0, block=probe['record'].block(0), profile=profile(CONTACT)))
        reply = self.request('TUNE_DOWN', dict(id=123))
        self.assertEqual(reply['data'], dict(sent=True, received=1))
        self.request('TUNE_DOWN', dict(id=123), rid=3)
        self.assertEqual(len(self.transport.trains), 1)
        self.request('ABORT')
        fin = self.transport.messages[-1]
        self.assertEqual(fin['method'], 'ABORT_FIN')
        self.server.message(dict(fin, method='ABORT_ACK'))
        self.assertIsNone(self.server.active)

    def test_simplex_repeated_feedback_prompt(self):
        with contextlib.closing(Record.from_bytes('simplex.bin', bytes(PAYLOAD * 33))) as record:
            feedback = iter([f'SC1-{record.id:08X}:2', 'invalid', '3', ''])
            self.ui.input_feedback = lambda check: next(feedback)
            simplex_send(self.transport, self.ui, record, CONTACT)
            self.assertEqual(self.transport.trains, [list(range(34)), list(range(16, 32)), [32, 33]])
            self.assertEqual(self.ui.done, self.ui.target)
            self.assertEqual(self.ui.current, 34)

    def test_upload_resume_survives_server_replacement_and_starts_progress_at_prefix(self):
        content = b'checkpoint' * 8000
        with contextlib.closing(Record.from_bytes('checkpoint.bin', content)) as record:
            params = dict(op='put', spec=CONTACT, window=4, adaptive=False, file=record.info())
            info = self.request('HELLO', params)['data']['info']
            self.request('START')
            for index in range(32):
                self.server.receive(dict(id=info['id'], count=record.count, index=index, block=record.block(index)))
            self.server.release()
            self.server = HalfDuplexServer(self.transport, self.files, self.ui)
            self.sid = '9999888877776666'
            reply = self.request('HELLO', dict(params, startBlock=3))
            self.assertTrue(reply['ok'])
            info = reply['data']['info']
            self.request('START')
            self.assertEqual(self.ui.done, 32)
            for index in range(32, record.count):
                self.server.receive(dict(id=info['id'], count=record.count, index=index, block=record.block(index)))
            self.assertEqual(self.server.active['status'], 'complete')
            self.assertEqual((self.files.incoming / 'checkpoint.bin').read_bytes(), content)

    def test_download_start_bounds_and_listing_rejection(self):
        (self.files.outgoing / 'offset.bin').write_bytes(bytes(PAYLOAD * 40))
        reply = self.request('HELLO', dict(op='get', path='offset.bin', spec=CONTACT, window=4, adaptive=False, startBlock=3))
        self.assertTrue(reply['ok'])
        self.request('START')
        self.server.tick()
        self.assertEqual(self.transport.trains[-1], list(range(32, 41)))
        self.assertEqual(self.transport.controls[-1]['start'], 32)
        self.server.release()
        for op, start in [('list', 2), ('get', 4), ('get', 0), ('get', 1.5)]:
            self.sid = f'{self.rid + 1:016x}'
            reply = self.request('HELLO', dict(op=op, path='offset.bin', spec=CONTACT, window=4, adaptive=False, startBlock=start))
            self.assertFalse(reply['ok'])


class CliTests(unittest.TestCase):
    def test_defaults_and_flags(self):
        self.assertIsNone(parser().parse_args([]).simplex)
        self.assertEqual(parser().parse_args(['--simplex']).simplex, '')
        self.assertEqual(parser().parse_args(['--simplex', '1-2']).simplex, '1-2')
        self.assertEqual(parser().parse_args(['--config']).config, '')

    def test_config_persistence_validation(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'config.json'
            config = load_config(path)
            config['direction'] = 'receive'
            save_config(path, config)
            self.assertEqual(load_config(path), config)
            for invalid in ({'gain': float('nan')}, {'refresh': 0}, {'unknown': 1}, {'file': '../escape'}, {'spec': dict(CONTACT, fft=99)}):
                with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                    validate_config(invalid)

    def test_display_english_and_transfer_totals(self):
        ui = Terminal('Simplex', stream=io.StringIO())
        ui.begin('Sending', '\u4e2d\u6587.zip', 100, .5, target=16)
        ui.progress(31, 8)
        ui.status('Peer says \x1b[2J\u4e2d')
        ui.set_audio_format('Input: Float32 / 48 kHz | Output: PCM16')
        ui.set_input_device('WinMM [1] KT USB Audio')
        ui.spectrum('IN', np.sin(np.arange(48000) * 2 * np.pi * 4000 / 48000))
        text = '\n'.join(ui.lines(120))
        self.assertIn('50.00%', text)
        self.assertIn('Block 2/7', text)
        self.assertIn('Packet 32/100', text)
        self.assertIn('ETA', text)
        self.assertIn('Input: Float32 / 48 kHz', text)
        self.assertIn('Input device: WinMM [1] KT USB Audio', text)
        self.assertIn('\u2588', text)
        self.assertIn('Level (dBFS)', text)
        self.assertIn('kHz', text)
        self.assertTrue(text.replace('\u2588', '').isascii())
        self.assertNotIn('\x1b', text)

    def test_spectrum_coordinates_match_frequency_and_level(self):
        ui = Terminal('test', stream=io.StringIO())
        samples = np.arange(48000) / 48000
        for direction, frequency, level, row in [('IN', 6000, -50, 2), ('OUT', 12000, -25, 1)]:
            # The browser's Blackman FFT convention maps a full-scale sine to 0.21.
            ui.spectrum(direction, 10 ** (level / 20) / .21 * np.sin(2 * np.pi * frequency * samples))
            lines = ui._spectrum_lines(direction, 80, time.monotonic())
            # 73 frequency columns span 0..24 kHz; the y-axis has five labeled levels.
            x = round(frequency / 24000 * 72)
            self.assertEqual(lines[row + 1][6 + x], '\u2588')
            self.assertTrue(all(line[6 + x] == '\u2588' for line in lines[row + 1:6]))
            self.assertIn(str(level), lines[row + 1][:6])
            self.assertFalse(any('\u2588' in line for line in lines[1:row + 1]))
            self.assertEqual(lines[-1].split(), ['kHz', '0', '6', '12', '18', '24'])
        for direction in ('IN', 'OUT'):
            stale = ui._spectrum_lines(direction, 80, time.monotonic() + 1)
            self.assertNotIn('\u2588', '\n'.join(stale))

    def test_audio_warning_expires_without_replacing_session_status(self):
        ui = Terminal('test', stream=io.StringIO())
        ui.status('Listening for client requests.')
        with patch('scserver.soundcat_server.time.monotonic', return_value=100):
            ui.warning('Input discontinuity #1; resynchronizing.')
            self.assertIn('Input discontinuity #1', '\n'.join(ui.lines()))
            self.assertEqual(ui.note, 'Listening for client requests.')
        with patch('scserver.soundcat_server.time.monotonic', return_value=103):
            self.assertIn('Listening for client requests.', ui.lines())
            self.assertNotIn('discontinuity', '\n'.join(ui.lines()))
            ui.warning('Input discontinuity #2; resynchronizing.')
            ui.status('Error: Audio device disconnected.')
            self.assertIn('Error: Audio device disconnected.', ui.lines())
            self.assertNotIn('discontinuity', '\n'.join(ui.lines()))

    def test_high_frequency_signals_below_old_plot_floor_remain_visible(self):
        ui = Terminal('test', stream=io.StringIO())
        for hz in (12000, 16000, 20000, 22000):
            with self.subTest(frequency=hz):
                tone = 10 ** (-84 / 20) * np.sin(np.arange(48000) * 2 * np.pi * hz / 48000)
                ui.spectrum('IN', tone)
                lines = ui._spectrum_lines('IN', 80, time.monotonic(), rows=5)
                x = round(hz / 24000 * 72)
                self.assertEqual(lines[5][6 + x], '\u2588')
                self.assertTrue(lines[5].startswith('-100 |'))

    def test_spectrum_silence_and_full_scale_endpoints(self):
        ui = Terminal('test', stream=io.StringIO())
        ui.spectrum('IN', np.ones(48000))
        self.assertAlmostEqual(ui.magnitudes['IN'][0], .42, delta=.0001)
        ui.spectrum('IN', np.zeros(48000 * 3))
        self.assertNotIn('\u2588', '\n'.join(ui._spectrum_lines('IN', 80, time.monotonic())))

    def test_spectrum_matches_web_audio_tone_levels_and_smoothing(self):
        ui = Terminal('test', stream=io.StringIO())
        tone = np.sin(2 * np.pi * 6000 * np.arange(48000) / 48000)
        ui.spectrum('IN', tone)
        # Blackman coefficients give 0.42 / 2 for a steady bin-centered sine.
        self.assertAlmostEqual(20 * np.log10(ui.magnitudes['IN'][512]), -13.5556, delta=.01)
        self.assertEqual(len(ui.magnitudes['IN']), 2048)
        ui.spectrum('IN', np.zeros(4800))  # Clear the FFT window, retaining smoothing history.
        previous = ui.magnitudes['IN'].copy()
        ui.spectrum('IN', np.zeros(2400))
        np.testing.assert_allclose(ui.magnitudes['IN'], previous * .65, atol=1e-15)

    def test_spectrum_is_independent_of_audio_packets_and_screen_refresh(self):
        samples = np.random.default_rng(41).normal(0, .001, 48000)
        original = samples.copy()
        reference = Terminal('test', stream=io.StringIO())
        split = Terminal('test', stream=io.StringIO(), refresh=1)
        with patch('scserver.soundcat_server.time.monotonic', return_value=100):
            reference.spectrum('IN', samples)
            at = 0
            for size in [480, 2048, 128, 4096] * 8:
                split.spectrum('IN', samples[at:at + size])
                at += size
                split.lines(80, 24)
            split.spectrum('IN', samples[min(at, len(samples)):])
            np.testing.assert_array_equal(split.magnitudes['IN'], reference.magnitudes['IN'])
            before = split.magnitudes['IN'].copy()
            split.lines(120, 40)
            split.lines(60, 18)
            np.testing.assert_array_equal(split.magnitudes['IN'], before)
            np.testing.assert_array_equal(samples, original)
        with patch('scserver.soundcat_server.time.monotonic', return_value=101):
            split.spectrum('IN', np.zeros(4800))
            self.assertFalse(np.any(split.magnitudes['IN']))

    def test_spectrum_layout_keeps_axes_and_feedback_in_small_terminals(self):
        ui = Terminal('test', stream=io.StringIO())
        ui.set_feedback('5-7')
        ui.prompt = '5-7'
        for width, height in [(80, 24), (60, 18), (120, 40)]:
            with self.subTest(width=width, height=height):
                lines = ui.lines(width, height)
                self.assertLess(len(lines), height)
                self.assertTrue(all(len(line) < width and line.isascii() for line in lines))
                title = next(line for line in lines if line.startswith('IN (Input)'))
                ticks = next(line for line in lines if line.startswith('kHz'))
                panel_width = min(44, (width - 4) // 2)
                self.assertEqual(title.index('OUT (Output)'), panel_width + 3)
                self.assertEqual(ticks.count('kHz'), 2)
                self.assertEqual(ticks.index('kHz', 1), panel_width + 3)
                self.assertLessEqual(len(ticks), 91)
                self.assertIn('Feedback: 5-7', lines)
                self.assertTrue(lines[-1].startswith('[ Feedback code'))
        small = '\n'.join(ui.lines(80, 12))
        self.assertIn('Enlarge terminal for spectra.', small)
        self.assertIn('Feedback: 5-7', small)
        self.assertIn('Enlarge terminal for spectra.', '\n'.join(ui.lines(40, 24)))

    def test_native_structure_layout(self):
        self.assertEqual(ctypes.sizeof(WaveFormat), 18)
        self.assertEqual(ctypes.sizeof(WaveInCaps), 80)
        self.assertEqual(ctypes.sizeof(WaveOutCaps), 84)
        self.assertEqual(ctypes.sizeof(WaveHeader), 48 if ctypes.sizeof(ctypes.c_void_p) == 8 else 32)

    def test_help_does_not_require_audio(self):
        result = subprocess.run([sys.executable, 'soundcat_server.py', '--help'],
                                cwd=ROOT / 'scserver', capture_output=True, text=True)
        self.assertEqual(result.returncode, 0)
        self.assertIn('--simplex', result.stdout)
        self.assertTrue(result.stdout.isascii())

    def test_single_script_relocates_and_keeps_runtime_files_beside_it(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            package = root / 'standalone'
            package.mkdir()
            shutil.copy2(ROOT / 'scserver' / 'soundcat_server.py', package / 'soundcat_server.py')
            self.assertEqual([p.name for p in package.iterdir()], ['soundcat_server.py'])
            settings = root / 'settings.json'
            variants = [(root, [str(package / 'soundcat_server.py')]),
                        (package, ['soundcat_server.py']),
                        (package, ['-m', 'soundcat_server'])]
            for index, (cwd, command) in enumerate(variants):
                with self.subTest(command=command):
                    gain = .5 + index * .1
                    settings.write_text(json.dumps(dict(gain=gain)), encoding='ascii')
                    result = subprocess.run([sys.executable, *command, '--config', str(settings)],
                                            cwd=cwd, capture_output=True, text=True, timeout=10)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertIn('Configuration saved', result.stdout)
                    self.assertEqual(load_config(package / 'soundcat_config.json')['gain'], gain)
                    self.assertTrue((package / 'in').is_dir())
                    self.assertTrue((package / 'out').is_dir())
                    self.assertFalse((root / 'soundcat_config.json').exists())
                    self.assertFalse((root / 'in').exists())
                    self.assertFalse((root / 'out').exists())

    def test_single_script_help_and_stop_work_without_numpy(self):
        with tempfile.TemporaryDirectory() as folder:
            script = Path(folder) / 'soundcat_server.py'
            shutil.copy2(ROOT / 'scserver' / 'soundcat_server.py', script)
            for arguments in (['--help'], ['--version'], ['--stop']):
                with self.subTest(arguments=arguments):
                    result = subprocess.run([sys.executable, '-S', str(script), *arguments],
                                            cwd=folder, capture_output=True, text=True, timeout=10)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(result.stderr, '')
            result = subprocess.run([sys.executable, '-S', str(script), '-v'],
                                    cwd=folder, capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 1)
            self.assertIn('NumPy is required', result.stderr)
            self.assertNotIn('Traceback', result.stderr)

    def test_default_startup_uses_script_directory_and_half_duplex(self):
        from scserver import soundcat_server
        transport = FakeTransport()
        transport.start = lambda: None
        transport.close = lambda: None
        transport.stop = threading.Event()
        ui = Terminal('test', stream=io.StringIO())
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(soundcat_server, '__file__', str(Path(directory) / 'soundcat_server.py')), \
                    patch('scserver.soundcat_server.Transport', return_value=transport) as factory, \
                    patch('scserver.soundcat_server.Terminal', return_value=ui), \
                    patch.object(HalfDuplexServer, 'run', side_effect=KeyboardInterrupt) as run:
                self.assertEqual(soundcat_server.main(['-v', '--input-device', '2']), 0)
                run.assert_called_once()
                self.assertEqual(factory.call_args.args[2:], ('2', 'default'))
                self.assertTrue((Path(directory) / 'in').is_dir())
                self.assertTrue((Path(directory) / 'out').is_dir())


class NativeAudioTests(unittest.TestCase):
    def test_windows_device_names_require_a_unique_match(self):
        inputs = ['Microphone (Realtek(R) Audio)', 'Stereo Mix (Realtek(R) Audio)', 'KT USB Audio', 'KT USB Audio Pro']
        outputs = ['Speakers (Realtek(R) Audio)']
        lib = type('Library', (), {})()
        lib.waveInGetNumDevs = lambda: len(inputs)
        lib.waveOutGetNumDevs = lambda: len(outputs)
        with patch('scserver.soundcat_server.wave_device_name', side_effect=lambda _, direction, i: (inputs if direction == 'In' else outputs)[i]):
            self.assertEqual(resolve_wave_device(lib, 'In', 'default'), 0xffffffff)
            self.assertEqual(resolve_wave_device(lib, 'In', '1'), 1)
            self.assertEqual(resolve_wave_device(lib, 'In', '  kt usb audio  '), 2)
            self.assertEqual(resolve_wave_device(lib, 'In', 'microphone'), 0)
            self.assertEqual(resolve_wave_device(lib, 'Out', 'Realtek(R) Audio'), 0)
            with self.assertRaisesRegex(AudioError, r'Ambiguous input.*\[0\].*\[1\]'):
                resolve_wave_device(lib, 'In', 'Realtek(R) Audio')
            for missing in ('unknown', '', 'Speakers'):
                with self.subTest(missing=missing), self.assertRaisesRegex(AudioError, 'No matching input.*--list-devices'):
                    resolve_wave_device(lib, 'In', missing)
            with self.assertRaisesRegex(AudioError, 'Invalid input device ID.*--list-devices'):
                resolve_wave_device(lib, 'In', '99')

    def test_windows_device_listing_uses_real_ids_names_and_no_open(self):
        calls = []
        def invoke(name, *args):
            calls.append(name)
            if name.endswith('GetNumDevs'):
                return 2 if name.startswith('waveIn') else 1
            if name.endswith('GetDevCapsW'):
                caps = args[1]._obj
                label = 'KT USB Audio' if args[0] == 1 else 'Default speaker' if name.startswith('waveOut') else 'Built-in mic'
                encoded = (label + '\0').encode('utf-16-le')
                ctypes.memmove(ctypes.addressof(caps) + type(caps).name.offset, encoded, len(encoded))
            return 0
        class Function:
            def __init__(self, name): self.name = name
            def __call__(self, *args): return invoke(self.name, *args)
        class Library:
            def __init__(self): self.functions = {}
            def __getattr__(self, name): return self.functions.setdefault(name, Function(name))
        with patch('scserver.soundcat_server.C.WinDLL', return_value=Library(), create=True):
            devices = windows_devices()
        self.assertEqual(devices, [dict(direction='Input', id=0, name='Built-in mic'),
                                  dict(direction='Input', id=1, name='KT USB Audio'),
                                  dict(direction='Output', id=0, name='Default speaker')])
        self.assertFalse(any('Open' in name for name in calls))
        from scserver import soundcat_server
        output = io.StringIO()
        with tempfile.TemporaryDirectory() as folder, patch.object(soundcat_server, '__file__', str(Path(folder) / 'soundcat_server.py')), \
                patch('scserver.soundcat_server.sys.platform', 'win32'), \
                patch('scserver.soundcat_server.windows_devices', return_value=devices), \
                patch('scserver.soundcat_server.Transport') as transport, contextlib.redirect_stdout(output):
            self.assertEqual(soundcat_server.main(['--list-devices']), 0)
            transport.assert_not_called()
            self.assertEqual(list(Path(folder).iterdir()), [])
        self.assertIn('Input [1]: KT USB Audio', output.getvalue())

    def test_winmm_float_capture_and_pcm16_fallback(self):
        for reject_float in (False, True):
            with self.subTest(reject_float=reject_float):
                headers, opened, captured = [], [], []
                stop = threading.Event()
                source = np.resize(np.array([.00011, -.00023, .00137, -.00259], dtype=np.float32), 2048)
                dtype = '<i2' if reject_float else '<f4'
                raw = (source * 32768).astype(dtype) if reject_float else source
                def invoke(name, *args):
                    if name == 'waveInGetNumDevs':
                        return 2
                    if name.endswith('Open'):
                        fmt = args[2]._obj
                        if name == 'waveInOpen':
                            self.assertEqual(args[1], 1)
                        opened.append((name, fmt.tag, fmt.bits, args[-1]))
                        if name == 'waveInOpen' and fmt.tag == 3 and reject_float:
                            return 32
                        args[0]._obj.value = 101 if name == 'waveInOpen' else 102
                    elif name == 'waveInAddBuffer':
                        headers.append(args[1]._obj)
                    elif name == 'waveInGetID':
                        args[1]._obj.value = 1
                    elif name == 'waveInGetDevCapsW':
                        caps = args[1]._obj
                        encoded = ('KT USB Audio\0' if args[0] == 1 else 'Built-in mic\0').encode('utf-16-le')
                        ctypes.memmove(ctypes.addressof(caps) + type(caps).name.offset, encoded, len(encoded))
                    elif name == 'waveInStart':
                        header = headers[0]
                        self.assertEqual(header.length, raw.nbytes)
                        ctypes.memmove(header.data, raw.tobytes(), raw.nbytes)
                        header.recorded, header.flags = raw.nbytes, 1
                    return 0
                class Function:
                    def __init__(self, name): self.name = name
                    def __call__(self, *args): return invoke(self.name, *args)
                class Library:
                    def __init__(self): self.functions = {}
                    def __getattr__(self, name): return self.functions.setdefault(name, Function(name))
                def capture(samples):
                    captured.append(samples)
                    stop.set()
                with patch('scserver.soundcat_server.C.WinDLL', return_value=Library(), create=True):
                    audio = WinAudio(capture, stop, input_device='KT USB Audio')
                    try:
                        audio.start()
                        audio.thread.join(2)
                        self.assertEqual(len(captured), 1)
                        expected = raw.astype(np.float32) / 32768 if reject_float else source
                        np.testing.assert_array_equal(captured[0], expected)
                        self.assertEqual(audio.input_format, 'PCM16' if reject_float else 'Float32')
                        self.assertEqual(audio.input_description, 'WinMM [1] KT USB Audio')
                        self.assertEqual(opened[0], ('waveInOpen', 3, 32, 8))
                        self.assertEqual(opened[-1], ('waveOutOpen', 1, 16, 0))
                    finally:
                        audio.close()

    def test_alsa_capture_precision_and_format_fallbacks(self):
        for accepted, dtype, scale, label in [(14, '<f4', 1., 'Float32'),
                                               (10, '<i4', 2147483648., 'PCM32'),
                                               (2, '<i2', 32768., 'PCM16')]:
            with self.subTest(format=label):
                configured, captured, closed = [], [], []
                stop = threading.Event()
                source = np.resize(np.array([.00011, -.00023, .00137, -.00259], dtype=np.float32), 2048)
                raw = (source.astype(float) * scale).astype(dtype)
                def invoke(name, *args):
                    if name == 'snd_pcm_open':
                        args[0]._obj.value = 101 if args[2] else 102
                    elif name == 'snd_pcm_set_params':
                        configured.append((args[0].value, args[1]))
                        if args[0].value == 101 and args[1] != accepted:
                            return -22
                    elif name == 'snd_pcm_readi':
                        ctypes.memmove(args[1], raw.tobytes(), raw.nbytes)
                        return len(raw)
                    elif name == 'snd_pcm_close':
                        closed.append(args[0].value)
                    return 0
                class Function:
                    def __init__(self, name): self.name = name
                    def __call__(self, *args): return invoke(self.name, *args)
                class Library:
                    def __init__(self): self.functions = {}
                    def __getattr__(self, name): return self.functions.setdefault(name, Function(name))
                def capture(samples):
                    captured.append(samples)
                    stop.set()
                with patch('scserver.soundcat_server.ctypes.util.find_library', return_value='mock'), \
                        patch('scserver.soundcat_server.C.CDLL', return_value=Library()):
                    audio = AlsaAudio(capture, stop)
                    try:
                        audio.start()
                        audio.thread.join(2)
                        self.assertEqual(audio.input_format, label)
                        self.assertEqual(configured[0], (101, 14))
                        self.assertEqual(configured[-1], (102, 2))
                        np.testing.assert_array_equal(captured[0], raw.astype(np.float32) / scale)
                    finally:
                        audio.close()
                    self.assertEqual(closed, [101, 102])

    def test_winmm_buffer_ownership_capture_and_cleanup(self):
        class Function:
            def __init__(self, library, name):
                self.library, self.name = library, name

            def __call__(self, *args):
                self.library.calls.append(self.name)
                if self.name.endswith('Open'):
                    args[0]._obj.value = 101 if 'In' in self.name else 102
                elif self.name.endswith('PrepareHeader'):
                    args[1]._obj.flags |= 2
                elif self.name == 'waveInAddBuffer':
                    header = args[1]._obj
                    header.flags &= ~1
                    self.library.inputs.append(header)
                elif self.name == 'waveInStart':
                    for header in self.library.inputs:
                        header.recorded = header.length
                        header.flags |= 1
                elif self.name == 'waveOutWrite':
                    header = args[1]._obj
                    self.library.played += ctypes.string_at(header.data, header.length)
                    header.flags |= 1
                return 0

        class Library:
            def __init__(self):
                self.calls, self.inputs, self.functions = [], [], {}
                self.played = b''

            def __getattr__(self, name):
                return self.functions.setdefault(name, Function(self, name))

        lib = Library()
        stop, captured, observed = threading.Event(), [], []

        def capture(samples):
            captured.append(samples)
            stop.set()

        with patch('scserver.soundcat_server.C.WinDLL', return_value=lib, create=True):
            audio = WinAudio(capture, stop)
            pcm = np.arange(12000, dtype='<i2')
            audio.write(pcm, observed.append)
            self.assertEqual(lib.played, pcm.tobytes())
            self.assertEqual(sum(map(len, observed)), len(pcm))
            audio.start()
            audio.thread.join(2)
            self.assertEqual(len(captured), 1)
            self.assertIsInstance(captured[0], np.ndarray)
            audio.close()
            self.assertEqual(lib.calls.count('waveOutPrepareHeader'), lib.calls.count('waveOutUnprepareHeader'))
            self.assertEqual(lib.calls.count('waveInPrepareHeader'), lib.calls.count('waveInUnprepareHeader'))
            self.assertIn('waveInClose', lib.calls)
            self.assertIn('waveOutClose', lib.calls)


@unittest.skipUnless(shutil.which('node'), 'Node.js is required for browser session tests')
class BrowserSessionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.files = DirectoryFiles(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def transact(self, op, **params):
        peer = subprocess.Popen(['node', str(ROOT / 'tests/python_wire_peer.cjs'), 'client'],
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        events = queue.Queue()
        reader_done = threading.Event()

        def read():
            try:
                for line in peer.stdout:
                    events.put(json.loads(line))
            except (ValueError, OSError) as error:
                events.put({'error': str(error)})
            finally:
                reader_done.set()

        reader = threading.Thread(target=read, daemon=True)
        reader.start()

        def write(value):
            peer.stdin.write(json.dumps(value, separators=(',', ':')) + '\n')
            peer.stdin.flush()

        class Bridge(FakeTransport):
            def __init__(self):
                super().__init__()
                self.events = events
                self.dropped = set()

            def message(self, m):
                super().message(m)
                write(dict(packet=dict(rpc=m)))

            def control(self, frame):
                super().control(frame)
                write(dict(packet=dict(frame, control=True, bitmap=list(frame['bitmap']))))

            def data(self, record, info, indexes, p, played=None, lead=.8):
                indexes = list(indexes)
                self.trains.append(indexes)
                for i in indexes:
                    # Exercise retransmission on both halves of a 32-block window.
                    if i in (1, 257) and i not in self.dropped:
                        self.dropped.add(i)
                    else:
                        packet = dict(id=info['id'], count=info['count'], index=i, spec=p.spec,
                                      block=base64.b64encode(record.block(i)).decode())
                        write(dict(packet=packet))
                    if played:
                        played(i)

        transport = Bridge()
        server = HalfDuplexServer(transport, self.files, Terminal('test', stream=io.StringIO()))
        dropped = set()
        history = []
        data_history = []
        try:
            write(dict(begin=op, **params))
            deadline = time.monotonic() + 25
            while time.monotonic() < deadline:
                try:
                    event = events.get(timeout=.01)
                except queue.Empty:
                    if peer.poll() is not None and reader_done.is_set() and events.empty():
                        self.fail('Browser process exited: ' + peer.stderr.read())
                    server.tick()
                    continue
                self.assertNotIn('error', event)
                if 'result' in event:
                    self.assertIsNone(server.active)
                    return event['result'], transport
                packet = event['packet']
                if 'rpc' in packet or packet.get('control'):
                    history.append(str(packet)[:400])
                if 'block' in packet:
                    if packet['index'] in (1, 257) and packet['index'] not in dropped:
                        dropped.add(packet['index'])
                        continue
                    packet['block'] = base64.b64decode(packet['block'])
                    packet['profile'] = profile(packet.pop('spec'))
                    if packet['index'] < 10:
                        data_history.append((packet['index'], len(packet['block']), server.active and server.active['status']))
                if 'bitmap' in packet:
                    packet['bitmap'] = bytes(packet['bitmap'])
                server.receive(packet)
                if events.empty():
                    server.tick()
            self.fail('Browser transaction timed out. Status: ' + str(server.active and server.active['status'])
                      + '; note: ' + server.ui.note + '; last events: ' + repr(history[:4] + history[-3:])
                      + '; data: ' + repr(data_history[-10:]) + '; sent: ' + repr(transport.trains[-5:]))
        finally:
            server.release()
            peer.stdin.close()
            if peer.poll() is None:
                peer.terminate()
            peer.wait(timeout=5)
            reader.join(2)
            peer.stdout.close()
            peer.stderr.close()

    def test_browser_lists_live_out_directory(self):
        (self.files.outgoing / 'first.txt').write_bytes(b'first')
        listing, _ = self.transact('list')
        self.assertEqual([e['name'] for e in listing], ['first.txt'])
        (self.files.outgoing / 'second.txt').write_bytes(b'second')
        listing, _ = self.transact('list')
        self.assertEqual([e['name'] for e in listing], ['first.txt', 'second.txt'])

    def test_browser_download_with_losses_in_split_window(self):
        content = bytes(range(256)) * 1230
        (self.files.outgoing / 'download.bin').write_bytes(content)
        result, transport = self.transact('get', path='download.bin')
        self.assertEqual(result['name'], 'download.bin')
        self.assertEqual(bytes(result['content']), content)
        self.assertIn([1], transport.trains)
        self.assertIn([257], transport.trains)

    def test_browser_upload_with_losses_is_saved_automatically(self):
        content = bytes(range(256)) * 1230
        result, transport = self.transact('put', name='upload.bin', content=list(content))
        self.assertEqual(result['received'], 'upload.bin')
        self.assertEqual((self.files.incoming / 'upload.bin').read_bytes(), content)
        self.assertTrue(any(any(c['bitmap']) for c in transport.controls if c['kind'] == 'report'))

    def test_browser_resumes_python_download_and_keeps_original_packet_numbers(self):
        content = bytes(range(256)) * 1230
        (self.files.outgoing / 'resume-down.bin').write_bytes(content)
        result, transport = self.transact('get', path='resume-down.bin', name='resume-down.bin',
                                          startBlock=3, prefixContent=list(content))
        self.assertEqual(bytes(result['content']), content)
        self.assertEqual(transport.trains[0][0], 32)
        self.assertTrue(all(i >= 32 for train in transport.trains for i in train))
        self.assertIn([257], transport.trains)

    def test_browser_resumes_upload_from_python_disk_checkpoint(self):
        content = bytes(range(256)) * 1230
        with contextlib.closing(Record.from_bytes('resume-up.bin', content)) as record:
            assembly = Assembly(self.files.incoming, 123, record.count, record.info(123), retain=True)
            for index in range(32):
                assembly.accept(dict(id=123, count=record.count, index=index, block=record.block(index)))
            assembly.close()
        result, transport = self.transact('put', name='resume-up.bin', startBlock=3, content=list(content))
        self.assertEqual(result['received'], 'resume-up.bin')
        self.assertEqual((self.files.incoming / 'resume-up.bin').read_bytes(), content)
        self.assertTrue(all(c['start'] >= 32 for c in transport.controls))


if __name__ == '__main__':
    unittest.main()

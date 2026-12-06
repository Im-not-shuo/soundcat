"""Exercise native capture ABI and failure handling without Windows hardware."""

import ctypes as C
from pathlib import Path
import sys
import threading
import unittest
from unittest.mock import Mock, patch
import uuid

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scserver import soundcat_server as wasapi
from scserver.soundcat_server import AudioError, WaveFormat, WinAudio, WindowsAudio


def wave_format(tag=3, channels=2, bits=32, rate=48000, extensible=False):
    align = channels * bits // 8
    raw = bytes(WaveFormat(0xfffe if extensible else tag, channels, rate,
                           rate * align, align, bits, 22 if extensible else 0))
    if extensible:
        raw += bits.to_bytes(2, 'little') + (3).to_bytes(4, 'little')
        raw += uuid.UUID(f'{tag:08x}-0000-0010-8000-00aa00389b71').bytes_le
    return raw


class Function:
    def __init__(self, body):
        self.body = body

    def __call__(self, *args):
        return self.body(*args)


class NativeSessionMock:
    """Real ctypes vtables verify pointer widths, method slots and signatures."""

    def __init__(self, reject_raw=False):
        self.events, self.keep, self.reject_raw = [], [], reject_raw
        self.flags, self.null_data, self.available = 0, False, True
        self.samples = np.array([[.5, -.25], [-.125, .375]], dtype='<f4')
        self.buffer = C.create_string_buffer(self.samples.tobytes())
        self.mix = C.create_string_buffer(wave_format(extensible=True))
        self.identifier = C.create_unicode_buffer('realtek-endpoint')
        self.capture = self.interface('capture', {
            3: ([C.POINTER(C.c_void_p), C.POINTER(C.c_uint32), C.POINTER(C.c_uint32), C.c_void_p, C.c_void_p], self.get_buffer),
            4: ([C.c_uint32], self.release_buffer),
            5: ([C.POINTER(C.c_uint32)], self.next_packet),
        })
        self.client = self.interface('client', {
            3: ([C.c_int32, C.c_uint32, C.c_int64, C.c_int64, C.c_void_p, C.c_void_p], self.initialize),
            8: ([C.POINTER(C.c_void_p)], lambda output: self.assign(output, self.mix)),
            10: ([], lambda: self.record('start')),
            11: ([], lambda: self.record('stop')),
            14: ([C.POINTER(wasapi.Guid), C.POINTER(C.c_void_p)], lambda iid, output: self.assign(output, self.capture)),
            16: ([C.POINTER(wasapi.ClientProperties)], self.properties),
        })
        self.device = self.interface('device', {
            3: ([C.POINTER(wasapi.Guid), C.c_uint32, C.c_void_p, C.POINTER(C.c_void_p)],
                lambda iid, ctx, unused, output: self.assign(output, self.client)),
            5: ([C.POINTER(C.c_void_p)], lambda output: self.assign(output, self.identifier)),
        })
        self.enumerator = self.interface('enumerator', {
            4: ([C.c_int32, C.c_int32, C.POINTER(C.c_void_p)], self.default_device),
            5: ([C.c_wchar_p, C.POINTER(C.c_void_p)], self.select_device),
        })
        self.ole = Mock()
        self.ole.CoInitializeEx = Function(lambda _, mode: self.record(('com-init', mode)))
        self.ole.CoUninitialize = Function(lambda: self.record('com-uninit'))
        self.ole.CoTaskMemFree = Function(lambda ptr: self.record('free'))
        self.ole.CoCreateInstance = Function(lambda cls, outer, ctx, iid, output: self.assign(output, self.enumerator))
        self.winmm = Mock()
        self.winmm.waveInGetNumDevs = Function(lambda: 1)

    def interface(self, name, entries):
        table = (C.c_void_p * (max(entries) + 1))()
        entries = {2: ([], lambda: self.record(('release', name))), **entries}
        for index, (types, function) in entries.items():
            factory = getattr(C, 'WINFUNCTYPE', C.CFUNCTYPE)
            callback = factory(C.c_int32, C.c_void_p, *types)(lambda this, *args, fn=function: fn(*args))
            table[index] = C.cast(callback, C.c_void_p).value
            self.keep.append(callback)
        value = (C.c_void_p * 1)(C.addressof(table))
        self.keep.extend([table, value])
        return value

    def record(self, event):
        self.events.append(event)
        return 0

    def assign(self, output, value):
        C.cast(output, C.POINTER(C.c_void_p))[0] = C.addressof(value)
        return 0

    def default_device(self, flow, role, output):
        self.record(('default', flow, role))
        return self.assign(output, self.device)

    def select_device(self, identifier, output):
        self.record(('select', identifier))
        return self.assign(output, self.device)

    def properties(self, pointer):
        p = pointer.contents
        self.record(('properties', p.size, p.offload, p.category, p.options))
        return -2147024809 if self.reject_raw else 0

    def initialize(self, mode, flags, duration, period, fmt, session):
        self.record(('initialize', mode, flags, duration, period, C.string_at(fmt, 40)))
        return 0

    def next_packet(self, output):
        output[0] = len(self.samples) if self.available else 0
        return 0

    def get_buffer(self, output, frames, flags, device, qpc):
        output[0] = None if self.null_data else C.addressof(self.buffer)
        frames[0], flags[0] = len(self.samples), self.flags
        return self.record('get-buffer')

    def release_buffer(self, frames):
        self.available = False
        return self.record(('release-buffer', frames))

    def dll(self, name):
        return self.ole if name == 'ole32' else self.winmm


class WasapiTests(unittest.TestCase):
    def test_sample_formats_preserve_channels_and_precision(self):
        for tag, bits, dtype, values, expected in [
            (3, 32, '<f4', [.00011, .00023, -.00011, -.00023], [.00017, -.00017]),
            (3, 64, '<f8', [.5, -.25, -.5, .25], [.125, -.125]),
            (1, 8, 'u1', [128, 192, 0, 128], [.25, -.5]),
            (1, 16, '<i2', [0, 16384, -32768, 0], [.25, -.5]),
            (1, 32, '<i4', [0, 1073741824, -2147483648, 0], [.25, -.5]),
        ]:
            for extensible in (False, True):
                with self.subTest(bits=bits, tag=tag, extensible=extensible):
                    fmt = wasapi.CaptureFormat(wave_format(tag, bits=bits, extensible=extensible))
                    result = fmt.decode(np.array(values, dtype=dtype).tobytes(), 2)
                    np.testing.assert_allclose(result, expected, rtol=1e-6)
                    self.assertEqual(result.dtype, np.float32)
        fmt = wasapi.CaptureFormat(wave_format(1, bits=24, extensible=True))
        raw = b''.join(x.to_bytes(3, 'little', signed=True) for x in [0, 4194304, -8388608, 0])
        np.testing.assert_array_equal(fmt.decode(raw, 2), [.25, -.5])
        np.testing.assert_array_equal(fmt.decode(b'', 3, silent=True), [0, 0, 0])
        with self.assertRaisesRegex(AudioError, 'Incomplete.*packet'):
            fmt.decode(raw[:-1], 2)
        with self.assertRaisesRegex(AudioError, '48000 Hz'):
            wasapi.CaptureFormat(wave_format(rate=16000))
        with self.assertRaisesRegex(AudioError, 'Unsupported'):
            wasapi.CaptureFormat(wave_format(7))

    def test_winmm_ids_map_to_endpoint_ids_using_utf16_bytes(self):
        identifier = '{realtek-endpoint}'
        raw = (identifier + '\0').encode('utf-16-le')
        calls = []
        def query(device, message, output, size):
            calls.append((device, message, size))
            if message == 0x0812:
                C.cast(output, C.POINTER(C.c_uint32))[0] = len(raw)
            else:
                C.memmove(output, raw, len(raw))
            return 0
        lib = Mock(waveInMessage=Function(query))
        self.assertEqual(wasapi.endpoint_id(lib, 3), identifier)
        self.assertEqual(calls, [(3, 0x0812, 0), (3, 0x0811, len(raw))])
        lib.waveInMessage = Function(lambda *args: 5)
        with self.assertRaisesRegex(AudioError, 'Cannot map'):
            wasapi.endpoint_id(lib, 3)

    def open_session(self, native, selection='0'):
        with patch.object(wasapi.C, 'WinDLL', side_effect=native.dll, create=True), \
                patch.object(wasapi, 'endpoint_id', return_value='realtek-endpoint'), \
                patch.object(wasapi, 'wave_device_name', return_value='Realtek microphone'):
            return wasapi.RawSession(selection)

    def test_com_raw_configuration_capture_and_cleanup(self):
        for selection in ('0', 'default'):
            with self.subTest(selection=selection):
                native = NativeSessionMock()
                session = self.open_session(native, selection)
                self.assertIn('WASAPI RAW [0] Realtek', session.description)
                self.assertIn(('properties', 16, 0, 0, 1), native.events)
                initialized = next(event for event in native.events if isinstance(event, tuple) and event[0] == 'initialize')
                self.assertEqual(initialized[1:5], (0, 0, 1000000, 0))
                self.assertEqual(initialized[-1], wave_format(extensible=True))
                expected_selection = ('default', 1, 0) if selection == 'default' else ('select', 'realtek-endpoint')
                self.assertIn(expected_selection, native.events)
                session.start()
                samples, discontinuity = session.read()
                np.testing.assert_array_equal(samples, [.125, .125])
                self.assertFalse(discontinuity)
                self.assertIsNone(session.read())
                session.close()
                session.close()
                self.assertEqual(native.events[-6:], ['stop', ('release', 'capture'), ('release', 'client'),
                                                     ('release', 'device'), ('release', 'enumerator'), 'com-uninit'])
                self.assertEqual(native.events.count('free'), 2)

    def test_capture_flags_and_release_on_decode_failure(self):
        for flags, null_data in ((3, True), (0, True), (1, False)):
            native = NativeSessionMock()
            native.flags, native.null_data = flags, null_data
            session = self.open_session(native)
            try:
                if flags == 0:
                    with self.assertRaisesRegex(AudioError, 'empty capture buffer'):
                        session.read()
                else:
                    samples, discontinuity = session.read()
                    self.assertFalse(discontinuity)
                    np.testing.assert_array_equal(samples, [0, 0] if flags & 2 else [.125, .125])
                    native.available = True
                    samples, discontinuity = session.read()
                    self.assertTrue(discontinuity)
                    np.testing.assert_array_equal(samples, [0, 0] if flags & 2 else [.125, .125])
                self.assertIn(('release-buffer', 2), native.events)
            finally:
                session.close()

    def test_startup_flag_does_not_reset_decoder_but_later_flags_do(self):
        native = NativeSessionMock()
        native.flags = 1
        session = self.open_session(native)
        ui = wasapi.Terminal('test', enabled=False)
        ui.status('Listening for client requests.')
        with patch.object(wasapi.sys, 'platform', 'win32'), \
                patch.object(wasapi, 'WindowsAudio', return_value=Mock(input_format='Float32', input_description='Test input')):
            transport = wasapi.Transport(ui)
        try:
            session.start()
            for index, flags in enumerate([1, 0, 1, 1]):
                native.available, native.flags = True, flags
                samples, discontinuity = session.read()
                if discontinuity:
                    transport.capture(None)
                transport.capture(samples)
                self.assertEqual(transport.input_discontinuities, max(0, index - 1))
                self.assertEqual(transport.generation, max(0, index - 1))
                if index == 0:
                    self.assertEqual(ui.warning_until, 0)
            self.assertEqual(transport.samples.qsize(), 4)
            self.assertEqual(ui.note, 'Listening for client requests.')
            self.assertIn('Input discontinuity #2', '\n'.join(ui.lines()))
        finally:
            transport.close()
            session.close()

    def test_rejected_raw_releases_com_objects(self):
        native = NativeSessionMock(reject_raw=True)
        with self.assertRaisesRegex(AudioError, 'RAW mode request.*80070057'):
            self.open_session(native)
        self.assertNotIn('start', native.events)
        self.assertEqual(native.events[-4:], [('release', 'client'), ('release', 'device'),
                                            ('release', 'enumerator'), 'com-uninit'])

    def test_capture_lifecycle_stays_on_one_thread(self):
        threads, received = [], []
        stopped, delivered = threading.Event(), threading.Event()
        class Session:
            format = Mock(label='Float32')
            description = 'WASAPI RAW test'
            def __init__(self, selection): threads.append(threading.get_ident())
            def start(self): threads.append(threading.get_ident())
            def read(self):
                threads.append(threading.get_ident())
                return np.array([.25], dtype=np.float32), True
            def close(self): threads.append(threading.get_ident())
        def callback(samples):
            received.append(samples)
            if samples is not None:
                stopped.set()
                delivered.set()
        with patch.object(wasapi, 'RawSession', Session):
            capture = wasapi.WasapiCapture(callback, stopped)
            self.assertEqual(len(threads), 1)
            capture.start()
            self.assertTrue(delivered.wait(2))
            capture.close()
        self.assertEqual(len(set(threads)), 1)
        self.assertNotEqual(threads[0], threading.get_ident())
        self.assertIsNone(received[0])
        np.testing.assert_array_equal(received[1], [.25])

    def test_backend_fallback_is_visible_and_strict_mode_does_not_fallback(self):
        for backend in ('auto', 'wasapi', 'winmm'):
            stop = threading.Event()
            with patch.object(wasapi, 'WasapiCapture', side_effect=AudioError('RAW unsupported')) as raw, \
                    patch('scserver.soundcat_server.WinAudio') as legacy:
                legacy.return_value.input_format = 'Float32'
                legacy.return_value.input_description = 'WinMM [0] Realtek'
                if backend == 'wasapi':
                    with self.assertRaisesRegex(AudioError, 'RAW unsupported'):
                        WindowsAudio(Mock(), stop, backend=backend)
                    legacy.assert_not_called()
                else:
                    audio = WindowsAudio(Mock(), stop, backend=backend)
                    self.assertTrue(legacy.call_args.kwargs['capture_enabled'])
                    self.assertIn('RAW unsupported' if backend == 'auto' else 'explicitly selected', audio.capture_note)
                    if backend == 'winmm':
                        raw.assert_not_called()
                    self.assertFalse(stop.is_set())
                    audio.close()

    def test_raw_capture_opens_only_playback_in_winmm(self):
        with patch.object(wasapi, 'WasapiCapture') as raw, patch('scserver.soundcat_server.WinAudio') as legacy:
            audio = WindowsAudio(Mock(), threading.Event(), '0')
            self.assertFalse(legacy.call_args.kwargs['capture_enabled'])
            self.assertIn('RAW enabled', audio.capture_note)
            audio.start()
            raw.return_value.start.assert_called_once()
            legacy.return_value.start.assert_not_called()
            audio.close()
            raw.return_value.close.assert_called_once()
            legacy.return_value.close.assert_called_once()

    def test_winmm_output_only_does_not_open_or_allocate_capture(self):
        calls = []
        class Library:
            def __getattr__(self, name):
                def invoke(*args):
                    calls.append(name)
                    if name == 'waveOutOpen':
                        args[0]._obj.value = 101
                    return 0
                function = Function(invoke)
                setattr(self, name, function)
                return function
        with patch.object(C, 'WinDLL', return_value=Library(), create=True):
            output = WinAudio(Mock(), threading.Event(), capture_enabled=False)
            output.start()
            self.assertEqual(output.buffers, [])
            output.close()
        self.assertIn('waveOutOpen', calls)
        self.assertIn('waveOutClose', calls)
        self.assertFalse(any(name.startswith('waveIn') for name in calls))

    def test_failed_capture_initialization_leaves_fallback_running(self):
        stop = threading.Event()
        with patch.object(wasapi, 'RawSession', side_effect=AudioError('RAW unavailable')):
            with self.assertRaisesRegex(AudioError, 'RAW unavailable'):
                wasapi.WasapiCapture(Mock(), stop)
        self.assertFalse(stop.is_set())
        with patch.object(wasapi, 'WasapiCapture') as raw, \
                patch('scserver.soundcat_server.WinAudio', side_effect=AudioError('Output unavailable')):
            with self.assertRaisesRegex(AudioError, 'Output unavailable'):
                WindowsAudio(Mock(), stop)
            raw.return_value.close.assert_called_once()


if __name__ == '__main__':
    unittest.main()

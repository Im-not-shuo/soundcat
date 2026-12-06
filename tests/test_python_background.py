"""Silent launch, exclusive ownership, and graceful background shutdown."""

import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from scserver.soundcat_server import AlreadyRunning, ServerInstance, launch, request_stop
from scserver.soundcat_server import Terminal
from scserver import soundcat_server


class BackgroundTests(unittest.TestCase):
    def test_default_launch_is_silent_and_verbose_is_opt_in(self):
        output, errors = io.StringIO(), io.StringIO()
        with patch('sys.stdout', output), patch('sys.stderr', errors), patch('scserver.soundcat_server.launch') as spawn:
            self.assertEqual(soundcat_server.main([]), 0)
        spawn.assert_called_once_with(Path(soundcat_server.__file__), input_device=None, capture_backend=None)
        self.assertEqual(output.getvalue(), '')
        self.assertEqual(errors.getvalue(), '')
        self.assertFalse(soundcat_server.parser().parse_args([]).verbose)
        self.assertTrue(soundcat_server.parser().parse_args(['-v']).verbose)

    def test_quiet_dashboard_does_not_render_but_feedback_remains_interactive(self):
        output = io.StringIO()
        ui = Terminal('test', stream=output, enabled=False)
        ui.start()
        ui.begin('Sending', 'sample.bin', 16, .5)
        ui.progress(0, 1)
        ui.status('Listening.')
        ui.spectrum('IN', [0.5] * 2048)
        ui.close()
        self.assertIsNone(ui.thread)
        self.assertEqual(ui.sample_times['IN'], 0)
        self.assertEqual(output.getvalue(), '')
        with patch('sys.stdin', io.StringIO('5-7\n')):
            self.assertEqual(ui.input_feedback(), '5-7')
        self.assertIn('Feedback code', output.getvalue())

    def test_exclusive_owner_and_token_checked_shutdown(self):
        with tempfile.TemporaryDirectory() as folder:
            owner = ServerInstance(folder)
            owner.acquire()
            stop = threading.Event()
            try:
                with self.assertRaises(AlreadyRunning):
                    ServerInstance(folder).acquire()
                owner.request.write_text('obsolete-token', encoding='ascii')
                owner.monitor(stop)
                self.assertFalse(stop.wait(.2))
                # Simulate the server releasing audio and then its ownership lock.
                closer = threading.Thread(target=lambda: (stop.wait(2), owner.close()))
                closer.start()
                self.assertTrue(request_stop(folder))
                closer.join(2)
                self.assertFalse(closer.is_alive())
                self.assertTrue(stop.is_set())
                self.assertFalse(owner.state.exists())
                self.assertFalse(request_stop(folder))
            finally:
                owner.close()

    def test_platform_launch_flags_and_redirected_streams(self):
        for platform in ('win32', 'linux'):
            with self.subTest(platform=platform), tempfile.TemporaryDirectory() as folder:
                script = Path(folder) / 'soundcat_server.py'
                with patch('scserver.soundcat_server.ServerInstance'), \
                        patch('scserver.soundcat_server.sys.platform', platform), \
                        patch('subprocess.DETACHED_PROCESS', 8, create=True), \
                        patch('subprocess.CREATE_NEW_PROCESS_GROUP', 512, create=True), \
                        patch('subprocess.Popen') as spawn:
                    launch(script, input_device='3', capture_backend='wasapi')
                args, kwargs = spawn.call_args
                self.assertEqual(args[0], [sys.executable, str(script), '--background-worker', '--input-device', '3', '--capture-backend', 'wasapi'])
                self.assertEqual(kwargs['stdin'], subprocess.DEVNULL)
                self.assertEqual(kwargs['stdout'], subprocess.DEVNULL)
                self.assertEqual(Path(kwargs['stderr'].name), Path(folder) / 'soundcat_server.log')
                if platform == 'win32':
                    self.assertEqual(kwargs['creationflags'], 520)
                    self.assertNotIn('start_new_session', kwargs)
                else:
                    self.assertTrue(kwargs['start_new_session'])

    def test_detached_server_duplicate_launch_stop_and_verbose_restart(self):
        # Exercise real processes without accessing a microphone or speaker.
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            script = root / 'soundcat_server.py'
            source = (ROOT / 'scserver' / 'soundcat_server.py').read_text()
            # Copy only the standalone script; replace hardware access in this fixture.
            fixture = (
                'root = Path(__file__).parent\n'
                'class FakeAudio:\n'
                '    def __init__(self, *args, **kwargs): self.stop = threading.Event()\n'
                '    def set_profiles(self, profiles): pass\n'
                '    def start(self):\n'
                '        data = dict(pid=os.getpid(), sid=os.getsid(0) if hasattr(os, "getsid") else None)\n'
                '        (root / "ready.json").write_text(json.dumps(data))\n'
                '    def close(self): (root / "closed").write_text("yes")\n'
                'Transport = FakeAudio\n'
                'HalfDuplexServer.run = lambda self: self.transport.stop.wait(20)\n')
            marker = "if __name__ == '__main__':"
            script.write_text(source.replace(marker, fixture + '\n' + marker), encoding='ascii')
            def run(*args):
                return subprocess.run([sys.executable, str(script), *args],
                                      capture_output=True, text=True, timeout=12)
            def ready():
                deadline = time.monotonic() + 5
                while not (root / 'ready.json').exists() and time.monotonic() < deadline:
                    time.sleep(.03)
                return json.loads((root / 'ready.json').read_text())
            foreground = None
            try:
                started = run()
                self.assertEqual((started.returncode, started.stdout, started.stderr), (0, '', ''))
                state = ready()
                if hasattr(os, 'getsid'):
                    self.assertEqual(state['sid'], state['pid'])
                    self.assertNotEqual(state['sid'], os.getsid(0))
                self.assertEqual(run().returncode, 0)
                self.assertEqual(json.loads((root / '.soundcat-server.json').read_text())['pid'], state['pid'])
                stopped = run('--stop')
                self.assertEqual((stopped.returncode, stopped.stdout, stopped.stderr), (0, '', ''))
                self.assertTrue((root / 'closed').exists())
                self.assertFalse((root / '.soundcat-server.json').exists())
                (root / 'ready.json').unlink()
                (root / 'closed').unlink()
                foreground = subprocess.Popen([sys.executable, str(script), '-v'],
                                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                self.assertEqual(ready()['pid'], foreground.pid)
                self.assertEqual(run('--stop').returncode, 0)
                output, errors = foreground.communicate(timeout=5)
                self.assertEqual(foreground.returncode, 0, errors)
                self.assertIn('SoundCat', output)
                self.assertIn('Level (dBFS)', output)
                self.assertTrue((root / 'closed').exists())
            finally:
                request_stop(root)
                if foreground and foreground.poll() is None:
                    foreground.terminate()
                    foreground.communicate(timeout=5)


if __name__ == '__main__':
    unittest.main()

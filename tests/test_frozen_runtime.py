"""Frozen mode must start itself and keep mutable state outside _internal."""

from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from scserver import soundcat_server as server


class FrozenRuntimeTests(unittest.TestCase):
    def test_background_launch_reexecutes_binary_and_has_no_log(self):
        for platform in ('linux', 'win32'):
            with self.subTest(platform=platform), tempfile.TemporaryDirectory() as folder:
                executable = Path(folder) / ('python.exe' if platform == 'win32' else 'python')
                with patch.object(server.sys, 'frozen', True, create=True), \
                        patch.object(server, 'ServerInstance'), \
                        patch.object(server.sys, 'executable', str(executable)), \
                        patch.object(server.sys, 'platform', platform), \
                        patch.object(subprocess, 'DETACHED_PROCESS', 8, create=True), \
                        patch.object(subprocess, 'CREATE_NEW_PROCESS_GROUP', 512, create=True), \
                        patch.object(server.subprocess, 'Popen') as spawn:
                    server.launch(executable, input_device='3', capture_backend='auto')
                args, kwargs = spawn.call_args
                self.assertEqual(args[0], [str(executable), '--background-worker',
                                          '--input-device', '3', '--capture-backend', 'auto'])
                self.assertEqual(kwargs['env']['PYINSTALLER_RESET_ENVIRONMENT'], '1')
                self.assertEqual(kwargs['stderr'].name, server.os.devnull)
                self.assertFalse((Path(folder) / 'soundcat_server.log').exists())

    def test_stop_targets_executable_directory(self):
        with tempfile.TemporaryDirectory() as folder:
            executable = Path(folder) / 'python'
            with patch.object(server.sys, 'frozen', True, create=True), \
                    patch.object(server.sys, 'executable', str(executable)), \
                    patch.object(server, 'request_stop', return_value=True) as stop:
                self.assertEqual(server.main(['--stop']), 0)
            # Windows temp paths may use an 8.3 alias such as RUNNER~1.
            # main() resolves the entry path before choosing its state directory.
            stop.assert_called_once_with(executable.resolve().parent)


if __name__ == '__main__':
    unittest.main()

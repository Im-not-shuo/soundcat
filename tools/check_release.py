"""Exercise the compiled module and relocated distribution without audio hardware."""

import importlib.util
import ctypes.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import types
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


def check(core_directory, executable):
    core_directory, executable = Path(core_directory).resolve(), Path(executable).resolve()
    names = json.loads((core_directory / 'names.json').read_text(encoding='utf-8'))
    extension = next(p for p in core_directory.glob('_c.*') if p.suffix in ('.so', '.pyd'))
    spec = importlib.util.spec_from_file_location('_c', extension)
    core = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(core)

    class View(types.ModuleType):
        def __getattr__(self, name):
            return getattr(core, names.get(name, name))

        def __setattr__(self, name, value):
            setattr(core, names.get(name, name), value)

        def __delattr__(self, name):
            delattr(core, names.get(name, name))

    import scserver
    view = View('scserver.soundcat_server')
    scserver.soundcat_server = view
    sys.modules['scserver.soundcat_server'] = view
    # Reuse the protocol oracle and native API mocks against compiled functions.
    suites = [
        'tests.test_python_server.ModemTests',
        'tests.test_python_server.BrowserWireTests',
        'tests.test_python_server.FileTests',
        'tests.test_python_server.ProtocolTests',
        'tests.test_python_server.NativeAudioTests',
        'tests.test_python_server.BrowserSessionTests',
        'tests.test_python_wasapi',
        'tests.test_python_background.BackgroundTests.test_exclusive_owner_and_token_checked_shutdown',
    ]
    result = unittest.TextTestRunner(verbosity=1).run(unittest.defaultTestLoader.loadTestsFromNames(suites))
    if not result.wasSuccessful():
        raise SystemExit(1)
    assert not core.__doc__
    assert not getattr(core, names.get('main', 'main')).__doc__
    assert b'SoundCat acoustic file server' not in extension.read_bytes()
    assert b'The frequency band must contain at least 32 carriers.' not in extension.read_bytes()
    with tempfile.TemporaryDirectory(prefix='release-check-') as folder:
        root = Path(folder) / 'relocated'
        shutil.copytree(executable.parent, root)
        program = root / executable.name

        def run(args, expected):
            completed = subprocess.run([str(program), *args], cwd=folder, capture_output=True, timeout=30)
            assert completed.returncode == expected, (args, completed.returncode, completed.stderr)
            assert completed.stdout == completed.stderr == b'', args

        for args in (['-h'], ['--help'], ['--version'], ['--unknown'], ['--stop', '--send'],
                     ['--verbose'], ['-vv'], ['--list-devices'], ['--config'], ['--config='], ['--config', '']):
            run(args, 2)
        run(['--stop'], 0)
        run(['--config', str(root / 'absent.json')], 1)
        config = Path(folder) / 'settings.json'
        config.write_text('{}', encoding='utf-8')
        run(['--config', str(config)], 0)
        assert (root / 'soundcat_config.json').is_file()
        assert not (root / '_internal' / 'soundcat_config.json').exists()
        assert not list(root.rglob('soundcat_server*'))
        assert not list(root.rglob('*.pyx'))
        assert not list(root.rglob('names.json'))
        if sys.platform == 'linux' and ctypes.util.find_library('asound'):
            # ALSA's null devices exercise real detach/re-exec/locking without
            # accessing a microphone or speaker.
            config.write_text(json.dumps(dict(input_device='null', output_device='null',
                                              capture_backend='auto')), encoding='utf-8')
            run(['--config', str(config)], 0)
            try:
                run([], 0)
                state = root / '.soundcat-server.json'
                deadline = time.monotonic() + 10
                while not state.exists() and time.monotonic() < deadline:
                    time.sleep(.05)
                pid = json.loads(state.read_text(encoding='ascii'))['pid']
                assert Path(f'/proc/{pid}/comm').read_text().strip() == 'python'
                time.sleep(.3)
                assert state.exists(), 'Background audio initialization failed'
                assert not (root / 'soundcat_server.log').exists()
            finally:
                run(['--stop'], 0)
            assert not state.exists()
    print('Compiled protocol/native-API tests and relocated silent-CLI checks passed.')


if __name__ == '__main__':
    check(*sys.argv[1:])

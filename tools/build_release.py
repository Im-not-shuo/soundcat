"""Build on the target OS: python tools/build_release.py."""

import importlib.util
import importlib.metadata
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tempfile

from release_transform import hidden_imports, transform

ROOT = Path(__file__).resolve().parents[1]


def build():
    if sys.platform not in ('linux', 'win32'):
        raise SystemExit('Build on Linux or Windows.')
    source = (ROOT / 'scserver/soundcat_server.py').read_text(encoding='utf-8')
    generated, names = transform(source)
    target = f'{sys.platform}-{platform.machine().lower()}'
    output = ROOT / 'dist' / target
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='cbuild-') as folder:
        work = Path(folder)
        (work / '_c.py').write_text(generated, encoding='utf-8')
        # Explicit dependencies: PyInstaller cannot inspect imports inside a C extension.
        modules = [name for name in hidden_imports(source) if importlib.util.find_spec(name)]
        (work / 'setup.py').write_text('''from setuptools import setup, Extension
from Cython.Build import cythonize
from Cython.Compiler import Options
import sys
Options.docstrings = False
Options.embed_pos_in_docstring = False
extension = Extension('_c', ['_c.py'],
    define_macros=[('CYTHON_CLINE_IN_TRACEBACK', '0')],
    extra_compile_args=['/O2'] if sys.platform == 'win32' else ['-O2', '-g0'],
    extra_link_args=[] if sys.platform == 'win32' else ['-Wl,-s'])
setup(name='_c', ext_modules=cythonize([extension], compiler_directives={
    'language_level': 3, 'binding': False, 'embedsignature': False,
    'emit_code_comments': False, 'annotation_typing': False,
    'infer_types': False, 'always_allow_keywords': True}, quiet=True))
''', encoding='utf-8')
        subprocess.run([sys.executable, 'setup.py', 'build_ext', '--inplace'], cwd=work, check=True)
        # This map stays in ignored build/, never in a distribution. It permits
        # behavioral tests of the actual compiled core using the original test suite.
        inspection = ROOT / 'build' / target
        inspection.mkdir(parents=True, exist_ok=True)
        extension = next(p for p in work.glob('_c.*') if p.suffix in ('.so', '.pyd'))
        shutil.copy2(extension, inspection / extension.name)
        (inspection / 'names.json').write_text(json.dumps(names), encoding='utf-8')
        (work / '_r.py').write_text(f'''import os
import sys

def run():
    # Redirect native audio-library diagnostics as well as Python output.
    with open(os.devnull, 'w') as sink, open(os.devnull, 'r') as source:
        for descriptor in (1, 2):
            try:
                os.dup2(sink.fileno(), descriptor)
            except OSError:
                pass
        sys.stdout = sink
        sys.stderr = sink
        sys.stdin = source
        try:
            import _c
            args = sys.argv[1:]
            options = _c.{names.get('parser', 'parser')}().parse_args(args)
            if options.verbose or options.list_devices or options.config == '':
                return 2
            return _c.{names.get('main', 'main')}(args)
        except SystemExit as error:
            return error.code if isinstance(error.code, int) else 1
        except KeyboardInterrupt:
            return 0
        except BaseException:
            return 1

if __name__ == '__main__':
    os._exit(run())
''', encoding='utf-8')
        # Remove compilation inputs before dependency analysis so no fallback
        # .py/.pyc copy of the protected module can enter the archive.
        (work / '_c.py').unlink()
        command = [sys.executable, '-m', 'PyInstaller', '--noconfirm', '--clean',
                   '--onedir', '--console', '--noupx', '--name', 'python',
                   '--distpath', str(output), '--workpath', str(work / 'freeze'),
                   '--specpath', str(work), '--paths', str(work)]
        for module in modules:
            command += ['--hidden-import', module]
        command += [str(work / '_r.py')]
        subprocess.run(command, cwd=work, check=True)
    bundle = output / 'python'
    for pattern in ('soundcat_server*', '*.pyx', '*.c', '*.pdb'):
        if next(bundle.rglob(pattern), None):
            raise RuntimeError(f'Unexpected build input in distribution: {pattern}')
    # Third-party licenses belong with the runtime even in a quiet distribution.
    licenses = bundle / 'licenses'
    licenses.mkdir(exist_ok=True)
    for package in ('numpy', 'pyinstaller'):
        distribution = importlib.metadata.distribution(package)
        for item in distribution.files or ():
            if 'license' in str(item).lower() or 'copying' in str(item).lower():
                path = Path(distribution.locate_file(item))
                if path.is_file():
                    shutil.copy2(path, licenses / (package + '-' + path.name))
    archive = shutil.make_archive(str(output / 'python'), 'zip', output, 'python')
    print(archive)


if __name__ == '__main__':
    build()

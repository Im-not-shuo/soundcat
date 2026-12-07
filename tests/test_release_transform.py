"""Guard transformations that can silently change Python semantics."""

import ast
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
from release_transform import transform


class TransformTests(unittest.TestCase):
    def test_closures_keywords_bytes_and_formatted_strings(self):
        source = '''"""Private documentation."""
def operation(payload, width=4):
    """Private function documentation."""
    sequence = 0
    def advance():
        nonlocal sequence
        sequence += 1
        return sequence
    return f"value={payload!r:>{width}} count={advance()}", b"\\x00\\xff", "你好"
result = operation("hi", width=8)
'''
        generated, names = transform(source)
        original, rewritten = {}, {}
        exec(source, original)
        exec(generated, rewritten)
        self.assertEqual(original['result'], rewritten[names.get('result', 'result')])
        self.assertNotIn('Private documentation', generated)
        self.assertNotIn('Private function documentation', generated)
        self.assertNotIn('value=', generated)
        self.assertIsNone(rewritten[names['operation']].__doc__)
        compile(generated, '<generated>', 'exec')

    def test_native_class_interfaces_and_dynamic_slice_unpacking(self):
        source = '''import ctypes as C
class Native(C.Structure):
    _fields_ = [("value", C.c_int)]
    def read(self, multiplier=1):
        return self.value * multiplier
def calculate():
    values = [3, 4, 5]
    offset = 1
    first, second = values[offset:offset + 2]
    return Native(first + second).read(multiplier=2)
result = calculate()
'''
        generated, names = transform(source)
        rewritten = {}
        exec(generated, rewritten)
        self.assertEqual(rewritten[names.get('result', 'result')], 18)

    def test_help_and_version_metadata_are_removed(self):
        source = '''import argparse
def parser():
    p = argparse.ArgumentParser(description="Private description")
    p.add_argument("--stop", action="store_true", help="Private help")
    p.add_argument("--version", action="version", version="Private version")
    return p
'''
        generated, names = transform(source)
        rewritten = {}
        exec(generated, rewritten)
        parser = rewritten[names['parser']]()
        self.assertFalse(parser.add_help)
        self.assertFalse(parser.allow_abbrev)
        self.assertEqual(set(parser._option_string_actions), {'--stop'})
        self.assertNotIn('Private', generated)


if __name__ == '__main__':
    unittest.main()

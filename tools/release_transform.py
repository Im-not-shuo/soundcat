"""Build-time source reduction; encoded literals are obfuscation, not encryption."""

import ast
import builtins
import secrets


def transform(source):
    tree = ast.parse(source)
    imports, reserved, bound = set(), set(dir(builtins)), set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imports.update(a.asname or a.name.split('.')[0] for a in node.names)
        elif isinstance(node, ast.ImportFrom):
            imports.update(a.asname or a.name for a in node.names)
        elif isinstance(node, ast.Attribute):
            reserved.add(node.attr)
        elif isinstance(node, ast.keyword) and node.arg:
            reserved.add(node.arg)
        elif isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            bound.add(node.id)
        elif isinstance(node, ast.arg):
            bound.add(node.arg)
        elif isinstance(node, (ast.FunctionDef, ast.ClassDef)):
            bound.add(node.name)
            if isinstance(node, ast.ClassDef):
                # Class namespaces and ctypes layout members are public interfaces.
                for child in node.body:
                    if isinstance(child, ast.FunctionDef):
                        reserved.add(child.name)
                        reserved.update(a.arg for a in child.args.args + child.args.kwonlyargs
                                        if a.arg not in ('self', 'cls'))
                    elif isinstance(child, (ast.Assign, ast.AnnAssign)):
                        reserved.update(n.id for n in ast.walk(child)
                                        if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store))
        elif isinstance(node, ast.ExceptHandler) and node.name:
            bound.add(node.name)
    names = {name: '_v' + secrets.token_hex(6) for name in sorted(bound - reserved - imports)
             if not name.startswith('__') and not name.endswith('_')}
    decoder = '_d' + secrets.token_hex(6)
    key = secrets.randbelow(255) + 1

    class Rewrite(ast.NodeTransformer):
        def visit_Assign(self, node):
            node = self.generic_visit(node)
            # Avoid Cython's parallel-assignment optimizer crashing on dynamic
            # slice bounds. Evaluating the RHS once retains Python semantics.
            if (any(isinstance(t, (ast.Tuple, ast.List)) for t in node.targets)
                    and isinstance(node.value, ast.Subscript) and isinstance(node.value.slice, ast.Slice)):
                temporary = '_t' + secrets.token_hex(6)
                first = ast.Assign([ast.Name(temporary, ast.Store())], node.value)
                node.value = ast.Name(temporary, ast.Load())
                return [ast.copy_location(first, node), node]
            return node

        def visit_Name(self, node):
            node.id = names.get(node.id, node.id)
            return node

        def visit_arg(self, node):
            node.arg = names.get(node.arg, node.arg)
            node.annotation = None
            return node

        def visit_Global(self, node):
            node.names = [names.get(n, n) for n in node.names]
            return node

        visit_Nonlocal = visit_Global

        def visit_ExceptHandler(self, node):
            if node.name:
                node.name = names.get(node.name, node.name)
            return self.generic_visit(node)

        def strip_doc(self, node):
            if (node.body and isinstance(node.body[0], ast.Expr)
                    and isinstance(node.body[0].value, ast.Constant)
                    and isinstance(node.body[0].value.value, str)):
                node.body.pop(0)
            if not node.body:
                node.body.append(ast.Pass())

        def visit_Module(self, node):
            self.strip_doc(node)
            # The compiled module is entered only through the release launcher.
            node.body = [n for n in node.body if not (
                isinstance(n, ast.If) and isinstance(n.test, ast.Compare)
                and isinstance(n.test.left, ast.Name) and n.test.left.id == '__name__')]
            return self.generic_visit(node)

        def visit_FunctionDef(self, node):
            self.strip_doc(node)
            node.name = names.get(node.name, node.name)
            node.returns = None
            return self.generic_visit(node)

        def visit_ClassDef(self, node):
            self.strip_doc(node)
            node.name = names.get(node.name, node.name)
            return self.generic_visit(node)

        def visit_Call(self, node):
            # Drop descriptive CLI metadata entirely, rather than encoding it.
            if isinstance(node.func, ast.Attribute) and node.func.attr in ('ArgumentParser', 'add_argument'):
                node.keywords = [k for k in node.keywords if k.arg not in ('help', 'description')]
                if node.func.attr == 'ArgumentParser':
                    node.keywords.extend([ast.keyword('add_help', ast.Constant(False)),
                                          ast.keyword('allow_abbrev', ast.Constant(False))])
                elif any(isinstance(a, ast.Constant) and a.value == '--version' for a in node.args):
                    return ast.Constant(None)
            return self.generic_visit(node)

        def visit_Constant(self, node):
            if not isinstance(node.value, (str, bytes)):
                return node
            value = node.value.encode('utf-8') if isinstance(node.value, str) else node.value
            encoded = bytes(b ^ key for b in value).hex()
            call = ast.Call(ast.Name(decoder, ast.Load()),
                            [ast.Constant(encoded), ast.Constant(isinstance(node.value, str))], [])
            return ast.copy_location(call, node)

        def visit_JoinedStr(self, node):
            node.values = [ast.FormattedValue(self.visit(v), -1, None)
                           if isinstance(v, ast.Constant) else self.visit(v) for v in node.values]
            return node

    tree = Rewrite().visit(tree)
    helper = ast.parse(f'''@__import__('functools').lru_cache(maxsize=None)
def {decoder}(value, text):
    result = bytes(b ^ {key} for b in bytes.fromhex(value))
    return result.decode('utf-8') if text else result
''')
    tree.body = helper.body + tree.body
    ast.fix_missing_locations(tree)
    return ast.unparse(tree) + '\n', names


def hidden_imports(source):
    modules = set()
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Import):
            modules.update(a.name for a in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            modules.add(node.module)
    return sorted(modules)

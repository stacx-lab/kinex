"""Prints what each Python file names defines, as JSON; nothing is imported or run. A star
import leaves a module's names unknown. The gate runs it with the workers' interpreter."""

import ast
import json
import sys

out = {}
for file in sys.argv[1:]:
    try:
        tree = ast.parse(open(file, encoding="utf-8").read(), file)
    except SyntaxError as error:
        out[file] = {"error": f"line {error.lineno}: {error.msg}"}
        continue
    names, star = set(), False
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            names.add(node.name)
        elif isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            names.add(node.id)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            star = star or (
                isinstance(node, ast.ImportFrom) and any(alias.name == "*" for alias in node.names)
            )
            names.update((alias.asname or alias.name).split(".")[0] for alias in node.names)
    out[file] = {"names": sorted(names), "star": star}
print(json.dumps(out))

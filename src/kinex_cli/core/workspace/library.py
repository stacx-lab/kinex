"""Browse kinex.lib one level at a time without importing workspace code."""

import ast
import tokenize
from functools import lru_cache
from pathlib import Path
from typing import NamedTuple


class Location(NamedTuple):
    file: Path | None
    origin: str | None
    roots: list[tuple[Path, str]]


def find(name, roots):
    """A concrete package or module shadows all earlier namespace portions."""
    portions = []
    for root, origin in roots:
        folder = root / name
        package = folder / "__init__.py"
        if package.is_file():
            return Location(package, origin, [(folder, origin)])
        module = root / f"{name}.py"
        if module.is_file():
            return Location(module, origin, [])
        if folder.is_dir() and any(p.is_dir() or p.suffix == ".py" for p in folder.iterdir()):
            portions.append((folder, origin))
    return Location(None, None, portions) if portions else None


def signature(lines, fn):
    """Keep spelling and quotes while folding comments and wrapped parameters."""
    header = iter(lines[fn.lineno - 1 : fn.body[0].lineno])
    text = ""
    end = None
    depth = 0
    for token in tokenize.generate_tokens(header.__next__):
        if token.type in (tokenize.COMMENT, tokenize.NL):
            continue
        s = token.string
        if s == ":" and depth == 0:
            break
        if s in (")", "]", "}"):
            depth -= 1
            if token.start != end and depth == 0:
                text = text.removesuffix(",")
        elif text and token.start != end and not text.endswith("("):
            text += " "
        if s in ("(", "[", "{"):
            depth += 1
        text += s
        end = token.end
    return text


@lru_cache(maxsize=128)
def scan(file, revision):
    # Context refreshes after every tool batch. Cache only the extracted metadata.
    source = file.read_text(encoding="utf-8")
    tree = ast.parse(source, filename=str(file))
    lines = source.splitlines(keepends=True)
    functions = {}
    for fn in tree.body:
        if isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)) and not fn.name.startswith("_"):
            functions[fn.name] = dict(
                line=fn.lineno, signature=signature(lines, fn), doc=ast.get_docstring(fn) or ""
            )
    return ast.get_docstring(tree) or "", functions


def source(file, problems):
    if file:
        try:
            stat = file.stat()
            return scan(file, (stat.st_ino, stat.st_mtime_ns, stat.st_ctime_ns, stat.st_size))
        except (OSError, UnicodeError, SyntaxError, tokenize.TokenError) as error:
            problems.append(f"{file}: {error}")
    return "", {}


def submodules(location, problems):
    names = set()
    for folder, _ in location.roots:
        for entry in folder.iterdir():
            if entry.name.startswith(("_", ".")):
                continue
            directory = entry.is_dir()
            if not directory and entry.suffix != ".py":
                continue
            name = entry.name if directory else entry.stem
            if name.isascii() and name.isidentifier():
                names.add(name)
            elif not directory:
                problems.append(f"{entry}: not importable, its name is not a Python identifier")
    for name in sorted(names):
        if child := find(name, location.roots):
            doc, _ = source(child.file, problems)
            yield dict(name=name, origin=child.origin, summary=doc.partition("\n")[0])


def browse(roots, path):
    """Resolve module paths before functions, just like Python package imports."""
    location = Location(roots[-1][0] / "__init__.py", "builtin", roots)
    problems = []
    parts = path.split(".") if path else []
    for index, name in enumerate(parts):
        if not name.isascii() or not name.isidentifier():
            raise ValueError("Expected a dotted library path")
        if not name.startswith("_") and (child := find(name, location.roots)):
            location = child
            continue
        if index == len(parts) - 1:
            _, functions = source(location.file, problems)
            if name in functions:
                node = dict(kind="function", path=path, file=str(location.file), **functions[name])
                return dict(node=node, problems=[])
        parent = ".".join(parts[:index]) or "the library"
        raise ValueError(f"Error: kinex.lib has no module or function {path}: {parent} has no {name}")

    doc, functions = source(location.file, problems)
    modules = list(submodules(location, problems))
    for module in modules:
        name = module["name"]
        if name in functions:
            full = f"{path}.{name}" if path else name
            problems.append(f"{full} is both a module and a function of {location.file}; the module wins")
    node = dict(
        kind="module",
        path=path,
        file=str(location.file) if location.file else None,
        origin=location.origin,
        doc=doc,
        modules=modules,
        functions=list(functions),
    )
    return dict(node=node, problems=sorted(problems))

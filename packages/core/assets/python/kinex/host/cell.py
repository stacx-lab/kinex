"""Incremental Python for a single exec scope. Only the namespace survives the scope."""
import ast
import asyncio
import io
import linecache
import sys
import threading
import tokenize
from types import ModuleType

import kinex
import kinex.lib


class Interrupted(BaseException):
    """Internal control transfer, never an exception result for the model."""


def boundary(source, sealed):
    """Return a safe prefix length. A valid suite can still grow an else/except/finally.

    Ignore the tokenizer's synthetic end-of-input newline and dedents until seal.
    For compound statements require a real, unrelated top-level token as lookahead.
    """
    complete = source if sealed else source[:source.rfind("\n") + 1]
    if not complete:
        return 0
    lines = complete.splitlines(keepends=True)
    compound = None
    logical_start = True
    try:
        for token in tokenize.generate_tokens(io.StringIO(complete).readline):
            if token.type in (tokenize.INDENT, tokenize.DEDENT, tokenize.NL, tokenize.COMMENT, tokenize.ENDMARKER):
                continue
            if token.type == tokenize.NEWLINE:
                if not compound:
                    return sum(map(len, lines[:token.start[0]]))
                logical_start = True
                continue
            if logical_start and token.start[1] == 0:
                word = token.string
                if compound is None:
                    compound = word in {"@", "async", "class", "def", "if", "for", "while", "with", "try", "match"}
                    decorated = word == "@"
                elif decorated and word in {"@", "async", "class", "def"}:
                    decorated = word == "@"
                elif word not in {"elif", "else", "except", "finally"}:
                    return sum(map(len, lines[:token.start[0] - 1]))
            logical_start = False
    except tokenize.TokenError:
        pass  # Unfinished string, continuation or bracket. Compile it at actual EOF.
    return len(source) if sealed else 0


class Checkpoints(ast.NodeTransformer):
    """Bracket statements in the cell and its suites. Definitions keep their own semantics."""
    finalizing = False

    def visit(self, node):
        if isinstance(node, (ast.Try, ast.TryStar)):
            # During unwinding, let local finally cleanup run at the original interruption site.
            finalbody, node.finalbody = node.finalbody, []
            self.generic_visit(node)
            previous, self.finalizing = self.finalizing, True
            node.finalbody = [item for stmt in finalbody for item in self.visit(stmt)]
            self.finalizing = previous
        elif not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            self.generic_visit(node)
        if not isinstance(node, ast.stmt) or isinstance(node, ast.ImportFrom) and node.module == "__future__":
            return node

        def check(enter):
            call = ast.Call(ast.Name("__kinex_checkpoint__", ast.Load()),
                            [ast.Constant(value) for value in (enter, node.lineno, node.end_lineno, self.finalizing)], [])
            return ast.copy_location(ast.Expr(ast.Await(call)), node)
        return [check(True), node, check(False)]


def namespace():
    module = ModuleType("__main__")
    module.__dict__.update(kinex=kinex, asyncio=asyncio, lib=kinex.lib, device=kinex.device,
                           world=kinex.world, finish=kinex.finish, args=kinex.args)
    return module


class Cell:
    def __init__(self, identifier, module):
        self.id, self.module = identifier, module
        self.lock = threading.Lock()
        self.parts = []
        self.mode = "continue"
        self.sealed = False
        self.closed = False
        self.loop = self.task = None
        self.current = None
        self.last = 0
        self.changed = asyncio.Event()
        self.ticks = 0

    def feed(self, command, text=""):
        # Called on the runtime thread, even when the program's loop is busy.
        with self.lock:
            if command == "append":
                if not self.sealed:
                    self.parts.append(text)
            elif command == "seal":
                self.sealed = True
            elif self.mode != "interrupt" and (self.mode != "finish" or command == "interrupt"):
                self.mode = command
            if self.loop and not self.loop.is_closed():
                self.loop.call_soon_threadsafe(self.changed.set)
                if command == "interrupt":
                    self.loop.call_soon_threadsafe(self.task.cancel)

    def position(self):
        if self.current:
            start, end = self.current
            return f"at line {start}" if start == end else f"at lines {start}-{end}"
        return f"after line {self.last}" if self.last else "before execution"

    async def ready(self, sending=False):
        while True:
            self.changed.clear()
            with self.lock:
                if self.closed:
                    raise Interrupted()
                if self.mode == "continue":
                    return
                if self.mode != "freeze":
                    if sending:
                        self.mode = "interrupt"
                    raise Interrupted()
            await self.changed.wait()

    async def submit(self, send):
        # No await between the final admission check and the actual transport send.
        while True:
            await self.ready(sending=True)
            with self.lock:
                if not self.closed and self.mode == "continue":
                    return send()

    async def checkpoint(self, enter, start, end, finalizing):
        if finalizing and isinstance(sys.exception(), (Interrupted, asyncio.CancelledError)):
            return
        if not enter:
            self.last, self.current = end, None
        await self.ready()
        if enter:
            self.ticks += 1
            if self.ticks % 128 == 0:
                await asyncio.sleep(0)
                await self.ready()
            self.current = start, end
            if self.ticks == 1 or self.reported != self.current:
                self.reported = self.current
                kinex._emit({"cell": self.id, "line": start, "end": end})

    async def execute(self, filename):
        with self.lock:
            self.loop, self.task = asyncio.get_running_loop(), asyncio.current_task()
        names = self.module.__dict__
        names["__kinex_checkpoint__"] = self.checkpoint
        value = None
        source, index, offset = "", 0, 0
        try:
            while True:
                await self.ready()
                self.changed.clear()
                with self.lock:
                    source += "".join(self.parts)
                    self.parts.clear()
                    sealed = self.sealed
                    if self.mode != "continue":
                        continue
                length = boundary(source[index:], sealed)
                if not length:
                    if sealed:
                        kinex.finish(value)
                    await self.changed.wait()
                    continue
                part = source[index:index + length]
                linecache.cache[filename] = (len(source), None, source.splitlines(True), filename)
                try:
                    tree = ast.parse(part, filename)
                except SyntaxError as error:
                    error.lineno += offset
                    if error.end_lineno is not None:
                        error.end_lineno += offset
                    raise
                ast.increment_lineno(tree, offset)
                # The final expression may have run long before EOF. Capture it once
                # and discard it if another statement follows. Comments do not count.
                if tree.body:
                    value = None
                    last = tree.body[-1]
                    if isinstance(last, ast.Expr):
                        target = ast.Name("__kinex_result__", ast.Store())
                        tree.body[-1] = ast.copy_location(ast.Assign([target], last.value), last)
                Checkpoints().visit(tree)
                code = compile(ast.fix_missing_locations(tree), filename, "exec", ast.PyCF_ALLOW_TOP_LEVEL_AWAIT, True)
                result = eval(code, names)
                if result is not None:
                    await result
                if tree.body:
                    value = names.pop("__kinex_result__", None)
                offset += part.count("\n")
                index += length
        finally:
            names.pop("__kinex_checkpoint__", None)
            names.pop("__kinex_result__", None)
            with self.lock:
                self.closed = True
                self.loop = self.task = None

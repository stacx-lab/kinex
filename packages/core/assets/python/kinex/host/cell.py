"""Incremental Python for a single exec scope. Only the namespace survives the scope."""
import ast
import asyncio
import io
import linecache
import threading
import tokenize
from types import ModuleType

import kinex
import kinex.lib


class Interrupted(BaseException):
    """Internal control transfer, never an exception result for the model."""


def boundary(source, sealed):
    """Return a safe prefix length. A valid suite can still grow an else/except/finally.

    The host sends complete physical lines until the last fragment.
    For compound statements require a real, unrelated top-level token as lookahead.
    """
    reader = io.StringIO(source)
    end = 0
    compound = None
    logical_start = True
    try:
        for token in tokenize.generate_tokens(reader.readline):
            if token.type in (tokenize.INDENT, tokenize.DEDENT, tokenize.NL, tokenize.COMMENT, tokenize.ENDMARKER):
                continue
            if token.type == tokenize.NEWLINE:
                end = reader.tell()
                if not compound:
                    return end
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
                    return end
            logical_start = False
    except tokenize.TokenError:
        pass  # Unfinished string, continuation or bracket. Compile it at actual EOF.
    return len(source) if sealed else 0


def location(error, filename):
    """Where the running block stopped: the line range of the instruction its own frame was executing.

    The block's frame is the outermost one from this cell. A function the block called reports the call."""
    trace = error.__traceback__
    while trace and trace.tb_frame.f_code.co_filename != filename:
        trace = trace.tb_next
    if not trace:
        return None
    positions = list(trace.tb_frame.f_code.co_positions())
    index = trace.tb_lasti // 2
    if index < len(positions) and positions[index][0]:
        start, end = positions[index][:2]
        return start, end or start
    return trace.tb_lineno, trace.tb_lineno


def span(body):
    first = body[0]
    return min([first.lineno, *(node.lineno for node in getattr(first, "decorator_list", ()))]), body[-1].end_lineno


def namespace():
    module = ModuleType("__main__")
    module.__dict__.update(kinex=kinex, asyncio=asyncio, lib=kinex.lib, device=kinex.device,
                           world=kinex.world, finish=kinex.finish, args=kinex.args)
    return module


class Cell:
    def __init__(self, identifier, module, filename):
        self.id, self.module, self.filename = identifier, module, filename
        self.lock = threading.Lock()
        self.parts = []
        self.mode = "continue"
        self.end = None
        self.closed = False
        self.loop = self.task = None
        # A top-level block is the unit of admission, reporting and judgment, as in an interactive interpreter.
        self.block = self.stopped = None
        self.last = 0
        self.changed = asyncio.Event()

    def feed(self, command, text=""):
        # Called on the runtime thread, even when the program's loop is busy.
        with self.lock:
            if command in ("append", "seal", "truncate"):
                if self.end:
                    return
                self.parts.append(text)
                if command != "append":
                    self.end = command
            elif self.mode != "interrupt":
                self.mode = command
            if self.loop and not self.loop.is_closed():
                self.loop.call_soon_threadsafe(self.changed.set)
                if command == "interrupt":
                    self.loop.call_soon_threadsafe(self.task.cancel)

    def position(self):
        place = self.stopped or self.block
        if place:
            start, end = place
            return f"at line {start}" if start == end else f"at lines {start}-{end}"
        return f"after line {self.last}" if self.last else "before execution"

    @property
    def through(self):
        return self.stopped[0] if self.stopped else self.last

    async def ready(self, send=None):
        # Admit and send under the same lock as freeze and interrupt.
        while True:
            self.changed.clear()
            with self.lock:
                if self.closed:
                    raise Interrupted()
                if self.mode == "continue":
                    return send() if send else None
                if self.mode != "freeze":
                    raise Interrupted()
            await self.changed.wait()

    async def blocks(self, source):
        # Complete calls compile once. A stream yields one top-level block at a time.
        filename = self.filename
        if source is not None:
            await self.ready()
            linecache.cache[filename] = (len(source), None, source.splitlines(True), filename)
            yield ast.parse(source, filename)
            return
        lines, pending, offset = [], "", 0
        linecache.cache[filename] = (0, None, lines, filename)
        while True:
            await self.ready()
            with self.lock:
                parts, self.parts, end = self.parts, [], self.end
            if parts:
                text = "".join(parts)
                lines.extend(text.splitlines(True))
                pending += text
            length = boundary(pending, end == "seal")
            if not length:
                if end:
                    return
                await self.changed.wait()
                continue
            part, pending = pending[:length], pending[length:]
            try:
                tree = ast.parse(part, filename)
            except SyntaxError as error:
                error.lineno += offset
                if error.end_lineno is not None:
                    error.end_lineno += offset
                raise
            ast.increment_lineno(tree, offset)
            offset += part.count("\n")
            yield tree

    async def execute(self, source=None):
        with self.lock:
            self.loop, self.task = asyncio.get_running_loop(), asyncio.current_task()
        filename, names, value = self.filename, self.module.__dict__, None
        try:
            async for tree in self.blocks(source):
                if not tree.body:
                    continue
                self.block = span(tree.body)
                # Capture the last expression once, even if more lines arrive later.
                last = tree.body[-1]
                if isinstance(last, ast.Expr):
                    target = ast.copy_location(ast.Name("__kinex_result__", ast.Store()), last)
                    tree.body[-1] = ast.copy_location(ast.Assign([target], last.value), last)
                code = compile(tree, filename, "exec", ast.PyCF_ALLOW_TOP_LEVEL_AWAIT, True)
                kinex._emit({"cell": self.id, "block": list(self.block)})
                try:
                    result = eval(code, names)
                    if result is not None:
                        await result
                except BaseException as error:
                    # Interruption and finish report where the block stopped, without instrumenting it.
                    self.stopped = location(error, filename)
                    raise
                self.last, self.block = self.block[1], None
                value = names.pop("__kinex_result__", None)
            kinex.finish(value)
        finally:
            names.pop("__kinex_result__", None)
            with self.lock:
                self.closed = True
                self.loop = self.task = None

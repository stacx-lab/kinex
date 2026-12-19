"""The workspace's Python runtime for one ROS domain: the bridge to its loaded devices, which stays up between
programs, with the exec programs that attach to it.

The host loads and unloads devices here as their nodes come and go, so a program starts with Python, ROS and its
devices' clients already up. A cell or script runs as __main__ in a thread of its own, with a scope on
the bridge: ending it releases what it made, flushing its commands on success and stopping its devices on failure.
"""
import asyncio
import contextlib
import importlib
import linecache
import os
import signal
import sys
import time
import traceback
from types import ModuleType

import kinex
import kinex.lib
from kinex import _call, _emit, _listen, _Output
from kinex.communication import Bridge, Scope, ambient
from kinex.errors import RPCError
from kinex.host.cell import Cell, Interrupted, namespace

SOURCE = "<exec>"
CELL = "<exec {}>"  # each inline call of a session namespace, numbered from 1


def fresh(roots):
    """Forget the modules imported from roots, so a program runs the library and its helpers as they now are.
    Kinex Python's own packages, which may live under a root, stay imported."""
    kept = [sys.prefix, sys.base_prefix, os.path.dirname(kinex.__file__), os.path.join(os.environ.get("KINEX_WORKSPACE", os.sep), "python")]
    under = lambda file, folders: any(file.startswith(os.path.abspath(folder) + os.sep) for folder in folders)
    importlib.invalidate_caches()  # a root made since the last program is found
    for name, module in list(sys.modules.items()):
        file = os.path.abspath(getattr(module, "__file__", None) or os.sep)
        if under(file, roots) and not under(file, kept):
            del sys.modules[name]
            parent, _, child = name.rpartition(".")
            if parent in sys.modules:
                vars(sys.modules[parent]).pop(child, None)


def reap():
    """End the processes a program left running: they are its own, since the runtime starts none. They share the
    runtime's process group, whose signal the runtime itself sits out. Main thread."""
    if os.getpgrp() == os.getpid():
        ignored = signal.signal(signal.SIGTERM, signal.SIG_IGN)
        os.killpg(0, signal.SIGTERM)
        signal.signal(signal.SIGTERM, ignored)
        # They have ended before the program's result goes back, as when each program had a process to end.
        deadline = time.monotonic() + 1
        with contextlib.suppress(ChildProcessError):  # none left
            while time.monotonic() < deadline:
                if os.waitpid(-1, os.WNOHANG) == (0, 0):
                    time.sleep(.005)


def program(request, cell):
    """Execute the request's file or source as the __main__ module."""
    file = request.get("file")
    sys.argv = [file or SOURCE, *request.get("argv", [])]
    sys.path.insert(0, os.path.dirname(file) if file else os.getcwd())
    module = sys.modules["__main__"] = cell.module if cell else ModuleType("__main__")
    if cell:
        return asyncio.run(cell.execute(cell.filename, request.get("source")))
    if file:
        module.__file__ = file
        with open(file, "rb") as handle:
            source = handle.read()
    else:
        source = request["source"]
        linecache.cache[SOURCE] = (len(source), None, source.splitlines(True), SOURCE)
    exec(compile(source, file or SOURCE, "exec"), module.__dict__)


def run(scope, request, cell=None):
    """Run a program to its end in this thread and release its scope: what finish left, and its failure."""
    payload = failure = None
    state = sys.modules["__main__"], sys.argv, list(sys.path), sys.stdout, sys.stderr, kinex._request
    kinex._request, sys.stdout, sys.stderr = request, _Output(), _Output()
    os.chdir(request["cwd"])
    # The library roots beyond the shipped one, as they are now, and where the program's own helpers are.
    roots = [os.path.abspath(root) for root in request["lib"]]
    kinex.lib.__path__[:] = [*roots, os.path.dirname(kinex.lib.__file__)]
    os.environ["KINEX_LIB"] = os.pathsep.join(roots)
    fresh([*roots, os.path.dirname(request.get("file") or "") or request["cwd"]])
    try:
        with ambient(scope):
            try:
                program(request, cell)
            except (Interrupted, asyncio.CancelledError) as error:
                if cell and cell.mode == "interrupt":
                    payload = {"interrupted": cell.position()}
                    # The program loop has exited. Report its final position before device cleanup.
                    with contextlib.suppress(OSError):
                        _emit({"cell": cell.id, **payload})
                failure = error
            except SystemExit as exit:
                payload = getattr(exit, "payload", None)
                if cell and cell.end == "truncate" and payload is not None:
                    payload["through"] = cell.through
                failure = None if exit.code in (None, 0) else exit
            except BaseException as error:
                failure = error
            # The program's own loop has ended: success flushes its commands, failure stops its devices.
            try:
                asyncio.run(scope.close(failure))
            except BaseException as error:
                failure = error if cell else failure or error
    finally:
        sys.modules["__main__"], sys.argv, sys.path[:], sys.stdout, sys.stderr, kinex._request = state
    return payload, failure


def failed(error, cell=None):
    """A program's failure as the host reports it: an RPC error's own fields, or the traceback past this runner."""
    if isinstance(error, SystemExit):
        return {"error": f"script exited with code {error.code}"}
    if isinstance(error, asyncio.CancelledError):
        return {"error": "exec interrupted"}
    if isinstance(error, RPCError) and (error.code is not None or error.details is not None):
        return error.payload()
    trace = error.__traceback__
    # A cell adds asyncio and compiler frames before the first user frame.
    while trace and trace.tb_frame.f_code.co_filename == __file__:
        trace = trace.tb_next
    frame = trace
    while frame and not frame.tb_frame.f_code.co_filename.startswith("<exec"):
        frame = frame.tb_next
    if frame:
        trace = frame
    text = "".join(traceback.format_exception(type(error), error, trace)).rstrip()
    # The running call reads as <exec>; functions kept from earlier calls name their own.
    return {"error": text.replace(f'File "{cell.filename}"', f'File "{SOURCE}"') if cell else text}


class Runtime:
    def __init__(self, ros):
        self.domain, self.clock = ros.get("domain_id", 0), ros.get("clock")
        self.catalog = {"_world.time": self.clock} if self.clock else {}
        self.bridge, self.tasks = None, {}
        self.cells, self.session, self.module, self.count = {}, None, None, 0
        self.programs = asyncio.Lock()  # one program at a time

    def load(self, profile):
        """A device's nodes are up: its operations join the catalog, and the bridge that programs attach to."""
        name = profile["name"]
        self.catalog.update({f"{name}.{operation}": spec for operation, spec in profile["operations"].items()})
        if self.bridge is None:
            try:
                self.bridge = Bridge(self.catalog, self.domain)
            except RPCError:  # Kinex Python without ROS: a program that reaches for a device learns why
                return
            # tf2 history kept across programs: a stamp from an earlier one stays answerable.
            from kinex.host.frame_graph import HISTORY_S
            self.bridge.transforms(HISTORY_S)
        self.bridge.tf.device(name, True)

    def unload(self, name):
        """A device has no live host, loaded or not: its operations leave the catalog, its frames the graph."""
        for reference in [reference for reference in self.catalog if reference.split(".")[0] == name]:
            del self.catalog[reference]
        if self.bridge is not None:
            self.bridge.unload(name)
            self.bridge.tf.device(name, False)

    def open_cell(self, identifier, session):
        key = session, self.bridge.world_epoch if self.bridge else None
        if self.session != key:
            self.session, self.module, self.count = key, namespace(), 0
            # A new namespace drops the sources its functions were defined in.
            for name in [name for name in linecache.cache if name.startswith("<exec ")]:
                del linecache.cache[name]
        # Each call has its own filename, so functions kept from earlier calls trace back to their own source.
        self.count += 1
        self.cells[identifier] = Cell(identifier, self.module, CELL.format(self.count))

    async def exec(self, request, cell=None):
        """Run one program: {return, files} from its finish, or {error, ...} for its failure."""
        async def enroll(device):
            await _call({"call": "ros_enroll", "device": device})
        async with self.programs:
            scope = Scope(self.bridge, catalog=self.catalog, domain_id=self.domain, enroll=enroll)
            scope.cell = cell
            work = asyncio.ensure_future(asyncio.to_thread(run, scope, request, cell))
            try:
                payload, failure = await asyncio.shield(work)
            except asyncio.CancelledError:
                # Cancelled by the host: the program's tasks end, and its scope stops what it commanded. A
                # program that does not end is the host's to kill.
                if cell:
                    cell.feed("interrupt")
                elif scope.opened and not scope.loop.is_closed():
                    scope.loop.call_soon_threadsafe(lambda: [task.cancel() for task in asyncio.all_tasks(scope.loop)])
                payload, failure = await work
                failure = failure or asyncio.CancelledError()
            finally:
                reap()
        if isinstance(failure, (Interrupted, asyncio.CancelledError)) and payload and "interrupted" in payload:
            if getattr(failure, "__notes__", None):
                return {"error": " ".join(failure.__notes__)}
            return payload
        return failed(failure, cell) if failure else payload or {"return": None, "files": []}

    async def run(self, action, args, identifier=None):
        if action == "load":
            return self.load(args["profile"])
        if action == "unload":
            return self.unload(args["device"])
        if action == "observe":
            if self.bridge is None:
                return
            from kinex.host.observation import observe
            return await observe(identifier, self.bridge, self.catalog)
        return await self.exec(args, self.cells.get(identifier))

    async def close(self):
        for task in self.tasks.values():
            task.cancel()
        await asyncio.gather(*self.tasks.values(), return_exceptions=True)
        if self.bridge is not None:
            await self.bridge.close()


async def main():
    runtime = Runtime(kinex._request.get("ros", {}))

    async def handle(identifier, action, args):
        try:
            _emit({"id": identifier, "ok": True, "data": await runtime.run(action, args, identifier)})
        except BaseException as error:
            _emit({"id": identifier, "ok": False, "error": str(error) or type(error).__name__})
        finally:
            runtime.tasks.pop(identifier, None)
            runtime.cells.pop(identifier, None)

    try:
        async for request in _listen():
            if request.get("action") == "cell":
                cell = runtime.cells.get(request["id"])
                if cell:
                    cell.feed(request["command"], request.get("text", ""))
            elif "cancel" in request:
                task = runtime.tasks.get(request["cancel"])
                if task:
                    task.cancel()
            else:
                if request["action"] == "exec" and "session" in request["args"]:
                    runtime.open_cell(request["id"], request["args"]["session"])
                runtime.tasks[request["id"]] = asyncio.create_task(handle(request["id"], request["action"], request.get("args", {})))
    finally:
        await runtime.close()


if __name__ == "__main__":
    # kinex has duplicated the protocol descriptors and consumed startup. Raw
    # writes and subprocess output now join print() on the diagnostic stream.
    os.dup2(2, 1)
    with open(os.devnull) as empty:
        os.dup2(empty.fileno(), 0)
    sys.stdout = sys.__stdout__ = sys.stderr
    sys.stdin = sys.__stdin__ = open(os.devnull)
    asyncio.run(main())

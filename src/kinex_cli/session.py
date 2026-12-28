"""One request queue and cancellation boundary shared by all Kinex hosts."""

import asyncio
from contextlib import asynccontextmanager

from .permissions import Permissions
from .profiles import check_frames
from .recording import Recorder
from .runtime import Runtime, model_tree
from .setup import Setup
from .tools import Catalog


class Session:
    def __init__(self, ws, *, recording=False, auto=False, allow=(), host=None, yolo=False):
        self.ws = ws
        self.rt = Runtime(ws)
        self.recorder = Recorder(self.rt)
        self.recording = recording
        self.host = host
        self.evidence = None
        mode = "yolo" if yolo else "auto" if auto else "ask"
        self.permissions = Permissions(ws, mode=mode, allow=allow, external=host not in (None, "pi"))
        self.catalog = Catalog(ws, recording)
        self.lock = asyncio.Lock()
        self.discovery = asyncio.Lock()
        self.epoch = 0
        self.active = None
        self.closed = False
        self.startup_error = None

    def reload(self):
        self.catalog = Catalog(self.ws, self.recording)
        self.permissions.reset(self.permissions.mode)
        self.epoch += 1

    async def refresh_tools(self):
        """Publish complete snapshots without waiting behind an executing program."""
        async with self.discovery:
            previous = self.catalog
            current = await asyncio.to_thread(previous.refresh, self.ws)
            if previous is not self.catalog or previous is current:
                return False
            self.catalog = current
            # A Python-only edit changes what is authorized, even if tools/list is identical.
            self.permissions.reset(self.permissions.mode)
            return previous.files != current.files or previous.tools != current.tools

    @asynccontextmanager
    async def serialized(self):
        epoch = self.epoch
        async with self.lock:
            if epoch != self.epoch or self.closed:
                raise RuntimeError("Cancelled by a preceding request")
            self.active = asyncio.current_task()
            try:
                yield
            except (PermissionError, asyncio.CancelledError, TimeoutError):
                self.epoch += 1
                raise
            finally:
                self.active = None

    async def warm(self):
        async with self.serialized():
            try:
                await self.rt.warm()
            except asyncio.CancelledError:
                # /stop can interrupt startup. Do not retry loading on the next call.
                self.rt.warmed = True
                raise

    async def call(self, name, args, confirm=None, *, control=False):
        if name == "device_stop":
            self.catalog.validate(name, args)
            target = args.get("deviceID")
            # An operator's unqualified stop also interrupts startup and pending approvals.
            interrupt = control and target is None
            if interrupt:
                self.epoch += 1
                if self.active and self.active != self.rt.running:
                    self.active.cancel()
            return await self.rt.stop(target, interrupt=interrupt)
        catalog = self.catalog
        async with self.serialized():
            epoch = self.epoch
            if catalog is not self.catalog and name in catalog.files:
                raise RuntimeError(f"{name} changed while waiting. Retry with the current tool list.")
            catalog.validate(name, args, control=control)
            if not control:
                await self.permissions.authorize(name, args, confirm)
            if epoch != self.epoch:
                raise RuntimeError("Interrupted by stop or reload")
            self.recorder.event("request", tool=name, device=args.get("deviceID"))
            result = await self.dispatch(name, args)
            self.recorder.event("response", tool=name, device=args.get("deviceID"))
            return result

    async def dispatch(self, name, args):
        if name == "skill":
            return await asyncio.to_thread(self.ws.resources.skill, args["name"])
        if name == "lib":
            return await asyncio.to_thread(self.ws.resources.library, **args)
        if name == "setup_plan":
            return Setup(self.ws).call(**args)
        if name == "profile_write":
            path, value = self.ws.patch(**args)
            if args["kind"] == "device":
                tree = await model_tree(self.ws, value)
                check_frames({value["name"]: value}, {value["name"]: tree or {}}, False)
            self.ws.save(path, value)
            return value
        if name == "device":
            n = args["deviceID"]
            if args["action"] == "status":
                return self.rt.status()[n]
            if args["action"] == "load":
                return await self.rt.load(n)
            await self.recorder.detach(n)
            return await self.rt.unload(n)
        if name == "record":
            await self.rt.warm()
            return await self.recorder.call(**args)
        if name == "exec":
            return await self.rt.execute(**args)
        return await self.rt.execute(file=self.catalog.program(name), args=args)

    async def close(self):
        self.closed = True
        self.epoch += 1
        if self.active and self.active != asyncio.current_task():
            self.active.cancel()
            await asyncio.gather(self.active, return_exceptions=True)
        try:
            await self.recorder.call("stop")
        finally:
            await self.rt.close()

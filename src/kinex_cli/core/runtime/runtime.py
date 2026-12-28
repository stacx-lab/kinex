"""One connection owns its device hosts and a reusable program interpreter."""

import asyncio
import hashlib
import json
import os
import posixpath
import sys
from dataclasses import dataclass

from kinex_cli.core.workspace.profiles import check_frames
from kinex_cli.paths import PROGRAM

from .environment import Environment
from .process import Peer, run

CLOCK = dict(
    description="",
    transport="topic",
    direction="output",
    endpoint="/clock",
    type="rosgraph_msgs/msg/Clock",
    qos=dict(depth=1, reliability="reliable", durability="transient_local"),
)


@dataclass
class Device:
    profile: dict
    peer: Peer
    signature: bytes
    interfaces: dict


def resolve(profile):
    cfg = profile.get("runtime")
    if cfg is None:
        raise ValueError(f"{profile['name']} has no runtime")
    for op in profile["operations"].values():
        op["endpoint"] = posixpath.normpath(posixpath.join("/", cfg.get("namespace", ""), op["endpoint"]))
    return profile


def signature(ws, p):
    digest = hashlib.sha256(
        json.dumps({k: v for k, v in p.items() if k not in ("loaded", "meta")}, sort_keys=True).encode()
    )
    folder = ws.device_dir(p["name"])
    paths = [n["entry"] for n in p["runtime"].get("nodes", [])]
    if (
        isinstance(p.get("model"), dict)
        and p["model"].get("format") == "urdf"
        and p["model"]["path"] != "???"
    ):
        paths.append(p["model"]["path"])
    for path in paths:
        digest.update((folder / path).read_bytes())
    return digest.digest()


async def model_tree(ws, p):
    model = p.get("model")
    if (
        not isinstance(model, dict)
        or model.get("format") != "urdf"
        or "???" in (model["base_link"], model["path"])
    ):
        return None
    source = (ws.device_dir(p["name"]) / model["path"]).read_bytes()
    env = {**os.environ, "PYTHONPATH": str(PROGRAM.parent)}
    env.pop("KINEX_TOOL_DIALOG", None)
    tree = json.loads(
        await run([sys.executable, "-P", "-m", "kinex.host.urdf", model["base_link"]], PROGRAM, env, source)
    )
    tips = model.get("tip_links", [])
    if isinstance(tips, list) and (len(set(tips)) != len(tips) or set(tips) - set(tree["links"])):
        raise ValueError(f"{p['name']}: unknown tip link")
    grip = p.get("grip")
    if isinstance(grip, dict):
        joint = next(
            (
                j
                for j in tree["joints"]
                if j["name"] == grip["joint"] and j["type"] != "fixed" and not j["mimic"]
            ),
            None,
        )
        if not joint:
            raise ValueError("Grip requires an independent movable joint")
        limits = joint["limits"]
        if limits and any(not limits["min"] <= grip[k] <= limits["max"] for k in ("open", "closed")):
            raise ValueError("Grip positions outside URDF limits")
    return tree


class Runtime:
    def __init__(self, ws):
        self.ws = ws
        self.devices = {}
        self.errors = {}
        self.env = Environment(ws)
        self.program = None
        self.enrolled = set()
        self.running = None
        self.models = {}
        self.warmed = False
        self.world = None

    @property
    def domain(self):
        return next((d.profile["runtime"].get("domain_id", 0) for d in self.devices.values()), 0)

    @property
    def clock(self):
        return CLOCK if self.world else None

    def catalog(self):
        return {
            f"{n}.{k}": op
            for n, d in self.devices.items()
            if not d.peer.closed
            for k, op in d.profile["operations"].items()
        }

    def status(self):
        return self.inspect_devices()[0]

    def inspect_devices(self):
        """Pair public status with the profile and interface data used for descriptions."""
        results, sources = {}, {}
        for name in sorted(set(self.ws.names()) | self.devices.keys()):
            d = self.devices.get(name)
            try:
                p = self.ws.profile(name)
                ready = bool(d and not d.peer.closed)
                result = dict(
                    loaded=p.get("loaded", True),
                    ready=ready,
                    type=p["type"],
                    operations=list(p["operations"]),
                )
                if d and d.peer.closed:
                    result["error"] = d.peer.errors or "Device exited"
                elif name in self.errors:
                    result["error"] = self.errors[name]
                results[name] = result
                sources[name] = (d.profile, d.interfaces) if ready else (p, {})
            except Exception as e:
                results[name] = dict(ready=False, error=str(e))
        return results, sources

    async def warm(self):
        if self.warmed:
            return
        pending = []
        for n in self.ws.names():
            try:
                p = self.ws.profile(n)
                if p.get("loaded", True) and "runtime" in p:
                    pending.append((p["type"] != "world", n))
            except Exception as e:
                self.errors[n] = str(e)

        async def connect(n):
            try:
                await self.load(n, persist=False)
            except Exception as e:
                self.errors[n] = str(e)
                print(f"Could not reconnect {n}: {e}", file=sys.stderr)

        for ordinary in (False, True):
            names = [n for regular, n in pending if ordinary == regular]
            if not ordinary or len({self.ws.profile(n)["runtime"].get("domain_id", 0) for n in names}) > 1:
                for name in names:
                    await connect(name)
            else:
                async with asyncio.TaskGroup() as group:
                    for name in names:
                        group.create_task(connect(name))
        self.warmed = True

    async def load(self, name, persist=True):
        p = resolve(self.ws.profile(name))
        fingerprint = signature(self.ws, p)
        if d := self.devices.get(name):
            if not d.peer.closed and d.signature == fingerprint:
                return await d.peer.request("status")
            await self.unload(name, persist=False)
        if self.devices and self.domain != p["runtime"].get("domain_id", 0):
            raise ValueError("All active devices must share a ROS domain")
        if p["type"] == "world" and self.world:
            raise ValueError("Only one world may own the clock")
        model = await model_tree(self.ws, p)
        models = self.models | ({name: model} if model else {})
        check_frames({n: d.profile for n, d in self.devices.items()} | {name: p}, models, False)
        if self.program and (not self.devices or p["type"] == "world"):
            await self.reset()
        peer = await self.env.launch("device", profile=p)
        try:
            timeout = p["runtime"].get("ready_timeout_s", 30)
            loaded = await peer.request(
                "load", dict(profile=p, clock=CLOCK if p["type"] == "world" else self.clock), timeout
            )
            check_frames(
                {n: d.profile for n, d in self.devices.items()} | {name: p}, self.models | models, False
            )
            if self.program:
                await self.program.request("load", dict(profile=p), timeout)
            if persist and not p.get("loaded", True):
                self.ws.update("device", dict(name=name, loaded=True), activation=True)
                p["loaded"] = True
        except BaseException:
            await peer.close()
            await self.reset()
            raise
        if p["type"] == "world":
            self.world = name
        if model:
            self.models[name] = model
        self.devices[name] = Device(p, peer, fingerprint, loaded.get("interfaces", {}))
        self.errors.pop(name, None)
        return dict(ready=True, loaded=True)

    async def unload(self, name, persist=True):
        if d := self.devices.pop(name, None):
            self.models.pop(name, None)
            if name == self.world:
                self.world = None
                await self.reset()
            try:
                if not d.peer.closed:
                    await d.peer.request("unload")
            finally:
                await d.peer.close()
                if self.program:
                    try:
                        await self.program.request("unload", dict(device=name))
                    except BaseException:
                        await self.reset()
                        raise
        if persist:
            self.ws.update("device", dict(name=name, loaded=False), activation=True)
        self.errors.pop(name, None)
        return dict(ready=False, loaded=False)

    async def stop(self, name=None, *, failed=False, interrupt=False):
        # Emergency path only consults captured handles, even if a profile is now corrupt.
        targets = {
            n: d
            for n, d in self.devices.items()
            if (name is None or name == n)
            and (not failed or n in self.enrolled)
            and "stop" in d.profile["operations"]
        }
        if name is not None and name not in targets:
            raise ValueError(f"{name} has no active stop endpoint")
        if not failed and self.running and (interrupt or not self.enrolled.isdisjoint(targets)):
            # Cancellation cleanup still has to stop the other devices this script commanded.
            self.enrolled.difference_update(targets)
            self.running.cancel()

        async def one(n, d):
            try:
                reply = await d.peer.request(
                    "stop", timeout=d.profile["operations"]["stop"].get("timeout_s", 10) + 1
                )
            except Exception as e:
                reply = dict(success=False, error=str(e))
            scope = d.profile.get("stop")
            if isinstance(scope, dict):
                reply = dict(reply, behavior=scope["behavior"], affected_devices=scope["affected_devices"])
            return n, reply

        return dict(await asyncio.gather(*(one(n, d) for n, d in targets.items())))

    async def callback(self, msg):
        kind = msg["call"]
        if kind == "robot":
            return {"robot": self.ws.robot()}
        name = msg["device"]
        if kind == "ros_enroll":
            if name not in self.devices or self.devices[name].peer.closed:
                raise ValueError(f"{name} is unavailable")
            self.enrolled.add(name)
            return {}
        if kind == "profile":
            d = self.devices.get(name)
            p = d.profile if d else self.ws.profile(name)
            tree = self.models.get(name) if d else await model_tree(self.ws, p)
            return {"profile": p | ({"resolved_model": tree} if tree else {})}
        raise ValueError(f"Unknown program call {kind}")

    async def reset(self):
        if self.program:
            await self.program.close()
            self.program = None

    async def execute(self, python=None, file=None, args=None, argv=None, timeout_s=120, description=None):
        if bool(python) == bool(file):
            raise ValueError("Provide one of python or file")
        await self.warm()
        for n, d in self.devices.items():
            if d.peer.closed or d.signature != signature(self.ws, resolve(self.ws.profile(n))):
                raise ValueError(f"{n} has exited or changed. Reload it before execution.")
        if not self.program or self.program.closed:
            await self.reset()
            self.program = await self.env.launch("runtime", callback=self.callback)
            try:
                await self.program.send(dict(ros=dict(domain_id=self.domain, clock=self.clock)))
                for d in self.devices.values():
                    await self.program.request("load", dict(profile=d.profile))
            except BaseException:
                await self.reset()
                raise
        self.enrolled.clear()
        self.program.output = ""
        self.running = asyncio.current_task()
        try:
            data = await self.program.request(
                "exec",
                dict(
                    source=python,
                    file=str(self.ws.cwd / file) if file else None,
                    args=args or {},
                    argv=argv or [],
                    cwd=str(self.ws.cwd),
                    lib=self.env.libraries,
                ),
                timeout_s,
            )
            if "error" in data:
                await self.stop(failed=True)
                return dict(output=self.program.output, **data)
            return dict(output=self.program.output, result=data.get("return")) | (
                {"file": data["files"]} if data.get("files") else {}
            )
        except BaseException:
            await self.stop(failed=True)
            raise
        finally:
            self.running = None
            self.enrolled.clear()
            # A cancelled program may have needed a forced shutdown. No later lifecycle
            # request should be sent to that exited interpreter.
            if self.program.closed:
                await self.reset()

    async def close(self):
        async def release(n):
            try:
                await self.unload(n, persist=False)
            except Exception as e:
                print(f"Failed to unload {n}: {e}", file=sys.stderr)

        # Keep the clock alive until all other nodes have stopped.
        await asyncio.gather(*(release(n) for n in self.devices if n != self.world))
        if self.world:
            await release(self.world)
        await self.reset()

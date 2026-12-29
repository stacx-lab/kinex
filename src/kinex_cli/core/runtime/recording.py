"""Device recordings outlive tool calls and are drained before unloading nodes."""

import asyncio
import json
import shutil
from pathlib import Path
from uuid import uuid4

from kinex_cli.core.workspace.profiles import safe_name
from kinex_cli.core.workspace.workspace import atomic, now


def operations(profile, spec):
    if isinstance(spec, (float, int)):
        spec = {"rate": spec}
    default = spec.get("rate")
    topics = {k for k, v in profile["operations"].items() if v["transport"] == "topic"}
    selected = spec.get("operations", {})
    if isinstance(selected, list):
        selected = {k: {} for k in selected}
    elif default:
        selected = {k: {} for k in topics} | selected
    if not selected or selected.keys() - topics:
        raise ValueError(f"Select declared topics from {sorted(topics)}")
    result = {}
    for name, option in selected.items():
        if isinstance(option, (float, int)):
            option = {"rate": option}
        if not option.get("rate", default):
            raise ValueError(f"{name} needs a recording rate")
        result[f"{profile['name']}.{name}"] = {"rate": default, "format": None, **option}
    return result


class Recorder:
    def __init__(self, runtime):
        self.runtime = runtime
        self.peers = {}
        self.dir = None
        self.info = {"status": "idle"}
        self.monitor = None
        self.changed = asyncio.Event()
        self.lock = asyncio.Lock()

    def event(self, kind, **fields):
        if not self.dir:
            return
        event = dict(at=now(), kind=kind, **fields)
        with (self.dir / "timeline.jsonl").open("a") as out:
            print(json.dumps(event), file=out)
        if name := fields.get("device"):
            file = (
                self.dir
                / ("devices" if name in self.info["devices"] else "passive")
                / safe_name(name)
                / "events.jsonl"
            )
            file.parent.mkdir(parents=True, exist_ok=True)
            with file.open("a") as out:
                print(json.dumps(event), file=out)

    def save(self):
        if self.dir:
            atomic(self.dir / "recording.json", json.dumps(self.info, indent=2))
            self.changed.set()

    def folder(self):
        path = self.runtime.ws.root / "recordings" / (now().replace(":", "-") + "-" + uuid4().hex[:8])
        path.mkdir(parents=True)
        return path

    async def exchange(self, name, command):
        peer = self.peers[name]
        try:
            await peer.send(command)
            facts = await asyncio.wait_for(peer.events.get(), 30)
            if facts.get("error"):
                raise RuntimeError(facts["error"])
        except Exception as e:
            facts = dict(status="error", error=str(e) or "Recording timeout")
            self.info["capture_errors"][name] = facts["error"]
        self.info["streams"][name] = facts

    async def start(self, devices, instruction=None):
        rt = self.runtime
        if self.dir:
            raise ValueError("Already recording")
        if not rt.clock or not isinstance(devices, dict) or not devices:
            raise ValueError("Load the world and specify device topic rates")
        if "_tf" in devices:
            raise ValueError("The _tf name is reserved for recording the world clock and transforms")
        specs = {n: operations(rt.devices[n].profile, s) for n, s in devices.items()}
        limit = float(rt.ws.config().get("record", {}).get("max_mb", 4096)) * (1 << 20)
        if not limit > 0:
            raise ValueError("Invalid recording limit")
        self.dir = self.folder()
        self.info = dict(
            id=self.dir.name,
            path=str(self.dir),
            status="recording",
            started_at=now(),
            instruction=instruction,
            devices=devices,
            streams={},
            capture_errors={},
        )
        try:
            for n in rt.devices:
                base = rt.ws.device_dir(n)
                dest = self.dir / "profile/devices" / n
                dest.mkdir(parents=True)
                shutil.copyfile(base / "profile.yaml", dest / "profile.yaml")
                if n in rt.models:
                    atomic(dest / "resolved_model.json", json.dumps(rt.models[n]))
            if (rt.ws.root / "workspace.yaml").exists():
                shutil.copyfile(rt.ws.root / "workspace.yaml", self.dir / "profile/workspace.yaml")
            catalog = rt.catalog()
            for name, spec in [("_tf", {}), *specs.items()]:
                tf = name == "_tf"
                path = self.dir / "tf" if tf else self.dir / "devices" / name / "stream"
                self.peers[name] = await rt.env.launch("recording", domain=rt.domain)
                await self.exchange(
                    name,
                    dict(
                        domain_id=rt.domain,
                        dir=str(path),
                        tf=tf,
                        operations=spec,
                        catalog={"_world.time": rt.clock, **{key: catalog[key] for key in spec}},
                    ),
                )
                if not self.info["streams"][name].get("ready"):
                    raise RuntimeError(f"Recording startup failed for {name}: {self.info['streams'][name]}")
            self.event("start")
            self.save()
            self.monitor = asyncio.create_task(self.guard(limit))
            return self.info
        except BaseException:
            await self.stop(summary="Recording startup failed")
            raise

    async def guard(self, limit):
        while self.dir:
            await asyncio.sleep(1)
            async with self.lock:
                if self.dir and sum(p.stat().st_size for p in self.dir.rglob("*") if p.is_file()) >= limit:
                    await self.stop(summary="Recording size limit reached")
                    return

    async def detach(self, name):
        async with self.lock:
            await self.finish(name)

    async def finish(self, name):
        if name in self.peers:
            try:
                await self.exchange(name, dict(action="stop"))
            finally:
                await self.peers.pop(name).close()

    async def stop(self, outcome=None, summary=None):
        if self.dir:
            if self.monitor and self.monitor != asyncio.current_task():
                self.monitor.cancel()
            await asyncio.gather(*(self.finish(n) for n in self.peers if n != "_tf"))
            await self.finish("_tf")
            self.event("stop", outcome=outcome, summary=summary)
            self.info.update(status="stopped", ended_at=now(), outcome=outcome, summary=summary)
            self.save()
            self.dir = None
        return self.info

    async def snap(self, devices, instruction=None):
        if not isinstance(devices, list) or not devices:
            raise ValueError("Select devices for a snapshot")
        path = (self.dir or self.folder()) / "snapshots" / uuid4().hex
        path.mkdir(parents=True)
        data = {}
        for n in devices:
            sample = await self.runtime.devices[n].peer.request("$sample")
            if isinstance(sample, dict):
                for k, v in sample.items():
                    if k.endswith("file") and isinstance(v, str):
                        dest = path / (safe_name(n) + "-" + safe_name(k) + Path(v).suffix)
                        shutil.copyfile(v, dest)
                        sample[k] = str(dest)
            data[n] = sample
            self.event("snapshot", device=n, path=str(path))
        result = dict(path=str(path), instruction=instruction, devices=data, at=now())
        atomic(path / "snapshot.json", json.dumps(result))
        return result

    async def call(self, action, verbose=True, **args):
        async with self.lock:
            if action == "status":
                await asyncio.gather(*(self.exchange(n, dict(action="status")) for n in self.peers))
                self.save()
                result = self.info
            else:
                result = await {"start": self.start, "stop": self.stop, "snap": self.snap}[action](**args)
            return result if verbose else {k: v for k, v in result.items() if v not in (None, {}, [])}

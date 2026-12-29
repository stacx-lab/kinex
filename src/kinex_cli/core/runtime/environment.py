"""Workspace interpreters are independent of the CLI's installation."""

import asyncio
import fcntl
import hashlib
import json
import os
import shutil
from pathlib import Path

from kinex_cli.core.workspace.workspace import atomic
from kinex_cli.paths import DATA, PROGRAM

from .process import Peer, run


def overlay(executable, scripts):
    if not scripts:
        return [executable]
    return [
        "bash",
        "-c",
        'count=$1; shift; for ((i=0;i<count;i++)); do source "$1" >&2 || exit; shift; done; exec "$@"',
        "kinex-python",
        str(len(scripts)),
        *scripts,
        executable,
    ]


def receipt(distro, interfaces):
    digest = hashlib.sha256()
    for i, root in enumerate([DATA / "ros", *interfaces]):
        if not root.is_dir():
            raise ValueError(f"Missing ROS interface directory {root}")
        for file in sorted(root.rglob("*"), key=str):
            rel = file.relative_to(root)
            if {"install", "log", "build"}.intersection(rel.parts):
                continue
            if file.name in ("package.xml", "CMakeLists.txt") or file.suffix in (
                ".msg",
                ".srv",
                ".idl",
                ".action",
            ):
                digest.update(f"{i}:{rel}\0".encode())
                digest.update(file.read_bytes())
    return json.dumps(
        dict(distro=distro, interfaces=list(map(str, interfaces)), sources=digest.hexdigest()),
        separators=(",", ":"),
    )


class Environment:
    def __init__(self, ws):
        self.ws = ws
        self.project = p = ws.root / "python"
        config = ws.config().get("python", {})
        provider = config.get("provider", "ros-jazzy")
        if provider not in ("uv", "ros-jazzy", "ros-humble"):
            raise ValueError(f"Unknown Python provider {provider}")
        self.distro = provider[4:] if provider != "uv" else ""
        self.interfaces = [Path(os.path.abspath(ws.root / source)) for source in config.get("interfaces", [])]
        self.prefix = p / (".pixi/envs/default" if self.distro else ".venv")
        self.exe = self.prefix / "bin/python3"
        self.scripts = [self.prefix / "setup.bash", p / "ros/install/local_setup.bash"] if self.distro else []
        self.env = os.environ.copy()
        for key in ("PYTHONHOME", "KINEX_TOOL_DIALOG", "PYTHONPATH"):
            self.env.pop(key, None)
        if self.distro:
            for key in [
                "LD_LIBRARY_PATH",
                "AMENT_PREFIX_PATH",
                "CMAKE_PREFIX_PATH",
                "COLCON_PREFIX_PATH",
                "CONDA_PREFIX",
                "ROS_DISTRO",
                "ROS_VERSION",
                "ROS_PYTHON_VERSION",
            ]:
                self.env.pop(key, None)
        self.env.update(
            VIRTUAL_ENV=str(self.prefix),
            UV_PROJECT=str(p),
            UV_PROJECT_ENVIRONMENT=str(self.prefix),
            PATH=str(self.exe.parent) + os.pathsep + self.env["PATH"],
        )

    def ready(self):
        if not self.exe.exists() or not all(s.exists() for s in self.scripts):
            return False
        if not self.distro and (self.project / ".uv-incomplete").exists():
            return False
        stamp = self.project / "ros-ready.json"
        return (
            not self.distro or stamp.is_file() and stamp.read_text() == receipt(self.distro, self.interfaces)
        )

    async def prepare(self):
        if self.ready():
            return
        p = self.project
        p.mkdir(exist_ok=True, parents=True)
        with (p / ".prepare.lock").open("a") as lock:
            while True:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    await asyncio.sleep(0.1)
            if self.ready():
                return
            if not self.distro:
                project = p / "pyproject.toml"
                if not project.exists():
                    atomic(project, (DATA / "environments/project.txt").read_text())
                incomplete = p / ".uv-incomplete"
                incomplete.touch()
                await run(["uv", "sync", "--project", p], p, self.env)
                incomplete.unlink()
                return
            stamp = p / "ros-ready.json"
            stamp.unlink(missing_ok=True)
            manifest = p / "pixi.toml"
            atomic(
                manifest,
                (DATA / "environments/ros-project.txt").read_text().replace("{{distro}}", self.distro),
            )
            signature = receipt(self.distro, self.interfaces)
            await run(["pixi", "install", "--manifest-path", manifest], p, self.env)
            build = p / "ros"
            if build.exists():
                shutil.rmtree(build)
            build.mkdir()
            await run(
                [
                    *overlay(self.prefix / "bin/colcon", self.scripts[:1]),
                    "build",
                    "--base-paths",
                    DATA / "ros",
                    *self.interfaces,
                    "--cmake-args",
                    f"-DPython3_EXECUTABLE={self.prefix}/bin/python",
                ],
                build,
                self.env,
            )
            await run(
                [
                    *overlay(self.exe, self.scripts),
                    "-c",
                    "import rclpy, tf2_ros, tf2_geometry_msgs, rosbag2_py; from custom_interfaces.srv import Wait; from rclpy.type_support import check_for_type_support; check_for_type_support(Wait)",
                ],
                p,
                self.env,
            )
            atomic(stamp, signature)

    @property
    def libraries(self):
        return [str(root) for root in self.ws.resources.roots("lib", builtin=False)]

    async def describe_interfaces(self, names):
        """Read definitions in an already prepared workspace without starting any nodes."""
        command = [*overlay(self.exe, self.scripts), "-P", "-m", "kinex.common.interfaces"]
        env = dict(self.env, PYTHONPATH=str(PROGRAM.parent), OPENBLAS_NUM_THREADS="1")
        async with asyncio.timeout(60):
            data = await run(command, self.ws.cwd, env, json.dumps(sorted(names)).encode())
        return json.loads(data)

    async def launch(self, module, profile=None, callback=None, *, domain=None):
        cwd = self.ws.cwd
        cfg = {}
        if profile:
            cwd = self.ws.device_dir(profile["name"])
            cfg = profile["runtime"]
        if cfg.get("interpreter"):
            exe = cwd / cfg["interpreter"]
            env = os.environ.copy()
            scripts = []
        else:
            await self.prepare()
            exe = self.exe
            scripts = self.scripts.copy()
            env = self.env.copy()
        scripts.extend(cwd / script for script in cfg.get("overlays", []))
        if profile:
            env["ROS_DOMAIN_ID"] = str(cfg.get("domain_id", 0))
        if domain is not None:
            env["ROS_DOMAIN_ID"] = str(domain)
        if module == "runtime":
            env["KINEX_TOOL_DIALOG"] = "1"
        else:
            env.pop("KINEX_TOOL_DIALOG", None)
        env.update(
            PYTHONPATH=str(PROGRAM.parent) + (":" + env["PYTHONPATH"] if env.get("PYTHONPATH") else ""),
            KINEX_LIB=os.pathsep.join(self.libraries),
            KINEX_WORKSPACE=str(self.ws.root),
        )
        return await Peer.open(
            [*overlay(exe, scripts), "-u", "-m", f"kinex.host.{module}"], cwd, env, callback
        )

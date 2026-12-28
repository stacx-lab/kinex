"""Workspace discovery, configuration and profile persistence."""

import os
from datetime import UTC, datetime
from pathlib import Path
from tempfile import NamedTemporaryFile

import json5
import yaml

from .profiles import check_device, check_frames, read_profile, read_yaml, safe_name
from .resources import Resources
from .schemas import validate


def now():
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def atomic(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile("w", dir=path.parent, delete=False) as out:
        out.write(text)
    os.replace(out.name, path)


def merge(old, patch):
    if not isinstance(old, dict) or not isinstance(patch, dict):
        return patch
    return old | {k: merge(old.get(k), v) for k, v in patch.items()}


class Workspace:
    def __init__(self, cwd):
        self.cwd = Path(cwd).resolve()
        self.parents = [self.cwd, *self.cwd.parents]
        self.config_dir = Path(
            os.getenv("KINEX_CONFIG_DIR")
            or Path(os.getenv("XDG_CONFIG_HOME") or Path.home() / ".config") / "kinex"
        )
        self.resources = Resources(self.parents, self.config_dir)
        self.root = next((p / ".kinex" for p in self.parents if (p / ".kinex").is_dir()), self.cwd / ".kinex")

    def config(self):
        folders = [self.config_dir]
        for p in reversed(self.parents):
            folders.extend((p, p / ".kinex"))
        result = {}
        for folder in folders:
            for file in ("kinex.json", "kinex.jsonc"):
                path = folder / file
                if path.is_file():
                    settings = json5.loads(path.read_text(), allow_duplicate_keys=False)
                    if not isinstance(settings, dict):
                        raise ValueError(f"{path} must contain an object")
                    result = merge(result, settings)
        return result

    def device_dir(self, name):
        return self.root / "devices" / safe_name(name)

    def names(self):
        return sorted(path.parent.name for path in (self.root / "devices").glob("*/profile.yaml"))

    def profile(self, name):
        path = self.device_dir(name) / "profile.yaml"
        return read_profile(path, name)

    def robot(self):
        return validate("RobotManifest", read_yaml(self.root / "workspace.yaml"))

    def update(self, kind, data, replace=(), *, activation=False):
        file, result = self.patch(kind, data, replace, activation=activation)
        self.save(file, result)
        return result

    def save(self, file, result):
        atomic(file, yaml.safe_dump(result, sort_keys=False, allow_unicode=True))

    def patch(self, kind, data, replace=(), *, activation=False):
        device = kind == "device"
        file = self.device_dir(data["name"]) / "profile.yaml" if device else self.root / "workspace.yaml"
        old = read_yaml(file) if file.exists() else {}
        retyped = any(k in data and k in old and data[k] != old[k] for k in ("type", "layout"))
        result = merge({} if retyped else old, data)
        for key in replace:
            if key not in data or not device and key not in ("identity", "devices", "safety"):
                raise ValueError(f"Invalid replacement {key}")
            if key == "runtime" and data[key] is None:
                result.pop(key, None)
            elif isinstance(data[key], dict):
                result[key] = data[key]
            else:
                raise ValueError(f"Expected a mapping for {key}")
        stamp = now()
        result["meta"] = {"created_at": old.get("meta", {}).get("created_at", stamp), "updated_at": stamp}
        if device:
            loaded = old.get("loaded", bool(old))
            if not activation and data.get("loaded", loaded) != loaded:
                raise ValueError("Use device load or unload to change activation")
            result.setdefault("loaded", loaded)
            check_device(validate("Device", result))
            if loaded and "runtime" in old:
                previous = validate("Device", old)
                if any(previous.get(k) != result.get(k) for k in ("type", "runtime", "operations")):
                    raise ValueError("Unload before changing a device definition")
            if not isinstance(result.get("model"), dict):
                check_frames({result["name"]: result}, {}, False)
        else:
            validate("RobotManifest", result)
        return file, result

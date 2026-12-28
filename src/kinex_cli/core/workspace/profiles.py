"""Read device profiles and validate device, camera and frame constraints."""

import copy
import math
import re
from functools import lru_cache

import yaml

from .schemas import validate


def safe_name(name):
    if not isinstance(name, str) or not name or name in (".", "..") or re.search(r"[:/\\\x00]", name):
        raise ValueError(f"Invalid device name {name!r}")
    return name


def read_yaml(path):
    return parse_yaml(path, path.read_text())


def parse_yaml(path, text):
    value = yaml.safe_load(text)
    if not isinstance(value, dict):
        raise ValueError(f"{path}: expected a mapping")
    return value


@lru_cache(maxsize=128)
def _profile(path, name, text):
    """Cache validation by actual content, including edits with unchanged timestamps."""
    doc = parse_yaml(path, text)
    if doc.get("name") != name:
        raise ValueError(f"Profile name mismatch for {name}")
    return check_device(validate("Device", doc))


def read_profile(path, name):
    return copy.deepcopy(_profile(path, name, path.read_text()))


def check_device(device):
    name = safe_name(device["name"])
    ops = device["operations"]
    if ops.keys() & {"load", "unload", "status"}:
        raise ValueError("Reserved lifecycle operation")
    for key, op in ops.items():
        kind = op["transport"]
        segment = {"topic": "msg", "service": "srv", "action": "action"}[kind]
        if f"/{segment}/" not in op["type"] or (kind != "topic" and op["direction"] != "input"):
            raise ValueError(f"{key}: invalid {kind} type or direction")
    if "stop" in ops and ops["stop"]["type"] != "std_srvs/srv/Trigger":
        raise ValueError("stop must be a Trigger service")
    actuator = device["type"] in ("joint", "gripper", "suction", "locomotion")
    needs_stop = any(
        op["type"] == "custom_interfaces/srv/Wait"
        or (actuator and op["direction"] == "input" and op["transport"] != "service")
        for op in ops.values()
    )
    if "runtime" in device and needs_stop and "stop" not in ops:
        raise ValueError("Commanded actuators and world waits require stop")
    if isinstance(device.get("stop"), dict):
        targets = device["stop"]["affected_devices"]
        if name not in targets or len(targets) != len(set(targets)):
            raise ValueError("Invalid stop scope")
    frames = device.get("frames", {})
    if "frames" in device and "base" not in frames:
        raise ValueError(f"{name} requires frames.base")
    for key, frame in frames.items():
        if any((frame["parent"] is None) != (frame[k] is None) for k in ("translation_m", "rotation_xyzw")):
            raise ValueError(f"{key}: invalid root or relative transform")
        q = frame["rotation_xyzw"]
        if isinstance(q, list) and not abs(math.hypot(*q) - 1) < 1e-6:
            raise ValueError(f"{key}: unit quaternion required")
    if device.get("layout") == "stereo":
        if not any(
            frames.get(a, {}).get("parent") == f"{name}:base"
            and frames.get(b, {}).get("parent") == f"{name}:{a}"
            for a, b in (("left", "right"), ("right", "left"))
        ):
            raise ValueError("Invalid stereo frames")
    check_motion(device, ops)
    check_surfaces(device)
    check_camera(device, frames)
    return device


def check_motion(device, ops):
    grip = device.get("grip")
    if isinstance(grip, dict) and grip["open"] == grip["closed"]:
        raise ValueError("Grip positions must differ")
    if device["type"] != "locomotion":
        return
    modes = device["modes"]
    if isinstance(modes, dict):
        if not modes:
            raise ValueError("Declare at least one mode")
        for mode, item in modes.items():
            for k in ("accepts", "transitions"):
                if len(set(item[k])) != len(item[k]):
                    raise ValueError(f"{mode}: duplicate {k}")
            if any(target == mode or target not in modes for target in item["transitions"]):
                raise ValueError(f"{mode}: invalid transition")
            if any(
                k not in ops or k in ("posture", "velocity") and device[k] is None for k in item["accepts"]
            ):
                raise ValueError(f"{mode}: invalid operation")
    for key in ("velocity", "posture"):
        if isinstance(device[key], dict):
            axes = device[key].get("axes", device[key])
            if not axes or any(
                b and not (b["min"] <= 0 <= b["max"] and b["min"] < b["max"]) for b in axes.values()
            ):
                raise ValueError("Declare axes with bounds that include zero")


def check_surfaces(device):
    if device["type"] != "world":
        return
    surfaces = device.get("surfaces", [])
    if len({s["name"] for s in surfaces}) != len(surfaces):
        raise ValueError("Surface names must be unique")
    for surface in surfaces:
        extent = surface["extent"]
        if isinstance(extent, dict) and extent["shape"] == "polygon":
            points = extent["vertices_m"]
            area = sum(x * v - y * u for (x, y), (u, v) in zip(points, points[1:] + points[:1], strict=True))
            if len(set(map(tuple, points))) != len(points) or abs(area) <= 1e-12:
                raise ValueError("Invalid polygon")


def check_camera(device, frames):
    for key in ("color", "left", "right", "depth"):
        stream = device.get(key)
        if not isinstance(stream, dict):
            continue
        bounds = stream.get("range_m")
        if isinstance(bounds, dict) and bounds["min"] >= bounds["max"]:
            raise ValueError("Invalid camera depth range")
        if not isinstance(stream.get("distortion"), dict) or stream["distortion"]["model"] != "none":
            continue
        w, h, proj = stream["width"], stream["height"], stream["projection"]
        if "???" in (w, h, proj):
            continue

        def ray(u, v, proj=proj):
            y = (v - proj["cy"]) / proj["fy"]
            return ((u - proj["cx"] - proj.get("skew", 0) * y) / proj["fx"], y, 1)

        def angle(a, b):
            cosine = sum(x * y for x, y in zip(a, b, strict=True)) / (math.hypot(*a) * math.hypot(*b))
            return math.degrees(math.acos(max(-1, min(1, cosine))))

        stream["fov"] = dict(
            horizontal_deg=angle(ray(-0.5, (h - 1) / 2), ray(w - 0.5, (h - 1) / 2)),
            vertical_deg=angle(ray((w - 1) / 2, -0.5), ray((w - 1) / 2, h - 0.5)),
        )
    depth = device.get("depth")
    if device["type"] == "rgbd" and isinstance(depth, dict):
        if depth.get("registration") == "native" and not {"color", "depth"} <= frames.keys():
            raise ValueError("Native depth needs color and depth frames")
        color = device.get("color")
        if isinstance(color, dict) and depth.get("registration") == "color":
            for k in ("width", "height"):
                if "???" not in (color[k], depth[k]) and color[k] != depth[k]:
                    raise ValueError("Registered depth must match the color grid")


def check_frames(profiles, models, external=True):
    parents = {}
    for name, p in profiles.items():
        for key, frame in p.get("frames", {}).items():
            parents[f"{name}:{key}"] = frame["parent"]
        for link in models.get(name, {}).get("links", []):
            if link == models[name]["base_link"]:
                continue
            key = f"{name}:{link}"
            if key in parents:
                raise ValueError(f"{key}: link collides with a profile frame")
            parents[key] = f"{name}:base"
    for start in parents:
        seen = set()
        key = start
        while key:
            if key in seen:
                raise ValueError(f"Frame cycle at {key}")
            if key not in parents and (external or key.split(":")[0] in profiles):
                raise ValueError(f"{start}: unknown parent {key}")
            seen.add(key)
            key = parents.get(key)

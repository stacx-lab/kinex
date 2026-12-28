"""Host-independent workspace inventory and ROS operation descriptions."""

from kinex_cli.paths import DATA

GUIDANCE = (DATA / "prompts/robotics.txt").read_text()


def inventory(ws, devices, **extra):
    library = ws.resources.library()
    return dict(
        workspace=str(ws.root),
        devices=devices,
        guides=[str(root) for root in ws.resources.roots("device") if root.is_dir()],
        **extra,
        skills={k: v[0] for k, v in ws.resources.skills().items()},
        programs=[str(p) for p in sorted((ws.root / "programs").rglob("*.py"))],
        library=library["node"]["modules"],
        problems=library["problems"],
    )


WORLD = {
    "now": "custom_interfaces/srv/Now",
    "wait": "custom_interfaces/srv/Wait",
    "stop": "std_srvs/srv/Trigger",
}


def operations(profile):
    for key, op in profile["operations"].items():
        kind = op["type"]
        if profile["type"] == "world" and WORLD.get(key) == kind:
            continue
        yield key, kind, f"({op['transport']} {op['direction']}, {kind}) {op['description']}"


def python_info(env, present):
    return dict(
        executable=str(env.exe),
        provider="ros-" + env.distro if env.distro else "uv",
        project=str(env.project),
        present=present,
    )


def add_schema(state, kind, schema):
    state["interfaces"][kind] = schema.get("interface", schema)
    state["types"].update(schema.get("types", {}))

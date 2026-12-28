"""Standalone instructions and live device facts for Pi."""

from kinex_cli.agent.context import GUIDANCE, add_schema, inventory, operations, python_info
from kinex_cli.paths import DATA


def instructions():
    return (DATA / "prompts/instructions.txt").read_text().strip() + "\n\n" + GUIDANCE.strip()


def snapshot(session):
    """Enrich the standalone inventory with live operations and ROS interfaces."""
    devices, sources = session.rt.inspect_devices()
    state = inventory(session.ws, devices, startup_error=session.startup_error)
    state["problems"] = session.catalog.problems + state["problems"]
    state.update(operations={}, interfaces={}, types={})
    for name, (profile, schemas) in sources.items():
        status = devices[name]
        del status["operations"]
        status["description"] = profile.get("description", "")
        for key, kind, description in operations(profile):
            state["operations"][f"{name}.{key}"] = description
            if kind in schemas:
                add_schema(state, kind, schemas[kind])
    state["recording"] = {k: v for k, v in session.recorder.info.items() if k != "streams"}
    env = session.rt.env
    state["python"] = python_info(env, env.exe.exists())
    return state

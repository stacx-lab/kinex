"""The model browses source, one level at a time, without importing it."""

import json

import pytest

from kinex_cli.agent.commands import command
from kinex_cli.agent.context import inventory
from kinex_cli.agent.lifecycle import result
from kinex_cli.agent.session import Session
from kinex_cli.core.workspace.workspace import atomic


async def test_library_views(ws):
    session = Session(ws)
    try:
        root = await session.call("lib", {})
        assert root["problems"] == []
        modules = root["node"]["modules"]
        assert modules == inventory(ws, {})["library"]
        assert [item["name"] for item in modules] == [
            "calibration",
            "frames",
            "images",
            "kinematics",
            "motion",
        ]
        for item in modules:
            assert item["origin"] == "builtin"
            module = (await session.call("lib", dict(path=item["name"])))["node"]
            assert module["doc"].splitlines()[0] == item["summary"]
            assert module["functions"] and all(isinstance(f, str) for f in module["functions"])
        args = dict(path="images.camera_frame")
        value = await session.call("lib", args)
        assert value == await command(session, "lib", args["path"], None)
        assert value["node"]["signature"] == "async def camera_frame(camera, timeout_s=None, eye=None)"
        assert value["node"]["doc"] and value["node"]["line"] > 0
        assert json.loads(result(session, "lib", args, value)["text"]) == value
        assert not (ws.root / "python").exists()
    finally:
        await session.close()


def test_headers_and_freshness(ws):
    path = ws.root / "lib" / "pick.py"
    atomic(
        path,
        '''"""Pick primitives.

    For the left arm.
"""
raise RuntimeError("must never import")
def _hidden(): pass
def choose(old): pass
@decorator
async def choose(
    x: str,  # punctuation inside a string or a comment: (
    *,
    mode="a: (b) # c",
    f=lambda a: a,
) -> dict[str, int]:
    """Choose.

    Returns a score.
    """
    def nested(): pass
''',
    )
    lib = ws.resources.library
    assert lib("pick")["node"]["functions"] == ["choose"]
    assert lib("pick.choose") == dict(
        node=dict(
            kind="function",
            path="pick.choose",
            file=str(path),
            line=9,
            signature='async def choose(x: str, *, mode="a: (b) # c", f=lambda a: a) -> dict[str, int]',
            doc="Choose.\n\nReturns a score.",
        ),
        problems=[],
    )
    atomic(path, '"""Updated."""\ndef choose(): pass')
    assert lib("pick.choose")["node"]["signature"] == "def choose()"
    assert lib("pick.choose")["node"]["doc"] == ""
    assert next(m for m in lib()["node"]["modules"] if m["name"] == "pick")["summary"] == "Updated."
    for missing in ("pick._hidden", "pick.choose.missing", "_private", "pick..name", "../pick"):
        with pytest.raises(ValueError):
            lib(missing)


def test_import_precedence_namespaces_and_conflicts(ws):
    near = ws.root / "lib"
    far = ws.config_dir / "lib"
    atomic(near / "motion.py", '"""Shadow builtin."""\ndef move(): pass')
    atomic(near / "kit.py", '"""Shadowed by package."""')
    atomic(near / "kit/__init__.py", '"""Tools."""\ndef grip(): pass')
    atomic(near / "kit/grip.py", '"""Grasp."""\ndef close(): pass')
    atomic(far / "kit/hidden.py", "")
    atomic(near / "group/left.py", "")
    atomic(far / "group/deep/right.py", "def run(): pass")
    atomic(near / "scene/hidden.py", "")
    atomic(far / "scene.py", '"""Scene."""')
    atomic(near / "bad-name.py", "")
    atomic(near / "_private.py", "")
    atomic(near / "invalid.py", "syntax !")
    lib = ws.resources.library
    root = lib()
    modules = {item["name"]: item for item in root["node"]["modules"]}
    assert "_private" not in modules and "bad-name" not in modules
    assert any("bad-name.py" in p for p in root["problems"])
    assert any("invalid.py" in p for p in root["problems"])
    assert modules["kit"] == dict(name="kit", origin="workspace", summary="Tools.")
    assert modules["scene"]["origin"] == "global"
    assert modules["group"]["origin"] is None
    assert [m["name"] for m in lib("group")["node"]["modules"]] == ["deep", "left"]
    assert lib("group.deep.right.run")["node"]["signature"] == "def run()"
    assert "kit.grip is both a module and a function" in lib("kit")["problems"][0]
    assert lib("kit.grip")["node"]["kind"] == "module"
    assert lib("motion")["node"]["functions"] == ["move"]
    for name in ("motion.trajectory", "kit.hidden", "scene.hidden"):
        with pytest.raises(ValueError, match="kinex.lib has no module or function"):
            lib(name)

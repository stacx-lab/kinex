from kinex_cli.core.runtime.environment import Environment, receipt
from kinex_cli.core.workspace.workspace import Workspace, atomic


def test_late_discovery_and_overrides(ws):
    nested = ws.cwd / "sub"
    nested.mkdir()
    far = ws.config_dir / "lib" / "local.py"
    atomic(far, "def count(): return 1")
    local = ws.root / "lib" / "local.py"
    atomic(local, "def count(value: int=2): return value")
    atomic(ws.root / "skills/test/SKILL.md", "---\nname: test\ndescription: local\n---\nhello")
    child = Workspace(nested)
    assert child.root == ws.root
    assert child.resources.skills()["test"][0] == "local"
    assert child.resources.library("local.count")["node"]["file"] == str(local)
    local.unlink()
    assert child.resources.library("local.count")["node"]["file"] == str(far)
    assert not Environment(ws).ready()
    assert not (ws.root / "python").exists()


def test_receipt_excludes_products(ws):
    src = ws.cwd / "interfaces"
    atomic(src / "Demo.msg", "int32 x")
    old = receipt("jazzy", [src])
    atomic(src / "build/Demo.msg", "int32 y")
    assert receipt("jazzy", [src]) == old
    atomic(src / "Demo.msg", "int32 z")
    assert receipt("jazzy", [src]) != old

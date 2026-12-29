import pytest

from kinex_cli.agent.commands import command, program, record_args
from kinex_cli.agent.session import Session


def test_program_arguments():
    values = program('--timeout 18 pick.py {"height": 0.2, "offset": [1,2]}')
    assert values == dict(file="pick.py", args=dict(height=0.2, offset=[1, 2]), timeout_s=18)
    values = program('"a b.py" object="red block" attempts=2 -- --verbose')
    assert values == dict(
        file="a b.py", args=dict(object="red block", attempts=2), argv=["--verbose"], timeout_s=120
    )


async def test_operator_commands(ws):
    session = Session(ws, host="pi")
    try:
        script = ws.cwd / "demo.py"
        script.write_text("def demo():\n    raise ValueError('</script><script>')")
        output = await command(session, "visualize", "demo.py:demo", None)
        page = (ws.cwd / output).read_text()
        assert "/*FLOW*/null" not in page and "</script><script>" not in page
        result = await command(session, "register", "arm", None)
        assert "Register a new device" in result["prompt"]
        assert not (ws.root / "python").exists()
        assert "record" not in session.catalog.tools
        assert (await command(session, "record", "status", None))["status"] == "idle"
        with pytest.raises(ValueError):
            await command(session, "unregister", "../", None)
    finally:
        await session.close()


def test_record_arguments_for_shell_and_slash_commands(ws):
    assert record_args(["status"], ws) == {"action": "status", "verbose": False}
    assert record_args(["status"], ws, verbose=True) == record_args(["status", "--verbose"], ws)
    assert record_args(["start", "arm=10", "camera.image=5:bag"], ws)["devices"] == {
        "arm": {"rate": 10},
        "camera": {"operations": {"image": {"rate": 5, "format": "bag"}}},
    }

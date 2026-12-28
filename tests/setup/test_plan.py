import pytest

from kinex_cli.core.workspace.workspace import atomic
from kinex_cli.setup.plan import Setup


def test_plan_checks_revision_dependencies_and_evidence(ws):
    setup = Setup(ws)
    node = dict(
        id="verify",
        title="Check fixture",
        kind="verify",
        skill="setup-device",
        outputs=[dict(kind="file", path="calibration.tsv")],
    )
    plan = dict(version=1, nodes=[node], task=dict(objective="Test", targets=["verify"]))
    result = setup.call("save", revision=0, plan=plan)
    assert result["next"] == ["verify"]
    with pytest.raises(ValueError):
        setup.call("save", revision=0, plan=plan)
    with pytest.raises(ValueError):
        setup.call("save", revision=1, plan={**plan, "nodes": [{**node, "dependsOn": ["verify"]}]})
    outcome = dict(status="done", note="Verified", evidence=["calibration.tsv"])
    with pytest.raises(ValueError):
        setup.call("record", revision=1, node="verify", outcome=outcome)
    atomic(ws.root / "calibration.tsv", "ok")
    assert setup.call("record", revision=1, node="verify", outcome=outcome)["taskSatisfied"]
    (ws.root / "calibration.tsv").unlink()
    assert setup.call("read")["nodes"][0]["status"] == "stale"

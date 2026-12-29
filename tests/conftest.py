import json
import sys
from pathlib import Path

import pytest


@pytest.fixture
def ws(tmp_path, monkeypatch):
    from kinex_cli.core.workspace.workspace import Workspace

    monkeypatch.setenv("KINEX_CONFIG_DIR", str(tmp_path / "config"))
    root = tmp_path / ".kinex"
    root.mkdir()
    (root / "kinex.json").write_text(json.dumps({"python": {"provider": "uv"}}))
    return Workspace(tmp_path)


@pytest.fixture
def prepared(ws):
    project = ws.root / "python"
    project.mkdir()
    (project / ".venv").symlink_to(Path(sys.prefix))
    return ws

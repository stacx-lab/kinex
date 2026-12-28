"""Exercise both campaign modes and the principal's generated check command."""

import json
import subprocess

from kinex_cli.campaigns import load_mode
from kinex_cli.campaigns.skill.principal import write_reference
from kinex_cli.core.workspace.workspace import atomic


def test_modes_coexist_without_sharing_configuration(tmp_path):
    policy = load_mode("code-as-policy")
    skill = load_mode("code-as-skill")
    worker = dict(model="test", host="codex")
    file = tmp_path / "campaign.json"
    file.write_text(
        json.dumps(dict(tasks=["pick"], worker=worker, principal=dict(model="test", host="claude")))
    )
    campaign = skill.load(file)
    assert (campaign.worker.host, campaign.principal.host) == ("codex", "claude")
    file.write_text(json.dumps(dict(task="pick", worker=worker)))
    assert policy.load(file).task == "pick"
    assert policy.KINDS["trial"] is not skill.KINDS["trial"]


def test_principal_check_runs_outside_package(tmp_path):
    reference = tmp_path / "episode workspace/reference"
    write_reference(reference, [], ["pick"], tmp_path / "python")
    library = reference.parent / "library/payload"
    atomic(library / "skills/playbook/SKILL.md", "---\nname: playbook\ndescription: test\n---\n")
    atomic(library / "lib/demo.py", "def read(): return 1\n")
    # Working-directory files must never override Kinex's own campaign modules.
    atomic(reference.parent / "mode.py", "raise AssertionError('shadowed mode')\n")
    subprocess.run([reference / "check"], cwd=tmp_path, check=True, timeout=15)

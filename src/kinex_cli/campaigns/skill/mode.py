"""code-as-skill as a campaign's mode (kinex_cli.campaigns): it practises many tasks and
distills what its workers learned into versions of a library of skills and kinex.lib
code, V<n>. Its jobs are trials and principal sessions."""

from pathlib import Path

from ..driver import heading, success
from ..jobs import cost, jobs_in, read_json
from . import config
from .controller import Controller, episodes, standing, studied
from .library import PARTS, check, publish, task_dir, versions
from .library import install as install_library
from .principal import principal_job
from .trial import trial_job

Driver = Controller
NAME = "code-as-skill"
USAGE = """Usage: kinex code-as-skill run <campaign.json>           run the campaign until it ends; run it again to continue
       kinex code-as-skill status                          tasks solved, episodes, cost, versions
       kinex code-as-skill stop [--jobs]                   stop the driver; --jobs also its trials and principal
       kinex code-as-skill install <version> [--task <id>]  install a version of the library into this workspace
       kinex code-as-skill check <library> [--tasks <json>] [--python <dir>]   the gate a library passes to ship

A campaign belongs to the Kinex workspace it runs in, and keeps everything in its .kinex/code-as-skill/.
A minimal campaign.json (docs/code-as-skill.md lists every field):
  {"tasks": ["robodojo/stack-bowls"], "worker": {"model": "openai-codex/gpt-6.2-astra"},
   "principal": {"model": "openai-codex/gpt-6.2-astra", "thinking": "xhigh"}}"""
# What a campaign keeps beside what every campaign does (kinex_cli.campaigns.jobs): libraries/V<n>/, published versions; its
# jobs in trials/t<n>/, with e<k>/ per episode and record/, and principals/p<n>/, with workspace/ and record/; curve.jsonl.
FOLDERS, JOBS = ("libraries",), ("trials", "principals")
OPTIONS = ("--tasks", "--python", "--task")
KINDS = {"trial": trial_job, "principal": principal_job}
load = config.load


def begin(campaign, layout, folder):
    """A campaign starts from the empty library, or from a version another campaign published, under its own name."""
    if not versions(layout.libraries):
        base = Path(campaign.library) if campaign.library else None
        publish(
            layout.libraries,
            base,
            str(base) if base else "empty",
            base and read_json(base / "manifest.json")["version"],
        )


def status(campaign, layout):
    trials, principals = jobs_in(layout.trials), jobs_in(layout.principals)
    found = standing(trials, campaign.policy.backtest)
    solved = {task for task, (stood, _) in found.items() if stood == "solved"}
    awaiting = [task for task, (stood, _) in found.items() if stood == "due"]
    lines = [
        heading(layout),
        f"{'Passed the backtest:' if campaign.policy.backtest else 'Solved'} {len(solved)}/{len(campaign.tasks)} tasks after {episodes(studied(trials))} episodes; cost {cost(trials + principals)}. "
        f"Unsolved: {', '.join(task for task in campaign.tasks if task not in solved) or 'none'}"
        + (f"; solved, backtest due: {', '.join(awaiting)}" if awaiting else ""),
        f"Versions {', '.join(versions(layout.libraries))}; successes per version:",
    ]
    for label in dict.fromkeys(trial.input["label"] for trial in trials):
        own = [trial for trial in trials if trial.input["label"] == label]
        active = len([trial for trial in own if trial.state == "running"])
        scored = len([trial for trial in own if trial.result and trial.result["scored"]])
        lines.append(
            f"  {label}: {len([trial for trial in own if success(trial)])}/{scored} successes{f', {active} running' if active else ''}"
        )
    for job in principals:
        result = job.result or {}
        outcome = (
            job.state
            if job.state != "finished"
            else f"published {result['version']}"
            if result.get("version")
            else "refused by the gate"
            if result.get("problems")
            else f"failed: {result.get('error')}"
        )
        lines.append(f"  {job.id} from {job.input['base']}: {outcome}")
    return "\n".join(lines)


def install(campaign, layout, folder, version, options):
    """Installs a version as a trial ships it: its payload into the workspace's .kinex/, the task's own part over it."""
    library, task = layout.libraries / version, options.task
    if version not in versions(layout.libraries):
        raise RuntimeError(
            f"No library {version}; this workspace has {', '.join(versions(layout.libraries))}"
        )
    definitions = campaign.definitions
    if task and task not in definitions:
        raise RuntimeError(f"This campaign has no task {task}")
    part = task and definitions[task].part
    if task and not task_dir(library, part).exists():
        raise RuntimeError(f"{version} has no part for {task}")
    read = install_library(library, folder, part)
    part = f" with its part for {task}" if task else ""
    return f"Installed {version}{part} into {folder / '.kinex'}: {', '.join(PARTS)}." + (
        f" Workers read {' and '.join(read)} before acting." if read else ""
    )


def gate(library, options):
    """`check <library>`: the gate, as a principal runs it in its workspace and the controller before it publishes."""
    tasks = config.tasks_of(read_json(Path(options.tasks).resolve())) if options.tasks else None
    problems = check(
        Path(library).resolve(), python=options.python and Path(options.python).resolve(), tasks=tasks
    )
    print("\n".join(problems) or "No problems: the library may ship.")
    return 1 if problems else 0


COMMANDS = {"check": gate}

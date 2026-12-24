"""code-as-notebook as a campaign's mode (src/campaign/main.py): AMP's continual practice
on Kinex. It learns many tasks one after another, one episode each, and after each episode
the same agent edits one notebook that every later episode starts with. Its jobs are
trials and debriefs; what it makes are versions of the notebook, N<n>."""
import config
from controller import Controller as Driver
from debrief import debrief_job, told
from driver import heading, running, scored, success
from jobs import cost, jobs_in, read_json
from notebook import FOLDER, POINTER, install as install_notebook, publish, versions
from trial import trial_job

NAME = "code-as-notebook"
USAGE = """Usage: kinex code-as-notebook run <campaign.json>   run the campaign until it ends; run it again to continue
       kinex code-as-notebook status                 every place with its episode and debrief, versions, cost
       kinex code-as-notebook stop [--jobs]          stop the driver; --jobs also its trial or debrief
       kinex code-as-notebook install <version>      put a version of the notebook, N<n>, into this workspace

A campaign belongs to the Kinex workspace it runs in, and keeps everything in its .kinex/code-as-notebook/.
A minimal campaign.json (docs/code-as-notebook.md lists every field):
  {"tasks": ["robodojo/stack-bowls", "robodojo/stack-blocks"], "worker": {"model": "openai-codex/gpt-6.2-astra"}}"""
# What a campaign keeps beside what every campaign does (src/campaign/jobs.py): notebooks/N<n>/, published versions; its
# jobs in trials/t<n>/, each with its one episode in e1/, and debriefs/d<n>/, with workspace/ and record/.
FOLDERS, JOBS = ("notebooks",), ("trials", "debriefs")
OPTIONS = ()
KINDS = {"trial": trial_job, "debrief": debrief_job}
COMMANDS = {}
load = config.load


def begin(campaign, layout, folder):
    """A campaign starts from an empty notebook."""
    if not versions(layout.notebooks):
        publish(layout.notebooks, None, {"origin": "empty"})


def status(campaign, layout):
    trials, debriefs = jobs_in(layout.trials), jobs_in(layout.debriefs)
    state = read_json(layout.state) or {"rounds": [], "skipped": []}
    done = [trial for trial in trials if scored(trial)]
    # A running debrief's session still holds the episode's own, which is counted already.
    spent = cost(trials + [debrief for debrief in debriefs if not running(debrief)])
    lines = [heading(layout),
             f"{len(done)}/{len(campaign.tasks) * campaign.policy.epochs} places practised, {len(list(filter(success, done)))} successes; "
             f"the notebook is {versions(layout.notebooks)[-1]}; cost ${spent:.2f}."]
    for place in [place for round in state["rounds"] for place in round["places"]]:
        tried = [trial for trial in trials if trial.input["place"] == place]
        after = [debrief for debrief in debriefs if debrief.input["place"] == place]
        if not tried:
            continue
        trial = next(filter(scored, tried), tried[-1])
        ended = (trial.state if trial.state != "finished" else "not scored" if not scored(trial) else "success" if success(trial) else "no success")
        learned = ("skipped" if place in state["skipped"] else "no debrief yet" if not after
                   else after[-1].state if after[-1].state != "finished" else told(after[-1].result))
        lines.append(f"  {place}. {trial.input['task']} on seed {trial.input['seed']} with {trial.input['base']} ({trial.id}): {ended}; debrief: {learned}")
    return "\n".join(lines)


def install(campaign, layout, folder, version, options):
    """Puts a version into the workspace as an episode finds it, beside its .kinex/."""
    if version not in versions(layout.notebooks):
        raise RuntimeError(f"No notebook {version}; this workspace has {', '.join(versions(layout.notebooks))}")
    if (folder / FOLDER).exists():
        raise RuntimeError(f"{folder / FOLDER} exists already: a notebook is installed into a workspace without one")
    if not install_notebook(layout.notebooks / version, folder):
        return f"{version} is empty: there is nothing to install."
    return f"Installed {version} into {folder / FOLDER}. An episode's prompt ends with the line that points to it:\n{POINTER}"

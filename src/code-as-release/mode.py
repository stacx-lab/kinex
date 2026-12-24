"""code-as-release as a campaign's mode (src/campaign/main.py): R2SI's outer loop on Kinex. It
practises many tasks in rounds, and each round one session may propose a new release of
skills, code and memory rules, which is kept only if it does no worse than the active one on
held-out scenes. Its jobs are trials and reflections; what it makes are releases, R<n>."""
import config
from controller import COLLECTION, VALIDATION, Controller as Driver
from driver import heading, running, scored, success
from jobs import cost, jobs_in, read_json
from release import install as install_release, publish, versions
from reflection import reflection_job, told
from trial import trial_job

NAME = "code-as-release"
USAGE = """Usage: kinex code-as-release run <campaign.json>   run the campaign until it ends; run it again to continue
       kinex code-as-release status                 every round with its episodes, candidate and comparison, cost
       kinex code-as-release stop [--jobs]          stop the driver; --jobs also its trials and reflection
       kinex code-as-release install <release>      install a release, R<n>, into this workspace

A campaign belongs to the Kinex workspace it runs in, and keeps everything in its .kinex/code-as-release/.
A minimal campaign.json (docs/code-as-release.md lists every field):
  {"tasks": ["robodojo/stack-bowls", "robodojo/stack-blocks"], "worker": {"model": "openai-codex/gpt-6.2-astra"}}"""
# What a campaign keeps beside what every campaign does (src/campaign/jobs.py): releases/R<n>/, every candidate; its jobs
# in trials/t<n>/, each with its one episode in e1/, and reflections/f<n>/, with workspace/ and record/.
FOLDERS, JOBS = ("releases",), ("trials", "reflections")
OPTIONS = ()
KINDS = {"trial": trial_job, "reflection": reflection_job}
COMMANDS = {}
load = config.load


def begin(campaign, layout, folder):
    """A campaign starts from an empty release."""
    if not versions(layout.releases):
        publish(layout.releases, None, {"origin": "empty"})


def status(campaign, layout):
    trials, reflections = jobs_in(layout.trials), jobs_in(layout.reflections)
    state = read_json(layout.state) or {"active": "R0", "rounds": []}
    lines = [heading(layout),
             f"{state['active']} is active, after {len([round for round in state['rounds'] if round.get('outcome')])}/{campaign.policy.rounds} rounds "
             f"and {len(list(filter(scored, trials)))} episodes; cost ${cost(trials + reflections):.2f}."]

    def count(round, purpose, release):
        own = [trial for trial in trials if (trial.input["round"], trial.input["purpose"], trial.input["release"]) == (round["round"], purpose, release)]
        active = len(list(filter(running, own)))
        return f"{len(list(filter(success, own)))}/{len(list(filter(scored, own)))}{f' ({active} running)' if active else ''}"

    for round in state["rounds"]:
        lines.append(f"Round {round['round']}: {round.get('outcome', 'open')}; collected with {round['base']}: {count(round, COLLECTION, round['base'])} successes")
        for reflection in [job for job in reflections if job.input["round"] == round["round"]]:
            lines.append(f"  {reflection.id}: {told(reflection.result) if reflection.result else reflection.state}")
            candidate = (reflection.result or {}).get("release")
            if candidate:
                lines.append(f"  held-out successes: {round['base']} {count(round, VALIDATION, round['base'])}, {candidate} {count(round, VALIDATION, candidate)}")
        for name, group in round.get("report", {}).get("groups", {}).items():
            before, after = group["baseline"], group["candidate"]
            lines.append(f"    {name} ({group['n']} cases): success {before['success']:.0%} to {after['success']:.0%}, score {before['score']:.1f} to {after['score']:.1f}, "
                         f"steps {before['actions']:.0f} to {after['actions']:.0f}{'' if group['passed'] else ': worse'}")
    return "\n".join(lines)


def install(campaign, layout, folder, version, options):
    """Installs a release as a trial gets it: its skills and code into the workspace's .kinex/, its memory rules as text."""
    if version not in versions(layout.releases):
        raise RuntimeError(f"No release {version}; this workspace has {', '.join(versions(layout.releases))}")
    memory = install_release(layout.releases / version, folder)
    return f"Installed the skills and code of {version} into {folder / '.kinex'}." + (f" An episode's prompt ends with its memory rules:\n\n{memory}" if memory else "")

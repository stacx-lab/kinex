"""code-as-policy as a campaign's mode (kinex_cli.campaigns): it practises one task over
the episodes of a few seeds until one program does it by itself, and keeps every program
its workers left as a version, P<n>. Its jobs are trials and evaluations."""

from ..driver import heading, running
from ..jobs import cost, jobs_in
from . import config
from .controller import Controller
from .evaluation import evaluation_job
from .programs import (
    PROGRAM,
    best,
    judged,
    manifests,
    publish,
    rank,
    runnable,
    score,
    score_text,
    verdict_text,
    versions,
)
from .programs import install as install_program
from .trial import trial_job

Driver = Controller
NAME = "code-as-policy"
USAGE = """Usage: kinex code-as-policy run <campaign.json>   run the campaign until it ends; run it again to continue
       kinex code-as-policy status                programs in rank with their episodes, trials, cost
       kinex code-as-policy stop [--jobs]         stop the driver; --jobs also its trials and evaluations
       kinex code-as-policy install <program>     install a program, P<n>, into this workspace

A campaign belongs to the Kinex workspace it runs in, and keeps everything in its .kinex/code-as-policy/.
A minimal campaign.json (docs/code-as-policy.md lists every field):
  {"task": "robodojo/stack-bowls", "worker": {"model": "openai-codex/gpt-6.2-astra"}}"""
# What a campaign keeps beside what every campaign does (kinex_cli.campaigns.jobs): programs/P<n>/, published versions; its
# jobs in trials/t<n>/ and evaluations/e<n>/, each with its one episode in e1/.
FOLDERS, JOBS = ("programs",), ("trials", "evaluations")
OPTIONS = ()
KINDS = {"trial": trial_job, "evaluation": evaluation_job}
COMMANDS = {}
load = config.load


def begin(campaign, layout, folder):
    """A campaign starts from what its workspace keeps, as P0: its program, if it has one, with its code, skills and notes."""
    if not versions(layout.programs):
        publish(layout.programs, folder / ".kinex", {"origin": "workspace"}, layout.python)


def status(campaign, layout):
    seeds, holdout = campaign.episodes.seeds, campaign.episodes.holdout
    trials, evaluations = jobs_in(layout.trials), jobs_in(layout.evaluations)
    first = best(layout.programs, evaluations, seeds)
    leader = f"{first['program']} ({score_text(first)})" if first else "none run yet"
    lines = [
        heading(layout),
        f"Best program: {leader}; cost {cost(trials + evaluations)}.",
        "Programs, best first (a program passes an episode it succeeds in without a collision):",
    ]
    scores = sorted(
        (
            (manifest, score(evaluations, manifest["version"], seeds))
            for manifest in manifests(layout.programs)
        ),
        key=lambda found: (not found[1]["judged"], rank(found[1])),
    )
    for manifest, found in scores:
        version = manifest["version"]
        origin = (
            f"from {manifest['parent']} by {manifest['origin']}"
            if manifest.get("parent")
            else "what the workspace had"
        )
        if not runnable(manifest):
            lines.append(f"  {version} ({origin}): not run: {'; '.join(manifest['problems'])}")
            continue
        held = score(evaluations, version, holdout, True) if holdout else None
        lines.append(
            f"  {version} ({origin}): {score_text(found) if found['judged'] else 'not run yet'}"
            + (f"; held-out seeds: {score_text(held)}" if held and held["judged"] else "")
        )
        lines += [
            f"    seed {seed} ({episode['id']}): {verdict_text(episode)}"
            for seed, episode in judged(evaluations, version, seeds).items()
        ]
        lines += [
            f"    held-out seed {seed} ({episode['id']}): {verdict_text(episode)}"
            for seed, episode in judged(evaluations, version, holdout, True).items()
        ]
    lines.append("Trials:")
    for trial in trials:
        result, input = trial.result or {}, trial.input
        outcome = (
            trial.state
            if trial.state != "finished"
            else f"made {result['program']}"
            if result.get("program")
            else "left the program as it was"
            if result["scored"]
            else f"not scored: {result.get('error') or result['episodes'][-1]['error']}"
        )
        lines.append(
            f"  {trial.id}, round {input['round']} worker {input['worker']} from {input['base']} on seed {input['seed']}: {outcome}"
        )
    active = len([job for job in evaluations if running(job)])
    if active:
        lines.append(f"{active} evaluations running")
    return "\n".join(lines)


def install(campaign, layout, folder, version, options):
    """Installs a program as a worker starts from it: its payload into the workspace's .kinex/."""
    found = {manifest["version"]: manifest for manifest in manifests(layout.programs)}
    if version not in found:
        raise RuntimeError(f"No program {version}; this workspace has {', '.join(found)}")
    if not runnable(found[version]):
        raise RuntimeError(f"{version} has no program to install: {'; '.join(found[version]['problems'])}")
    more = len(install_program(layout.programs / version, folder)) - 1
    return (
        f"Installed {version} into {folder / '.kinex'}: programs/{PROGRAM} and {more} more file{'' if more == 1 else 's'}. "
        f"Run it with kinex exec .kinex/programs/{PROGRAM}."
    )

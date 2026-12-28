"""A trial: one worker improving a program in one episode of the task. It starts from
the round's base program and a note of how that program did when it was run by itself;
what it leaves, where its program or code is no longer the base's, is the next version."""

import re
from pathlib import Path

from ..execution.episode import run_episode, snapshot
from ..execution.sandbox import sandbox_of
from ..jobs import finish_job, jobs_in, raise_if_stopped, read_json
from .programs import (
    CODE,
    EVALUATIONS,
    PROGRAM,
    collisions,
    install,
    judged,
    publish,
    runnable,
    score,
    score_text,
    verdict_text,
)

WORKER = (Path(__file__).with_name("prompts") / "worker.txt").read_text()


def standing(campaign, manifest, evaluations):
    """How the program a worker starts from did: the note it finds beside the program, and what its prompt says of it."""
    base, seeds = manifest["version"], campaign.episodes.seeds
    if not runnable(manifest):
        return None, f"You start without a program: write `.kinex/programs/{PROGRAM}`."
    found = score(evaluations, base, seeds)
    lines = []
    for seed, episode in judged(evaluations, base, seeds).items():
        events = (episode.get("measures") or {}).get("collision_events")
        lines.append(f"- seed {seed}: {verdict_text(episode)}")
        if collisions(episode) and events:
            lines.append(f"  collisions, by world time and the pair of bodies: {events}")
    did = score_text(found) if found["judged"] else "not run yet"
    note = "\n".join(
        [
            f"# How this program did ({base})",
            "",
            f"Run by itself from the start of a fresh episode of each seed: {did}.",
            "",
            *lines,
            "",
        ]
    )
    told = (
        f"Run by itself it did this: {did}. `.kinex/memos/{EVALUATIONS}` has each episode, with every collision's time and pair of bodies."
        if found["judged"]
        else "It has not been run by itself yet."
    )
    return note, (
        f"You start from the best program so far, {base}: `.kinex/programs/{PROGRAM}` and what it uses are in place. {told} "
        "Improve it; rewrite it only where it cannot be improved."
    )


def _prompt(campaign, input, instruction, told):
    fill = {
        "TIMEOUT": str(input["timeoutS"]),
        "PROGRAM": PROGRAM,
        "RUNTIME": str(campaign.program.timeoutS),
        "BASE": told,
    }
    return f"{instruction}\n\n" + re.sub(r"\$([A-Z]+)", lambda match: fill[match[1]], WORKER.strip())


def trial_job(campaign, layout, dir, input):
    """The job: a trial cut short because it was stopped leaves no result; one whose episode did not run leaves an unscored one."""
    base = layout.programs / input["base"]
    note, told = standing(campaign, read_json(base / "manifest.json"), jobs_in(layout.evaluations))
    given = {}

    def fill(workspace, sim):
        install(base, workspace)
        if note:
            (workspace / ".kinex" / "memos").mkdir(parents=True, exist_ok=True)
            (workspace / ".kinex" / "memos" / EVALUATIONS).write_text(note)
        given.update(snapshot(workspace, CODE))
        return _prompt(campaign, input, sim.instruction, told)

    about = {"id": dir.name, "task": campaign.task, "shipped": f"Program: {input['base']}"}
    try:
        episode, instruction = run_episode(
            campaign,
            layout,
            dir,
            input,
            1,
            input["seed"],
            campaign.definitions[campaign.task].sim,
            sandbox_of(layout.python),
            campaign.worker,
            fill,
            about,
            measures=True,
        )
    except Exception as cause:
        raise_if_stopped()
        finish_job(dir, {"scored": False, "success": False, "episodes": [], "error": str(cause)})
        return f"round {input['round']} worker {input['worker']} from {input['base']}: not scored ({cause})"
    scored = not episode.get("error")
    workspace = dir / "e1" / "workspace"
    # What the worker left is a version where its program or code is not the base's.
    made = (
        publish(
            layout.programs,
            workspace / ".kinex",
            {"origin": dir.name, "parent": input["base"], "round": input["round"]},
            layout.python,
        )
        if scored and snapshot(workspace, CODE) != given
        else None
    )
    finish_job(
        dir,
        {
            "scored": scored,
            "success": scored and episode["success"],
            "episodes": [episode],
            "instruction": instruction,
            **({"program": made} if made else {}),
        },
    )
    left = f"made {made}" if made else "left the program as it was" if scored else "not scored"
    return f"round {input['round']} worker {input['worker']} from {input['base']}: {left}; its own episode: {verdict_text(episode)}"

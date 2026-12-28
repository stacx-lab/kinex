"""An evaluation: one program run by itself in one fresh episode of one seed. The child
Kinex is sent the direct command that runs a saved program, so no model is called; it
runs in the sandbox as a worker does, and the simulator's verdict is the result."""

from ..execution.episode import run_episode
from ..execution.sandbox import sandbox_of
from ..jobs import finish_job, raise_if_stopped
from .programs import PROGRAM, install, verdict_text


def command(timeout_s):
    """exec gives a program two minutes of wall time unless told otherwise, less than a whole task takes: the program
    has the evaluation's own limit, and the job ends its child at the same."""
    return f"exec --timeout {timeout_s} .kinex/programs/{PROGRAM}"


def evaluation_job(campaign, layout, dir, input):
    """The job: an evaluation cut short because it was stopped leaves no result; one whose episode did not run leaves an unscored one."""

    def fill(workspace, sim):
        install(layout.programs / input["program"], workspace)
        return command(input["timeoutS"])

    where = f"{input['program']} on {'held-out ' if input.get('holdout') else ''}seed {input['seed']}"
    about = {"id": dir.name, "task": campaign.task, "shipped": f"Program: {input['program']}"}
    try:
        episode, _ = run_episode(
            campaign,
            layout,
            dir,
            input,
            1,
            input["seed"],
            campaign.definitions[campaign.task].sim,
            sandbox_of(layout.python),
            None,
            fill,
            about,
            child="program",
            measures=True,
        )
    except Exception as cause:
        raise_if_stopped()
        finish_job(dir, {"scored": False, "success": False, "episodes": [], "error": str(cause)})
        return f"{where}: not scored ({cause})"
    scored = not episode.get("error")
    finish_job(dir, {"scored": scored, "success": scored and episode["success"], "episodes": [episode]})
    return f"{where}: {verdict_text(episode)}"

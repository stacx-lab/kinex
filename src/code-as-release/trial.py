"""A trial: one episode of one task with one release. Its prompt is an evaluation's, with the
release's memory rules after it. A validation differs from a collection only in who reads it."""
from episode import evaluation_prompt, run_episode
from jobs import finish_job, raise_if_stopped
from release import install
from sandbox import sandbox_of


def trial_job(campaign, layout, dir, input):
    """The job: a trial cut short because it was stopped leaves no result; one whose episode did not run leaves an unscored one."""
    def fill(workspace, sim):
        memory = install(layout.releases / input["release"], workspace)
        return "\n\n".join(filter(None, [evaluation_prompt(sim.goal), memory]))

    about = {"id": dir.name, "task": input["task"], "shipped": f"Release: {input['release']}"}
    what = f"{input['purpose']}, {input['task']} with {input['release']}"
    try:
        episode, instruction = run_episode(campaign, layout, dir, input, 1, input["seed"], campaign.definitions[input["task"]].sim,
                                           sandbox_of(layout.python), campaign.worker, fill, about, measures=True)
    except Exception as cause:
        raise_if_stopped()
        finish_job(dir, {"scored": False, "success": False, "episodes": [], "error": str(cause)})
        return f"{what}: not scored ({cause})"
    scored = not episode.get("error")
    finish_job(dir, {"scored": scored, "success": scored and episode["success"], "episodes": [episode], "instruction": instruction})
    outcome = f"not scored ({episode['error']})" if not scored else "success" if episode["success"] else "no success"
    return f"{what}: {outcome}"

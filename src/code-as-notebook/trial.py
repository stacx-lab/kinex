"""A trial: one episode of one task with the notebook as it stood when its round opened.
Its prompt is an evaluation's, with the line that points to the notebook."""
from episode import evaluation_prompt, run_episode
from jobs import finish_job, raise_if_stopped, sessions
from notebook import POINTER, install
from sandbox import sandbox_of


def replies(session):
    """How often the agent's model was called in a session: AMP's agent turns."""
    return len([entry for entry in sessions(session) if (entry.get("message") or {}).get("role") == "assistant"])


def trial_job(campaign, layout, dir, input):
    """The job: a trial cut short because it was stopped leaves no result; one whose episode did not run leaves an unscored one."""
    def fill(workspace, sim):
        given = install(layout.notebooks / input["base"], workspace)
        return "\n\n".join([evaluation_prompt(sim.goal), *([POINTER] if given else [])])

    about = {"id": dir.name, "task": input["task"], "shipped": f"Notebook: {input['base']}"}
    try:
        episode, instruction = run_episode(campaign, layout, dir, input, 1, input["seed"], campaign.definitions[input["task"]].sim,
                                           sandbox_of(layout.python), campaign.worker, fill, about)
    except Exception as cause:
        raise_if_stopped()
        finish_job(dir, {"scored": False, "success": False, "episodes": [], "error": str(cause)})
        return f"place {input['place']}, {input['task']} with {input['base']}: not scored ({cause})"
    scored = not episode.get("error")
    finish_job(dir, {"scored": scored, "success": scored and episode["success"], "episodes": [episode], "instruction": instruction,
                     "turns": replies(dir / "e1" / "session.jsonl")})
    outcome = f"not scored ({episode['error']})" if not scored else "success" if episode["success"] else "no success"
    return f"place {input['place']}, {input['task']} with {input['base']}: {outcome}"

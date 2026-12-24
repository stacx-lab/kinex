"""A library is what a worker gets beyond plain Kinex: skills and kinex.lib modules, nothing else, which is all an
evaluation installs too. payload/ ships in Kinex's own folder names, so installing it is a copy; memory/ is the
principal's (its notes, rows, cards and schedule.json) and never ships. A version V<n> is never edited.
  payload/{skills,lib}/                  installed into the worker's .kinex/; skills/playbook is read before acting
  payload/tasks/<part>/{skills,lib}/     a task part, over the global one for the tasks it serves; its skill named as the
                                         part is read next"""
import json
from pathlib import Path

import store
from content import PARTS, builtin_modules, code_problems, part_problems
from jobs import copy, entries, read_json
from store import NOT_CACHE, payload, tree

PLAYBOOK = "playbook"


def memory(library):
    return Path(library) / "memory"


def task_dir(library, task):
    return payload(library) / "tasks" / task


def _schedule(value):
    """memory/schedule.json: `next` orders the first trials of tasks not yet opened; `hold` skips tasks this version adds nothing for."""
    lists = lambda key: isinstance(value.get(key, []), list) and all(isinstance(task, str) for task in value.get(key, []))
    if not isinstance(value, dict) or set(value) - {"next", "hold"} or not lists("next") or not lists("hold"):
        return None
    return {"next": value.get("next", []), "hold": value.get("hold", [])}


def schedule(library):
    value = read_json(memory(library) / "schedule.json")
    plan = _schedule({} if value is None else value)
    if plan is None:
        raise ValueError(f"{memory(library) / 'schedule.json'} is not a schedule")
    return plan


def versions(libraries):
    return store.versions(libraries, "V")


def publish(libraries, source, origin, version=None):
    """Publishes `source` (empty when None) as the next version, or as `version`."""
    def fill(staging):
        for part in PARTS:
            (payload(staging) / part).mkdir(parents=True)
        memory(staging).mkdir()
        for part in (payload, memory):
            if source and part(source).exists():
                copy(part(source), part(staging), NOT_CACHE)
    return store.publish(libraries, "V", fill, {"origin": origin}, version)


def task_skill(part):
    """The name of a task part's own skill, which its workers read right after the playbook: the part's last component."""
    return part.rsplit("/", 1)[-1]


def install(library, workspace, part=None):
    """Installs a version into a worker's workspace, a task part over the global one; returns the skills, of those it
    ships, that a worker reads before acting."""
    for root in [payload(library)] + ([task_dir(library, part)] if part else []):
        store.install(root, workspace, PARTS)
    skills = Path(workspace) / ".kinex" / "skills"
    return [name for name in (PLAYBOOK, part and task_skill(part)) if name and (skills / name / "SKILL.md").exists()]


def check(library, python=None, tasks=None):
    """The gate: what would keep a library from loading as Kinex content, replace Kinex's own, or cost every trial
    that ships it. No problems means it may ship. `python` is the workers' environment; `tasks` the campaign's, by name
    (config.tasks_of)."""
    served = None if tasks is None else {task.part for task in tasks.values()}
    library = Path(library).resolve()
    if not payload(library).exists():
        return [f"{library}: no payload/"]
    problems = []
    # Only skills/ and lib/ ship, globally and in a task's part: an evaluation installs nothing else.
    problems += [f"payload/{name}: only skills/ and lib/ ship" for name in entries(payload(library)) if name not in (*PARTS, "tasks")]
    if not (payload(library) / "skills" / PLAYBOOK / "SKILL.md").is_file():
        problems.append(f"payload/skills/{PLAYBOOK}/SKILL.md: missing; every worker reads it before acting")
    # A worker sees the global payload with at most one task's part over it: each part is checked as installed.
    owned = {}
    for file in tree(payload(library) / "tasks"):
        parts = file.split("/")
        at = next((index for index, part in enumerate(parts) if part in PARTS), 0)
        if at > 0:
            owned["/".join(parts[:at])] = True
        elif (payload(library) / "tasks" / file).is_file():
            problems.append(f"payload/tasks/{file}: only skills/ and lib/ ship")
    builtin = builtin_modules()
    for task in [None, *owned]:
        root = task_dir(library, task) if task else payload(library)
        label = lambda *parts: root.joinpath(*parts).relative_to(library)
        if task and served is not None and task not in served:
            problems.append(f"{label()}: {task} is not a task part of this campaign")
        problems += part_problems(root, label, builtin)
    problems += code_problems(payload(library), python)
    # The controller reads the schedule as it is.
    try:
        value = read_json(memory(library) / "schedule.json")
        plan = _schedule({} if value is None else value)
        if plan is None:
            problems.append('memory/schedule.json: must be {"next": [...], "hold": [...]} of task ids')
    except ValueError:
        plan = None
        problems.append("memory/schedule.json: not JSON")
    for task in [*plan["next"], *plan["hold"]] if plan else []:
        if tasks is not None and task not in tasks:
            problems.append(f"memory/schedule.json: {task} is not a task of this campaign")
    # The rows are counted by the principal's own code every session: each line must be a JSON object.
    for name in entries(memory(library) / "rows"):
        if not name.endswith(".jsonl"):
            continue
        for number, line in enumerate((memory(library) / "rows" / name).read_text().split("\n"), 1):
            try:
                value = json.loads(line) if line.strip() else {}
            except ValueError:
                value = None
            if not isinstance(value, dict):
                problems.append(f"memory/rows/{name}:{number}: not a JSON object")
                break
    return problems

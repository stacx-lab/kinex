"""A library is what a worker gets beyond plain Kinex: skills and kinex.lib modules, nothing else, which is all an
evaluation installs too. payload/ ships in Kinex's own folder names, so installing it is a copy; memory/ is the
principal's (its notes, rows, cards and schedule.json) and never ships. A version V<n> is never edited.
  payload/{skills,lib}/                  installed into the worker's .kinex/; skills/playbook is read before acting
  payload/tasks/<part>/{skills,lib}/     a task part, over the global one for the tasks it serves; its skill named as the
                                         part is read next"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from jobs import copy, entries, now, read_json, write_json
from sandbox import package

PARTS = ("skills", "lib")
PLAYBOOK = "playbook"
CACHE = "__pycache__"
NOT_CACHE = shutil.ignore_patterns(CACHE)
DEFINED = Path(__file__).with_name("defined.py")
# What names a file rather than a function: kitchen.py, kitchen.md.
SUFFIXES = {"py", "md", "json", "jsonl", "txt", "yaml", "yml", "csv", "log", "png", "jpg", "sh"}


def payload(library):
    return Path(library) / "payload"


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
    return sorted((name for name in entries(libraries) if re.fullmatch(r"V\d+", name)), key=lambda name: int(name[1:]))


def publish(libraries, source, origin, version=None):
    """Publishes `source` (empty when None) as the next version, or as `version`, by renaming a complete staging folder."""
    last = versions(libraries)
    version = version or f"V{int(last[-1][1:]) + 1 if last else 0}"
    Path(libraries).mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=f".{version}-", dir=libraries))
    try:
        for part in PARTS:
            (payload(staging) / part).mkdir(parents=True)
        memory(staging).mkdir()
        for part in (payload, memory):
            if source and part(source).exists():
                copy(part(source), part(staging), NOT_CACHE)
        write_json(staging / "manifest.json", {"version": version, "origin": origin, "createdAt": now()})
        staging.rename(Path(libraries) / version)
        return version
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise


def task_skill(part):
    """The name of a task part's own skill, which its workers read right after the playbook: the part's last component."""
    return part.rsplit("/", 1)[-1]


def install(library, workspace, part=None):
    """Installs a version into a worker's workspace, a task part over the global one; returns the skills, of those it
    ships, that a worker reads before acting."""
    roots = [payload(library)] + ([task_dir(library, part)] if part else [])
    for root in roots:
        for kind in PARTS:
            for name in entries(root / kind):
                if name != CACHE:
                    copy(root / kind / name, Path(workspace) / ".kinex" / kind / name, NOT_CACHE)
    skills = Path(workspace) / ".kinex" / "skills"
    return [name for name in (PLAYBOOK, part and task_skill(part)) if name and (skills / name / "SKILL.md").exists()]


def tree(folder):
    """Every entry below `folder` as a sorted relative path, caches left out."""
    found = []
    for root, folders, files in os.walk(folder):
        folders[:] = [name for name in folders if name != CACHE]
        found += [os.path.relpath(os.path.join(root, name), folder) for name in folders + files]
    return sorted(found)


def frontmatter(text):
    """Kinex's own reading of a skill's frontmatter: `key: value` lines between the leading `---` lines."""
    match = re.match(r"---\n([\s\S]*?)\n---\n?", text)
    lines = match[1].split("\n") if match else []
    return {line.split(":", 1)[0].strip(): line.split(":", 1)[1].strip() for line in lines if ":" in line}


def _code(payload, python):
    """rsi's gate on code: Python parses, and no skill names what its lib/ module does not define."""
    sources = [file for file in tree(payload) if file.endswith(".py")]
    if not sources:
        return []
    # The workers' interpreter parses: the syntax is theirs.
    own = [python / bin for bin in (".pixi/envs/default/bin/python3", ".venv/bin/python3")] if python else []
    interpreter = next((bin for bin in own if bin.exists()), sys.executable)
    run = subprocess.run([interpreter, "-I", DEFINED, *sources], cwd=payload, capture_output=True, text=True, check=True)
    parsed = json.loads(run.stdout)
    problems = [f"payload/{file}: does not compile: {parsed[file]['error']}" for file in sources if "error" in parsed[file]]
    texts = [file for file in tree(payload) if os.path.basename(file) == "SKILL.md"]
    for entry in entries(payload / "lib"):
        module = entry.removesuffix(".py")
        own = [file for file in sources if file == f"lib/{entry}" or file.startswith(f"lib/{entry}/")]
        if module.startswith("_") or not own or any("error" in parsed[file] or parsed[file]["star"] for file in own):
            continue
        defined = {name for file in own for name in parsed[file]["names"]}
        inner = {part for file in own for part in file.removesuffix(".py").split("/")[2:]}
        mention = re.compile(rf"(?<![\w./-])(?:kinex\.lib\.|lib\.)?{re.escape(module)}((?:\.[A-Za-z_]\w*)+)")
        for file in texts:
            missing = set()
            for chain in mention.findall((payload / file).read_text()):
                name = next((part for part in chain[1:].split(".") if part not in inner), None)
                if name and name not in defined and name not in SUFFIXES:
                    missing.add(name)
            problems += [f"payload/{file}: names {module}.{name}, which payload/lib/{entry} does not define" for name in sorted(missing)]
    return problems


def builtin_modules():
    """The builtin kinex.lib modules, Kinex's and setup's, which a library may not replace."""
    roots = [package("@kinex/core") / "assets/python/kinex/lib", package("@kinex/setup") / "assets/lib"]
    return {name.removesuffix(".py") for root in roots for name in entries(root)}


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
        # Skill names are unique within a part; a task's skill may replace a global one of the same name.
        skills = set()
        for file in tree(root / "skills"):
            if os.path.basename(file) != "SKILL.md":
                continue
            meta = frontmatter((root / "skills" / file).read_text())
            if not meta.get("name") or not meta.get("description"):
                problems.append(f"{label('skills', file)}: frontmatter needs name and description")
            elif meta["name"] != file.split("/")[0]:
                problems.append(f"{label('skills', file)}: its name must be its folder's, {file.split('/')[0]}")
            elif meta["name"] in skills:
                problems.append(f"{label('skills', file)}: duplicate skill name \"{meta['name']}\"")
            else:
                skills.add(meta["name"])
        # A workspace module replaces the builtin kinex.lib module of the same name.
        for name in entries(root / "lib"):
            if not name.startswith("_") and name.removesuffix(".py") in builtin:
                problems.append(f"{label('lib', name)}: replaces the builtin kinex.lib module of that name; rename it")
    problems += _code(payload(library), python)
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

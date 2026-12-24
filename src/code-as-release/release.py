"""A release is what a campaign makes: the skills, kinex.lib code and memory rules that every
episode of every task starts with. A version R<n> is a candidate one reflection left, whether
it was activated or not; its payload/ holds skills/, lib/ and memory/. R0 is empty; a version
is never edited, and each names the one it was made from. Skills and code are installed as
Kinex content; the memory rules are text in the prompt, as R2SI gives them to its agent."""
import json
import re
from pathlib import Path

import store
from content import PARTS, builtin_modules, code_problems, part_problems
from jobs import copy, entries
from r2si import text_problem
from store import NOT_CACHE, payload, tree

FOLDERS = (*PARTS, "memory")
PROPOSAL = {"hypothesis": str, "evidence_episode_ids": list, "expected_behavior": list, "risks": list}


def versions(releases):
    return store.versions(releases, "R")


def publish(releases, source, manifest):
    """Publishes the library folder `source` (empty when None) as the next version."""
    def fill(staging):
        for name in FOLDERS:
            (payload(staging) / name).mkdir(parents=True)
            if source and (source / name).is_dir():
                copy(source / name, payload(staging) / name, NOT_CACHE)
    return store.publish(releases, "R", fill, manifest)


def install(release, workspace):
    """Installs a version's skills and code into a workspace; returns its memory rules, the text a prompt ends with."""
    store.install(payload(release), workspace, PARTS)
    rules = [f"{name}\n{(payload(release) / 'memory' / name).read_text().strip()}" for name in entries(payload(release) / "memory")]
    return "\n\n".join(["# Shared Memory", *rules]) if rules else ""


def files(library):
    """What a library folder ships, by path."""
    return {file: (library / file).read_bytes() for name in FOLDERS for file in (f"{name}/{inner}" for inner in tree(library / name)) if (library / file).is_file()}


def names_of(tasks):
    """The names a learned text may not hold: each kinex-sim id and its last part, however its words are joined."""
    return {name for task in tasks for name in (task, task.rsplit("/", 1)[-1])}


def proposed(file):
    """The proposal in `file`, or None where it is not one."""
    try:
        value = json.loads(file.read_text())
    except (OSError, ValueError):
        return None
    right = isinstance(value, dict) and all(isinstance(value.get(key), kind) for key, kind in PROPOSAL.items())
    return {key: value[key] for key in PROPOSAL} if right else None


def gate(library, proposal, episodes, tasks, python=None):
    """What keeps a candidate from being validated: a proposal that cites no episode it was given, content that would not
    load, a skill or memory rule addressed to a task."""
    problems = [f"library/{name}: only {', '.join(FOLDERS)} ship" for name in entries(library) if name not in FOLDERS]
    if proposal is None:
        problems.append(f"proposal.json: must be an object with {', '.join(PROPOSAL)}")
    elif not proposal["evidence_episode_ids"] or not set(map(str, proposal["evidence_episode_ids"])) <= set(episodes):
        problems.append("proposal.json: evidence_episode_ids must cite episodes of episodes/INDEX.jsonl")
    problems += part_problems(library, lambda *parts: Path("library", *parts), builtin_modules())
    problems += [problem.replace("payload/", "library/") for problem in code_problems(library, python)]
    for name in entries(library / "memory"):
        if not re.fullmatch(r"[\w-]+\.md", name):
            problems.append(f"library/memory/{name}: a memory rule is a file <id>.md")
    names = names_of(tasks)
    for file in files(library):
        # A skill's id and a rule's are in its path.
        why = file.endswith(".md") and (text_problem((library / file).read_text(errors="replace"), names) or text_problem(file, names))
        if why:
            problems.append(f"library/{file}: {why}")
    return problems

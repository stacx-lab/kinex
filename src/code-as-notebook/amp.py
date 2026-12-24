#
# For licensing see THIRD_PARTY_NOTICES.txt.
# Copyright (C) 2026 Apple Inc. All Rights Reserved.
#
"""AMP's own rules of continual practice, from apple-aiml-research/ml-amp at d887c5f
(src/amp/practice/: continual.py, workspace.py, debrief.py, history.py): the order tasks
are learned in, how large a notebook is, what it may not name, and how an episode's
result is stated. pointer.txt and debrief.txt are its prompts. What differs from AMP is
listed in docs/code-as-notebook.md; nothing here knows of campaigns."""
import base64
import hashlib
import json
import random
import re


def epoch_order(tasks: list[str], seed: int, e: int) -> list[str]:
    """Pass e's order: the sorted tasks shuffled by random.Random("<seed>:<e>")."""
    order = sorted(tasks)
    random.Random(f"{seed}:{e}").shuffle(order)
    return order


def sha_of(files: dict[str, bytes]) -> str:
    """The content address of a set of files: sha256 over each sorted path and its bytes' sha256."""
    h = hashlib.sha256()
    for rel in sorted(files):
        h.update(f"{rel}\0{hashlib.sha256(files[rel]).hexdigest()}\n".encode())
    return h.hexdigest()


def encode(files: dict[str, bytes]) -> dict:
    """These files as an episode of AMP's carries them: text as it is, anything else in base64."""
    out: dict[str, object] = {}
    for rel in sorted(files):
        try:
            out[rel] = files[rel].decode("utf-8")
        except UnicodeDecodeError:
            out[rel] = {"b64": base64.b64encode(files[rel]).decode()}
    return {"sha": sha_of(files), "files": out}


def size(files: dict[str, bytes]) -> int:
    """Bytes of the notebook as an episode of AMP's carries it (compact JSON)."""
    return len(json.dumps(encode(files), separators=(",", ":")))


def task_name_problems(files: dict[str, bytes], names) -> list[str]:
    """Every file path or text that names a task: the whole name, not inside a longer word of
    letters and digits."""
    if not names:
        return []
    pat = re.compile(r"(?<![A-Za-z0-9])(" + "|".join(
        re.escape(n) for n in sorted(names, key=len, reverse=True)) + r")(?![A-Za-z0-9])")
    probs = []
    for rel, data in sorted(files.items()):
        text = data.decode("utf-8", "replace")
        found = sorted({m.group(1) for m in pat.finditer(rel)} | {m.group(1) for m in pat.finditer(text)})
        if found:
            probs.append(f"{rel}: task name {', '.join(found)}")
    return probs


def gate_text(probs: list[str]) -> str:
    """What the agent is told of a notebook that cannot be saved. Adapted: a debrief ends with the
    reply, not with a done() call."""
    why = ""
    if any(": task name " in p for p in probs):
        why += (" The workspace may not name a benchmark task (its id in the simulator, or that id written as "
                "one word): later episodes, the evaluation among them, "
                "are not told their task. Describe it in your own words and rename such files.")
    return ("The workspace was not saved:\n- " + "\n- ".join(probs) + "\n" + why.strip()
            + "\nFix it and end your reply again.").replace("\n\n", "\n")


def result_text(success: bool, end: str, steps: int | None) -> str:
    """SUCCESS (148 steps), or FAILED: task not completed (212 steps used). Adapted: kinex-sim's
    verdict does not state the step budget."""
    used = "?" if steps is None else steps
    return f"SUCCESS ({used} steps)" if success else f"FAILED: {end} ({used} steps used)"

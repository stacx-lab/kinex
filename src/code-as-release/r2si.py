"""R2SI's own rules, from manifoldai-research/R2SI at acc271c (Apache License 2.0; rsi/generic_contract.py and
rsi/validation.py), modified: what a learned text may not say, and when a candidate replaces the release it was made from.
reflection.txt is its outer agent's prompt. What differs from R2SI is listed in docs/code-as-release.md; nothing here
knows of campaigns."""
import re
from collections import defaultdict


def text_problem(text, task_ids):
    """Why a learned text is task-addressed, or None."""
    if not text.strip():
        return "Learning artifact text is empty"
    normalized = re.sub(r"[_\s-]+", " ", text.casefold())
    for task in sorted(task_ids):
        name = re.sub(r"[_\s-]+", " ", str(task).casefold())
        if name and re.search(r"(?<!\w)" + re.escape(name) + r"(?!\w)", normalized):
            return f"Learning artifacts must describe geometry and control, not task IDs (\"{name}\")"

    # Reject explicit task-selector formulations even for names outside the
    # current inventory. Geometry/control descriptions remain allowed.
    if re.search(r"(?:only|specifically)\s+(?:for|on)\s+(?:the\s+)?(?:task|benchmark)\b|"
                 r"\b(?:task[_ -]?(?:name|id)|benchmark[_ -]?task)\s*(?:==|=|:)|"
                 r"\bif\s+(?:the\s+)?task\s+(?:is|equals|matches)\b", text, re.I):
        return "Explicit task selectors are forbidden in reusable artifacts"
    return None


def compare(baseline, candidate, group_of, *, action_ratio_limit=1.15):
    """The paired evidence of two releases, each {case: {score, success, actions}} over the same cases: no group of tasks
    may lose score or success, nor take more than `action_ratio_limit` times the actions."""
    if not baseline or baseline.keys() != candidate.keys():
        raise ValueError("Baseline/candidate must run the exact same held-out cases/seeds")
    cases = defaultdict(list)
    for case in baseline:
        cases[group_of(case)].append(case)
    groups = {}
    failures = []
    for group in sorted(cases):
        keys = cases[group]

        def metrics(rows):
            return {field: sum(float(rows[k][field]) for k in keys) / len(keys)
                    for field in ("score", "success", "actions")}
        before, after = metrics(baseline), metrics(candidate)
        passed = (after["score"] >= before["score"]
                  and after["success"] >= before["success"]
                  and after["actions"] <= before["actions"] * action_ratio_limit)
        groups[group] = {"n": len(keys), "baseline": before, "candidate": after, "passed": passed}
        if not passed:
            failures.append(group)
    return {"passed": not failures, "regressions": failures, "groups": groups}

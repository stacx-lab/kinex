"""Revisioned setup plans. Re-evaluate the evidence whenever the plan is read."""

import fcntl
import json
import re
from graphlib import TopologicalSorter

from kinex_cli.core.workspace.profiles import read_yaml
from kinex_cli.core.workspace.schemas import validate
from kinex_cli.core.workspace.workspace import atomic, now
from kinex_cli.paths import SETUP


def known(value):
    if isinstance(value, dict):
        return all(map(known, value.values()))
    if isinstance(value, list):
        return all(map(known, value))
    return value != "???"


def covers(output, fact):
    if output["kind"] != fact["kind"]:
        return False
    if fact["kind"] == "file":
        return output["path"] == fact["path"]
    return output.get("device") == fact.get("device") and (fact["pointer"] + "/").startswith(
        output["pointer"] + "/"
    )


class Setup:
    def __init__(self, ws):
        self.ws = ws
        self.path = ws.root / "setup/plan.json"
        self.skills = {}
        for name, (description, path) in ws.resources.skills().items():
            info = dict(name=name, directory=str(path.parent), description=description)
            file = path.with_name("procedure.json")
            if file.is_file():
                try:
                    info["descriptor"] = json.loads(file.read_text())
                except ValueError as e:
                    info["problem"] = str(e)
            self.skills[name] = info

    def file(self, path):
        file = (self.ws.root / path).resolve()
        if not file.is_relative_to(self.ws.root.resolve()):
            raise ValueError("Evidence must be within .kinex")
        return file

    def profile(self, device):
        path = self.ws.device_dir(device) / "profile.yaml" if device else self.ws.root / "workspace.yaml"
        return read_yaml(path) if path.exists() else {}

    def present(self, fact):
        if fact["kind"] == "file":
            return self.file(fact["path"]).is_file()
        value = self.profile(fact.get("device"))
        try:
            for part in fact["pointer"][1:].split("/"):
                key = part.replace("~1", "/").replace("~0", "~")
                value = value[int(key) if isinstance(value, list) else key]
        except (KeyError, TypeError, IndexError, ValueError):
            return False
        if value is None and fact["pointer"].endswith(("/translation_m", "/rotation_xyzw")):
            return False
        return known(value) and value == fact.get("value", value)

    def inputs(self, node):
        selected = self.skills.get(node["skill"])
        if not selected or "problem" in selected:
            raise ValueError(f"Unknown or invalid procedure {node['skill']}")
        desc = selected.get("descriptor")
        facts = list(node["inputs"])
        if not desc:
            return facts
        bindings = node["bindings"]
        if bindings.keys() - desc["roles"].keys():
            raise ValueError("Unknown role")
        for role, spec in desc["roles"].items():
            name = bindings.get(role)
            if not name and spec.get("optional"):
                continue
            if not name or (self.profile(name) and self.profile(name).get("type") not in spec["types"]):
                raise ValueError(f"Bind {role} to {spec['types']}")
            facts.append(dict(kind="profile", device=name, pointer="/type"))
        for group in desc.get("distinct", []):
            names = [bindings[r] for r in group if r in bindings]
            if len(names) != len(set(names)):
                raise ValueError(f"Roles must be distinct {group}")
        for link in desc.get("links", []):
            child, parent = bindings.get(link["child"]), bindings.get(link["parent"])
            if child and parent:
                ref = self.profile(child).get("frames", {}).get("base", {}).get("parent")
                if isinstance(ref, str) and ref.split(":")[0] != parent:
                    raise ValueError(f"{child} must attach to {parent}")
        for req in desc.get("requires", []):
            if name := bindings.get(req["role"]):
                facts.append(dict(kind="profile", device=name, **req))
        for fact in facts.copy():
            if fact.get("pointer", "").startswith("/model") and (name := fact.get("device")):
                model = self.profile(name).get("model")
                if isinstance(model, dict) and model.get("format") == "urdf":
                    facts.append(dict(kind="file", path=f"devices/{name}/{model['path']}"))
        return facts

    def view(self, plan, strict=False):
        nodes = {n["id"]: n for n in plan["nodes"]}
        if len(nodes) != len(plan["nodes"]):
            raise ValueError("Duplicate node IDs")
        task = plan.get("task")
        deps = {k: set(n["dependsOn"]) for k, n in nodes.items()}
        order = list(TopologicalSorter(deps).static_order())
        targets = set(task["targets"] if task else [])
        if (set(order) | targets) - nodes.keys():
            raise ValueError("Unknown dependency or task target")
        views = {}
        for key in order:
            n = nodes[key]
            for dep in n["dependsOn"]:
                deps[key].update(deps[dep])
            blocked = [dep for dep in n["dependsOn"] if views[dep]["status"] != "done"]
            receipt = plan["receipts"].get(key, {})
            status = receipt.get("status", "ready")
            reasons = [f"requires {dep}" for dep in blocked]
            try:
                missing = [f for f in self.inputs(n) if not self.present(f)]
                for fact in missing:
                    if strict:
                        producers = {
                            k
                            for k, o in nodes.items()
                            if k != key and any(covers(out, fact) for out in o["outputs"])
                        }
                        if producers and producers.isdisjoint(deps[key]):
                            raise ValueError(f"{key} needs a dependency on {producers}")
                    reasons.append(f"missing {fact}")
            except ValueError as e:
                if strict:
                    raise
                reasons.append(str(e))
            if status == "done" and (
                reasons
                or not all(map(self.present, n["outputs"]))
                or not all(self.file(f).is_file() for f in receipt["evidence"])
            ):
                status = "stale"
                reasons.append("Recheck outputs and evidence")
            elif reasons:
                status = "blocked" if blocked else "needs-input"
            views[key] = dict(**n, status=status, reasons=reasons, receipt=receipt)
        active = targets.union(*(deps[k] for k in targets))
        todo = []
        for key, v in views.items():
            v["relevance"] = (
                "required-now" if key in active else "optional" if v.get("optional") else "deferred"
            )
            if (
                key in active
                and v["status"] not in ("done", "needs-input", "blocked")
                and not any(r.startswith(("missing ", "requires ")) for r in v["reasons"])
            ):
                todo.append(key)
        missing = [f for f in task.get("facts", []) if not self.present(f)] if task else []
        satisfied = not missing and all(views[k]["status"] == "done" for k in active)
        return dict(
            revision=plan["revision"],
            task=task,
            taskSatisfied=satisfied if task else None,
            missing=missing,
            nodes=list(views.values()),
            next=todo,
        )

    def record(self, plan, node, outcome):
        outcome = validate("Outcome", outcome)
        current = next((n for n in self.view(plan)["nodes"] if n["id"] == node), None)
        if not current:
            raise ValueError("Unknown node")
        for artifact in outcome["evidence"]:
            file = self.file(artifact)
            if not file.is_file():
                raise ValueError("Missing evidence")
            if outcome["status"] == "done" and re.fullmatch(r"result(-\d+)?\.json", file.name):
                data = json.loads(file.read_text())
                if "failed" in (data.get("quality"), data.get("computation")):
                    raise ValueError("Solver failed")
                for field in data.get("resolved", []):
                    fact = dict(field, kind="profile")
                    if any(covers(out, fact) for out in current["outputs"]) and not self.present(fact):
                        raise ValueError("Apply the solver's output first")
        if outcome["status"] == "done" and (
            not all(map(self.present, self.inputs(current) + current["outputs"]))
            or any(n["status"] != "done" for n in self.view(plan)["nodes"] if n["id"] in current["dependsOn"])
        ):
            raise ValueError("Missing prerequisites or outputs")
        plan["receipts"][node] = dict(outcome, at=now())

    def call(self, action, revision=None, full=False, **args):
        if action == "read":
            view = self.view(self.read())
            if full:
                view.update(
                    procedures=list(self.skills.values()),
                    format=(SETUP / "prompts" / "setup_plan_format.txt").read_text(),
                )
            return view
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.path.with_suffix(".lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            plan = self.read()
            if revision != plan["revision"] or not revision and action != "save":
                raise ValueError("Plan changed or is missing. Read it again.")
            if action == "save":
                data = validate("Plan", args["plan"])
                ids = {n["id"] for n in data["nodes"]}
                plan = {**data, "receipts": {k: v for k, v in plan["receipts"].items() if k in ids}}
            elif action == "select":
                plan["task"] = validate("Task", args["task"]) if args["task"] is not None else None
            elif action == "record":
                self.record(plan, args["node"], args["outcome"])
            else:
                raise ValueError("Unknown setup action")
            plan["revision"] = revision + 1
            view = self.view(plan, strict=action == "save")
            atomic(self.path, json.dumps(plan, indent=2))
            return view

    def read(self):
        return (
            json.loads(self.path.read_text())
            if self.path.exists()
            else dict(nodes=[], receipts={}, revision=0)
        )

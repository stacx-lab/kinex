"""Load shipped JSON schemas and apply their defaults to valid documents."""

import copy
import json
from functools import cache

from kinex_cli.paths import DATA


@cache
def schema(name):
    return json.loads((DATA / "schemas" / f"{name}.json").read_text())


def validate(name, value):
    """Apply defaults from the shipped v1 profile and plan schemas after validation."""
    spec = schema(name)

    def deref(node):
        if "$ref" in node:
            return spec["$defs"][node["$ref"].split("/")[-1]]
        return node

    def variant(node):
        node = deref(node)
        for branch in node.get("oneOf", []):
            selected = variant(branch)
            props = selected.get("properties", {})
            if props and all(
                value.get(key) == deref(props[key])["const"] for key in ("type", "layout") if key in props
            ):
                return selected
        return node

    def defaults(data, node):
        node = deref(node)
        if isinstance(data, dict):
            for sub in node.get("anyOf", []):
                if deref(sub).get("type") == "object":
                    node = deref(sub)
                    break
            props = node.get("properties", {})
            for k, sub in props.items():
                sub = deref(sub)
                if "default" in sub and k not in data:
                    data[k] = copy.deepcopy(sub["default"])
            for k, v in data.items():
                sub = props.get(k, node.get("additionalProperties"))
                if isinstance(sub, dict):
                    defaults(v, sub)
        if isinstance(data, list) and "items" in node:
            for v in data:
                defaults(v, node["items"])

    selected = variant(spec) if name == "Device" and isinstance(value, dict) else spec
    from jsonschema import Draft202012Validator

    problem = next(Draft202012Validator(spec).evolve(schema=selected).iter_errors(value), None)
    if problem:
        raise ValueError(f"{name} {problem.json_path}: {problem.message[:360]}")
    defaults(value, selected)
    return value

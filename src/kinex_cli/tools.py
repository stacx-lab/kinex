"""Tool discovery, schema validation and workspace program bindings."""

import json
import re

from jsonschema import Draft202012Validator, SchemaError

from .context import WORKFLOWS
from .schemas import schema

BUILTINS = {item["name"]: item for item in schema("tools")}
MCP_TOOLS = {
    "workflow": dict(
        name="workflow",
        description="Read a Kinex procedure with the user's objective. Does not run it.",
        inputSchema=dict(
            type="object",
            properties=dict(name=dict(type="string", enum=list(WORKFLOWS)), objective=dict(type="string")),
            required=["name"],
            additionalProperties=False,
        ),
    ),
}
VALIDATORS = {
    name: Draft202012Validator(item["inputSchema"]) for name, item in (BUILTINS | MCP_TOOLS).items()
}


def descriptor(path):
    data = json.loads(path.read_text())
    match data:
        case {"description": str(description), "inputSchema": {"type": "object"} as spec}:
            return dict(name=path.stem, description=description, inputSchema=spec)
        case _:
            raise ValueError("Expected a description and an object input schema")


def stamp(path):
    try:
        stat = path.stat()
        return stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns
    except OSError:
        return None


def sources(ws):
    files = {}
    for root in ws.resources.roots("tools"):
        for file in sorted(root.glob("*")):
            if file.suffix == ".json":
                files[file] = stamp(file), stamp(file.with_suffix(".py"))
            elif file.suffix in (".js", ".ts", ".mjs"):
                files[file] = None
    return files


class Catalog:
    """An immutable set of descriptors and their program bindings."""

    def __init__(self, ws, recording=False, *, files=None):
        self.tools = BUILTINS.copy()
        if not recording:
            self.tools.pop("record")
        self.files = {}
        self.validators = VALIDATORS.copy()
        self.problems = []
        self.sources = sources(ws) if files is None else files
        for file in self.sources:
            if file.suffix != ".json":
                self.problems.append(f"Migrate {file} to a Python program and JSON descriptor")
                continue
            try:
                self._register(file)
            except (ValueError, OSError, SchemaError) as error:
                self.problems.append(f"{file}: {error}")

    def refresh(self, ws):
        files = sources(ws)
        if files == self.sources:
            return self
        return Catalog(ws, "record" in self.tools, files=files)

    @property
    def custom(self):
        return [self.tools[name] for name in self.files]

    def _register(self, file):
        name = file.stem
        if name in VALIDATORS or name in self.files or not re.fullmatch(r"[a-zA-Z][\w-]{0,63}", name):
            raise ValueError("reserved, duplicate or invalid tool name")
        program = file.with_suffix(".py")
        if not program.is_file():
            raise ValueError("missing Python program")
        item = descriptor(file)
        Draft202012Validator.check_schema(item["inputSchema"])
        self.validators[name] = Draft202012Validator(item["inputSchema"])
        self.tools[name] = item
        self.files[name] = program

    def validate(self, name, args, *, control=False):
        if name not in self.tools and not (control and name == "record"):
            raise ValueError(f"Unknown or disabled tool {name}")
        self.validators[name].validate(args)

    def program(self, name):
        program = self.files[name]
        spec = program.with_suffix(".json")
        if self.sources[spec] != (stamp(spec), stamp(program)):
            raise ValueError(f"{name} changed or disappeared. Refresh the tool list before calling it again.")
        return str(program)

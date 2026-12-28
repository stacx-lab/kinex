"""Find Kinex resources in workspace, user and built-in search order."""

import re
from pathlib import Path

from .library import browse

SKILL_HEADER = re.compile(r"^---\n(.*?)\n---\n?", re.DOTALL)
DATA = Path(__file__).with_name("data")
# Wheels isolate program imports from the launcher's site-packages.
PROGRAM = DATA.parent / "program/kinex"
if not PROGRAM.is_dir():
    PROGRAM = DATA.parents[1] / "kinex"

BUILTINS = {"lib": PROGRAM / "lib", "skills": DATA / "skills", "device": DATA / "device"}


class Resources:
    def __init__(self, parents, config_dir):
        self.config_dir = config_dir
        self.folders = tuple(dict.fromkeys([*(p / ".kinex" for p in parents), config_dir]))

    def roots(self, kind, *, builtin=True):
        roots = [folder / kind for folder in self.folders]
        if builtin and kind in BUILTINS:
            roots.append(BUILTINS[kind])
        return roots

    def skills(self):
        result = {}
        for folder in self.roots("skills"):
            for path in sorted(folder.rglob("SKILL.md")):
                match = SKILL_HEADER.match(path.read_text())
                fields = {}
                if match:
                    for line in match[1].splitlines():
                        key, sep, value = line.partition(":")
                        if sep:
                            fields[key.strip()] = value.strip()
                name = fields.get("name", path.parent.name)
                result.setdefault(name, (fields.get("description", ""), path))
        return result

    def skill(self, name):
        entry = self.skills().get(name)
        if not entry:
            return f'unknown skill "{name}"'
        _, path = entry
        body = SKILL_HEADER.sub("", path.read_text(), count=1)
        return f'<skill_content name="{name}">\n{body}\n</skill_content>\nBase directory for this skill: {path.parent}'

    def library(self, path=""):
        roots = [
            (folder / "lib", "global" if folder == self.config_dir else "workspace")
            for folder in self.folders
            if (folder / "lib").is_dir()
        ]
        return browse([*roots, (BUILTINS["lib"], "builtin")], path)

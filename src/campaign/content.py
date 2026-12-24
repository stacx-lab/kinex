"""What a mode ships to a worker as Kinex content, skills and kinex.lib modules, and what would
keep it from loading: a skill's frontmatter and name, a module that replaces a builtin one,
Python that does not compile, a skill naming what its module does not define. Nothing is
loaded or run."""
import os
import re

import store
from jobs import entries
from sandbox import package
from store import tree

PARTS = ("skills", "lib")
# What names a file rather than a function: kitchen.py, kitchen.md.
SUFFIXES = {"py", "md", "json", "jsonl", "txt", "yaml", "yml", "csv", "log", "png", "jpg", "sh"}


def frontmatter(text):
    """Kinex's own reading of a skill's frontmatter: `key: value` lines between the leading `---` lines."""
    match = re.match(r"---\n([\s\S]*?)\n---\n?", text)
    lines = match[1].split("\n") if match else []
    return {line.split(":", 1)[0].strip(): line.split(":", 1)[1].strip() for line in lines if ":" in line}


def code_problems(payload, python):
    """rsi's gate on code: Python parses, and no skill names what its lib/ module does not define."""
    sources = [file for file in tree(payload) if file.endswith(".py")]
    if not sources:
        return []
    parsed = store.parsed(payload, sources, python)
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


def part_problems(root, label, builtin):
    """The problems of the skills and lib/ modules in `root`, as installed together; `label(*parts)` names a file of it,
    `builtin` are the modules it may not replace."""
    problems = []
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
    return problems

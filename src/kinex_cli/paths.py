"""Shipped resources in a checkout or an installed wheel."""

from pathlib import Path

ROOT = Path(__file__).resolve().parent
DATA = ROOT / "data"
# Wheels isolate program imports from the launcher's site-packages.
PROGRAM = ROOT / "program/kinex"
if not PROGRAM.is_dir():
    PROGRAM = ROOT.parent / "kinex"

BUILTINS = {"lib": PROGRAM / "lib", "skills": DATA / "skills", "device": DATA / "device"}

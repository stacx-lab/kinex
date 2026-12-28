"""Shared procedures for slash commands and the MCP workflow tool."""

from kinex_cli.paths import DATA

WORKFLOWS = ("register", "onboarding", "calibrate")


def workflow(name, objective=""):
    if name not in WORKFLOWS:
        raise ValueError(f"Unknown workflow {name}")
    return (DATA / f"{name}.txt").read_text().replace("$ARGUMENTS", objective)

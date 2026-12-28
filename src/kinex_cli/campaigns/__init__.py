"""Shared campaign entry point for the CLI, detached jobs and library checks."""

import sys

MODES = ("code-as-skill", "code-as-policy")
COMMAND = (sys.executable, "-I", "-m", "kinex_cli.campaigns")


def load_mode(name):
    if name == "code-as-skill":
        from .skill import mode
    elif name == "code-as-policy":
        from .policy import mode
    else:
        raise ValueError(f"No campaign is called {name}, choose from {', '.join(MODES)}")
    return mode

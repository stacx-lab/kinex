#!/usr/bin/env sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ ! -f "$root/src/kinex_cli/cli.py" ] || [ ! -f "$root/pyproject.toml" ]; then
    printf '%s\n' 'Clone the Kinex repository, then run ./install.sh from the checkout.' >&2
    exit 1
fi
if ! command -v uv >/dev/null 2>&1; then
    printf '%s\n' 'Install uv before running the Kinex installer.' >&2
    exit 1
fi
exec uv tool install "$root" "$@"

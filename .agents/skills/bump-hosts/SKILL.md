---
name: bump-hosts
description: Upgrade the Kinex Pi SDK, Codex CLI, Claude Code or Antigravity (agy), refresh tested versions and check native host compatibility. Use for host bumps, including requests to upgrade all four. Kinex release numbering is separate.
---

# Update Kinex hosts

Work from the Kinex repository root. Limit changes to the requested hosts.
Preserve the Kinex version, unrelated extensions, user settings and the separate plugin checkout.

## Resolve versions

Use the requested release or the stable channel. Check the executable selected
by `command -v` and its installation method before updating a CLI.

```sh
pi_dir=src/kinex_cli/pi
npm ls --prefix "$pi_dir" --depth 0
npm view @earendil-works/pi-coding-agent@latest version engines
npm view @openai/codex@latest version
npm view @anthropic-ai/claude-code@latest version
codex --version
claude --version
agy --version
```

## Apply updates

Standalone uses the embedded Pi SDK. Update the three packages together.
Check the lockfile diff, the installed SDK changelog and the Node engine.
Update both Pi references in `THIRD_PARTY_NOTICES.txt`. If the minimum Node
version moves, align the manifest, CI, launcher diagnostics and install docs.

```sh
v=$(npm view @earendil-works/pi-coding-agent@latest version)
npm install --prefix "$pi_dir" --save-exact --ignore-scripts \
  "@earendil-works/pi-ai@$v" "@earendil-works/pi-coding-agent@$v" "@earendil-works/pi-tui@$v"
npm ci --prefix "$pi_dir" --ignore-scripts --engine-strict
npm ls --prefix "$pi_dir" --depth 0
```

The other three hosts run from PATH. For requested local CLI updates use
the owning package manager or the native updater (`codex update`,
`claude update`, `agy update`). Check the resulting versions. An installed
managed Pi CLI has its own `pi update --self` and is optional for Kinex.
For a repository-only change, use isolated test binaries. Avoid restarting
an active Codex server and avoid changing the user's release channel.

When Kinex-Eval is in scope, check its Python adapter image in
`src/kinex_eval/agent_adapters/Dockerfile.python`. It pins Codex and Claude
separately, takes the Pi lock from Kinex and copies agy from PATH at build time.
Keep that diff in its own repository. Existing images retain their old versions.

## Verify and document

```sh
uv sync --locked
node --test src/kinex_cli/pi/tests/*.test.mjs
KINEX_NATIVE_TESTS=1 uv run --locked pytest -q
uv build
git diff --check HEAD
```

Use a fresh SDK cache when checking the installed wheel. Unset `KINEX_PI_ROOT`
so an older bundle cannot mask the update. See [distribution tests](../../../docs/distribution.md#testing).
Check Pi tool rendering and session cleanup, Codex direct Kinex tools, Claude
system instructions, resume and MCP tool refresh. Native tests use local model
fixtures. Antigravity tests verify rules and MCP registration only.

Record tested versions in the README host table. Report old and new versions,
checks, skipped coverage and any required migration. Keep the existing
approval behavior unless the user requests a policy change.

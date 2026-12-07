# Kinex

Read [docs/README.md](docs/README.md) for design contracts and [README.md](README.md)
for usage.
Design history and progress belong in git.

## Ownership

- `packages/core/src` owns device management and operation; core assets own runtime
  Python with the builtin function library, `custom_interfaces`, provisioning bundles,
  device guides with reference nodes, and setup-device, which also covers ROS device
  onboarding. Core
  must not import setup, a host agent or UI.
- `packages/setup` owns onboarding and calibration procedures/assets, including
  calibration skills and evidence. Setup borrows core operational
  runtime resources through package exports.
- `packages/self-improve` owns the self-improvement strategies, each a command:
  `/code-as-skill` (planning a run with the user, the scheduler in code, practice,
  distillation and backtesting, library versions, and installing one)
  and `/code-as-policy` (rounds of practices and evaluations of one program over
  seeds, driven in code, candidates, and installing the best). `src/common/` holds what every strategy
  shares and imports no strategy; `src/strategies/<name>/` holds each strategy's
  own. It reaches simulators only through the kinex-sim
  command, core only through package exports and distiller delegation through the
  bundled pi-subagents extension. It ships inside the standalone archive, so its
  dependencies are peers that core or standalone provide; a release stays at
  core, setup and standalone.
- `src` composes standalone with published Pi SDKs; `src/integration` owns its
  product policy. Do not fork/reimplement providers, coding tools, loops or TUI.
- Plugins for Pi, Claude Code and Codex live in the separate `../kinex-plugins`
  project. Standalone owns its Pi integration in `src/integration`; do not import
  plugin packages or constrain standalone SDK upgrades to plugin compatibility.
- Core is the shared package boundary. Plugins consume explicit packed snapshots;
  changing core here does not update their snapshot automatically.

## Invariants

- Preserve workspace discovery precedence and lazy `.kinex/python`; do not
  activate core Python in ordinary shells or create it during discovery.
- Separate trusted commands from permission-checked model tools. Python
  cannot change device lifecycle; model recording remains opt-in.
- Preserve initialization ordering, cancellation, invocation cleanup, recording
  ownership and disposal. Use the owned process helper for core subprocesses; never
  terminate borrowed services. Retain the [device](docs/devices.md),
  [command and cleanup](docs/communication.md#commands-and-cleanup),
  [control API](packages/core/README.md#device-calls-and-control) and
  [calibration](docs/setup.md) contracts.
- Python reaches devices only through `kinex.communication`. Keep the exec API
  (the `kinex` root and `kinex.lib`) apart from `kinex.node`, `kinex.common` and
  `kinex.host`. A program is a complete script that ends with `finish`, the only
  way it returns a result and attaches images; exec runs programs, given as source
  or by path, and never calls a library function itself. `kinex.lib` holds reusable
  functions: its tree is what Python imports, and the `lib` tool reads it without
  starting Python. No per-program model tools or manifests.
  A program's subagent is a host capability without tools; core never calls a model.
- Keep dynamic state out of stable prompt prefixes. Refresh capabilities within
  tasks and restore context after compaction without bypassing host permissions.

## Style and checks

TypeScript ESM, Node APIs, npm and Zod v4. Prefer small functions, named imports,
early returns and async/await. Avoid `any`, unnecessary casts/catches and obsolete
compatibility layers; retain typed errors (`NamedError`). Imported prose belongs
in sibling `.txt` files; discovered content belongs in its owning package assets.

- Full integration: `npm run check` builds/typechecks once, then runs core, setup,
  standalone, PTY and packed-consumer checks. Focused edits may use `npm test`,
  `npm run test:core` or `npm run test:setup`; package independence is checked by
  `npm test`/`npm run check`.
- Build/package: `npm run build`, then `npm run pack -- OUTPUT_DIRECTORY`.

Builds replace output: never rebuild packages concurrently with consumer tests.
Use Node >=22.19 and Python 3 for POSIX PTY tests. Release work follows README.md;
routine builds/tests do not publish packages.
Documentation-only changes need link/diff checks, not a full test run.

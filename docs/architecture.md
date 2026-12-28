# Architecture

```text
Python CLI
  standalone  → Pi SDK application → private pipes → standalone.py
  extra hosts → native CLI         → stdio MCP     → server.py
  direct      → Python commands
                         ↓
              Session → Runtime → device hosts and workspace Python
                      → Recorder
```

## Boundaries

- The Python launcher resolves the workspace and chooses one application.
  Only standalone loads Node and the private Pi SDK bundle. The TypeScript
  and JavaScript in `src/kinex_cli/pi/` bind Pi sessions, controls, dialogs,
  views and SDK events to a single Python child. Each workspace owns that
  child across same-directory session switches and reloads.
  `extension.mjs` binds lifecycle events, `tools.mjs` registers model tools
  and `commands.mjs` presents slash commands. Both use `render.ts` for display.
- `service.py` handles startup, teardown, attachments and evidence.
  `session.py` owns the request queue, cancellation and device operations.
  A stop bypasses the queue even during startup or an approval dialog.
- `tools.py` discovers and validates tools. `permissions.py` checks model
  requests against live workspace rules. Changes to tool sources or permission
  modes expire pending approvals and session grants. `commands.py` handles trusted operator input.
  Programs cannot initiate model calls.
- `context.py` shares workspace discovery and operation summaries across hosts.
  The launcher reads saved profiles once and resolves their interfaces in
  one call to the prepared workspace Python for external host instructions.
  Standalone reads live schemas from device handles.
  Only standalone tracks the previous snapshot and sends changed sections.
- Standalone supplies hidden live context and native short tool names.
  Pi owns compaction. A committed summary gets fresh facts before
  continuation. A failed refresh blocks work until a successful retry.
  Images cross the local pipe as paths and become bytes at the SDK.
- `server` owns MCP framing, elicitation and image blocks for external
  clients. Standalone refreshes tools at turn boundaries. MCP checks for
  changes on list requests and once a second while connected
  after the first listing. Only changes to tool definitions or bindings
  trigger `notifications/tools/list_changed`.
- `workspace.py` finds the nearest workspace, merges configuration and
  persists profiles. `resources.py` looks up skills, device guides and
  library modules in workspace, ancestor, user and built-in order.
  `library.py` resolves the import path and reads Python headers and docstrings
  without importing modules.
  `schemas.py` applies defaults after validation. `profiles.py` checks
  device constraints and frame graphs. `setup.py` checks graph dependencies,
  task selection and evidence.
- `environment` prepares the workspace interpreter only when required.
  `process` owns child groups and correlates requests on the newline dialog.
  `runtime` owns live handles separately from saved activation intent.
  `device_stop` bypasses the ordinary lock and reads those handles directly.
- `recording` drains the typed stream writers before device teardown.
  `control` exposes status, stop and recording to the local operator.
- `src/kinex` supplies the program API, ROS hosts and `lib/calibration`.
  The wheel places this tree under `kinex_cli/program` so a workspace interpreter
  can load it without adding the launcher’s site-packages to its search path.
- `src/kinex_cli/data` holds schemas, ROS interfaces, device guides and skills.
- `src/campaign` owns detached jobs, sandboxing, simulator leases, native
  evidence and reproducible evaluation. The two mode directories implement
  their own schedules, prompts and artifact gates.

The launcher and program use independent Python installations. Keep
`import kinex` inside the program environment and `import kinex_cli` inside
the launcher. No conversational state moves between hosts.

# Architecture

Kinex ships one Python distribution. The launcher runs `kinex_cli`. Robot
programs import `kinex` in a separate workspace interpreter.

```text
kinex
  ├─ Pi SDK terminal ───── private pipes ── hosts/standalone/bridge.py
  ├─ external host CLI ─── stdio MCP ────── hosts/external/mcp.py
  └─ direct commands ────────────────────── cli.py
                                                 │
                                   agent/session.py
                                                 │
                                   agent/dispatch.py
                                      ├─ setup/plan.py
                                      └─ core/runtime/ ── workspace Python
```

## Source map

Paths below are relative to [src/kinex_cli](../src/kinex_cli/).

| Directory | Responsibility |
| --- | --- |
| [core/workspace](../src/kinex_cli/core/workspace/) | Discover workspaces, validate profiles and schemas, find skills and inspect library source. |
| [core/runtime](../src/kinex_cli/core/runtime/) | Prepare Python and ROS, own child processes and live device handles, execute programs and record streams. |
| [setup](../src/kinex_cli/setup/) | Check plan dependencies, task selection and evidence. Share workflows, prompts and procedures across hosts. |
| [agent](../src/kinex_cli/agent/) | Manage sessions, permissions, tool discovery and dispatch, workspace context and operator controls. |
| [hosts](../src/kinex_cli/hosts/) | Launch the selected client and adapt its instructions, communication and native events. |
| [pi](../src/kinex_cli/pi/) | Bind the Pi SDK to the Python bridge. Terminal views live in `ui/` and session helpers in `session/`. |
| [campaigns](../src/kinex_cli/campaigns/) | Drive jobs, run isolated episodes and manage policy and skill versions. |
| [data](../src/kinex_cli/data/) | Ship schemas, shared prompts, environment templates, device guides, ROS interfaces and the flow viewer. |

`paths.py` locates resources in both a checkout and a wheel. The wheel places
[src/kinex](../src/kinex/) under `kinex_cli/program` so a workspace interpreter can
load the program API, ROS hosts and `lib/calibration` without adding the launcher's
site-packages to its search path.

## Dependency boundaries

Core owns robot operations independently of agent sessions and setup. Setup
uses core to inspect workspace evidence. The agent layer connects them. Host
adapters use the same agent implementation. [Architecture tests](../tests/test_architecture.py)
check these import boundaries and keep the two campaign modes independent.

Workspace resources resolve in workspace, ancestor, user and built-in order.
Library browsing reads Python signatures and docstrings without importing
modules. The runtime prepares the workspace interpreter lazily and keeps
live handles separate from saved activation intent.

## Requests and cancellation

- `agent/lifecycle.py` handles startup, teardown, attachments and evidence.
  `agent/session.py` serializes requests and handles cancellation.
  `device_stop` reaches live handles directly, even during startup or a
  pending approval. Recording drains before device teardown.
- `agent/tools.py` discovers and validates tools. `agent/permissions.py`
  checks model requests against live workspace rules. A tool source or
  permission mode change expires pending approvals and session grants.
  `agent/dispatch.py` executes validated calls. Programs cannot initiate model calls.
- `agent/commands.py` handles trusted operator input. `agent/control.py`
  exposes status, stop and recording to the local operator.

## Host behavior

`hosts/launch.py` starts the selected client and handles signals, timeouts and
results. Each host owns its sessions. `agent/context.py` provides the shared
workspace inventory and ROS operation descriptions.

- Standalone installs the pinned SDK through `hosts/standalone/sdk.py`.
  Each Pi workspace keeps a single Python child across same-directory
  session switches and reloads. `pi/extension.mjs` binds lifecycle events.
  `pi/tools.mjs` and `pi/commands.mjs` use `pi/ui/render.ts` for display.
  Images cross the private pipe as paths and become bytes at the SDK.
- Standalone reads live schemas from device handles and sends changed
  context sections. Pi owns compaction. After a committed summary the
  bridge refreshes facts before continuation. A failed refresh blocks
  work until a successful retry. Tools refresh at turn boundaries.
- External hosts share `hosts/external/instructions.py`. It reads saved
  profiles and resolves declared interfaces in one call to the prepared
  workspace Python. The Codex, Claude Code and Antigravity modules apply
  that initial snapshot using the client's own configuration mechanism.
- `hosts/external/mcp.py` handles MCP framing, elicitation and image blocks.
  It checks for tool changes on list requests and once a second after the
  first listing. Only changed definitions or bindings trigger
  `notifications/tools/list_changed`.

## Campaigns

`kinex code-as-policy` and `kinex code-as-skill` launch the same
`kinex_cli.campaigns` module. The driver starts detached jobs. Shared
`execution/` code manages sandboxes, simulator leases, sessions and evidence.
Each mode owns its schedules, prompts and artifact checks in `policy/` or
`skill/`. The on-disk campaign directories keep their CLI names.

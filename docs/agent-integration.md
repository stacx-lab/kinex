# Agent integration

| Host | How Kinex attaches |
| --- | --- |
| Pi | Kinex standalone owns the Pi SDK session and registers short tool names with a Python child. |
| Codex | Kinex registers a per-process MCP server, enables `mcp_tool_list_changed` and adds `mcp__kinex` to `features.code_mode.direct_only_tool_namespaces`. Codex exposes Kinex tool definitions directly and forwards image results automatically. Other namespaces retain their configured behavior. |
| Claude Code | `--mcp-config` carries inline JSON. The native tool search may defer schemas. |
| Antigravity | `agy` reads an isolated home overlay. It links to existing state and gets a temporary copy of the MCP configuration with Kinex added. The parent process removes the overlay on exit. |

See [tested host versions](../README.md#choose-a-host). Use `/login` in
standalone. Sign in through the external CLI for other hosts. In Antigravity, existing
files and directories linked through the overlay retain changes. New files
written directly to an isolated directory may disappear on exit. The project
directory remains the real working directory.

## Robot context

Standalone updates its hidden context as the robot changes. For external
hosts the Python launcher builds one `<kinex_context>` block from the
workspace files before starting the client. It includes the robotics
guidance alongside the block in the host's native instructions.

- Codex receives `developer_instructions` with any existing text from
  the user configuration followed by the Kinex prompt.
- Claude Code receives `--append-system-prompt`.
- Antigravity receives temporary `always_on` rules in the isolated home.
  The host's combined rules budget applies.

The block includes Python paths and readiness. For typed operations the
launcher runs `python -P -m kinex.common.interfaces` once in the prepared
workspace environment with its ROS overlays. This supplies `interfaces`
and nested `types` even for unloaded devices. Missing definitions appear in
`problems`. An unprepared workspace keeps the operation descriptions and
type names. The launcher never installs packages or connects to devices.

The MCP process owns device startup and execution. It provides no
context tool or updates in tool results.
Resuming a conversation can reuse its original instructions. Start a new
conversation for a fresh inventory, or use the device and library tools
to query current state. Running a bare stdio server skips prompt injection.

## Permissions

Use trusted workspaces. Resolving interfaces runs the workspace interpreter
and its setup scripts. Starting a profile can run its node sources. Python
execution is general code execution. Native shell access has the same
filesystem and ROS access as the user running the agent.

Kinex respects the host's tool approval UI. Pi adds confirmation for programs,
custom Python tools, lifecycle changes and recording. A headless Pi job needs
an invocation grant or a workspace allowance for these operations. The same checks protect shell, write and edit actions. Direct
stdio clients can answer MCP elicitation when supported.

```json
{"permission":{"python_tool":"ask","device_act":"deny","profile_write":"allow"}}
```

Use `--allow python_tool` to grant a particular permission for one launch.
`--auto` grants Kinex permissions for that invocation. Explicit workspace
denials remain in effect. An explicit `ask` requires a grant or MCP
elicitation. Missing approval fails the request. A native host may still
review a tool call, including when Kinex runs with `--auto`. The other
rule names are `device_read`, `record` and
`setup_plan`. Direct program and control commands are operator actions.

Stop uses a separate path with no model approval or profile refresh. Use
`kinex control stop` from a second terminal to bypass a busy agent.
With no device name, this command and standalone’s `/stop` also interrupt
startup, pending approvals and programs that have yet to command a device.
Host permissions and the control socket are software controls. Always keep
the hardware safety system available.

## Recording

A selected device must already be active. A world device supplies the clock.
An operator recording can run without exposing any model recording tool.
The model sees `record` only with `--enable-recording`. Quota is set by
`record.max_mb` in `kinex.json` and defaults to 4096.

Each capture owns a folder in `.kinex/recordings` with a manifest,
a timeline, profile snapshots, per-device streams and a shared clock and TF
bag. A snapshot records the returned files and structured data. Unloading
a device drains its stream. Normal shutdown closes the remaining writers
before releasing device hosts. Native chat logs stay with their host.

# Commands

| Command | Purpose |
| --- | --- |
| `kinex [--host pi\|codex\|claude\|antigravity] [prompt]` | Open standalone (default) or launch the selected client in the current workspace |
| `kinex run [options] "prompt"` or `kinex -p "prompt"` | Run one headless task |
| `kinex --continue` | Resume the selected host's latest session |
| `kinex --session ID` | Resume by native identifier. Pi accepts a session path |
| `kinex doctor` | Show available executables, workspace and environment readiness |
| `kinex devices` | Inspect activation intent without connecting to hardware |
| `kinex prepare` | Install a missing environment or rebuild changed ROS interfaces |
| `kinex exec [--timeout S] FILE [KEY=VALUE ...] [-- ARGS...]` | Run a saved program with typed arguments and optional argv |
| `kinex control instances` | List live control sockets for this workspace |
| `kinex control status [--instance ID]` | Check readiness and current capture |
| `kinex control stop [DEVICE] [--instance ID]` | Interrupt the program and call the selected stop services |
| `kinex control record start arm=10 camera.image=5:bag` | Start recording on a running instance |
| `kinex control record snap arm camera` | Save selected observations |
| `kinex control record status` or `kinex control record stop` | Inspect or drain the recording |
| `kinex code-as-policy` and `kinex code-as-skill` | Show campaign commands |

Use `--workspace DIR` to target a directory explicitly. Supply
`--instance ID` when multiple instances are running. A unique prefix works.
Kinex starts `kinex mcp` automatically for Codex, Claude Code and Antigravity.
Standalone registers tools directly with the Pi SDK.

`--model` and `--thinking` use the selected host's model and effort names.
In headless mode `--mode json` forwards native events. Use `--timeout S` to bound a headless task. Use the agent directly
for account management. The agent's own session selection and retention
rules apply.

`--record arm=10 --record camera.image=5:bag` starts an operator recording
at launch. `--enable-recording` independently makes the recording tool
available to the model. See [permissions](agent-integration.md#permissions).

## Standalone terminal

Use `kinex` or `kinex --host pi`. Choose a model with `/login` and
`/model`. Use `/new`, `/resume`, `/compact`, `/reload` and `/export`
as in Pi. From a shell, `kinex --resume` opens the selector and
`kinex --export SESSION [output.html]` renders a saved session offline.
Use `--mode json` with `run` for Pi events.

| Command | Behavior |
| --- | --- |
| `/mode ask`, `/mode auto`, `/mode yolo` | Ask for permissions, auto-approve while keeping questions, or also suppress questions |
| `/devices`, `/ping DEVICE`, `/load DEVICE`, `/unload DEVICE` | Inspect or change devices. Use `all` for the group |
| `/stop [DEVICE]` | Interrupt the turn and stop selected actuators |
| `/exec [--timeout S] FILE [key=value ...]` | Run a saved program directly. A JSON object may replace the key-value pairs |
| `/lib [module.function]`, `/visualize FILE[:function] [output.html]` | Inspect code or draw a flow chart |
| `/record start arm=10`, `/record snap arm`, `/record status`, `/record stop` | Record directly without enabling model access |
| `/register TYPE`, `/onboarding [goal]`, `/calibrate [scope]` | Start a workflow with the model |
| `/unregister DEVICE` | Confirm, unload and remove the local device directory |

Tool headings use the existing `description` parameter. Ctrl+O toggles
the full input and result. Escape cancels a pending command.

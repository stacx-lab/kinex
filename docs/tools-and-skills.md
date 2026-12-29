# Tools and skills

Standalone supplies live robot context automatically. Codex, Claude Code
and Antigravity receive a startup snapshot of declared devices, operations,
skills, guide directories, programs and library modules. Its `loaded` flag
records the saved preference. Use `device` with action `status` to check
readiness and `kinex.device(name).describe()` in `exec` for operation details.
Clients may prefix each tool with the MCP server name.

- `skill` returns the body of `SKILL.md` inside `<skill_content>` followed by
  its base directory. Frontmatter is optional. The folder name supplies
  a missing name, and the nearest matching skill wins. On MCP hosts,
  `workflow` takes a name from `register`, `onboarding` and `calibrate`,
  plus an optional objective.
- `device` takes `deviceID` and one action from `load`, `unload` and
  `status`. `device_stop` accepts a device name or stops every active
  device with a stop endpoint. It interrupts a program only if that program
  commanded a selected device. The reply for each device includes its
  acknowledgment or error, plus `behavior` and `affected_devices` when
  declared in the loaded profile.
- `profile_write` merges profile facts. `setup_plan` manages task
  prerequisites and calibration evidence.
- `lib` lists functions and their source locations. `exec` runs one
  complete program. `record` requires explicit opt-in.

## Checking a device

Call the `device` tool with `action` set to `status`. The call reads the
profile and checks the live device handle. It does not start the device.
`loaded` is the saved activation intent. Check `ready` for live availability.

For a running RoboDojo arm, send `{"deviceID":"left_arm","action":"status"}`.

```json
{"loaded":true,"ready":true,"type":"joint","operations":["joint_state","joint_target","pose_state","stop"]}
```

For a newly registered sensor without operations, send
`{"deviceID":"parity_sensor","action":"status"}`.

```json
{"loaded":false,"ready":false,"type":"other","operations":[]}
```

## Running with exec

Supply either source in `python` or a saved program in `file`.
`args` is a mapping and `argv` contains command-line strings. The default
timeout is 120 seconds. Use `kinex.finish(result, file=[...])` to return data
and ordered images. Ask the agent to inspect images and run a follow-up
program when a decision needs model judgment.

## Programs and the library (exec and lib)

Store programs in `.kinex/programs/` and reusable functions in
`.kinex/lib/`. Use `from kinex.lib.tabletop import grasp` for a function
in `lib/tabletop.py`. Lookup checks the nearest workspace, ancestors,
the user configuration directory and bundled assets in order.

Browse with `lib` before writing a program. Every successful lookup returns
`node` and `problems`. Browsing reads source without running it.

| Tool arguments | Contents of `node` |
|---|---|
| `{}` | Modules with their origins and one-line summaries |
| `{"path":"images"}` | Module docstring, child modules and public function names |
| `{"path":"images.camera_frame"}` | `async def camera_frame(camera, timeout_s=None, eye=None)`, docstring, source file and line |

A function shown as `async def` requires `await`. Check `problems` for
invalid file names, parse failures and collisions between modules and functions.
When a function shares a name with a child module, the module wins.

## Custom tools

A workspace tool is a pair of files. Put its description and input schema in
`.kinex/tools/measure.json`.

```json
{"description":"Double a distance","inputSchema":{"type":"object","properties":{"mm":{"type":"number"}},"required":["mm"],"additionalProperties":false}}
```

Put its complete program in `.kinex/tools/measure.py`.

```python
from kinex import args, finish

finish(args()["mm"] * 2)
```

Discovery reads descriptors without importing code. Calls use the same
permissions and interpreter as `exec`. The first matching name wins.
Built-ins are reserved, including `record` when hidden. Standalone reports
collisions and legacy tool files in the context's `problems` section.

Standalone picks up additions, edits and removals before the next model
request. MCP sends `notifications/tools/list_changed` when the tool list
changes, independently of the startup snapshot. If the client still shows
an old list, pass the tool's Python file to `exec` with arguments matching
the JSON descriptor's `inputSchema`. The following call
returns a result of 14 in a workspace rooted at `/work`.

```json
{"file":"/work/.kinex/tools/measure.py","args":{"mm":7}}
```

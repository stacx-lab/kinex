# @kinex/core

Host-independent device management, ROS operations, Python execution and recording.
Setup procedures live in `@kinex/setup`; host/UI policy belongs to integrations.
See [ROS communication](../../docs/communication.md) for node factories, world
time, tf2, interface provisioning and invocation cleanup.

## Shared user commands

`/register`, `/unregister`, `/devices`, `/load`, `/unload`, `/ping`, `/stop` and
`/record` use trusted host APIs. Model calls use permission-checked tools. Python
cannot change device lifecycle or enable recording. New profiles remain unloaded
until explicit activation; load waits for readiness and unload releases only owned
resources. `/stop` also cancels running scripts that commanded a stopped device.

## Feature contributions

`coreContribution(runtime)` exports tools, commands, skills and stable instructions.
`composeContributions` combines independently owned packages and rejects duplicate
capabilities. Hosts own permissions, sessions, cancellation and compaction.

## Device calls and control

Each `.kinex/devices/<name>/profile.yaml` requires `type` and `description`.
Types are `world`, `joint`, `gripper`, `suction`, `locomotion`, `rgb`, `rgbd`,
`imu`, `force_torque`, `model` and the fallback `other`, which prescribes no facts
or operations. The description gives general identity, capabilities and
limitations. Top-level physical facts and explicit frames keep typed schema checks;
type does not imply an operation name or payload. Nodes own device connections.

`operations.<name>` requires its own `description`, transport, direction, endpoint
and ROS type. Describe only that operation: units, frames, timing, input/output
conventions, errors and effects. Both descriptions are required strings and may
be empty. `load`, `unload` and `status` are reserved host lifecycle actions. A
`stop` operation must be a `std_srvs/srv/Trigger` service; commanded actuators and
world waits require one. The `core.devices` context section lists every device
with operation descriptions and typed ROS interfaces. It omits the world's standard
clock services, which remain available through `device(name).describe()`.
For Json services and actions, the description defines the fields Python sees.

```python
from kinex import device, finish
sensor = device("sensor").describe()               # description and operations, loaded or not
sample = device("sensor").topic("sample").describe()  # one loaded operation and its interface
finish({"sensor": sensor, "sample": sample, "frames": device("sensor").profile["frames"]})
```

These calls never load a device or advance time; interfaces resolve from installed
definitions without ROS init.

The model `device` tool accepts `{deviceID, action}` with action `load`, `unload`,
`status` or `stop`; programs in exec read and command devices. Python reaches devices
only through `kinex.communication`.

For workflows a program imports `device` and `world`: a device's declared topics,
services and actions as asyncio operations, and world time. Commands are standard ROS messages;
sending is not arrival. Measure feedback to verify results. Use the world for time
and tf2 for stamped transforms. Free-form operations, including model inference,
use `custom_interfaces/srv/Json`: calling the service sends its keyword fields as one JSON
object and returns the decoded response. Cameras are `image` and, for rgbd, `depth`
topics; `lib.images.camera_frame(camera)` returns the current image and its equally
stamped depth without advancing world time. A program's operation requirements
are that program's explicit contract, never requirements of the device type.
Device type guides recommend ROS patterns; workspace descriptions define the
actual interface.

`await lib.frames.lookup_transform(target, source, stamp=None, timeout_s=5)` queries
Kinex-owned tf2 history without advancing world time and returns the pose of `source`
in `target`. Programs compute with NumPy arrays, scipy `RigidTransform` poses and
seconds; see [values](../../docs/communication.md#values). Browse the function library
with the `lib` tool; see [programs and the library](../../docs/tools-and-skills.md#programs-and-the-library-exec-and-lib).

### Feedback control with `exec`

Use bounded Python loops and finish with only selected results; cleanup follows
[commands and cleanup](../../docs/communication.md#commands-and-cleanup).
For example, wait until an arm settles, then attach two camera images:

```python
import asyncio
from kinex import device, finish, lib, world

async def main():
    state = device("arm").topic("joint_state")
    for step in range(50):
        sample = await state.next(timeout_s=2)
        if max(map(abs, sample.velocity)) < 0.005:
            break
        await world.wait(0.1)
    images = [(await lib.images.camera_frame(camera))[0] for camera in ("camera_wrist", "camera_scene")]
    finish({"steps": step + 1, "cameras": ["camera_wrist", "camera_scene"]}, file=images)

asyncio.run(main())
```

## Public runtime

- `tools.list()` returns input JSON schemas plus discovery problems; defaulted
  arguments remain optional for host validation. `tools.call()`
  finds the tool, scanning custom ones only for a name that is not builtin, validates
  arguments, checks permissions and returns normalized results; `tools.find()` only finds it.
- `skills.list()/load()` and `context()` provide discovered skills and robotics
  context (shared instructions, guide roots, skills, recording and Python
  environment) for the host's prompt, plus `lib`, the function library's top-level modules. Python
  context includes `library`, for shells that need an explicit `PYTHONPATH`, and
  `workspaceLibrary`, the workspace's `kinex.lib` root for `KINEX_LIB`. Core does
  not edit the host's system prompt.
- `devices.warmLoaded()` restores already-loaded devices once per runtime and returns
  activation handles after reserving their initialization lanes. Await each `ready`
  for completion; failures remain per device. Disposal cancels pending initialization.
- `python.status()/initialize()/prepare({signal})` inspect, seed and synchronize the
  separate `.kinex/python` project. Status is read-only; initialize installs nothing.
  The project may be absent. Default Python execution prepares it only when the
  environment is missing or its ROS receipt no longer matches the selected
  distribution and the core and configured interface sources; otherwise it runs directly, even if dependency
  declarations have changed. Explicit `prepare()` always synchronizes. Concurrent
  first use within a process waits for preparation; failed bootstraps can retry
  without accepting a partial environment.
  Preparation returns the interpreter and child-process environment.
- `devices.list()/load()/reload()/unload()/ping()` provide device lifecycle APIs,
  and `devices.operations()` lists each device's declared operations.
  Load/reload returns `{device, ready}`; await
  `ready` for background initialization. `devices.dispatch()` is a trusted operation API.
- `devices.templates()` discovers provisioning instances and type templates.
  `devices.unregister(name, signal?)` holds the device lifecycle fence through
  recording shutdown, deactivation and deletion. Attempt directories and setup plans
  are retained.
  Failed deactivation preserves device files. This trusted method
  does not prompt; the `/unregister` command confirms through its host.
- `profiles.writeManifest()/writeDevice()` write workspace state, validating with
  the existing schemas.
- `recording.start()/snap()/stop()/status()/recent()` manage topic bags and explicit
  snapshots. Start specs accept `{rate, operations?}` per device; the default is all
  declared topics. Rates cap outputs in world time, while commands, clock and TF
  remain unfiltered. See [recording](../../docs/agent-integration.md#recording).
- `subscribe()` observes device, tool execution and recording events and returns an
  unsubscribe function. Listeners run synchronously and must not throw or block.
- `observe()` accepts host message boundaries for recording attribution. Optional
  `host.exportTrace(sessionID, range)` supplies a host-specific transcript snapshot;
  without it, recording has no transcript dependency or delayed export wait.
- `dispose()` is idempotent. It cancels active tool/device calls, finalizes recordings,
  waits for transcript export and closes child processes, unloading the device hosts
  one at a time. Hosts must call it on workspace switch/shutdown. Custom tools must
  honor their abort signal.

Construction/import does not connect to hardware, write files, or install process
handlers. Each runtime owns its ROS hosts, running invocations,
observers, model cache and recorder. Separate runtime instances isolate in-memory
state even when device names match. Disk profiles remain shared when the directory
is shared; use separate workspaces for independent persistent state.
URDF parsing is shared within a runtime. Cancelling a caller releases its wait;
runtime disposal cancels the shared parser and releases its process.

Exported subpaths support internal Kinex consumers; the root runtime API is the
intended integration surface.

Onboarding and calibration use `createKinexSetup(runtime)` and
`setupContribution(setup)` from `@kinex/setup`. Core retains registration workflows
at `@kinex/core/workflows/index`, template discovery and unregister.

The core model tool `profile_write` writes workspace facts (`kind: robot`) and device
profiles (`kind: device`). It preserves validation, merge/replace semantics and
provenance. New devices remain unloaded; edits preserve activation intent. The trusted
profile API remains available for hosts. The tool requests `profile_write`
permission, whose core resolver default is `allow`; explicit rules and host
callbacks still apply.

`runtime.operation(fn, signal?)` tracks a trusted feature operation in the runtime's
scope and supplies a combined cancellation signal. `runtime.tools.execute(def, input,
invocation)` runs a feature tool through validation, permissions, cancellation and
recording attribution. These are trusted host composition APIs, not model tools.
Invocation permission/question callbacks take precedence over runtime host defaults.
`Def.recordingOrigin: "agent"` identifies direct device traffic for the recorder;
other tool traffic retains its tool name.

## Assets and discovery

Builtin type templates in `assets/builtin/device/templates` contain Setup guidance,
usually with recommended operations, and a Profile example. They explain how to
author descriptions, physical facts, operations and nodes, and supply no usage text
([device contracts](../../docs/devices.md#profiles)). Every template except `other`
ships a reference `node.py`; sensor and actuator nodes adapt an existing ROS driver
to the Kinex contract. The `grounding-dino`, `sam3` and `fastwam` bundles provision
model nodes. The stable prompt describes the workspace layout and directs agents to
runtime discovery; neither it nor context refresh and compaction inject catalogs.

Guide discovery preserves nearest-workspace/user/builtin precedence and searches
named bundles before type templates. Python discovery is inert; `.kinex/python`
is prepared lazily on approved execution or by explicit preparation. Nodes use
Kinex Python unless a device SDK needs a separate `runtime.interpreter`.

## Python scripting

Use `exec` to run a complete Python program with access to the active runtime.
Supply exactly one of:

- `python`: the program's source. Multiline source is passed directly, without
  shell syntax.
- `file`: the path of a saved program. Relative paths resolve from the runtime's
  working directory.

Both run as `__main__` with ordinary imports; a file also has `__file__` and
imports its sibling modules. Optional `description` supplies a short lowercase
label, such as `inspect arm state`, that hosts show as the call's subject;
standalone shows the highlighted source or the file beneath it.

```json
{"description": "describe the arm", "python": "from kinex import device, finish\nfinish(device(\"arm\").describe())"}
{"file": ".kinex/programs/pick_place.py", "args": {"object": "red block", "target": "blue pad"}}
{"file": "scripts/inspect.py", "argv": ["--samples", "10"]}
```

`args` defaults to `{}` and is read with `kinex.args()`; `argv` defaults to `[]`
and populates `sys.argv[1:]`. Execution lazily prepares and reuses Kinex's managed
Python; exec has no interpreter option. `timeout_s` defaults to 120 wall-clock
seconds. Programs share a Python runtime that stays up between them; stdin receives EOF. Owned
subprocesses are terminated when the invocation ends, including on success.

`kinex.finish(result=None, file=None)` ends the program and is the only way it
returns. The tool's result is `{output, result, file}`:

- `output` is bounded combined stdout/stderr; truncation is reported explicitly.
- `result` is what `finish` was given, as plain JSON: ROS messages, poses, NumPy
  values, dataclasses and tuples are converted and non-finite numbers become
  `null`. It is `null` without `finish`, including after `sys.exit(0)`.
- `file` lists the paths `finish` was given and is absent without them. An image
  message is saved as a PNG first. Those that are PNG, JPEG, GIF or WebP files
  are attached for the model, in order.

Images are files, never data: an image in `result` is an error, and printing a
path or returning base64 text attaches nothing. Include camera identities
alongside attached images.

Execution failures set the tool's error flag and return `error` in place of
`result`, retaining RPC `code` and `details` when present. An uncaught exception's
traceback appears once, in `error`, starting at the program; a program that exits
nonzero without one reports its code. Raw prints and subprocess output cannot be
interpreted as runtime messages. Invalid arguments use the standard tool
validation error result; permission denial propagates to the host.

One `python_tool` approval covers an invocation. Python reaches devices only through
`kinex.communication`; it cannot change device lifecycle or control recording. The
`kinex` root (`args`, `finish`, `device`, `world`, `subagent`, `profile`, `robot`, `pose`,
`seconds`, `plain`, `runtime`, `RPCError` and `OperationError`)
and `kinex.lib` form the exec API. A program attaches to the workspace's Python runtime,
where the loaded devices' operations are kept between programs; what it awaits binds to
its event loop and is released when it ends, so a
program runs one `asyncio.run(main())`; `kinex.communication.communication()` is for standalone
clients outside exec. `kinex.node` gives device nodes command routing, JSON
services and URDF link frames; `kinex.common` holds shared internals and
`kinex.host` the processes the runtime launches. Cleanup follows
[commands and cleanup](../../docs/communication.md#commands-and-cleanup). Request a
device's `stop` operation, for example in a `finally` block around a control loop,
when successful completion must stop motion.

Python startup uses a separate host RPC channel; ordinary script stdout/stderr
remain diagnostics. Importing the library outside exec is inert.
`device(name).describe()` and an operation's `describe()` give descriptions and ROS
interfaces for typed operations. For a Json service or action, use the fields in its description.
`await goal` returns the device result on success. If a device aborts or cancels a goal,
it raises `RPCError` and the program can still inspect `goal.status` and `goal.result`.
See [action outcomes](../../docs/communication.md#devices-in-a-program).

### Programs and the function library

A saved program is a file, by convention under `.kinex/programs`.
`/exec file.py name=value ...` runs one for the user without the model, and
`/visualize file.py` writes its
[flow chart](../../docs/tools-and-skills.md#flow-charts) as a self-contained page;
`flowChart(directory, target)` returns the same chart as data.

`kinex.lib` holds the functions programs share. It is one Python package whose
search path is the workspace's `.kinex/lib`, its ancestors', the global
configuration's, the runtime's `builtinLibRoots` (setup's calibration library) and
the builtin modules, in that order; `KINEX_LIB` carries all but the last to exec and
device nodes, and `KINEX_WORKSPACE` names the workspace's `.kinex`. Modules nest to any depth. Standard
imports work (`from kinex.lib.tabletop import grasp`), and `lib.tabletop.grasp`
loads modules on first use. Library functions take no scope parameter: they
import `device` and `world` from `kinex`. The `lib` tool and the `/lib` command return one node of
this tree per call, as `{node, problems}`: a module with its docstring, submodules
and function names, or a function with its signature, docstring, file and line.
They read source and never start Python. `await subagent(instruction, show={...})`
asks the host for a model's judgment and returns its reply as text; see
[subagents in programs](../../docs/tools-and-skills.md#subagents-in-programs).

For pure joint kinematics and trajectory planning in a program:

```python
arm = lib.kinematics.joint_model("arm")  # commanded joints, URDF FK and IK
# start/target: positions in URDF document order, in any sequence; goal_pose in any pose form.
target = arm.ik(goal_pose, start)
plan = lib.motion.trajectory(arm.joints, start, target, period_s=0.01, fraction=0.15)
```

`plan.actions` is an array of synchronized joint references, one row per sample,
and `plan.duration_s` their planned duration. These functions perform no device I/O. Programs obtain measured
positions, encode and submit the plan through the declared command operation,
such as a `JointTrajectory` on `joint_target`, wait on the world clock and
verify arrival. For timestamped
points, sample `i` (starting at 1) occurs at `i * plan.duration_s / len(plan.actions)`.

## Development

Run `npm run build`, `npm run test:core`, or the complete `npm run check` from the
repository root. Tests use explicit protocol-host fixtures; native ROS integration
checks verify actual topics, services, world timing, recording and tf2 separately.

## License

Apache-2.0. See [LICENSE](LICENSE).

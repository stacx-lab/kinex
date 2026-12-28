# Kinex program API and device hosts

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
world waits require one. Standalone context lists every device with
operation descriptions and typed ROS interfaces. It omits the world's standard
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
or `status`. The separate `device_stop` tool cancels a running program if it
commanded a selected device. Programs in exec read and command devices
through `kinex.communication`.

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
seconds; see [values](./communication.md#values). Browse the function library
with the `lib` tool; see [programs and the library](./tools-and-skills.md#programs-and-the-library-exec-and-lib).

### Feedback control with `exec`

Use bounded Python loops and finish with only selected results; cleanup follows
[commands and cleanup](./communication.md#commands-and-cleanup).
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

## Assets and discovery

Builtin type templates in `src/kinex_cli/data/device/templates` contain Setup guidance,
usually with recommended operations, and a Profile example. They explain how to
author descriptions, physical facts, operations and nodes, and supply no usage text
([device contracts](./devices.md#profiles)). Every template except `other`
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
`kinex` root (`args`, `finish`, `device`, `world`, `profile`, `robot`, `pose`,
`seconds`, `plain`, `runtime`, `RPCError` and `OperationError`)
and `kinex.lib` form the exec API. A program attaches to the workspace's Python runtime,
where the loaded devices' operations are kept between programs; what it awaits binds to
its event loop and is released when it ends, so a
program runs one `asyncio.run(main())`; `kinex.communication.communication()` is for standalone
clients outside exec. `kinex.node` gives device nodes command routing, JSON
services and URDF link frames; `kinex.common` holds shared internals and
`kinex.host` the processes the runtime launches. Cleanup follows
[commands and cleanup](./communication.md#commands-and-cleanup). Request a
device's `stop` operation, for example in a `finally` block around a control loop,
when successful completion must stop motion.

Python startup uses a separate host RPC channel; ordinary script stdout/stderr
remain diagnostics. Importing the library outside exec is inert.
`device(name).describe()` and an operation's `describe()` give descriptions and ROS
interfaces for typed operations. For a Json service or action, use the fields in its description.
`await goal` returns the device result on success. If a device aborts or cancels a goal,
it raises `RPCError` and the program can still inspect `goal.status` and `goal.result`.
See [action outcomes](./communication.md#devices-in-a-program).

### Programs and the function library

A saved program is a file, by convention under `.kinex/programs`.
`kinex exec file.py name=value` runs a saved program without a model.

`kinex.lib` holds the functions programs share. Kinex searches the nearest
workspace's `.kinex/lib`, ancestor workspaces, the user's library, then the
built-in modules including calibration. `KINEX_LIB` lists the workspace and
user roots for exec programs and device nodes. `KINEX_WORKSPACE` names the
workspace's `.kinex` directory. Modules nest to any depth. Standard
imports work (`from kinex.lib.tabletop import grasp`), and `lib.tabletop.grasp`
loads modules on first use. Library functions take no scope parameter: they
import `device` and `world` from `kinex`. The `lib` tool reads one module or function at a time.
Use `finish(file=...)` for an image that needs model judgment.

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

## License

Apache-2.0. See [LICENSE](../LICENSE).

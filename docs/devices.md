# Device contracts

Devices bind named ROS topic/service/action operations to hardware, simulators or model
services. Core owns lifecycle, protocol execution and recording; setup owns
onboarding and calibration. See [communication](communication.md) for the wire
contract and Python API.

## Types

Builtin types are world, joint, gripper, suction, locomotion, rgb, rgbd, imu,
force_torque, model and other. Arms, lifts and dexterous hands are joint devices;
wheeled bases, quadrupeds and humanoid walking controllers are locomotion devices.
Their schemas validate physical facts, model structure, calibration and frames.
Each type guide recommends operation names and semantics for onboarding; Kinex
does not enforce them. `other` is the fallback when no type fits: it prescribes
no facts or operations, and its frames are optional for devices without spatial
meaning.

## Profiles

Each device lives at `.kinex/devices/<name>/profile.yaml` alongside owned node
sources and models. `description` is required and describes the device generally.
Each `operations.<name>.description` is also required and describes that operation
only: payload conventions, units, frames, timing, conditions and effects. Empty
strings are allowed; absent descriptions are invalid. Do not invent unknown facts.

`runtime` declares domain, namespace, optional SDK interpreter/overlays, owned
node factories, the snapshot `observation` and readiness timeout. `operations`
declares topic/service/action transport, direction, endpoint, ROS type, QoS and timeout.
Physical facts (`model`, `limits`, `color`, `frames`, etc.) are top-level fields
with typed validation. One device-level `source`, `method` and `calibrated_at`
record covers calibration. `loaded` is lifecycle intent; status reports live
readiness. Unknown facts use `???`; null has only the schema-defined meaning.

A device is ready when it is loaded and its nodes answer. Kinex keeps no measure of
profile completeness: an uncalibrated camera still shows the scene, and each
operation or procedure checks the facts it needs. Every workspace requires a world
device.

Builtin DEVICE.md files are setup templates with profile examples; most ship
reference nodes beside them. They help authors write device/operation
descriptions and register nodes. They have no usage section, and no type or
instance usage text enters runtime context. The `core.devices` section includes
device descriptions and operations except the world's standard `now`, `wait` and
`stop` services. Put world-specific behavior in the device description.
`device(name).describe()` lists all operations even on unloaded profiles.
Descriptions, device catalogs and load state can change without affecting the
stable prompt prefix.

### Frames and poses

Every spatial device declares `frames.base`. Each frame explicitly names its
parent as `device:frame`; `parent: null` makes it an independent root and its
transform values must be null (inapplicable). Omitting `parent` is invalid, including when the
parent would be the device's own base. For example:

```yaml
frames:
  base:
    parent: world:base
    translation_m: [0, 0, 0]
    rotation_xyzw: [0, 0, 0, 1]
  tcp:
    parent: arm:flange
    translation_m: [0, 0, 0.1]
    rotation_xyzw: [0, 0, 0, 1]
```

Non-root ??? transform components mean unknown, never identity. Kinex publishes
complete fixed edges to tf2. Joint and gripper geometry is a URDF: `model.base_link`
is the device base, and each link below it is a device frame named by the link,
which Kinex publishes from measured `joint_state`, mimic joints included, while
the device is loaded. Profile frames may use a link as a parent but must not reuse its
name. References must exist and be acyclic. ROS IDs use `device/frame`;
`lib.frames.lookup_transform` accepts these IDs or qualified `device:frame`
references. Query at observation stamps. Simulator nodes supply measurements and
state; they do not own Kinex frame publication.

Camera projection and distortion are profile `color`/`depth` facts or come from
the camera node's geometry services, never TF.
Distortion metadata accepts arbitrary model names and JSON parameters. Core
interprets only explicitly undistorted pinhole geometry. Distorted geometry uses
camera-node geometry, unproject and project JSON services backed by SDK/OpenCV.
SDK calibration snapshots are optional. Calibration stays immutable while loaded;
service descriptors identify the active calibration. Raw pixels remain unchanged.
Distorted FOV is supplied or unknown, not calculated during parsing.

Native RGB-D profiles declare `color` and `depth` frames and resolve
depth-to-color geometry through tf2. RGB profiles state `layout: mono` or
`layout: stereo`; stereo profiles declare `left` and `right` geometry instead of
`color`, plus `frames.left` and `frames.right` optical frames chained `base` ->
reference eye -> other eye, where `base` carries the mount.
Model devices have no frames.
Calibration procedures write top-level facts and `frames.<name>`.

## Nodes

A device may own multiple node factories or bind a subset of a shared node's
operations. Empty `runtime.nodes` binds external endpoints; it does not create an
implicit mock. Factories receive `(profile, context)` and return owned rclpy nodes.
Relay implementation lives in node source, not the public operation catalog.
Nodes take their ROS names from `kinex.node.node_name(profile)`. Reference nodes
read vendor topics with sensor-data QoS, which matches publishers of any
reliability and durability; Kinex operations keep their declared QoS.

### Transport and lifecycle

`load`, `unload`, `status` are reserved host operations. Load waits for readiness,
status observes, and unload stops/reclaims owned resources. Definition changes
require unload, validation and reload. Discovery never initializes Python or ROS.
Agent device calls require host permission; Python cannot change lifecycle.
Normal operations never restart a failed node. Stop/disposal never kill borrowed
services.

### Motion and stop

Commands are standard ROS messages; a node validates each before replacing the
active command and logs rejections. Sending is distinct from measured arrival.
An action is a command with an end: its goal is accepted, runs as world time passes and
finishes with a result, such as a `control_msgs/action/FollowJointTrajectory` whose
goal a joint device reaches at its own pace, or a free-form
`custom_interfaces/action/Json` whose description defines the fields of its goal,
feedback and result. A device executes one goal at a time; a
newer goal or command, a stop or a cancel ends it.

Describe when the goal succeeds and which measurements tell the caller what happened.
A Json action server calls `handle.succeed()` on success. If execution fails, call
`handle.abort()` and put the reason in `Json.Result.message`. On an accepted cancellation,
call `handle.canceled()` once cancellation is complete. Return the result fields as a
JSON object in `Json.Result.response` in all three cases. Kinex uses the ROS status
to decide whether `await goal` raises. The separate Json service uses `response.success`.

Anything that moves declares a `stop`, which must be a `std_srvs/srv/Trigger`
service; validation requires one for joint, gripper, suction and locomotion
devices with command topics or actions and for worlds, whose waits it cancels. Abort, timeout and failure
stop the devices an invocation commanded; successful completion need not stop
motion, and scripts call a device's `stop` explicitly when it should. Host stop is
available without approval and cancels invocations commanding the device.
Physical stop behavior and scope must be documented on the device's stop
operation; actuator profiles also record them as `stop.behavior` (`hold`, `halt`
or `controller_emergency_stop`) and `stop.affected_devices`, which includes the
device itself. A gripper's `hold` keeps its applied grip target, never the measured
aperture.

### Observations and recording

Operations retain typed payloads and acquisition stamps. Recording subscribes to
selected declared topics, each at its own rate, and saves color images as video,
everything else in rosbag2, and world time and TF once for the domain. It never
advances time. Explicit snapshots read `runtime.observation`; a camera without one reads its
image and, for rgbd, the equally stamped depth; stereo returns `left_file`,
`right_file` and each eye's stamp and frame. Other devices fall back to
their first joint state or image output. Recorder deactivation precedes
device unload; disposal finalizes recordings. Model recording is opt-in.

## World: time and geometry

Every workspace requires one world device per ROS domain. It keeps the time of
device nodes, tf2 lookup and recording, on the domain's `/clock`, and declares the
same three operations in every world, with the same descriptions: `now`, the world's
time and the time budget; `wait`, which waits seconds of world time and which a world
that executes goals ends when one of them ends; and the `stop` that cancels a pending
wait. A world admits one wait at a time and has no reset. Physical workspaces
copy the template node, where time is system time; a simulator, such as one run by
[kinex-sim](https://github.com/stacx-lab/kinex-sim), serves the same operations from
its own clock. A profile does not say which it is: whether time passes by itself or
only during a wait changes nothing a program writes. Bounds and surfaces are
informational facts. Workflow loops use world time rather than a simulator-specific
timer.

`now` reports the time budget as `used_s` and `max_s`, seconds of world time consumed
and allowed, `max_s` infinite without a limit. Only stepped time is the agent's to
spend, so the real world and a simulator running in real time report NaN for both, no
budget. Consumption may include initialization; Kinex reports the budget as supplied,
without inferring it from the clock, enforcing it or changing control behavior.

The name is shared but the scope differs. kinex-sim's `world` is a ROS node that
runs the whole simulated environment and hosts every device's endpoints. Kinex's
world device covers only its time operations (`world/now`, `world/wait` and
`world/stop`); arms, grippers and cameras on the same node are separate Kinex
devices.

## Models: inference as a device

Persistent inference services are `model` devices; detection, segmentation and
policies are models too. The type prescribes no operations or payloads: model
operations are `custom_interfaces/srv/Json` services exchanging JSON objects, and
each operation description defines their fields, coordinates and limitations.
Images pass as file paths. Profiles record family, artifacts and `compute`
placement. Load places the model and unload releases it with the device process.

## Joints and end effectors

A joint device commands the URDF's independent movable joints in document order,
with strict or native limit handling; `lib.kinematics.joint_model` computes FK and IK
from the URDF. `tip_links` lists the links that end its chains, such as an arm's
flange or a hand's fingertips; FK and IK default to a single tip. A gripper's
`grip` names the actuated joint with its open and closed positions, and
`frames.tcp` is the grasp point with +z approach; its stop keeps the applied grip
target, so it never releases a held object, and an open target releases. A suction tool
has no URDF: `vacuum` says whether it switches on and off or accepts a level,
`frames.tcp` is the cup contact centre, and its stop never releases a held object.
Guides recommend a `sensor_msgs/msg/JointState` `joint_state` for joint devices
and a `std_msgs/msg/Float64` `target` with a `std_msgs/msg/Bool` `grasped` for end
effectors. No typed fact implies a mandatory operation or supplies a default
payload.

Joint devices take joint targets, pose targets or both, as their controller
supports. A `trajectory_msgs/msg/JointTrajectory` `joint_target` commands the
joints. A `trajectory_msgs/msg/MultiDOFJointTrajectory` `pose_target` commands
tip link poses in `<device>/base` and reuses the controller's own Cartesian
control instead of Kinex IK; a tip whose orientation the controller does not track
ignores the rotation. With both, the latest command of either kind replaces the
active one. Reachability stays with the controller, and an optional
`sensor_msgs/msg/MultiDOFJointState` `pose_state` reports the tip poses it measures.

## Locomotion

A locomotion device declares its commandable body `velocity` axes, optional
`posture` offsets from the nominal stance, `strict` or `native` limits and its
`modes`: a state machine in which each mode lists the operations it accepts and
the modes it can be commanded to. Velocity follows the latest twist until a
watchdog timeout in world time, so callers re-send it; posture and mode commands
persist; a stop zeroes velocity without leaving the mode. Mode-specific inputs are
ordinary operations, JSON `std_msgs/msg/String` topics when they move the body.
Devices remain unlocalized roots: odometry drifts and is never a global pose.

## Cameras and sensors

Cameras publish `image` (`rgb8`) and, for rgbd, `depth` (`16UC1` in
`scale_m_per_unit`, 0 for missing samples) from one acquisition with equal stamps,
in calibrated optical frames. Readers subscribe and take the next frame; where
world time rests between waits, a camera sends its current frame to each new
subscriber with reliable QoS and repeats it while subscribed, so a read never needs
time to pass. A stereo rgb camera
publishes `left_image` and `right_image` in `<device>/left` and `<device>/right`
instead of `image`; each
keeps its own stamp, and a paired read does not imply hardware synchronization. IMU
and force/torque nodes publish
`sensor_msgs/msg/Imu` or `geometry_msgs/msg/WrenchStamped` in `<device>/base`
with the profile `bias` already subtracted, so consumers never correct samples;
unmeasured axes are NaN, never 0. An optional force/torque `zero` service
re-zeros at the current load until unload without changing the profile.

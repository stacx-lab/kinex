---
name: verify-base-interface
description: Establish missing base control and feedback conventions for a task, without requiring a full mobility calibration.
---

# Verify base interface

Bind `base` to a locomotion device. Read the core locomotion guide and actual SDK
or simulator metadata. Reuse existing verified conventions. Select only facts
needed by the task: modes and transitions, accepted operations, command frame,
axis signs, units, odometry frames, body measurements, stop scope, or moving
attachment frames. Use the world device for time and waiting; do not add a
clock-type label to feedback.

Archive the source of each fact. Preserve normalized command units where the
interface declares them; a normalized value does not imply metres per second.
Locomotion bodies are unlocalized roots; odometry drifts and is never a global
pose. Use explicit frame estimates when needed; do not create a fixed world mount.
Verify parent-relative local frame measurements. A wheeled base need not expose
posture; quadruped and humanoid modes can expose it without raw leg-joint control.

For live verification prepare the device node, load explicitly, then check its
status and read fresh data in exec. Interface inspection itself never commands motion. If a fact
requires movement, use a narrowly scoped motion/posture procedure. Fix proven
conversion or frame-mapping errors in the device node, reload through core lifecycle,
and verify the corrected output. Do not silently tune the controller.

Evaluate the relevant exact assertions with `lib.calibration.base.verify`, naming
only the required checks. Persist verified profile facts and record only the
resolved plan node. Do not turn all possible interface checks into a
mandatory prerequisite for every task.

See [procedure.json](procedure.json) for machine-readable roles and field coverage.

---
name: other
type: other
description: Fallback for a device no builtin type fits; it prescribes no facts or operations.
---

## Setup

Use this type only when no builtin type fits; a device that matches one, even
partly, belongs to that type. It has no typed facts or recommended operations:
`description` says what the device is and does, and each operation's `description`
is its whole contract: payload fields, units, frames, timing, preconditions and
side effects.

Prefer standard ROS interfaces such as `std_srvs/srv/Trigger` or `SetBool` for
services and `std_msgs` for simple values. For free-form requests, use
`custom_interfaces/srv/Json` for a service or `custom_interfaces/action/Json` for
a goal that runs as world time passes. A device that moves anything declares a
`stop` service of type `std_srvs/srv/Trigger`.

For a Json action, describe when it succeeds and which measurements it returns.
Call `handle.succeed()` on success, `handle.abort()` on failure or `handle.canceled()`
after completing an accepted cancellation. Return a JSON object in `result.response`
and put the reason for a failure in `result.message`. Only the Json service sets
`success`.

Frames are optional. Omit them for a device without spatial meaning, such as a
PLC, a light or a web service; otherwise declare `frames.base` and calibrated
frames as for any spatial device.

### Profile

```yaml
name: other
type: other
loaded: false
description: ''
runtime:
  nodes: []
operations: {}
```

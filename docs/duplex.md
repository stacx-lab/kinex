# Duplex mode

`kinex --duplex` adds streaming and a fast decision loop to the usual
[inline Python](tools-and-skills.md#running-with-exec). Try it in a simulator
first. A statement can take effect before you see the rest of the program.
Use the robot's emergency stop when needed. Kinex has no hard real-time guarantee.

## Streaming

Use one `exec` per turn with just `python`. The flag grants no permissions.
In approval mode, choose **Allow for this session** on a complete call to
enable streaming on subsequent turns. Automatic approval modes also qualify.

Early execution requires a tool ID and argument deltas from Pi's
`openai-completions`, `openai-responses` or `openai-codex-responses` API.
Other providers, extra approval or message rewriting hooks, and standalone
scripts wait for the complete call.

Python waits for complete logical lines. Compound statements wait until
another top-level statement rules out further branches or the call ends.
Pi joins the running call by ID. Changed arguments or a truncated stream
after dispatch stop the call without replaying its effects.

## Two independent decisions

A user message during generation or inline execution takes priority over any
camera check. Kinex holds new output and freezes new Python statements and
device sends while deciding. Already issued commands follow device semantics.
Camera checks run in the background and never freeze execution while waiting.

Luna answers one question per active process in a single request. Should
generation stop? Should inline Python stop, including its queued statements?

| Stop generation | Stop exec | What happens |
| --- | --- | --- |
| No | No | Keep generating and executing. |
| Yes | No | End the response. Run already submitted complete statements and discard the unfinished tail. |
| No | Yes | Interrupt Python. Keep the rest of the generated call in the transcript without executing it. |
| Yes | Yes | End the response and interrupt Python. Discard all pending actions. |

For example, changing the destination while the gripper closes can stop
generation alone if the submitted code contains only the grasp. If it already
contains the old placement, stopping generation alone would still allow the
placement. The judge must also interrupt execution to discard that code.

Before an exec starts, a generation cut produces no tool call. Once Python
has started, Pi keeps one call and its original ID. When only generation is
cut, the normal Python result also includes `"generation": "interrupted"`
and `executedThroughLine` (one-based, 0 if none). An unfinished suite stays
unexecuted even if it would compile at EOF. Python errors remain visible.

When execution is interrupted, its result contains only the location, such
as `interrupted at line 3` or `interrupted after line 2`. A stuck runtime
can be discarded after one second, returning just `interrupted`. A returned
statement does not establish physical completion. The next call can inspect
fresh feedback. Pi delivers user corrections separately. Neither camera
images from the monitor nor judge answers enter the main model's history.

`/stop` and explicit stop phrases such as `停` or `stop now` bypass Luna.
During inline execution Kinex cancels both processes, requests a device stop
and waits for the next user prompt. Device stop failures remain visible.

## Camera checks and data sharing

With `--duplex` and `OPENAI_API_KEY`, the default judge sends task and
source excerpts, execution progress, the new user message when present,
and available camera frames to OpenAI's Decisions API using `gpt-6-luna`.
This applies even with a different main provider. Embedders can supply
a custom `judge` to `createApplication`.

During an approved inline exec, the host samples loaded output image topics
every 500 ms using its own depth-one ROS subscriptions. It includes new
`rgb8`, `bgr8` and `mono8` images, labeled by device and operation, as JPEGs
up to 512 pixels on each side. The judge can compare the current sample with
the previous one. The monitor writes no recordings and never advances a
simulator. No fresh frames, no camera request. A busy judge skips ticks.
Changing execution lines invalidates a pending camera decision.

Missing credentials disable the default camera monitor. For a user correction,
a missing key, error, two-second timeout or uncertain answer stops the affected
process. A failed camera check leaves it running. Each answer needs confidence
of at least 0.8. A newer user message supersedes the previous decision.

## Verification

After `npm run build`, run `node --test test/duplex.test.mjs packages/core/test/duplex.test.mjs`.
For a [dedicated LIBERO simulator](../README.md#simulators) with prepared
Kinex Python, run the following in each of `stepped` and `realtime` modes.
The test moves the simulated gripper.

```sh
KINEX_DUPLEX_LIBERO=/path/to/libero node --test packages/core/test/duplex-sim.test.mjs
```

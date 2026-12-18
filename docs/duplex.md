# Duplex mode

`kinex --duplex` adds streaming and a fast decision loop to the usual
[inline Python](tools-and-skills.md#running-with-exec). Try it in a simulator
first. A statement can take effect before you see the rest of the program.
Use the robot's emergency stop when needed. Kinex has no hard real-time guarantee.

## Choosing the judge

By default `kinex --duplex` uses the OpenAI Decisions API with `gpt-6-luna`
and `OPENAI_API_KEY`. To use a regular vision model through Pi, select its
provider and model separately from the main model.

```sh
kinex --duplex --duplex-model openai-codex/gpt-6-luna
```

Choose a model available to your account. The regular judge uses the configured
Pi credentials for that provider. It uses the first camera sample as a baseline
and starts comparing on the second sample. New user messages are judged
immediately, even without images. Each request omits tools and conversation
history. The model selects one available action with a single digit. Usage is
recorded under `duplex`. In `createApplication`, set `duplex: true` and supply
either `duplexModel` or a custom `judge`.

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

## Interruption decisions

A user message during generation or inline execution takes priority over any
camera check. Kinex holds new output and freezes new Python statements and
device sends while deciding. Already issued commands follow device semantics.
Camera checks run in the background and never freeze execution while waiting.

The judge makes one choice from the actions available at the time. A custom
`judge` returns the same string values.

| Decision | What happens |
| --- | --- |
| `CONTINUE` | Keep all active work running. |
| `INTERRUPT_GENERATION` | Stop generation. Run submitted complete statements and discard the unfinished tail. |
| `INTERRUPT_EXEC` | Interrupt Python, discard pending actions and stop any ongoing generation. |

For example, when the user changes the destination, stop generation alone
if the submitted code contains only the grasp. If the old placement is
already queued, choose `INTERRUPT_EXEC` to cancel it.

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

After a judge interrupts execution, Python reports the location once the
program loop exits. The next model request can start while Python and the
host stop the devices. Kinex holds that response until both cleanups succeed.
If cleanup fails, Kinex discards the response and reports the failure. Explicit
stops still wait for cleanup and pause the agent.

`/stop` and explicit stop phrases such as `停` or `stop now` bypass the judge.
During inline execution Kinex cancels both processes, requests a device stop
and waits for the next user prompt. Device stop failures remain visible.

## Camera checks and data sharing

Both backends send task and code excerpts, execution progress, the new
user message when present and available camera images to the judge's provider.
The judge may use a different provider from the main model.

During an approved inline exec, the host samples loaded output image topics
at most twice per second using its own depth-one ROS subscriptions. After a slow
check, the host reads the latest frames as soon as the judge is ready. It
skips encoding and sending frames while the camera check runs. It includes new
`rgb8`, `bgr8` and `mono8` images, labeled by device and operation, as JPEGs
up to 512 pixels on each side. The judge can compare the current sample with
the first sample or the last one confirmed by a `CONTINUE` decision.
A failed check or a change of execution line while waiting invalidates the
decision and preserves that reference for the next comparison. The monitor
writes no recordings and never advances a simulator. Without fresh frames
it sends no camera request.

The default monitor stays off without an API key. A missing key, provider
error, two-second timeout or invalid response stops all active generation and
inline execution for a user correction. A failed camera check leaves both
running. The Decisions backend also rejects confidence below 0.8. A newer
user message supersedes the previous decision.

Checks start at least 500 ms apart. Inference may take longer. A change can
be missed if the statement ends before the response arrives or if a request
times out.

## Verification

After `npm run build`, run `node --test test/duplex.test.mjs packages/core/test/duplex.test.mjs`.
For a [dedicated LIBERO simulator](../README.md#simulators) with prepared
Kinex Python, run the following in each of `stepped` and `realtime` modes.
The test moves the simulated gripper.

```sh
KINEX_DUPLEX_LIBERO=/path/to/libero node --test packages/core/test/duplex-sim.test.mjs
```

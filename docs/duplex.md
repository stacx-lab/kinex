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

Use one `exec` per turn with `python` and optionally `description` or
`timeout_s`. A `timeout_s` that arrives after the source still applies,
counted from the start of the call. The flag grants no permissions.
In approval mode, choose **Allow for this session** on a complete call to
enable streaming on subsequent turns. Automatic approval modes also qualify.

Early execution requires a tool ID and argument deltas from Pi's
`openai-completions`, `openai-responses` or `openai-codex-responses` API.
Other providers, extra approval or message rewriting hooks, and standalone
scripts wait for the complete call.

Python runs one top-level block at a time, as an interactive interpreter
does: a simple statement once its logical line is complete, a compound
statement once another top-level statement rules out further branches or
the call ends. The block is the unit for freezing, the active code a judge
sees and the staleness of its answer. Inside a block Python runs
uninstrumented. Pi joins the running call by ID. A later tool call in the same
reply ends the reply with the running exec and is dropped. Other changed
arguments or a truncated stream after dispatch stop the call without
replaying its effects.

## Interruption decisions

A user message during generation or inline execution takes priority over any
camera check. Kinex holds new output and freezes the next top-level block and
every device send while deciding. Already issued commands follow device semantics.
Camera checks run in the background and never freeze execution while waiting.
Camera checks pair each view with the previous image from the same camera.
The built-in judges see the task (up to 500 characters from its beginning
and end) and up to 24 lines or 1,450 characters of Python starting at the
active block. Both visual backends use the same task-independent questions.
The task and program are input data. Duplex supplies no task procedures,
expected disturbances, coordinates or recovery functions.

For visual checks the Decisions backend asks both questions in one request.
First it checks for an environmental change beyond camera or robot motion.
Then it checks whether conditions required by the remaining work still hold.
A change probability of at least 0.75 and an invalid running or queued action
interrupt execution.
Expected, irrelevant or already handled changes keep the program running.
A change affecting only the unfinished plan can stop generation alone.
The model judges visual changes from paired images. There is no required
camera layout or pixel mask.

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

Before an exec starts, a generation cut produces no tool call: the reply
reads `Generation interrupted before execution.` Once Python has started, Pi keeps one call and its original ID. When only generation is
cut, the normal Python result also includes `"generation": "interrupted"`
and `executedThroughLine` (one-based, 0 if none). An unfinished suite stays
unexecuted even if it would compile at EOF. Python errors remain visible.

A judge interruption reports the location, for example `interrupted at line 3`
or `interrupted after line 2`.
`at` names the line, or lines of a multi-line call, where the running block
was stopped, taken from the block's own frame in the Python traceback: inside a
function the block called, the line of that call. `after` names the end of the
last completed block. After an interruption, verify what happened before
resuming.
Python that has not reported a location one second after the interruption is
stuck: Kinex discards its runtime, and with it the session's names, leaving no
location to report. Device cleanup after the location arrives has no such
bound. A returned
statement does not establish physical completion. The next call can inspect
fresh feedback. Judge answers never enter the main model's history.

What follows the interruption says why. After a user correction it is the
user's message. After a camera decision Kinex adds a user message, starting
with `Duplex camera update:`, with the latest frame of each camera, so the
model replans from the new view instead of looking again; a model without
image input gets the text alone. Pi sends it with the next request, after the
interrupted result or the stopped reply, and it starts that request. A reply
gets one such update. A decision to stop generation that arrives after its
reply ended still adds the message, after the result of what that reply ran:
the reference frames have moved on, so the change would not be seen again.

After a judge interrupts execution, Python reports the location once the
program loop exits. The next model request can start while Python and the
host stop the devices. Kinex holds that response until both cleanups succeed.
If cleanup fails, Kinex discards the response and reports the failure. Explicit
stops still wait for cleanup and pause the agent.

`/stop` and explicit stop phrases such as `停` or `stop now` bypass the judge.
During inline execution Kinex cancels both processes, requests a device stop
and waits for the next user prompt. Device stop failures remain visible.

## Camera checks and data sharing

Both backends send task and code excerpts and available camera images to
the judge's provider. User checks also include the new message, the running
block's line range when available and generation and execution status.
The judge may use a different provider from the main model. The frames behind
a visual interruption also go to the main model's provider.

When Python is preapproved, the host watches loaded output image topics
for the duration of the agent run. The monitor spans turns and inline execs.
It starts on the first eligible turn, follows camera loads and unloads, and
drops its images when the run ends. It never records or advances a simulator.

Each camera seeds its own reference. During generation or inline execution
the judge compares each fresh view with the last image submitted for that
camera, even if the last check failed or its result arrived too late.
Images are JPEGs up to 512 pixels on each side, from `rgb8`, `bgr8` or
`mono8` topics. Each view is labeled by device and operation.

Only one visual check runs at a time. While it runs, depth-one ROS subscriptions
keep the latest images. As soon as the check returns, the host samples again
if fresh frames are available, otherwise it waits for a new frame. There is
no fixed interval. Faster judges can increase provider usage and cost.
No checks are sent while waiting for a new user prompt.

The default monitor stays off without an API key. A missing key, provider
error, two-second timeout or invalid response stops all active generation and
inline execution for a user correction. A failed camera check leaves both
running. For user corrections the Decisions backend rejects choice
confidence below 0.8. A newer user message supersedes the previous decision.

A late visual result cannot interrupt a different exec, block or generation.
It still applies within a long block, such as every pass of a loop.
A short action may finish before a response arrives. A timeout or a discarded
result can therefore leave a change unhandled.

## Verification

After `npm run build`, run `node --test test/duplex.test.mjs packages/core/test/duplex.test.mjs`.
For a [dedicated LIBERO simulator](../README.md#simulators) with prepared
Kinex Python, run the following in each of `stepped` and `realtime` modes.
The test moves the simulated gripper.

```sh
KINEX_DUPLEX_LIBERO=/path/to/libero node --test packages/core/test/duplex-sim.test.mjs
```

[`test/duplex-trials`](../test/duplex-trials/README.md) runs end-to-end LIBERO
trials with Duplex on and off and builds a side-by-side report.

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

## Steering and stopping

New instructions and environment events freeze new statements and device
commands during classification. Kinex can continue, finish the running
operation and discard later ones, interrupt and replan, or pause. Already
issued commands follow the device's own semantics.

`/stop` and explicit stops such as `停` or `stop now` bypass classification.
During an inline call Kinex requests a device stop, cancels execution and
waits for a new prompt. A stuck runtime can be discarded after one second.
Device stop failures remain visible.

The tool returns only the interruption location, e.g. `interrupted after line 2`.
Line numbers start at one. “After” means the statement returned. Check fresh
feedback to determine the physical outcome. User corrections arrive separately.

## Fast decisions and data sharing

With `OPENAI_API_KEY` set, the default judge sends task and source excerpts,
the current line and the event (including any supplied image) to OpenAI's
Decisions API using `gpt-6-luna`, regardless of the main provider. Missing
credentials, errors, a two-second timeout or confidence below 0.8 trigger
interruption. Embedders may pass a custom `judge` to `createApplication`.

Kinex does not monitor camera feeds automatically. A Python loop can
filter observations locally and report a relevant change with
`await kinex.notify_change("destination moved", image=frame)`. The optional
image can be a message or a path. Pi extensions can emit `kinex:environment` with
`{ text, image?: { data, mimeType } }` using base64 data. Only the latest
pending environment event is kept. Events and decisions stay out of the
main model's transcript. Ordinary mode ignores monitor events.

## Verification

After `npm run build`, run `node --test test/duplex.test.mjs packages/core/test/duplex.test.mjs`.
For a [dedicated LIBERO simulator](../README.md#simulators) with prepared
Kinex Python, run the following in each of `stepped` and `realtime` modes.
The test moves the simulated gripper.

```sh
KINEX_DUPLEX_LIBERO=/path/to/libero node --test packages/core/test/duplex-sim.test.mjs
```

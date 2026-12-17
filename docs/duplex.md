# Duplex mode

Start the standalone agent with `kinex --duplex`. The main model still sends
ordinary tool calls. Both modes use the same [inline Python](tools-and-skills.md#running-with-exec)
and return rules. Duplex adds two capabilities. Execution can start while the
model is still generating, and a fast loop can respond to steering or environment
events during execution.

Use a simulator for first trials. A complete statement can have side effects
before you see the rest of the program. A later error cannot undo those effects.
Use the robot's own emergency stop when needed. This mode has no hard real-time
guarantee.

## When execution starts

- In the default approval mode, Kinex waits for a complete call before asking
  for Python permission. Choosing **Allow for this session** enables streaming
  on subsequent turns. The existing automatic approval modes also qualify.
  The Duplex flag itself grants no permissions.
- Early execution targets Pi's `openai-completions`, `openai-responses` and
  `openai-codex-responses` streams with a tool ID and incremental argument
  text. Use one `exec` per turn and pass only `python`. An optional description
  may precede it. The host waits for a complete call on other APIs, with
  additional tool approval or message rewriting hooks, or when the provider
  delivers the arguments all at once.
- Use `file` for standalone scripts. Existing scripts with a visible
  `asyncio.run(...)` entry point keep their script path. Avoid mixing
  top-level operations and a later script wrapper. Once a prefix starts running,
  Kinex never restarts it as a script. Changed arguments, a second call or a
  truncated stream after early dispatch end that execution with an error.
- The regular Pi tool call joins the running invocation by ID. A cancellation
  during generation closes the call using the received source prefix and
  discards later tokens. Each call has one result.

## Writing an inline program

```python
samples = []
for i in range(3):
    samples.append(await world.now())
    await world.wait(0.1)
samples
```

Both modes return `samples` from the final expression and accept top-level `await`. The runtime supplies `asyncio`,
`kinex`, `lib`, `device`, `world`, `args` and `finish`. Each logical line waits
for a real line ending or the end of the call. A compound statement waits
until another top-level statement rules out a following branch or the call
ends. One operation per line gives the clearest interruption location.

Global names persist across inline calls within the Python runtime and session.
After switching sessions, a world reset or a runtime restart, check what still
exists. A call owns its tasks, goals and subscriptions. Acquire fresh handles
in each call. To inspect the previous example's result, the model can submit
`globals().get("samples")` in a new call.

## Steering and stopping

Kinex freezes new statements and device sends while classifying a change. It
can continue, finish the current operation and discard later ones, interrupt
and replan, or pause. A running function may still do local work. Further
device commands inside that function also pass through the freeze gate.
Already sent commands follow the device's own semantics.

Use `/stop` for a local stop. During an inline call, explicit messages such as
`停` and `stop now` also bypass classification. Kinex requests a device stop,
cancels execution and waits for a new prompt. The host can discard an
unresponsive Python runtime after one second. Device stop failures remain
visible as errors.

A normal interruption returns only its location, for example
`interrupted after line 2` or `interrupted at lines 3-5`. Line numbers count
from one in the submitted source. “After” indicates a Python statement returned.
Check device feedback to establish the actual outcome. A user correction
follows separately. The model can inspect the scene or variables in a new
call before continuing.

## Fast decisions and data sharing

With `OPENAI_API_KEY` set, the standalone fast judge sends the task excerpt,
a source excerpt, the current line when known, and the new text or optional
image to OpenAI's Decisions API using `gpt-6-luna`. This is independent of the
main model provider. Without that key, on errors, after two seconds or below
0.8 confidence, the judge selects interruption. Embedders can supply
`createApplication({ ..., duplex: true, judge })` to use another classifier.

A Python monitor can submit a filtered event with
`await kinex.notify_change("destination moved", image=frame)`. The optional
image can be an image message or a path. Pi extensions can emit
`kinex:environment` with `{ text, image?: { data, mimeType } }` using base64
data. Without the fast loop, the host ignores monitor events. Only the latest
pending environment event is retained during a decision.
Camera sampling and visual servoing stay in the application. Monitor events
and decisions stay out of the main model's transcript.

## Verification

After `npm run build`, run
`node --test test/duplex.test.mjs packages/core/test/duplex.test.mjs`.
These tests use a local streaming provider, the actual Python runtime and a
test device host. They need no model credentials.

For a simulation check, set up a dedicated LIBERO workspace and launch
`libero/libero-spatial-01` on its matching domain as described in the
[simulator quick start](../README.md#simulators). Use a prepared Kinex Python
environment. The following test moves the simulated gripper. Run it once per
execution mode, restarting the graph between `stepped` and `realtime`.

```sh
KINEX_DUPLEX_LIBERO=/path/to/libero node --test packages/core/test/duplex-sim.test.mjs
```

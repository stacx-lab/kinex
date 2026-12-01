# @kinex/self-improve

Kinex practises simulator tasks, distills a reusable library, and tests that library before
marking a task solved. Start with `/code-as-skill <what to practise>`. The planning session
asks for missing choices and writes the plan. Kinex presents it for approval, then shows the
background workers above the editor while you continue using the terminal. All runs use the
same driver. To start directly from a saved file use `/code-as-skill start --plan plan.json`.

```json
{
  "tasks": ["robocasa/close-cabinet", "robocasa/close-drawer", "robocasa/open-drawer"],
  "trainSeeds": [11, 12],
  "testSeeds": [91, 92],
  "parallel": 2,
  "trialsPerTask": 3,
  "newTasksPerRound": [1, 0, 1],
  "rounds": 4,
  "distillerSessions": "continue"
}
```

All fields above are required. Task IDs come from `kinex-sim tasks list --json` and must
use one robot. Training and test seed groups are nonempty and disjoint. Tasks unlock in
the listed order. Set `newTasksPerRound` to a positive integer for a fixed count or a list of
nonnegative counts starting with round 1. In the example, rounds 1 and 3 each unlock one task.
Round 2 unlocks none. Round 4 unlocks all remaining tasks. Previously unlocked tasks remain eligible until they pass backtesting.
Each task gets up to `trialsPerTask` practice episodes that round. `parallel` limits concurrent tasks in practice and backtesting.
A passing backtest needs every test seed to succeed using the same round's distilled library.
In the TUI the main session distills each round, with helpers shown beside the workers in Pi’s
Async agents widget. The distiller calls `skill_publish` when its helpers have finished and its
candidate is ready for backtesting. Use `"fresh"` for separate distiller conversations.

Optional fields include `command` (default `kinex-sim` on PATH), `launch` (extra arguments,
one array item per word), `trialTimeoutS` (3600), `distillTimeoutS` (7200) and `helpers` (10).
For example, `"command": "CUDA_VISIBLE_DEVICES=1,3 kinex-sim"` lets training and backtests
share GPUs 1 and 3. Each new trial takes the GPU with the fewest active Kinex trials. Ties
follow the order in the mask. Without an explicit mask, Kinex uses the inherited
`CUDA_VISIBLE_DEVICES`, or discovers the GPUs with `nvidia-smi` if the variable is unset. An explicit `MUJOCO_EGL_DEVICE_ID` keeps the renderer pinned.
Workers and distillers need bubblewrap or Docker.

| Command | Effect |
| --- | --- |
| `/code-as-skill status [run]` | Show practice results, backtest progress and published versions. |
| `/code-as-skill continue [run]` | Continue a run using its saved configuration and results. |
| `/code-as-skill stop` | Stop the current run's jobs. |
| `/code-as-skill install <version> [run]` | Install a published payload into this workspace. |

A run defaults to the newest in the current workspace. Under
`.kinex/self-improve/code-as-skill/runs/<run>/`, inspect `config.json`, `waves/`,
`trials/<id>/input.json`, `trials/<id>/record/result.json`, `distillations/`,
`libraries/L<n>/` and `drive.log`. The library's `payload/` ships to workers and
`memory/` stays with the distiller.

See [self-improvement](../../docs/self-improve.md) for execution, isolation and publication.
Run `npm run test:self-improve` from the repository root for the package tests.

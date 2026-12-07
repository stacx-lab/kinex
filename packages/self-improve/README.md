# @kinex/self-improve

Kinex practises simulator tasks, distills a reusable library, and tests that library before
marking a task solved. Start with `/code-as-skill <what to practise>`. The planning session
asks for missing choices, writes a JSON file and submits it for approval. All runs use the
same driver. To start directly from a saved file use `/code-as-skill drive --plan plan.json`.

```json
{
  "tasks": ["robocasa/close-cabinet", "robocasa/close-drawer"],
  "trainSeeds": [11, 12],
  "testSeeds": [91, 92],
  "parallel": 2,
  "trialsPerWave": 3,
  "tasksPerRound": 1,
  "rounds": 4,
  "distillerSessions": "continue"
}
```

All fields above are required. Task IDs come from `kinex-sim tasks list --json` and must
use one robot. Training and test seed groups are nonempty and disjoint. Tasks unlock in
the listed order. Each round adds up to `tasksPerRound` new tasks to the previously unlocked
tasks still awaiting a passing backtest. Each task gets up to `trialsPerWave` practice
episodes that round. `parallel` limits concurrent tasks in practice and backtesting.
A passing backtest needs every test seed to succeed using the same round's distilled library.
Use `"fresh"` for separate distiller conversations.

Optional fields include `command` (default `kinex-sim` on PATH), `launch` (extra arguments,
one array item per word), `trialTimeoutS` (3600), `distillTimeoutS` (7200) and `helpers` (10).
A simulator command can begin with environment assignments such as `CUDA_VISIBLE_DEVICES=1`.
Workers and distillers need bubblewrap or Docker.

| Command | Effect |
| --- | --- |
| `/code-as-skill status [run]` | Show practice results, backtest progress and published versions. |
| `/code-as-skill drive [run]` | Continue a run using its saved configuration and results. |
| `/code-as-skill stop` | Stop the current run's jobs. |
| `/code-as-skill install <version> [run]` | Install a published payload into this workspace. |

A run defaults to the newest in the current workspace. Under
`.kinex/self-improve/code-as-skill/runs/<run>/`, inspect `config.json`, `waves/`,
`trials/<id>/input.json`, `trials/<id>/record/result.json`, `distillations/`,
`libraries/L<n>/` and `drive.log`. The library's `payload/` ships to workers and
`memory/` stays with the distiller.

## code-as-policy

`/code-as-policy <task to practise>` plans a run that improves one program,
`.kinex/programs/policy.py`, until it does the task by itself. The planning session writes a
plan file for approval; `/code-as-policy drive --plan policy.json` starts one directly.

```json
{
  "task": "baton-mujoco/xarm-two-bin-8-washers",
  "seeds": [0, 1, 2, 3],
  "holdout": [10, 11],
  "rounds": 3,
  "workers": 2,
  "parallel": 2
}
```

`task`, `seeds`, `rounds`, `workers` and `parallel` are required. Optional fields are
`holdout`, `command`, `launch`, `practiceTimeoutS` (3600) and `evaluateTimeoutS` (1800).
Each round's workers start from the best program so far, each in an episode of its own;
then every new program is run by itself on every seed with no model, and the simulator's
verdicts and measures rank them. After the last round the best is run on the held-out seeds.

| Command | Effect |
| --- | --- |
| `/code-as-policy status [run]` | Show the candidates in rank, with every practice and evaluation. |
| `/code-as-policy drive [run]` | Continue a run using its saved configuration and results. |
| `/code-as-policy stop` | Stop the current run's jobs. |
| `/code-as-policy install [candidate] [run]` | Install the best program, or the candidate named, into this workspace. |

Under `.kinex/self-improve/code-as-policy/runs/<run>/`, inspect `config.json`,
`candidates/C<n>/`, `rounds/`, `practices/<id>/`, `evaluations/<id>/` and `drive.log`.

See [self-improvement](../../docs/self-improve.md) for execution, isolation and publication.
Run `npm run test:self-improve` from the repository root for the package tests.

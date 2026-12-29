<p align="center">
  <img src="assets/banner-day.svg#gh-light-mode-only" alt="Kinex, one agent for any robot." width="100%">
  <img src="assets/banner-night.svg#gh-dark-mode-only" alt="Kinex, one agent for any robot." width="100%">
</p>

<p align="center">
  <strong>Kinex</strong> is an open-source robotics harness for coding agents.
</p>

<p align="center">
  <a href="https://github.com/stacx-lab/kinex/releases"><img src="https://img.shields.io/github/v/release/stacx-lab/kinex?style=for-the-badge&amp;label=release&amp;color=6159D6&amp;labelColor=17171C" alt="Latest release"></a>
  <a href="docs/README.md"><img src="https://img.shields.io/badge/docs-get%20started-1F77BD?style=for-the-badge&amp;labelColor=17171C" alt="Read the documentation"></a>
  <a href="https://arxiv.org/abs/2612.12448"><img src="https://img.shields.io/badge/report-arXiv%202612.12448-B31B1B?style=for-the-badge&amp;labelColor=17171C" alt="Technical report on arXiv"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-118462?style=for-the-badge&amp;labelColor=17171C" alt="Apache 2.0 license"></a>
</p>

<p align="center">
  <a href="#quick-start"><strong>Quick start</strong></a> ·
  <a href="#environments">Environments</a> ·
  <a href="https://kinex-agent.org/">Website</a> ·
  <a href="docs/README.md">Documentation</a> ·
  <a href="https://huggingface.co/spaces/stacx-lab/kinex-benchmark">Benchmark</a> ·
  <a href="https://arxiv.org/abs/2612.12448">Report</a>
</p>

## What's New

- **Kinex v1.3.0** moves the runtime to Python. Run Kinex standalone with the Pi SDK
  or bring the same robot tools into Codex, Claude Code or Antigravity.
  See [Quick start](#quick-start) and [upgrading from npm](docs/distribution.md#moving-from-123).
- [Kinex v1.2.0](https://github.com/stacx-lab/kinex/releases/tag/v1.2.0) introduced [self-improvement](#self-improvement) in simulation.
- [Kinex v1.1.0](https://github.com/stacx-lab/kinex/releases/tag/v1.1.0) moved devices to ROS 2 nodes.

## How it works

A coding agent uses the same three building blocks in simulation and on real robots.

- **Skills** describe how to carry out a task. The agent reads them when needed.
- **Programs** run asynchronous Python through `exec`. One program can move an
  arm, wait for it to settle and return a camera image.
- **Devices** expose arms, cameras, mobile bases and neural models through typed ROS 2 interfaces.

<p align="center">
  <img src="assets/architecture-day.svg#gh-light-mode-only" alt="Standalone Pi and three MCP hosts share Kinex skills, Python execution and ROS 2 devices. Devices exchange commands and observations with hardware, simulators and neural models." width="100%">
  <img src="assets/architecture-night.svg#gh-dark-mode-only" alt="Standalone Pi and three MCP hosts share Kinex skills, Python execution and ROS 2 devices. Devices exchange commands and observations with hardware, simulators and neural models." width="100%">
</p>

Standalone updates the agent's workspace context as devices change. Codex,
Claude Code and Antigravity get a snapshot at launch and can query live
device status over MCP. See [how hosts connect](docs/agent-integration.md)
and [how Kinex runs programs](docs/architecture.md).

## Quick start

**1. Install Kinex.** On Linux or macOS, install Python 3.11+ and
[uv](https://docs.astral.sh/uv/), then run these commands from the Kinex repository root.

```sh
uv tool install .
kinex doctor
```

For ROS 2 workspaces, use Linux and install [Pixi](https://pixi.sh/).
If you previously installed Kinex with npm, check `command -v kinex` and
follow the [migration guide](docs/distribution.md).

`kinex doctor` lists the available hosts. On a fresh checkout, `"ready": false`
means the current workspace still needs its own Python environment.
Run `kinex prepare` from the robot workspace to create it.

**2. Start a session.** Change into a trusted robot workspace. Startup can
run local setup scripts and reconnect devices marked as loaded. To inspect
saved profiles first, run `kinex devices`.

Run `kinex` for the built-in terminal. To use your usual coding agent,
sign in with its CLI and select it with `--host`.

| Host | Launch | Requires | Tested version |
| --- | --- | --- | --- |
| Standalone (Pi SDK) | `kinex` | Node.js 22.19+ and npm | Pi SDK 1.12.0 |
| Codex | `kinex --host codex` | `codex` on your PATH | 0.180.0 |
| Claude Code | `kinex --host claude` | `claude` on your PATH | 2.1.358 |
| Antigravity | `kinex --host antigravity` | `agy` on your PATH | 1.6.4 (rules and MCP registration) |

Standalone installs the Pi SDK on first use. Sign in with `/login`
and select a model with `/model`. External hosts keep their own interface,
session history and approvals. To change the default, set
`KINEX_DEFAULT_HOST` to `pi`, `codex`, `claude` or `antigravity`.

**3. Check the connection.** Try this request in any host.

> Which devices are configured here? Check their current status without moving anything.

See the [command reference](docs/commands.md) or
[try a Python program without a robot](docs/overview.md#run-a-program-without-a-robot).

## Environments

### Simulators

[Kinex-Sim](https://github.com/stacx-lab/kinex-sim) turns eight public benchmarks
into ready-made workspaces. The counts below exclude task variants. Each
task has its own workspace. In stepped mode the world pauses while the agent
thinks. The simulator keeps its verdict private.

| Simulator | Robot | Base tasks | Example task |
| --- | --- | --- | --- |
| [ABC](https://github.com/stacx-lab/kinex-sim/blob/main/docs/abc.md) | YAM ×2 | 33 | `abc/ball-tray-balancing` |
| [LIBERO](https://github.com/stacx-lab/kinex-sim/blob/main/docs/libero.md) | Franka Panda | 130 | `libero/libero-spatial-01` |
| [RoboTwin 2.0](https://github.com/stacx-lab/kinex-sim/blob/main/docs/robotwin.md) | ALOHA AgileX | 50 | `robotwin/beat-block-hammer-aloha-agilex` |
| [RoboDojo](https://github.com/stacx-lab/kinex-sim/blob/main/docs/robodojo.md) | ARX X5 ×2 | 42 | `robodojo/align-blocks` |
| [RoboCasa](https://github.com/stacx-lab/kinex-sim/blob/main/docs/robocasa.md) | Panda + Omron mobile base | 365 | `robocasa/add-ice-cubes` |
| [BEHAVIOR](https://github.com/stacx-lab/kinex-sim/blob/main/docs/behavior.md) | Galaxea R1 Pro | 100 | `behavior/assembling-gift-baskets` |
| [HandsOn](https://github.com/stacx-lab/kinex-sim/blob/main/docs/handson.md) | ROKAE AR5 ×2 + Wuji hands | 66 | `handson/t24-place-ball-in-bowl` |
| [BiDex-100](https://github.com/stacx-lab/kinex-sim/blob/main/docs/bidex.md) | FR3v2 ×2 or Astribot S1, + Sharpa hands | 106 | `bidex/make-espresso` |

After [preparing LIBERO](https://github.com/stacx-lab/kinex-sim/blob/main/docs/libero.md),
export a task workspace and launch the simulator on the same ROS domain.

```sh
kinex-sim tasks list --simulator libero
kinex-sim setup libero/libero-spatial-01 --directory ~/kinex-libero --domain-id 83
kinex-sim launch libero/libero-spatial-01 --execution-mode stepped --domain-id 83
```

In another terminal, prepare the workspace so Kinex can read the ROS
interface definitions before the agent starts. Use any launch command
from [Quick start](#quick-start).

```sh
cd ~/kinex-libero
kinex prepare
kinex
```

Give the agent LIBERO's instruction for this task.

> Pick up the black bowl between the plate and the ramekin and place it on the plate.

After the episode, run `kinex-sim judge RUN_ID --json` with the run ID printed
by `kinex-sim launch`. See [run your first simulated task](https://kinex-agent.org/docs/simulators/).

### Real robots

Open your robot workspace and point the agent to your SDKs, URDFs or
existing ROS 2 Jazzy or Humble drivers. Start with a request in any host.

> Use the Kinex onboarding workflow to set up my arm, gripper and overhead
> camera. Show me the device profiles and ask before moving the robot.

Once the devices are ready, ask for the measurement your task needs.

> Calibrate the overhead camera relative to the arm so I can pick up objects
> from the table. Show me the plan before taking measurements.

Standalone also accepts `/onboarding <goal>` and `/calibrate <scope>`.
In Codex, Claude Code and Antigravity, the agent reads the same procedures
with the `workflow` tool. See [device setup](docs/setup.md) and
[calibration](docs/calibration.md).

From a second terminal in the same workspace, use `kinex control status`
to inspect live devices or `kinex control stop` to interrupt a running program
and request an actuator stop.
If several sessions are running, use `kinex control instances` and pass
`--instance ID`. Standalone also provides `/devices`, `/ping all` and `/stop`.

> [!CAUTION]
> Always supervise real robots, keep a physical emergency stop within reach,
> and verify motion limits before running tasks. Software controls cannot
> replace a hardware emergency stop.

## Results

### RoboDojo benchmark

[Table 1 of the Kinex paper](https://arxiv.org/pdf/2612.12448#page=10)
compares zero-shot control on 42 bimanual tasks in Isaac Sim. The interactive
agents below used GPT-6.2 Astra on the same two layouts per task, for
**84 episodes per configuration**. Each column pair shows the success rate
and average API cost at one reasoning effort level.

| Harness | `medium` success | USD/episode | `xhigh` success | USD/episode |
| --- | ---: | ---: | ---: | ---: |
| OpenRUA | 52.38% | 1.59 | 75.00% | 2.72 |
| ORA† | 44.05% | 1.17 | 53.57% | 2.15 |
| Robo-Harness K1† | 42.86% | 7.06 | — | — |
| uni-robot-agent | **71.43%** | 5.08 | 73.81% | 5.31 |
| **Kinex (Basic)** | 47.62% | **0.96** | 77.38% | **1.11** |
| **Kinex (Code-as-Skill)** | 70.24% | 1.24 | **79.76%** | 1.55 |

† ORA and Robo-Harness K1 use depth or external perception models. K1 was
evaluated only at `medium` effort.

Both Kinex configurations control arm and gripper joints using RGB cameras.
Basic starts with an empty library. Code-as-Skill adds reusable Python tools
and Markdown skills learned through practice. At `medium` effort, the library
raised success from 47.62% to 70.24% for an additional $0.28 per episode.

Explore [episodes and traces](https://huggingface.co/spaces/stacx-lab/kinex-benchmark)
or see the [evaluation harness](https://github.com/stacx-lab/kinex-eval).

### In the real world

Every clip in the [gallery](https://kinex-agent.org/#gallery) starts with a one-line instruction and uses
no demonstrations or task-specific training. On bimanual arms, a
mobile robot and a legged base with an arm, the agent moves its cameras for a
closer look, plans its moves, and tries again when a grasp slips.

## Self-improvement

With [Code-as-Skill](https://kinex-agent.org/docs/self-improvement/), agents practice tasks in
simulation, and a separate agent distills what worked into a shared library of
Python tools and Markdown skills. Over 10 rounds on RoboCasa, the library took a
fresh agent in unseen kitchens from 41.0% to 82.0% success, in fewer turns.

```sh
kinex code-as-skill run campaign.json    # Build reusable tools and skills across tasks
kinex code-as-policy run campaign.json   # Develop a program for one task
```

Each campaign role can use a different host. See the [walkthrough](https://kinex-agent.org/docs/run-self-improvement/)
and the configuration guides for [Code-as-Skill](docs/code-as-skill.md) and
[Code-as-Policy](docs/code-as-policy.md).

## Contributing

Start with the [source map](docs/architecture.md#source-map). The Python
runtime lives in `src/kinex_cli`, the robot program API in `src/kinex` and
the Pi SDK integration in `src/kinex_cli/pi`. Run the checks from the repository root.

```sh
uv sync --locked
npm ci --prefix src/kinex_cli/pi --ignore-scripts
uv run ruff check src/kinex_cli tests
uv run pytest
node --test src/kinex_cli/pi/tests/*.test.mjs
uv build
```

See [testing](docs/distribution.md#testing) for native CLI, ROS and calibration checks.
For host upgrades, use the [`$bump-hosts` skill](.agents/skills/bump-hosts/SKILL.md).

## Acknowledgements

Kinex standalone builds on [Pi](https://github.com/earendil-works/pi), whose SDKs provide the
model integrations, coding tools, agent loop and terminal UI. Thanks to the Pi
maintainers and community.

## License

Kinex is licensed under the [Apache License, Version 2.0](LICENSE) and provided
"AS IS", without warranties. Third-party components retain their own licenses. See the [third-party notices](THIRD_PARTY_NOTICES.txt).

## Citation

If you use Kinex in your research, please cite the
[technical report](https://arxiv.org/abs/2612.12448).

```bibtex
@article{gao2026kinex,
  title={Kinex: One Self-Improving Agent for Every Robot},
  author={Gao, Chenxiao and Qiang, Rushi and Ma, Haitong and Zhao, Yizhou and Tang, Huijie and Zhang, Yuyang and Li, Lening and Li, Na and Dai, Bo},
  journal={arXiv preprint arXiv:2612.12448},
  year={2026}
}
```

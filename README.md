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

Kinex runs standalone on the Pi SDK or inside Codex, Claude Code and
Antigravity. All four hosts use the same Python implementation for robot
programs, devices and recording. External hosts connect to Kinex over stdio MCP.

## Quick start

Install Python 3.11 or later and uv. Run the following commands from the repository root.

```sh
uv tool install .
kinex doctor
```

Install Pixi for ROS workspaces on Linux. If upgrading from npm, check
`command -v kinex` and follow the [migration guide](docs/distribution.md).

## Choose a host

Open a trusted robot workspace and run one of the commands below.

| Host | Launch | Tested version | Installation |
| --- | --- | --- | --- |
| Standalone (Pi SDK) | `kinex` | 1.12.0 | Node.js 22.19+ and npm. Kinex prepares the locked SDK on first use. |
| Codex | `kinex --host codex` | 0.180.0 | Install `codex` and sign in. |
| Claude Code | `kinex --host claude` | 2.1.358 | Install `claude` and sign in. |
| Antigravity | `kinex --host antigravity` | 1.6.4 | Install `agy` and sign in. Verification covers rules and MCP registration. |

Standalone includes the Pi integration and runs without a global Pi CLI.
Use `/login` in Kinex. Each external host uses its own CLI on `PATH`, session
history and approval settings. Kinex registers its tools for that launch and
includes a workspace snapshot in the host instructions. See
[host integration](docs/agent-integration.md) for details.

Use `--host pi` to select standalone explicitly or set `KINEX_DEFAULT_HOST`
to change the default. The standalone terminal shows Python in `exec`, with
the description in the heading. Press Ctrl+O to expand it. Use `/devices`,
`/exec` and `/stop` for direct control. Resolving installed interfaces can
run workspace setup scripts. Reconnecting loaded devices can run local node code.

```sh
kinex run --host codex "Which devices are ready?"
kinex --host pi --continue
kinex devices
kinex exec .kinex/programs/observe.py
kinex control instances
kinex control stop --instance ID
```

### First program

For a workspace without ROS, put `{"python":{"provider":"uv"}}` in
`.kinex/kinex.json`. Save the program as `hello.py` and run
`kinex exec hello.py name=world`.

```python
from kinex import args, finish

finish({"hello": args()["name"]})
```

See [the documentation](docs/README.md) for device configuration, recording,
permissions, calibration and campaign execution.

## What's new

- **Kinex v1.3.0** adds a Python CLI with [four hosts](#choose-a-host).
  Campaigns can select a host per role. See the
  [migration guide](docs/distribution.md) for changes since 1.2.3.
- [Kinex v1.2.0](https://github.com/stacx-lab/kinex/releases/tag/v1.2.0) introduced [self-improvement](#self-improvement) in simulation.
- [Kinex v1.1.0](https://github.com/stacx-lab/kinex/releases/tag/v1.1.0) moved devices to ROS 2 nodes.

## How it works

Coding agents use three building blocks to program a robot.

- **Devices** expose each arm, camera, base or neural model through a typed ROS 2 interface.
- **Programs** run asynchronous Python through `exec` and can await several devices at once.
- **Skills** are Markdown know-how, loaded when a task calls for it.

<p align="center">
  <img src="assets/architecture-day.svg#gh-light-mode-only" alt="Kinex programs use device interfaces to control robots and simulators and read observations." width="100%">
  <img src="assets/architecture-night.svg#gh-dark-mode-only" alt="Kinex programs use device interfaces to control robots and simulators and read observations." width="100%">
</p>

The same devices, programs and skills work in simulation and on real robots. See
the [architecture guide](docs/architecture.md).

## Environments

### Simulators

[Kinex-Sim](https://github.com/stacx-lab/kinex-sim) turns eight public benchmarks
into ready-made workspaces. The counts below exclude task variants. Each
task has its own workspace, the world pauses while the agent thinks, and the
episode is judged natively, out of the agent's sight.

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

Export a task’s workspace and launch it on the same ROS domain.

```sh
kinex-sim tasks list --simulator libero
kinex-sim setup libero/libero-spatial-01 --directory ~/kinex-libero --domain-id 83
kinex-sim launch libero/libero-spatial-01 --execution-mode stepped --domain-id 83
cd ~/kinex-libero && kinex             # In another terminal, choose any host
kinex-sim judge --json                 # The simulator's own verdict
```

See [run your first simulated task](https://kinex-agent.org/docs/simulators/).

### Real robots

In standalone, `/onboarding` builds the devices from
your SDKs and URDFs, and `/calibrate` measures the cameras and mounts. Open
Kinex in your robot workspace and describe your task. External hosts can use
the `workflow` tool to load the same onboarding and calibration procedures.

```text
/onboarding Set up my arm, gripper and overhead camera to pick objects from the table.
/calibrate camera-to-arm transform for picking
/ping all
Pick up the cube and put it in the bowl.
```

Already on ROS 2 Jazzy or Humble? Your native drivers stay in place.

| Command | Use |
| --- | --- |
| `/devices` | Inspect the workspace |
| `/load <device>` | Connect a device |
| `/ping all` | Check connections |
| `/calibrate <scope>` | Calibrate further |
| `/stop` | Cancel the response and stop the actuators |
| `/unload <device>` | Release a device |

See [connect a real robot](https://kinex-agent.org/docs/real-robots/) and
[onboard & calibrate](https://kinex-agent.org/docs/onboarding/).

> [!CAUTION]
> You are responsible for safe operation. Always supervise real robots, keep a
> physical emergency stop within reach, and verify motion limits before running
> tasks. `/stop` does not replace a hardware emergency stop.

## Results

### Zero-shot simulation

On RoboDojo's 42 bimanual tasks in Isaac Sim, Kinex drives the robot zero-shot,
with only joint targets and RGB cameras and no privileged state. Every episode,
recording and trace is in the
[Kinex benchmark](https://huggingface.co/spaces/stacx-lab/kinex-benchmark).
The episodes run with [Kinex-Eval](https://github.com/stacx-lab/kinex-eval), which
pins each benchmark's tasks, seeds and step limits, starts every episode with a
fresh Kinex session, and scores it with the benchmark's own evaluator.

### In the real world

Every clip in the [gallery](https://kinex-agent.org/#gallery) starts with a one-line instruction and uses
no demonstrations or task-specific training. On bimanual arms, a
mobile robot and a legged base with an arm, the agent moves its cameras for a
closer look, plans its moves, and tries again when a grasp slips.

## Self-improvement

**Self-improvement through its own practice.** With
[Code-as-Skill](https://kinex-agent.org/docs/self-improvement/), agents practice tasks in
simulation, and a separate agent distills what worked into a shared library of
Python tools and Markdown skills. Over 10 rounds on RoboCasa, the library took a
fresh agent in unseen kitchens from 41.0% to 82.0% success, in fewer turns.

```sh
kinex code-as-skill run campaign.json    # Practise tasks into a library of tools and skills
kinex code-as-policy run campaign.json   # Practise one task into a program that does it by itself
```

See [run Code-as-Skill](https://kinex-agent.org/docs/run-self-improvement/), and in this repository
[code-as-skill](docs/code-as-skill.md) and [code-as-policy](docs/code-as-policy.md).

## Extensions and plugins

Standalone bundles [pi-web-search](https://www.npmjs.com/package/pi-web-search)
and [pi-btw](https://www.npmjs.com/package/pi-btw). To use Kinex with an
external host, launch it with [`--host`](#choose-a-host). The separately
versioned [Kinex plugins](https://github.com/stacx-lab/kinex-plugins) keep
their own runtime snapshots.

## Contributing

```sh
uv sync --locked
npm ci --prefix src/kinex_cli/pi --ignore-scripts
uv run pytest
node --test src/kinex_cli/pi/tests/*.test.mjs
uv build
```

For native CLI, ROS and calibration checks see [testing](docs/distribution.md#testing).
To upgrade hosts, use the repository skill [`$bump-hosts`](.agents/skills/bump-hosts/SKILL.md)
from a Codex session in this checkout. For example, ask
`$bump-hosts Update all four hosts to the latest stable versions.`

## Acknowledgements

Kinex builds on [Pi](https://github.com/earendil-works/pi), whose SDKs provide the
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

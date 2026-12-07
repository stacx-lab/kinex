<p align="center">
  <img src="assets/banner-day.svg#gh-light-mode-only" alt="Kinex: one agent for any robot." width="100%">
  <img src="assets/banner-night.svg#gh-dark-mode-only" alt="Kinex: one agent for any robot." width="100%">
</p>

<p align="center">
  <strong>Kinex</strong> is an open-source robotics harness for coding agents. Robots, simulators and models become ROS 2 devices; the agent controls them by writing and running Python programs, guided by skills.
</p>

<p align="center">
  <a href="https://github.com/stacx-lab/kinex/releases"><img src="https://img.shields.io/github/v/release/stacx-lab/kinex?style=for-the-badge&amp;label=release&amp;color=6159D6&amp;labelColor=17171C" alt="Latest release"></a>
  <a href="https://kinex-agent.org/"><img src="https://img.shields.io/badge/website-kinex--agent.org-6159D6?style=for-the-badge&amp;labelColor=17171C" alt="Project website"></a>
  <a href="https://kinex-agent.org/docs/"><img src="https://img.shields.io/badge/docs-get%20started-1F77BD?style=for-the-badge&amp;labelColor=17171C" alt="Read the documentation"></a>
  <a href="https://huggingface.co/spaces/stacx-lab/kinex-benchmark"><img src="https://img.shields.io/badge/benchmark-every%20episode-B06A0C?style=for-the-badge&amp;labelColor=17171C" alt="Benchmark: every episode, recording and trace"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-118462?style=for-the-badge&amp;labelColor=17171C" alt="License: Apache 2.0"></a>
</p>

<p align="center">
  <a href="#how-it-works">How it works</a> ·
  <a href="#quick-start"><strong>Quick start</strong></a> ·
  <a href="#environments">Environments</a> ·
  <a href="#results">Results</a> ·
  <a href="#self-improvement">Self-improvement</a> ·
  <a href="#ecosystem">Ecosystem</a> ·
  <a href="#contributing">Contributing</a> ·
  <a href="https://kinex-agent.org/docs/">Documentation</a>
</p>

## What's New

- **2026.12.07**: Kinex v1.2.0 is released! Kinex now improves itself in simulation: `kinex code-as-skill` practises tasks into a library of Python tools and Markdown skills, and `kinex code-as-policy` practises one task into a program that does it by itself. See the [release notes](https://github.com/stacx-lab/kinex/releases/tag/v1.2.0).
- **2026.11.04**: Kinex v1.1.0 is released! Devices now run as ROS 2 nodes, with ROS 2 Jazzy or Humble. See the [release notes](https://github.com/stacx-lab/kinex/releases/tag/v1.1.0).
- **2026.10.15**: Kinex v1.0.0 is released! Visit the [project website](https://kinex-agent.org/).

## How it works

Three layers let a coding agent program any robot. **Devices** expose hardware,
simulators and neural models as typed ROS 2 interfaces. The agent combines them
in **Python programs** it runs with `exec`, and loads **skills** in Markdown when
a task calls for know-how. Nothing is tied to one task or one robot.

<p align="center">
  <img src="assets/architecture-day.svg#gh-light-mode-only" alt="Kinex architecture: a coding agent loads skills, runs Python programs through exec and calls devices; programs operate devices and receive their observations; devices exchange commands and feedback with hardware, simulators and neural models." width="100%">
  <img src="assets/architecture-night.svg#gh-dark-mode-only" alt="Kinex architecture: a coding agent loads skills, runs Python programs through exec and calls devices; programs operate devices and receive their observations; devices exchange commands and feedback with hardware, simulators and neural models." width="100%">
</p>

- **A system of devices, not a monolithic robot.** Arms, grippers, cameras, bases
  and neural models such as SAM 3 each become a named device. A program uses only
  the devices its task needs, so the same agent handles a single arm, a bimanual
  cell or a legged base carrying an arm.
- **Write, run, check: every step is a program.** There is no fixed command set.
  The agent writes a Python program, runs it with `exec`, and reads back numbers
  and fresh camera images to choose its next step, whether that is one careful
  move or both arms working in parallel.
- **One agent across simulation and real robots.** Simulated and real robots
  reach the agent as the same devices, so its programs and skills carry over.

Kinex runs on its own or [inside Pi, Claude Code and Codex](#other-harnesses).
See the [architecture guide](https://kinex-agent.org/docs/architecture/),
[programs](https://kinex-agent.org/docs/programs/) and the
[Python API](https://kinex-agent.org/docs/python-api/).

## Quick start

**1. Install** on Linux x86-64 or macOS. Kinex needs Node.js ≥22.19; the
installer offers to install it.

```sh
curl -fsSL https://raw.githubusercontent.com/stacx-lab/kinex/main/install.sh | bash
```

**2. Start Kinex** in your workspace.

```sh
cd /path/to/workspace
kinex
```

**3. Connect a model** with `/login`, then choose one with `/model`.

Running Python programs also needs [Pixi](https://pixi.sh), or uv without ROS:
Kinex creates the workspace's isolated Python environment on first use, with
ROS 2 Jazzy by default on Linux x86-64. No system ROS install is needed. See
[environment setup](docs/communication.md#kinex-python).

From the shell:

```sh
kinex "Inspect the workspace"          # Start with a prompt
kinex run "Describe the scene"         # Run a task and exit
kinex --continue                       # Resume the latest project session
kinex update                           # Update Kinex
kinex --help                           # All commands and options
```

See the [CLI](https://kinex-agent.org/docs/cli/) and
[slash command](https://kinex-agent.org/docs/slash-commands/) references.

## Environments

### Simulators

[Kinex-Sim](https://github.com/stacx-lab/kinex-sim) turns eight public benchmarks
into ready-made workspaces: 8 simulators, 892 tasks, one device contract. Each
task has its own workspace, the world pauses while the agent thinks, and the
episode is judged natively, out of the agent's sight.

| Simulator | Robot | Tasks | Example task |
| --- | --- | --- | --- |
| [ABC](https://github.com/stacx-lab/kinex-sim/blob/main/docs/abc.md) | YAM ×2 | 33 | `abc/ball-tray-balancing` |
| [LIBERO](https://github.com/stacx-lab/kinex-sim/blob/main/docs/libero.md) | Franka Panda | 130 | `libero/libero-spatial-01` |
| [RoboTwin 2.0](https://github.com/stacx-lab/kinex-sim/blob/main/docs/robotwin.md) | ALOHA AgileX | 50 | `robotwin/beat-block-hammer-aloha-agilex` |
| [RoboDojo](https://github.com/stacx-lab/kinex-sim/blob/main/docs/robodojo.md) | ARX X5 ×2 | 42 | `robodojo/align-blocks` |
| [RoboCasa](https://github.com/stacx-lab/kinex-sim/blob/main/docs/robocasa.md) | Panda + Omron mobile base | 365 | `robocasa/add-ice-cubes` |
| [BEHAVIOR](https://github.com/stacx-lab/kinex-sim/blob/main/docs/behavior.md) | Galaxea R1 Pro | 100 | `behavior/assembling-gift-baskets` |
| [HandsOn](https://github.com/stacx-lab/kinex-sim/blob/main/docs/handson.md) | ROKAE AR5 ×2 + Wuji hands | 66 | `handson/t24-place-ball-in-bowl` |
| [BiDex-100](https://github.com/stacx-lab/kinex-sim/blob/main/docs/bidex.md) | FR3v2 ×2 or Astribot S1, + Sharpa hands | 106 | `bidex/make-espresso` |

Export a task's workspace, launch it on the same ROS domain, and open Kinex there:

```sh
kinex-sim tasks list --simulator libero
kinex-sim setup libero/libero-spatial-01 --directory ~/kinex-libero --domain-id 83
kinex-sim launch libero/libero-spatial-01 --execution-mode stepped --domain-id 83
cd ~/kinex-libero && kinex             # In another terminal: give the agent the task
kinex-sim judge --json                 # The simulator's own verdict
```

See [run your first simulated task](https://kinex-agent.org/docs/simulators/).

### Real robots

**Any real robot, onboarded by the agent.** `/onboarding` builds the devices from
your SDKs and URDFs, and `/calibrate` measures the cameras and mounts. Open
Kinex in your robot workspace, describe the hardware and the task, then give
the task in plain language:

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

### Zero-shot: no demonstrations, no training

On RoboDojo's 42 bimanual tasks in Isaac Sim, each agent harness drives the robot
with GPT-6.2 Astra and no privileged state. With only joint targets and RGB
cameras, Kinex Basic gains the most from reasoning: 77.4% at extra-high effort,
above OpenRUA and uni-robot-agent (75.0% and 73.8%) at 2.5× and 4.8× lower cost
per episode. [Code-as-Skill](#self-improvement) adds a library distilled from
practice on RoboDojo tasks, lifting medium effort from 47.6% to 70.2% and
reaching the best result, 79.8%. Trained end-to-end policies reach at most 35.0%.

Success rate and API cost per episode, by reasoning effort:

| Harness | Medium | High | Extra-high |
| --- | --- | --- | --- |
| **Kinex · Code-as-Skill** | 70.2% · $1.24 | 71.4% · $1.20 | **79.8%** · $1.55 |
| **Kinex · Basic** | 47.6% · $0.96 | 63.1% · $0.99 | 77.4% · $1.10 |
| OpenRUA | 52.4% · $1.59 | | 75.0% · $2.72 |
| uni-robot-agent | 71.4% · $5.08 | | 73.8% · $5.31 |
| ORA | 44.0% · $1.17 | 50.0% · $1.89 | 53.6% · $2.15 |
| Robo-Harness K1 | 42.9% · $7.06 | | |

Each run is 84 episodes: 42 tasks × 2 layouts, with native instructions and step
limits. Every episode, recording and trace is in the
[benchmark](https://huggingface.co/spaces/stacx-lab/kinex-benchmark).

### In the real world

Every clip in the [gallery](https://kinex-agent.org/#gallery) is zero-shot: no demonstrations and
no task-specific training, just a one-line instruction. On bimanual arms, a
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

## Ecosystem

### Pi packages

Kinex is built on [Pi](https://pi.dev) and runs [Pi packages](https://pi.dev/packages):
extensions, skills, prompt templates and themes.
[pi-web-search](https://www.npmjs.com/package/pi-web-search) and
[pi-btw](https://www.npmjs.com/package/pi-btw) are bundled.

```sh
kinex install npm:pi-web-search         # From npm, Git or a local folder; -l for this project only
kinex list                             # Show installed and bundled packages
kinex update --extensions              # Update packages
kinex remove npm:pi-web-search          # Remove a package
```

Restart Kinex after changing packages.

### Other harnesses

**Stay in your own agent.** Kinex also runs inside **Pi, Claude Code and Codex**
through the plugins in [kinex-plugins](https://github.com/stacx-lab/kinex-plugins).
Install the plugin for your harness and keep your tools, sessions and approvals;
then open your robot workspace and ask it to “Start Kinex.” See
[using Kinex from other harnesses](https://kinex-agent.org/docs/plugins/#using-kinex-from-other-harnesses).

## Contributing

Issues and pull requests are welcome. Read [AGENTS.md](AGENTS.md) for contribution
rules. To develop from source, with Node ≥22.19, Python 3 and a POSIX host:

```sh
git clone https://github.com/stacx-lab/kinex.git
cd kinex
npm ci
npm run build
npm run dev
```

Before submitting code changes, run the full check:

```sh
python3 -m pip install -r packages/core/test/requirements.txt -r packages/setup/test/requirements.txt
npm run check
```

## Acknowledgements

Kinex builds on [Pi](https://github.com/earendil-works/pi), whose SDKs provide the
model integrations, coding tools, agent loop and terminal UI. Thanks to the Pi
maintainers and community.

## License

Kinex is licensed under the [Apache License, Version 2.0](LICENSE) and provided
"AS IS", without warranties. Third-party components retain their own licenses;
see the [third-party notices](THIRD_PARTY_NOTICES.txt).

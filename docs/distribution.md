# Installation and migration

Build one Python distribution from the repository root.

```sh
uv build
uv tool install dist/kinex-*.whl
kinex doctor
```

Use Python 3.11 or later on Unix. ROS provisioning uses Linux and Pixi.
Standalone needs Node.js 22.19+ and npm. Its first launch installs only the
locked SDK dependencies into a private cache. Prewarm that cache with
`python -m kinex_cli.hosts.standalone.sdk` in the installed environment. For an offline
image, set `KINEX_PI_ROOT` to the prepared folder printed by that command.
External hosts require their respective CLI.  Check `command -v kinex` if a previous
npm installation is still on PATH. The install script installs this checkout
through uv. It does not publish a package or change authentication.

On a push of a matching `v<VERSION>` tag, CI attaches the tested wheel,
source archive and SHA256SUMS to a GitHub release after all Python jobs
pass. Updating a host dependency alone leaves the Kinex version unchanged.

## Moving from 1.2.3

- Keep `.kinex` workspace files and existing program imports. The launcher
  installs as `kinex_cli`. The program package stays in the workspace runtime.
  Matching ROS receipts are reused. Changed interface sources require a build.
- `kinex` and `kinex --host pi` open the standalone Pi SDK app.
  Use `/login` and `/model` inside it. Main's workspace session directories,
  settings and auth paths are retained. Other hosts use their own sessions.
  Sessions from the earlier Pi-MCP experiment require its original client.
- Keep the standalone slash commands and terminal renderers. Use
  `kinex exec` or `kinex control` from a shell for direct operations.
  Standalone picks up new workspace tools after the current tool batch.
  MCP clients can refresh the list or use [the program file](tools-and-skills.md#custom-tools).
  Pi generates its own summaries, then Kinex refreshes live robot facts.
- Replace in-program model calls with `finish(file=...)` and a follow-up
  program.
- Port JS and TS workspace tools to [Python programs and JSON descriptors](tools-and-skills.md#custom-tools).
- Existing consumers of npm packages should keep their pinned versions
  until migrated. A new client can run `kinex mcp` over stdio and list
  its tools. The independent plugin checkout keeps its snapshots.

## Testing

```sh
uv sync --locked
npm ci --prefix src/kinex_cli/pi --ignore-scripts
node --test src/kinex_cli/pi/tests/*.test.mjs
uv run pytest
uv build
```

With Node.js and the three external CLIs installed, run `KINEX_NATIVE_TESTS=1 uv run pytest`.
The native tests use isolated homes and localhost model fixtures for Pi,
Codex and Claude Code. They also check the Antigravity server list.
Use the `zstd` executable for compressed Codex requests.

With a prepared Jazzy workspace, run the original Python and native ROS
tests from the checkout. Choose an unused ROS domain.

```sh
export PROJECT=/absolute/path/to/workspace/.kinex/python
export ROS_DOMAIN_ID=95 ROS_AUTOMATIC_DISCOVERY_RANGE=LOCALHOST
export PYTHONPATH="$PWD/src"
unset KINEX_LIB
source "$PROJECT/.pixi/envs/default/setup.bash"
source "$PROJECT/ros/install/local_setup.bash"
"$PROJECT/.pixi/envs/default/bin/python" -m pytest -q \
  tests/program/{async_tools,camera_geometry,camera_images,describe,joint_model,kinematics,motion,reference_nodes,stereo_camera,ros_recording}.py \
  tests/calibration/{calibration,camera_calibration,camera_intrinsics}.py
```

### Campaign environments

Install the CLI with an interpreter visible to the sandbox runtime.
On machines where Docker cannot bind an NFS home, put the interpreter,
agent installation and credentials in permitted local storage.
Each worker or principal may set `host` to `pi`, `codex`, `claude` or
`antigravity`. The default is Pi regardless of the interactive preference.
Use native model identifiers. Credential mounts are read-only, so refresh
credentials outside the job. A job with missing evidence or missing native
resume information should be investigated in its own directory.

Each unattended campaign uses a private home inside Docker or Bubblewrap.
Codex uses that outer sandbox because nested namespaces may be unavailable.
Its job profile disables interactive approval and the inner sandbox.
Install the Codex CLI along with its companion binaries, including
`codex-code-mode-host`. Claude Code gets permission to use Kinex tools, read
files and edit the job's `.kinex` tree. Interactive profiles are unchanged.

For Docker runs where Fast DDS service calls time out, try
`RMW_IMPLEMENTATION=rmw_cyclonedds_cpp kinex code-as-policy run campaign.json`
when both ROS environments include Cyclone DDS. This setting is inherited by
the simulator and its sandboxed client. Use the same setting for code as skill.

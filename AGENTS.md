# Kinex

Read [the architecture](docs/architecture.md), [device contracts](docs/devices.md)
and [program API](docs/program-api.md) before changing runtime behavior.

- Keep Python orchestration in `src/kinex_cli`. Core handles workspaces and
  robot execution. Setup uses core. Agent sessions combine both. Keep host
  configuration and transports in `hosts/` and Pi SDK glue in `pi/`.
- Keep the program API and calibration library in `src/kinex`. Keep shared
  assets in `src/kinex_cli/data` and setup procedures in `src/kinex_cli/setup/procedures`.
- Keep job leases, sandboxing, evidence and episode execution in
  `src/kinex_cli/campaigns`. Mode-specific schedules and prompts belong in
  its `policy/` and `skill/` packages.
- Keep workspace discovery lazy, operator commands distinct from model grants,
  stop independent of other requests, and recordings opt-in for the model.
  Close owned children and preserve borrowed simulators.
- Keep the independent plugin repository and pinned versions separate.

Run `npm ci --prefix src/kinex_cli/pi --ignore-scripts`, `uv run pytest`,
`node --test src/kinex_cli/pi/tests/*.test.mjs` and `uv build`. See [testing](docs/distribution.md#testing)
for the ROS suite. Include the affected host or simulator checks in the handoff.

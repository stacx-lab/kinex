# Kinex

Read [the architecture](docs/architecture.md), [device contracts](docs/devices.md)
and [program API](docs/program-api.md) before changing runtime behavior.

- Implement launcher, workspace, setup and MCP logic in Python under
  `src/kinex_cli`. Keep native client setup in `hosts` and only Pi SDK glue in `pi/`.
- Keep the program API and calibration library in `src/kinex`. Keep ROS
  definitions, device templates, skills and procedure descriptors in `src/kinex_cli/data`.
- Keep job leases, process isolation, host evidence and episode execution in
  `src/campaign`. Keep mode-specific schedules and prompts in their own folders.
- Keep workspace discovery lazy, operator commands distinct from model grants,
  stop independent of other requests, and recordings opt-in for the model.
  Close owned children and preserve borrowed simulators.
- Keep the independent plugin repository and pinned versions separate.

Run `npm ci --prefix src/kinex_cli/pi --ignore-scripts`, `uv run pytest`,
`node --test src/kinex_cli/pi/tests/*.test.mjs` and `uv build`. See [testing](docs/distribution.md#testing)
for the ROS suite. Include the affected host or simulator checks in the handoff.

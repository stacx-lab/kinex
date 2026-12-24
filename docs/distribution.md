# Installation and releases

## Installation

Follow the [quick start](../README.md#quick-start). The installer requires
Node >=22.19 and npm, offering to install them interactively when missing. It
verifies matching release archives, installs under the Kinex data directory and
creates `~/.local/bin/kinex`. PATH changes require confirmation.

## Updates

| Command | Updates |
| --- | --- |
| `kinex update` | Kinex and its bundled Pi SDK. |
| `kinex update --extensions` | Installed packages, preserving pins. |
| `kinex update <source>` | One installed package. |
| `kinex update --all` | Kinex, then installed packages. |

Self-update handles npm release installations, including the installer's prefix,
global npm installs and local projects with a direct Kinex dependency. It rejects
source checkouts and linked installs with instructions to update and rebuild them.
The installer and Kinex self-update never downgrade a newer Kinex version. Failed
npm installs report recovery commands.

## Releases and validation

Core, setup and standalone share a version with exact internal dependencies.
Plugins for Pi, Claude Code and Codex release independently in
[kinex-plugins](https://github.com/stacx-lab/kinex-plugins) and consume checksummed
core/setup snapshots.
Release archives include SHA-256 checksums.

Core ships the `custom_interfaces` ROS package (`Json`, `Now` and `Wait` services and
the `Json` action). ROS workspaces build it into Kinex Python and rebuild it on next
use when an update changes its sources.
[kinex-sim](https://github.com/stacx-lab/kinex-sim) serves `Wait` and `Json` from
its own identical copy of the package, so it builds without a Kinex checkout.

Version 1.2.3 removes `success` from the Json action result. Upgrade both projects together,
run `kinex-sim prepare <simulator>` for each simulator in use and rebuild external
`custom_interfaces` installations before reconnecting nodes. The Json service is unchanged.

`npm run check` covers core, setup, standalone, PTY behavior and packed consumers.
See [development instructions](../README.md#contributing) for prerequisites.
[Native ROS checks](../packages/setup/test/container/README.md) run separately.

[Design index](README.md)

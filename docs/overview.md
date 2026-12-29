# Using Kinex

Open the terminal in the project that owns your robot. The nearest
`.kinex` contains its workspace manifest, devices and programs.

1. Run `kinex doctor` to see interpreter and host availability. Use
   `kinex devices` to inspect saved profiles without connecting.
2. Run `kinex` for standalone or select a host with `--host`. Keep the agent's
   usual sign-in, trust checks and key bindings.
3. Standalone receives live context automatically. External hosts start
   with saved device profiles, operations, skills and reusable functions.
   Ask for the device's status to check its current connection.
4. Ask for the registration, onboarding or calibration workflow when needed.
   A new device stays inactive until you request a load.
5. Save a useful script under `.kinex/programs` and run it again with
   `kinex exec`. This command needs no model or agent installation.

A new session reconnects devices marked loaded. A failed connection leaves
the user's intent in place. Fix the problem and request a load. Unload a
device to keep it inactive across launches.

The default workspace provider is ROS Jazzy. Follow
[ROS environment setup](communication.md#kinex-python) to select Humble,
add interfaces or use the plain uv provider.

## Run a program without a robot

You can check the Python runtime without ROS, a model or a host CLI. Run
these commands in a new directory to keep the example separate from any
robot workspace.

```sh
mkdir .kinex
echo '{"python":{"provider":"uv"}}' > .kinex/kinex.json
cat > hello.py <<'PY'
from kinex import args, finish

finish({"hello": args()["name"]})
PY
kinex exec hello.py name=world
```

The result includes `{"hello": "world"}`. See the [program API](program-api.md)
for device calls, files and images.

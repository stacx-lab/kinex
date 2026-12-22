"""Every child of a campaign, a worker or a principal, runs in a sandbox built from an
empty root: bubblewrap's, or where that cannot run a Docker container's; there is no
other way to run one. It sees the system, Node, Kinex, Python, the campaign's shared
Kinex Python environment and Kinex's configuration, and writes its workspace, its record
and the credentials folder, where credentials are refreshed under a lock every child
shares; a principal's pi-subagents reads the configuration its campaign wrote for it.
The campaign's other files, kinex-sim and the verdicts have no name inside. It shares
the host's network, which DDS to a worker's simulator and the model's API need."""
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

# The Kinex every child runs: this installation's own entry point, with the Node `kinex` runs on.
ROOT = Path(__file__).resolve().parents[2]
KINEX = ROOT / "bin" / "kinex.mjs"
NODE = os.environ.get("KINEX_NODE") or shutil.which("node")
PYTHON = os.path.realpath(sys.executable)
CONFIG = Path(os.environ.get("KINEX_CONFIG_DIR") or Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "kinex")
DATA = Path(os.environ.get("KINEX_DATA_DIR") or Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share") / "kinex")
# Where pi-subagents reads its configuration: the agent folder Kinex gives Pi.
SUBAGENTS = CONFIG / "agent" / "extensions" / "subagent"
# A container's root is its image's, under the host's system folders bound over it.
IMAGE = "ubuntu:24.04"


def package(name):
    """A Node package of this Kinex, found as Node finds it."""
    return next(folder / "node_modules" / name for folder in (ROOT, *ROOT.parents) if (folder / "node_modules" / name / "package.json").exists())


def _system():
    """The system folders as the host has them: on merged-/usr hosts /bin and /lib are links into /usr."""
    folders, links = ["/usr", "/etc"], []
    for name in ("bin", "sbin", "lib", "lib64", "lib32", "libx32"):
        entry = f"/{name}"
        if os.path.islink(entry):
            links.append((os.readlink(entry), entry))
        elif os.path.isdir(entry):
            folders.append(entry)
    # systemd-resolved keeps the resolver file outside /etc.
    resolver = os.path.dirname(os.path.realpath("/etc/resolv.conf")) if os.path.exists("/etc/resolv.conf") else "/etc"
    if resolver != "/etc" and not resolver.startswith("/etc/"):
        folders.append(resolver)
    return folders, links


def _kinex_root():
    """Installed Kinex lives at <prefix>/node_modules/kinex with its dependencies beside it; a checkout keeps them in its own."""
    real = os.path.realpath(KINEX)
    installed = real.find(f"{os.sep}node_modules{os.sep}")
    return real[:installed] if installed > 0 else os.path.dirname(os.path.dirname(real))


def _interpreter(python):
    """A uv environment links to the interpreter it was made from, which may be installed anywhere: that installation.
    A ROS environment holds its own."""
    link = os.path.join(python, ".venv", "bin", "python3") if python else None
    return os.path.dirname(os.path.dirname(os.path.realpath(link))) if link and os.path.exists(link) else None


def _binds(python, folders):
    agent, state = CONFIG / "agent", DATA / "agent"
    # Pi creates and removes its lock beside the real auth.json. Only that directory
    # needs to be writable. Sessions and helper missions are private to the child.
    credentials = state / "credentials"
    auth = credentials / "auth.json"
    if credentials.is_symlink() or auth.is_symlink():
        raise RuntimeError(f"Expected a real credential directory and file at {auth}")
    # Pin the file as a mount too: a child can refresh it but cannot replace it with a link.
    writable = [str(credentials), str(auth)] if auth.is_file() else []
    private = [state / "sessions"] + ([agent / "missions"] if agent.exists() else [])
    # Made here, as the host user: a mount point Docker makes is root's, and the child could not write it.
    for folder in private:
        folder.mkdir(parents=True, exist_ok=True)
    readonly = []
    for target in (os.path.dirname(os.path.dirname(os.path.realpath(NODE))), _kinex_root(), sys.base_prefix, python, _interpreter(python), CONFIG, state):
        # Docker refuses a second mount of one folder; one inside a read-only folder already shows.
        if target and os.path.exists(target) and not any(str(target) == bound or str(target).startswith(bound + "/") for bound in folders + readonly):
            readonly.append(str(target))
    return readonly, writable, list(map(str, private))


def sandboxed(kind, argv, cwd, own, python, name=None, env=None, subagents=None):
    """`argv` run inside the sandbox in `cwd`, which may write `own` (the child's workspace and record). `subagents` is
    the folder whose configuration its pi-subagents reads, in place of the user's."""
    if subagents:
        SUBAGENTS.mkdir(parents=True, exist_ok=True)
    folders, links = _system()
    readonly, writable, private = _binds(python, folders)
    writable += map(str, own)
    # Bound last, over the agent folder it lies in.
    covers = [(str(subagents), str(SUBAGENTS))] if subagents else []
    home = str(Path.home())
    if kind == "docker":
        mount = lambda source, flag="", target=None: ["--mount", f"type=bind,source={source},target={target or source}{flag}"]
        # No --init: Docker puts its init at /sbin, which here is the host's.
        return ["docker", "run", "--rm", *(["--name", name] if name else []), "--network", "host", "--cap-drop", "ALL",
                "--security-opt", "no-new-privileges", "--user", f"{os.getuid()}:{os.getgid()}",
                "--tmpfs", "/tmp:exec,mode=1777", "--tmpfs", f"{home}:exec,mode=1777",
                *[word for target in folders + readonly for word in mount(target, ",readonly")],
                *[word for target in writable for word in mount(target)],
                *[word for folder in private for word in ("--tmpfs", f"{folder}:exec,mode=1777")],
                *[word for source, target in covers for word in mount(source, ",readonly", target)], "--workdir", str(cwd),
                # A container starts with the image's environment, so the child's own is named variable by variable.
                *[word for variable in (env or {}) if re.fullmatch(r"[A-Za-z_]\w*", variable) for word in ("--env", variable)],
                # /dev/shm is the sandbox's own, so DDS reaches the simulator over UDP rather than shared memory.
                "--env", "FASTDDS_BUILTIN_TRANSPORTS=UDPv4", IMAGE, *map(str, argv)]
    return ["bwrap", "--unshare-all", "--share-net", "--die-with-parent", "--new-session", "--cap-drop", "ALL",
            *[word for folder in folders for word in ("--ro-bind", folder, folder)],
            *[word for target, link in links for word in ("--symlink", target, link)],
            # Mounted before the binds, which may lie below them (Node under the home folder, a test run under /tmp).
            "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", home,
            *[word for target in readonly for word in ("--ro-bind", target, target)],
            *[word for target in writable for word in ("--bind", target, target)],
            *[word for folder in private for word in ("--tmpfs", folder)],
            *[word for source, target in covers for word in ("--ro-bind", source, target)], "--chdir", str(cwd), "--setenv", "FASTDDS_BUILTIN_TRANSPORTS", "UDPv4", "--", *map(str, argv)]


def sandbox_of(python):
    """The sandbox children use here: bubblewrap where it can start one, else Docker; a host with neither runs no job."""
    reasons = []
    for kind in ("bwrap", "docker"):
        try:
            run = subprocess.run(sandboxed(kind, ["true"], "/", [], python), capture_output=True, text=True)
            reason = run.returncode and (run.stderr.strip().split("\n")[0] or f"exited {run.returncode}")
        except OSError as error:
            reason = str(error)
        if not reason:
            return kind
        reasons.append(f"{kind}: {reason.removeprefix(kind + ': ')}")
    raise RuntimeError(f"A campaign runs its workers and principals in a sandbox, and none can start here ({'; '.join(reasons)}). "
                       "Install bubblewrap and allow unprivileged user namespaces, or give this user a Docker that can bind Node, Kinex and its folders.")


def containers_of(pid):
    """The prefix of the containers a job's children run in, by the job's process id."""
    return f"kinex-campaign-{pid}-"


def remove_containers(prefix):
    """Removes the containers whose names start with `prefix`: a killed `docker run` leaves its container running.
    One whose child exited on the signal is already being removed by its `--rm`, or is gone: that is removed too."""
    ids = subprocess.run(["docker", "ps", "--all", "--quiet", "--filter", f"name=^{prefix}"], capture_output=True, text=True, check=True).stdout.split()
    if not ids:
        return
    removed = subprocess.run(["docker", "rm", "--force", *ids], capture_output=True, text=True)
    errors = [line for line in removed.stderr.splitlines() if line and not re.search(r"is already in progress|No such container", line)]
    if removed.returncode and errors:
        raise RuntimeError("docker rm: " + "; ".join(errors))


if __name__ == "__main__":
    try:
        print(sandbox_of(None))
    except RuntimeError as error:
        sys.exit(str(error))

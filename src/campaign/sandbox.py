"""A job sees the installation, one workspace and private native session, and its ROS network."""

import os
import re
import subprocess
import sys
from pathlib import Path

from native import installation

from kinex_cli.resources import DATA, PROGRAM

PYTHON = sys.executable
IMAGE = "ubuntu:24.04"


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
    resolver = (
        os.path.dirname(os.path.realpath("/etc/resolv.conf"))
        if os.path.exists("/etc/resolv.conf")
        else "/etc"
    )
    if resolver != "/etc" and not resolver.startswith("/etc/"):
        folders.append(resolver)
    return folders, links


def _interpreter(python):
    """A uv environment links to the interpreter it was made from, which may be installed anywhere: that installation.
    A ROS environment holds its own."""
    link = os.path.join(python, ".venv", "bin", "python3") if python else None
    return os.path.dirname(os.path.dirname(os.path.realpath(link))) if link and os.path.exists(link) else None


def sandboxed(kind, argv, cwd, own, python, name=None, env=None, host=None, credentials=()):
    folders, links = _system()
    files = installation(host)
    jobs = Path(__file__).resolve().parent.parent
    targets = [
        sys.base_prefix,
        sys.prefix,
        DATA.parent,
        PROGRAM,
        jobs / "campaign",
        jobs / "code-as-policy",
        jobs / "code-as-skill",
        python,
        _interpreter(python),
        *files,
    ]
    readonly = []
    for target in targets:
        if (
            target
            and os.path.exists(target)
            and not any(
                str(target) == root or str(target).startswith(root + "/") for root in folders + readonly
            )
        ):
            readonly.append(str(target))
    writable = list(map(str, own))
    covers = credentials
    home = str(Path.home())
    if kind == "docker":
        mount = lambda source, flag="", target=None: [
            "--mount",
            f"type=bind,source={source},target={target or source}{flag}",
        ]
        # No --init: Docker puts its init at /sbin, which here is the host's.
        return [
            "docker",
            "run",
            "--rm",
            *(["--name", name] if name else []),
            "--network",
            "host",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges",
            "--user",
            f"{os.getuid()}:{os.getgid()}",
            "--tmpfs",
            "/tmp:exec,mode=1777",
            "--tmpfs",
            f"{home}:exec,mode=1777",
            *[word for target in folders + readonly for word in mount(target, ",readonly")],
            *[word for target in writable for word in mount(target)],
            *[word for source, target in covers for word in mount(source, ",readonly", target)],
            "--workdir",
            str(cwd),
            # A container starts with the image's environment, so the child's own is named variable by variable.
            *[
                word
                for variable in (env or {})
                if re.fullmatch(r"[A-Za-z_]\w*", variable)
                for word in ("--env", variable)
            ],
            # /dev/shm is the sandbox's own, so DDS reaches the simulator over UDP rather than shared memory.
            "--env",
            "FASTDDS_BUILTIN_TRANSPORTS=UDPv4",
            IMAGE,
            *map(str, argv),
        ]
    return [
        "bwrap",
        "--unshare-all",
        "--share-net",
        "--die-with-parent",
        "--new-session",
        "--cap-drop",
        "ALL",
        *[word for folder in folders for word in ("--ro-bind", folder, folder)],
        *[word for target, link in links for word in ("--symlink", target, link)],
        # Mounted before the binds, which may lie below them (Node under the home folder, a test run under /tmp).
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--tmpfs",
        "/tmp",
        "--tmpfs",
        home,
        *[word for target in readonly for word in ("--ro-bind", target, target)],
        *[word for target in writable for word in ("--bind", target, target)],
        *[word for source, target in covers for word in ("--ro-bind", str(source), str(target))],
        "--chdir",
        str(cwd),
        "--setenv",
        "FASTDDS_BUILTIN_TRANSPORTS",
        "UDPv4",
        "--",
        *map(str, argv),
    ]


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
    raise RuntimeError(
        f"A campaign runs its workers and principals in a sandbox, and none can start here ({'; '.join(reasons)}). "
        "Install bubblewrap and allow unprivileged user namespaces, or give this user a Docker that can bind Kinex and its folders."
    )


def containers_of(pid):
    """The prefix of the containers a job's children run in, by the job's process id."""
    return f"kinex-campaign-{pid}-"


def remove_containers(prefix):
    """Removes the containers whose names start with `prefix`: a killed `docker run` leaves its container running.
    One whose child exited on the signal is already being removed by its `--rm`, or is gone: that is removed too."""
    ids = subprocess.run(
        ["docker", "ps", "--all", "--quiet", "--filter", f"name=^{prefix}"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout.split()
    if not ids:
        return
    removed = subprocess.run(["docker", "rm", "--force", *ids], capture_output=True, text=True)
    errors = [
        line
        for line in removed.stderr.splitlines()
        if line and not re.search(r"is already in progress|No such container", line)
    ]
    if removed.returncode and errors:
        raise RuntimeError("docker rm: " + "; ".join(errors))


if __name__ == "__main__":
    try:
        print(sandbox_of(None))
    except RuntimeError as error:
        sys.exit(str(error))

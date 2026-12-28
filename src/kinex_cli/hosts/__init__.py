"""Per-invocation native CLI configuration. All sessions belong to their host."""

import json
import os
import shutil
import signal
import subprocess
import sys
import tomllib
from contextlib import contextmanager
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory

from kinex_cli.core.workspace.workspace import atomic
from kinex_cli.hosts.external.instructions import native_instructions
from kinex_cli.hosts.standalone.sdk import application

HOSTS = {"pi": "node", "codex": "codex", "claude": "claude", "antigravity": "agy"}


# Codex starts stdio servers with a reduced environment. Keep discovery and
# the selected SROS2 enclave intact without forwarding provider credentials.
ROS_ENV = (
    "ROS_DOMAIN_ID",
    "ROS_AUTOMATIC_DISCOVERY_RANGE",
    "ROS_LOCALHOST_ONLY",
    "ROS_STATIC_PEERS",
    "ROS_SECURITY_ENABLE",
    "ROS_SECURITY_STRATEGY",
    "ROS_SECURITY_KEYSTORE",
    "ROS_SECURITY_ENCLAVE_OVERRIDE",
    "RMW_IMPLEMENTATION",
    "CYCLONEDDS_URI",
    "FASTDDS_DEFAULT_PROFILES_FILE",
    "FASTRTPS_DEFAULT_PROFILES_FILE",
)


def binary(host):
    exe = shutil.which(os.getenv("KINEX_NATIVE_EXECUTABLE", HOSTS[host]))
    if not exe and host == "pi":
        raise ValueError("Install Node.js >=22.19 for the Kinex standalone terminal")
    if not exe:
        raise ValueError(f"Install {HOSTS[host]} and sign in with its native CLI")
    return exe


def server_config(ws, options):
    args = ["-I", "-m", "kinex_cli", "mcp", "--workspace", str(ws.cwd), "--host", options.host]
    if options.auto:
        args += ["--auto"]
    if options.enable_recording:
        args += ["--enable-recording"]
    for allow in options.allow:
        args += ["--allow", allow]
    for spec in options.record:
        args += ["--record", spec]
    if options.job_result:
        args += ["--evidence", str(Path(options.job_result).with_name("tools.jsonl"))]
    return dict(command=sys.executable, args=args)


def codex_overrides(prompt):
    # CLI overrides replace user settings, including the entire namespace list.
    path = Path(os.environ.get("CODEX_HOME", Path.home() / ".codex")) / "config.toml"
    config = tomllib.loads(path.read_text()) if path.is_file() else {}
    if existing := config.get("developer_instructions"):
        prompt = existing + "\n\n" + prompt
    mode = config.get("features", {}).get("code_mode", {})
    direct = mode.get("direct_only_tool_namespaces", []) if isinstance(mode, dict) else []
    if "mcp__kinex" not in direct:
        direct.append("mcp__kinex")
    return [
        "-c",
        "developer_instructions=" + json.dumps(prompt, ensure_ascii=False),
        "-c",
        "features.code_mode.direct_only_tool_namespaces=" + json.dumps(direct, ensure_ascii=False),
    ]


def overlay_home(root, home, server, instructions):
    # Keep agy's state and other rules. Only the MCP file and Kinex rules are private.
    for relative, skip in [
        ("", {".gemini"}),
        (".gemini", {"config"}),
        (".gemini/config", {"mcp_config.json", "rules"}),
        (".gemini/config/rules", set()),
    ]:
        dest = root / relative
        dest.mkdir(exist_ok=True)
        src = home / relative
        if src.is_dir():
            for entry in src.iterdir():
                if entry.name not in skip:
                    (dest / entry.name).symlink_to(entry)
    config = Path(".gemini/config/mcp_config.json")
    data = json.loads((home / config).read_text().strip() or "{}") if (home / config).exists() else {}
    data.setdefault("mcpServers", {})["kinex"] = server
    atomic(root / config, json.dumps(data))
    # agy truncates individual rules at 24,000 bytes. Split on UTF-8 boundaries.
    header = b"---\ntrigger: always_on\n---\n"
    payload = instructions.encode()
    part = 0
    while payload:
        chunk = payload[: 24000 - len(header)].decode(errors="ignore").encode()
        with NamedTemporaryFile(
            dir=root / config.parent / "rules", prefix=f"kinex-{part:03}-", suffix=".md", delete=False
        ) as rule:
            rule.write(header + chunk)
        payload = payload[len(chunk) :]
        part += 1


@contextmanager
def invocation(ws, options):
    host = options.host
    exe = binary(host)
    env = os.environ.copy()
    env.pop("KINEX_NATIVE_EXECUTABLE", None)
    if host == "pi":
        yield application(options, exe, env), env
        return
    config = server_config(ws, options)
    instructions = native_instructions(ws)
    args = [exe]
    if options.model:
        args += ["--model", options.model]
    if options.thinking:
        args += (
            ["-c", "model_reasoning_effort=" + json.dumps(options.thinking)]
            if host == "codex"
            else ["--effort", options.thinking]
        )
    sid = options.session
    resume = options.cont
    headless = options.print
    prompt = options.prompt
    if host == "codex":
        config["env_vars"] = [key for key in ROS_ENV if key in env]
        table = ", ".join(f"{k} = {json.dumps(v, ensure_ascii=False)}" for k, v in config.items())
        args += [
            "--enable",
            "mcp_tool_list_changed",
            *codex_overrides(instructions),
            "-c",
            "mcp_servers.kinex={" + table + ",startup_timeout_sec=90,tool_timeout_sec=3600,required=true}",
        ]
        if headless:
            args += ["exec", "--json", "--skip-git-repo-check"]
        if sid or resume:
            args += ["resume", sid or "--last"]
    elif host == "claude":
        args += [
            "--mcp-config",
            json.dumps({"mcpServers": {"kinex": config}}),
            "--append-system-prompt",
            instructions,
        ]
        if sid:
            args += ["--resume", sid]
        elif resume:
            args += ["--continue"]
        if headless:
            args += ["-p", "--verbose", "--output-format", "stream-json"]
    else:
        if sid:
            args += ["--conversation", sid]
        elif resume:
            args += ["--continue"]
        if headless:
            if options.mode == "json" or options.job_result:
                args += ["--output-format", "stream-json"]
            args += ["-p"]
        elif prompt:
            args += ["--prompt-interactive"]
        with TemporaryDirectory(prefix="kinex-agy-") as tmp:
            home = Path.home()
            overlay_home(Path(tmp), home, config, instructions)
            env["HOME"] = tmp
            yield args + ([prompt] if prompt else []), env
        return
    yield args + (["--", prompt] if prompt else []), env


def event(host, item):
    """Only extract the final answer, resume key and reported usage for the caller."""
    kind = item.get("type")
    if host == "pi" and kind == "kinex_result":
        return dict(answer=item["answer"])
    if host == "pi" and kind == "message_end":
        msg = item.get("message", {})
        if msg.get("role") == "assistant":
            return dict(
                answer="".join(p["text"] for p in msg["content"] if p.get("type") == "text"),
                error=msg.get("errorMessage"),
                usage=msg.get("usage"),
            )
    if host == "codex":
        if kind == "thread.started":
            return dict(session=item.get("thread_id"))
        if kind == "item.completed" and item["item"].get("type") == "agent_message":
            return dict(answer=item["item"]["text"])
        if kind == "turn.completed":
            return dict(usage=item.get("usage"))
        if kind == "turn.failed":
            return dict(error=item.get("error", {}).get("message", "Turn failed"))
    if kind == "result":
        return dict(
            answer=item.get("result", ""),
            session=item.get("session_id") or item.get("conversation_id"),
            usage=item.get("usage"),
            cost=item.get("total_cost_usd"),
            error=item.get("result") if item.get("is_error") else None,
        )
    return {}


def launch(ws, options):
    with invocation(ws, options) as (args, env):
        # Text mode lets Pi write just the answer, avoiding a second trip for images and tool events.
        capture = options.print and (
            options.host in ("codex", "claude") or options.mode == "json" or bool(options.job_result)
        )
        proc = subprocess.Popen(
            args,
            cwd=ws.cwd,
            env=env,
            text=True,
            stdout=subprocess.PIPE if capture else None,
            stdin=subprocess.DEVNULL if options.print else None,
        )

        def forward(sig, frame):
            if proc.poll() is None:
                proc.send_signal(sig)

        old = {s: signal.signal(s, forward) for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)}

        def expire(sig, frame):
            raise TimeoutError(f"{options.host} timed out after {options.timeout}s")

        if options.timeout:
            old[signal.SIGALRM] = signal.signal(signal.SIGALRM, expire)
            signal.setitimer(signal.ITIMER_REAL, options.timeout)
        summary = {}
        try:
            if capture:
                for line in proc.stdout:
                    if options.mode == "json":
                        print(line, end="", flush=True)
                    try:
                        item = json.loads(line)
                    except ValueError:
                        print(line, end="", file=sys.stderr)
                        continue
                    if isinstance(item, dict):
                        summary.update(event(options.host, item))
                if options.mode != "json":
                    if summary.get("answer"):
                        print(summary["answer"])
                    if summary.get("error"):
                        print(summary["error"], file=sys.stderr)
            code = proc.wait()
        finally:
            if options.timeout:
                signal.setitimer(signal.ITIMER_REAL, 0)
            for sig, handler in old.items():
                signal.signal(sig, handler)
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
        if options.job_result:
            path = Path(options.job_result)
            if not code and not summary.get("answer") and not summary.get("error"):
                summary["error"] = "Missing native result"
            if options.host == "codex" and options.session and summary.get("usage"):
                # Codex reports cumulative usage when a thread is resumed.
                usage = summary["usage"]
                for previous in path.parent.glob("turn-*.json"):
                    saved = json.loads(previous.read_text())
                    if saved.get("session") == options.session:
                        for key, value in (saved.get("usage") or {}).items():
                            if isinstance(value, int) and key in usage:
                                usage[key] = max(0, usage[key] - value)
            atomic(path, json.dumps(dict(host=options.host, code=code, **summary)))
        return 128 - code if code < 0 else code or int(bool(summary.get("error")))

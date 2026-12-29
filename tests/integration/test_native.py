"""Opt-in checks with native CLIs, isolated homes and localhost model fixtures."""

import json
import os
import shutil
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from kinex_cli.cli import options
from kinex_cli.core.workspace.workspace import atomic
from kinex_cli.hosts.launch import invocation

pytestmark = pytest.mark.skipif(
    os.getenv("KINEX_NATIVE_TESTS") != "1", reason="requires installed native CLIs"
)


class Provider(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.send_error(404)

    def do_POST(self):
        body = self.rfile.read(int(self.headers["content-length"]))
        if self.headers.get("content-encoding") == "zstd":
            body = subprocess.check_output(["zstd", "-d", "-q"], input=body)
        request = json.loads(body)
        self.server.requests.append(request)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        if "chat/completions" in self.path:
            self.pi()
        elif "responses" in self.path:
            self.codex()
        else:
            self.claude()

    def event(self, kind, **data):
        payload = json.dumps(dict(type=kind, **data))
        self.wfile.write(f"event: {kind}\ndata: {payload}\n\n".encode())

    def pi(self):
        call = dict(
            index=0,
            id="call_1",
            type="function",
            function=dict(
                name="exec",
                arguments=json.dumps({"python": "import kinex; kinex.finish(712536)"}),
            ),
        )
        delta = (
            dict(role="assistant", tool_calls=[call])
            if len(self.server.requests) == 1
            else dict(role="assistant", content="fixture success")
        )
        for chunk, reason in [(delta, None), ({}, "tool_calls" if "tool_calls" in delta else "stop")]:
            obj = dict(
                id="response",
                object="chat.completion.chunk",
                created=1,
                model="test",
                choices=[dict(index=0, delta=chunk, finish_reason=reason)],
            )
            self.wfile.write(f"data: {json.dumps(obj)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")

    def codex(self):
        result = dict(
            id="resp",
            object="response",
            model=self.server.requests[-1]["model"],
            created_at=1,
            status="in_progress",
            output=[],
        )
        self.event("response.created", response=result)
        msg = dict(id="msg", type="message", role="assistant", content=[])
        self.event("response.output_item.added", output_index=0, item=msg)
        self.event(
            "response.output_text.delta",
            output_index=0,
            content_index=0,
            delta="fixture success",
            item_id="msg",
        )
        msg["content"] = [dict(type="output_text", text="fixture success", annotations=[])]
        self.event("response.output_item.done", output_index=0, item=msg)
        result.update(
            status="completed", output=[msg], usage=dict(input_tokens=30, output_tokens=2, total_tokens=32)
        )
        self.event("response.completed", response=result)

    def claude(self):
        self.event(
            "message_start",
            message=dict(
                id="msg",
                type="message",
                role="assistant",
                content=[],
                model="claude-sonnet-4-5",
                stop_reason=None,
                stop_sequence=None,
                usage=dict(input_tokens=30, output_tokens=1),
            ),
        )
        self.event("content_block_start", index=0, content_block=dict(type="text", text=""))
        self.event("content_block_delta", index=0, delta=dict(type="text_delta", text="fixture success"))
        self.event("content_block_stop", index=0)
        self.event(
            "message_delta",
            delta=dict(stop_reason="end_turn", stop_sequence=None),
            usage=dict(output_tokens=2),
        )
        self.event("message_stop")


@pytest.fixture
def provider():
    with ThreadingHTTPServer(("127.0.0.1", 0), Provider) as server:
        server.requests = []
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join()


@pytest.mark.parametrize(
    ("host", "model"), [("pi", "fake/test"), ("codex", "gpt-6.3-astra"), ("claude", "claude-sonnet-4-5")]
)
def test_native_first_request_and_continue(prepared, provider, host, model):
    atomic(prepared.root / "skills/sense/SKILL.md", "---\ndescription: inspect sensor 7612\n---\n")
    home = prepared.cwd / "home"
    url = f"http://127.0.0.1:{provider.server_port}"
    env = dict(
        HOME=str(home),
        PATH=os.environ["PATH"],
        PI_CODING_AGENT_DIR=str(home / ".pi/agent"),
        PI_SKIP_VERSION_CHECK="1",
        PI_OFFLINE="1",
        ANTHROPIC_API_KEY="mock",
        ANTHROPIC_BASE_URL=url,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1",
        OPENAI_API_KEY="mock",
        OPENAI_BASE_URL=url + "/v1",
        CODEX_HOME=str(home / ".codex"),
    )
    config = dict(
        api="openai-completions",
        baseUrl=url + "/v1",
        apiKey="mock",
        models=[
            dict(
                id="test",
                name="Fake",
                input=["text", "image"],
                contextWindow=128000,
                maxTokens=4096,
                reasoning=False,
            )
        ],
    )
    atomic(home / ".pi/agent/models.json", json.dumps(dict(providers=dict(fake=config))))
    atomic(
        home / ".codex/config.toml",
        f'model_provider="fixture"\n[model_providers.fixture]\nname="fixture"\nbase_url="{url}/v1"\nwire_api="responses"\nenv_key="OPENAI_API_KEY"\n',
    )
    for resume in (False, True):
        provider.requests.clear()
        args = [
            sys.executable,
            "-m",
            "kinex_cli",
            "run",
            "--host",
            host,
            "--model",
            model,
            "--auto",
            "--timeout",
            "35",
        ]
        args += ["--continue", "next request"] if resume else ["first user request"]
        run = subprocess.run(args, cwd=prepared.cwd, env=env, capture_output=True, text=True, timeout=42)
        assert run.returncode == 0 and "fixture success" in run.stdout, run.stderr[-600:]
        first = next(
            r for r in provider.requests if r.get("tools") or any(i.get("tools") for i in r.get("input", []))
        )
        assert "mcp__kinex__kinex_context" not in json.dumps(first)
        if resume:
            assert "first user request" in json.dumps(first)
        if host == "pi":
            assert "Extension error" not in run.stderr
            names = {t["function"]["name"] for t in first["tools"]}
            assert {"exec", "question", "grep", "find", "ls", "lib", "device_stop"} <= names
            assert not {"workflow", "kinex_context", "record"} & names
            assert not any(n.startswith("mcp__kinex__") for n in names)
            assert "<kinex_context>" in json.dumps(first["messages"])
            assert "# Robotics" in json.dumps(first["messages"])
            assert "712536" in json.dumps(provider.requests[-1]["messages"][-1])
        else:
            if host == "codex":
                tools = first.get("tools") or next(i["tools"] for i in first["input"] if i.get("tools"))
                namespaces = {t.get("name"): t for t in tools}
                assert "functions" in namespaces
                kinex = {t["name"]: t for t in namespaces["mcp__kinex"]["tools"]}
                assert {
                    "device",
                    "device_stop",
                    "exec",
                    "lib",
                    "profile_write",
                    "setup_plan",
                    "skill",
                    "workflow",
                } == set(kinex)
                assert "python" in kinex["exec"]["parameters"]["properties"]
                prompt = json.dumps([i for i in first["input"] if i.get("role") == "developer"])
            else:
                prompt = json.dumps(first["system"])
            assert "# Robotics" in prompt and "inspect sensor 7612" in prompt
            assert prompt.count("<kinex_context>") == prompt.count("</kinex_context>") == 1
            assert json.dumps(first).count("<kinex_context>") == 1


def test_native_agy_configuration(ws, monkeypatch):
    assert shutil.which("agy")
    home = ws.cwd / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    cfg = options(["--host", "antigravity", "--continue"])[1]
    with invocation(ws, cfg) as (args, env):
        rules = Path(env["HOME"]) / ".gemini/config/rules"
        rule = next(rules.glob("kinex-*.md")).read_text()
        assert rule.startswith("---\ntrigger: always_on\n---\n# Robotics")
        assert str(ws.root) in rule and rule.endswith("</kinex_context>")
        result = subprocess.run(
            [args[0], "mcp", "list"], env=env, cwd=ws.cwd, text=True, capture_output=True, timeout=10
        )
        assert result.returncode == 0 and "kinex_cli" in result.stdout
    assert not (home / ".gemini/config/mcp_config.json").exists()
    assert not rules.exists()

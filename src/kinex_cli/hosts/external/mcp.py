"""MCP adapter. Keep the event loop responsive while the model runs a program."""

import asyncio
import base64
import json
from contextlib import asynccontextmanager
from pathlib import Path

import anyio
from jsonschema import Draft202012Validator
from mcp import types
from mcp.server.lowlevel import NotificationOptions, Server
from mcp.server.stdio import stdio_server

from kinex_cli.agent.lifecycle import result as tool_result
from kinex_cli.agent.lifecycle import supervise
from kinex_cli.setup.workflows import WORKFLOWS, workflow

MCP_TOOLS = {
    "workflow": dict(
        name="workflow",
        description="Read a Kinex procedure with the user's objective. Does not run it.",
        inputSchema=dict(
            type="object",
            properties=dict(name=dict(type="string", enum=list(WORKFLOWS)), objective=dict(type="string")),
            required=["name"],
            additionalProperties=False,
        ),
    ),
}
WORKFLOW_VALIDATOR = Draft202012Validator(MCP_TOOLS["workflow"]["inputSchema"])


def text(value):
    return types.TextContent(
        type="text", text=value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    )


def adapter(session):
    client = None

    async def watch():
        # External editors and the host's own write tool never pass through this server.
        while True:
            await asyncio.sleep(1)
            if client:
                try:
                    if await session.refresh_tools():
                        await client.send_tool_list_changed()
                except (anyio.BrokenResourceError, anyio.ClosedResourceError):
                    return

    @asynccontextmanager
    async def lifespan(_server):
        async with asyncio.TaskGroup() as tasks:
            watcher = tasks.create_task(watch())
            try:
                yield
            finally:
                watcher.cancel()

    server = Server("kinex", lifespan=lifespan)

    @server.list_tools()
    async def listing():
        nonlocal client
        client = server.request_context.session
        await session.refresh_tools()
        return [types.Tool(**item) for item in (session.catalog.tools | MCP_TOOLS).values()]

    async def confirm(permission, args):
        client = server.request_context.session
        if not client.check_client_capability(
            types.ClientCapabilities(elicitation=types.ElicitationCapability())
        ):
            return False
        result = await client.elicit_form(
            f"Allow Kinex {permission}? {json.dumps(args)[:1200]}",
            {
                "type": "object",
                "properties": {"approve": {"type": "boolean", "title": "Approve once"}},
                "required": ["approve"],
            },
        )
        return result.action == "accept" and (result.content or {}).get("approve") is True

    async def invoke(name, arguments):
        if name == "workflow":
            WORKFLOW_VALIDATOR.validate(arguments)
            return workflow(**arguments)
        return await session.call(name, arguments, confirm)

    @server.call_tool(validate_input=False)
    async def call(name, arguments):
        task = asyncio.create_task(invoke(name, arguments))
        try:
            value = await asyncio.shield(task)
            data = tool_result(session, name, arguments, value)
            blocks = [text(data["text"])]
            for item in data["files"]:
                content = await asyncio.to_thread(Path(item["path"]).read_bytes)
                blocks.append(
                    types.ImageContent(
                        type="image", mimeType=item["mimeType"], data=base64.b64encode(content).decode()
                    )
                )
            return types.CallToolResult(content=blocks, isError=data["isError"])
        except asyncio.CancelledError:
            if not task.done():
                task.cancel()
                with anyio.CancelScope(shield=True):
                    await asyncio.gather(task, return_exceptions=True)
            if asyncio.current_task().cancelling():
                raise
            return types.CallToolResult(content=[text({"error": "Interrupted by stop"})], isError=True)
        except Exception as e:
            return types.CallToolResult(content=[text({"error": str(e) or type(e).__name__})], isError=True)

    return server


async def run_server(session, record=None):
    server = adapter(session)

    async with supervise(session, record), stdio_server() as (reader, writer):
        options = server.create_initialization_options(NotificationOptions(tools_changed=True))
        await server.run(reader, writer, options)

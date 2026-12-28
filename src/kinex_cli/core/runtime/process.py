"""Own each child process group and multiplex the Kinex newline dialog."""

import asyncio
import json
import os
import signal
from uuid import uuid4


async def terminate(proc, grace=0):
    if proc.stdin:
        proc.stdin.close()
    if grace:
        try:
            await asyncio.wait_for(proc.wait(), grace)
        except TimeoutError:
            pass
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(proc.pid, sig)
        except ProcessLookupError:
            break
        if sig == signal.SIGTERM:
            await asyncio.sleep(0.25)
    await proc.wait()


async def run(command, cwd, env, stdin=None):
    proc = await asyncio.create_subprocess_exec(
        *command,
        cwd=cwd,
        env=env,
        start_new_session=True,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        out, err = await proc.communicate(stdin or b"")
        if proc.returncode:
            raise RuntimeError(
                (err or out)[-4000:].decode(errors="replace") or f"{command[0]} exited {proc.returncode}"
            )
        return out
    finally:
        await terminate(proc)


class Peer:
    def __init__(self, proc, callback):
        self.proc = proc
        self.callback = callback
        self.output = ""
        self.errors = ""
        self.pending = {}
        self.events = asyncio.Queue()
        self.closed = False
        self.reader = asyncio.create_task(self.read())
        self.stderr = asyncio.create_task(self.drain())

    @classmethod
    async def open(cls, command, cwd, env, callback=None):
        proc = await asyncio.create_subprocess_exec(
            *command,
            cwd=cwd,
            env=env,
            start_new_session=True,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            limit=64 << 20,
        )
        return cls(proc, callback)

    async def drain(self):
        while data := await self.proc.stderr.read(16384):
            self.errors = (self.errors + data.decode(errors="replace"))[-8192:]

    async def send(self, msg):
        self.proc.stdin.write(json.dumps(msg, allow_nan=False).encode() + b"\n")
        await self.proc.stdin.drain()

    async def read(self):
        cause = "Child dialog ended"
        try:
            while line := await self.proc.stdout.readline():
                msg = json.loads(line)
                key = msg.get("id")
                if "output" in msg:
                    self.output = (self.output + msg["output"])[-(4 << 20) :]
                elif "call" in msg:
                    try:
                        reply = {"ok": True, **(await self.callback(msg))}
                    except Exception as e:
                        reply = {"ok": False, "error": str(e)}
                    await self.send({"id": key, **reply})
                elif key is None:
                    self.events.put_nowait(msg)
                elif (future := self.pending.get(key)) and not future.done():
                    if msg.get("ok"):
                        future.set_result(msg.get("data"))
                    else:
                        future.set_exception(RuntimeError(msg.get("error", "Operation failed")))
        except Exception as e:
            cause = str(e)
        finally:
            self.closed = True
            for future in self.pending.values():
                if not future.done():
                    future.set_exception(RuntimeError(self.errors or cause))
            self.events.put_nowait({"error": self.errors or cause})

    async def request(self, action, args=None, timeout=15):
        if self.closed:
            raise RuntimeError(self.errors or "Child has exited")
        key = uuid4().hex
        future = asyncio.get_running_loop().create_future()
        self.pending[key] = future
        try:
            await self.send(dict(id=key, action=action, args=args or {}))
            return await asyncio.wait_for(asyncio.shield(future), timeout)
        except (asyncio.CancelledError, TimeoutError) as e:
            try:
                await self.send(dict(id=uuid4().hex, cancel=key))
                await asyncio.wait_for(asyncio.shield(future), 1)
            except Exception:
                if not future.done():
                    await self.close(force=True)
            if isinstance(e, TimeoutError):
                raise TimeoutError(f"{action} timed out after {timeout}s") from e
            raise
        finally:
            self.pending.pop(key)
            if future.done() and not future.cancelled():
                future.exception()

    async def close(self, force=False):
        self.closed = True
        await terminate(self.proc, 0 if force else 3)
        await asyncio.gather(self.reader, self.stderr, return_exceptions=True)

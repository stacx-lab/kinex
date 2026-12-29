"""Execute a validated, authorized request within the session queue."""

import asyncio

from kinex_cli.core.runtime.runtime import model_tree
from kinex_cli.core.workspace.profiles import check_frames
from kinex_cli.setup.plan import Setup


async def dispatch(session, name, args):
    if name == "skill":
        return await asyncio.to_thread(session.ws.resources.skill, args["name"])
    if name == "lib":
        return await asyncio.to_thread(session.ws.resources.library, **args)
    if name == "setup_plan":
        return Setup(session.ws).call(**args)
    if name == "profile_write":
        path, value = session.ws.patch(**args)
        if args["kind"] == "device":
            tree = await model_tree(session.ws, value)
            check_frames({value["name"]: value}, {value["name"]: tree or {}}, False)
        session.ws.save(path, value)
        return value
    if name == "device":
        n = args["deviceID"]
        if args["action"] == "status":
            return session.rt.status()[n]
        if args["action"] == "load":
            return await session.rt.load(n)
        await session.recorder.detach(n)
        return await session.rt.unload(n)
    if name == "record":
        await session.rt.warm()
        return await session.recorder.call(**args)
    if name == "exec":
        return await session.rt.execute(**args)
    return await session.rt.execute(file=session.catalog.program(name), args=args)

"""Read-only camera subscriptions on the host loop, independent of the program's event loop."""

import asyncio
import base64
import io

from kinex import _emit
from kinex.communication import Scope


def encode(messages):
    from PIL import Image
    from kinex.common.camera import array

    frames = {}
    for name, message in messages.items():
        if message.encoding not in ("rgb8", "bgr8", "mono8"):
            continue
        try:
            image = Image.fromarray(array(message))
            image.thumbnail((512, 512))
            data = io.BytesIO()
            image.save(data, "JPEG", quality=75)
            frames[name] = base64.b64encode(data.getvalue()).decode("ascii")
        except (ValueError, OSError):
            continue
    return frames


async def observe(cell, bridge, catalog):
    topics = {name: spec for name, spec in catalog.items()
              if spec["transport"] == "topic" and spec["direction"] == "output"
              and spec["type"] == "sensor_msgs/msg/Image" and not name.endswith(".depth")}
    if not topics:
        return
    async with Scope(bridge) as scope:
        streams = {name: scope.subscribe(spec, depth=1) for name, spec in topics.items()}
        loop = asyncio.get_running_loop()
        tick = loop.time()
        while True:
            tick = max(tick + .5, loop.time())
            await asyncio.sleep(tick - loop.time())
            # Drain only our depth-one buffers. A silent camera never holds up another.
            messages = {name: stream.buffer.pop() for name, stream in streams.items() if stream.buffer}
            if messages:
                frames = await asyncio.to_thread(encode, messages)
                if frames:
                    cell.sample.clear()
                    _emit({"cell": cell.id, "frames": frames})
                    await cell.sample.wait()

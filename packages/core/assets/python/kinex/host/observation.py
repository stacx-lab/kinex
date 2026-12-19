"""Read-only camera subscriptions on the host loop, independent of the program's event loop."""

import asyncio
import base64
import io

from kinex import _call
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


async def observe(identifier, bridge, catalog):
    topics = {name: spec for name, spec in catalog.items()
              if spec["transport"] == "topic" and spec["direction"] == "output"
              and spec["type"] == "sensor_msgs/msg/Image" and not name.endswith(".depth")}
    if not topics:
        return
    async with Scope(bridge) as scope:
        streams = {name: scope.subscribe(spec, depth=1) for name, spec in topics.items()}
        # A single wake-up for any camera. Depth-one queues retain only the
        # latest frames while the consumer is deciding, including across execs.
        fresh = asyncio.Event()
        for stream in streams.values():
            stream.event = fresh
        while True:
            if not any(stream.buffer for stream in streams.values()):
                await fresh.wait()
            fresh.clear()
            messages = {name: stream.buffer.pop() for name, stream in streams.items() if stream.buffer}
            frames = await asyncio.to_thread(encode, messages)
            if frames:
                await _call({"call": "frames", "observer": identifier, "frames": frames})

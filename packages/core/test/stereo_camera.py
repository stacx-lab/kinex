"""Stereo reads keep each eye's stamp and frame; geometry uses the selected eye's calibration."""
import asyncio
import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace as NS
import unittest
from unittest.mock import PropertyMock, patch

from kinex.communication import ambient
from kinex.lib import images
from kinex.common.camera import frame, stereo_frame
from kinex.device import Device


def image(sec, frame_id, width=4, height=2):
    return NS(header=NS(stamp=NS(sec=sec, nanosec=0), frame_id=frame_id), encoding="rgb8", is_bigendian=False,
              width=width, height=height, step=width * 3, data=bytes(width * height * 3))


class Stream:
    buffer, latest = (), None

    def __init__(self, messages):
        self.messages, self.closed = list(messages), False

    async def next(self, timeout_s=None, retained=False):
        if not self.messages:
            await asyncio.sleep(3600)
        return self.messages.pop(0)

    def close(self):
        self.closed = True


class Scope:
    def __init__(self, **streams):
        self.streams = streams
        self.requests = []
        self.catalog = {f"camera.{name}": {"timeout_s": 5, "direction": "output", "stream": stream} for name, stream in streams.items()}
        self.topics = {}

    def subscribe(self, spec, depth):
        return spec["stream"]

    def operation(self, reference, transport=None):
        return self.catalog[reference]

    def device(self, name):
        return Device(self, name)

    async def request(self, reference, **fields):
        self.requests.append((reference, fields))
        if reference.endswith(".geometry"):
            pinhole = {"model": "pinhole", "fx": 1, "fy": 1, "cx": 0, "cy": 0, "skew": 0}
            streams = {eye: {"width": 4, "height": 2, "frame": f"camera/{eye}", "calibration_id": eye,
                             "projection": pinhole, "distortion": {"model": "opencv_fisheye", "coefficients": [0, 0, 0, 0]}}
                       for eye in ("left", "right")}
            return {"streams": streams}
        return {"rays": [[float(u), float(v), 1.] for u, v in fields["pixels"]]}


STEREO = {"type": "rgb", "layout": "stereo", "left": {"width": 4, "height": 2}, "right": {"width": 4, "height": 2}}


class StereoFrames(unittest.IsolatedAsyncioTestCase):
    async def test_pair_keeps_each_stamp_and_closes_streams(self):
        left, right = Stream([image(1, "camera/left")]), Stream([image(2, "camera/right")])
        pair = await stereo_frame(Scope(left_image=left, right_image=right).device("camera"))
        self.assertEqual([item.header.frame_id for item in pair], ["camera/left", "camera/right"])
        self.assertEqual([item.header.stamp.sec for item in pair], [1, 2])
        self.assertTrue(left.closed and right.closed)

    async def test_single_read_selects_an_eye(self):
        scope = Scope(left_image=Stream([]), right_image=Stream([image(3, "camera/right")]))
        self.assertEqual((await frame(scope.device("camera"), eye="right"))[0].header.frame_id, "camera/right")
        with patch.object(Device, "profile", new_callable=PropertyMock, return_value=STEREO):
            with self.assertRaisesRegex(ValueError, "eye is required"), ambient(scope):
                await images.camera_frame("camera")
        with patch.object(Device, "profile", new_callable=PropertyMock, return_value={"type": "rgb", "layout": "mono", "color": {}}):
            with self.assertRaisesRegex(ValueError, "eye is required"), ambient(scope):
                await images.camera_frame("camera", eye="left")

    async def test_snapshot_returns_both_eyes_and_the_later_stamp(self):
        msg = ModuleType("sensor_msgs.msg")
        msg.Image, msg.JointState = NS, type("JointState", (), {})
        ros = {"sensor_msgs": ModuleType("sensor_msgs"), "sensor_msgs.msg": msg}
        scope = Scope(left_image=Stream([image(1, "camera/left")]), right_image=Stream([image(2, "camera/right")]))
        with patch.dict(sys.modules, ros), patch.dict(sys.modules, {"rclpy": ModuleType("rclpy")}):
            from kinex.host.device import DeviceHost
            host = DeviceHost()
            host.io, host.profile = scope, {**STEREO, "name": "camera", "runtime": {}, "operations": {}}
            sample = await host.run("$sample", {})
        self.assertNotEqual(sample["left_file"], sample["right_file"])
        self.assertEqual((sample["left_frame_id"], sample["right_frame_id"]), ("camera/left", "camera/right"))
        self.assertEqual((sample["left_timestamp"], sample["right_timestamp"], sample["timestamp"]), (1, 2, 2))
        self.assertNotIn("file", sample)
        for key in ("left_file", "right_file"):
            Path(sample[key]).unlink()


class DeviceCalls(unittest.IsolatedAsyncioTestCase):
    async def test_a_call_and_a_sample_take_the_operation_the_profile_declares(self):
        """A host call reads an operation by its profile's declaration; a sample, the first image output."""
        msg = ModuleType("sensor_msgs.msg")
        msg.Image, msg.JointState = NS, type("JointState", (), {})
        ros = {"sensor_msgs": ModuleType("sensor_msgs"), "sensor_msgs.msg": msg}
        scope = Scope(left_image=Stream([image(5, "camera/left"), image(6, "camera/left")]))
        with patch.dict(sys.modules, ros), patch.dict(sys.modules, {"rclpy": ModuleType("rclpy")}):
            from kinex.host.device import DeviceHost
            host = DeviceHost()
            host.io, host.profile = scope, {"name": "camera", "type": "other", "runtime": {}, "operations": {
                "left_image": {"direction": "output", "transport": "topic", "type": "sensor_msgs/msg/Image"}}}
            read, sample = await host.run("left_image", {}), await host.run("$sample", {})
        self.assertEqual((read["timestamp"], sample["timestamp"]), (5, 6))


class StereoGeometry(unittest.IsolatedAsyncioTestCase):
    async def test_each_eye_unprojects_with_its_own_calibration(self):
        scope = Scope()
        scope.catalog.update({f"camera.{name}": {} for name in ("geometry", "unproject")})
        with patch.object(Device, "profile", new_callable=PropertyMock, return_value=STEREO), ambient(scope):
            geometry = await images.camera_geometry("camera")
            await geometry.unproject([[1, 1]], "right")
        unproject = next(fields for reference, fields in scope.requests if reference == "camera.unproject")
        self.assertEqual((unproject["stream"], unproject["calibration_id"]), ("right", "right"))


if __name__ == "__main__":
    unittest.main()

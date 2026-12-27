"""Lib programs use protocol operations through the ambient scope; numerical payloads stay in Python."""
import asyncio
import json
from pathlib import Path
import sys
from types import SimpleNamespace as NS, ModuleType
import unittest
from unittest.mock import AsyncMock, Mock, patch

import numpy as np
# Loaded before any test swaps sys.modules: an extension module loads once per process.
from scipy.spatial.transform import RigidTransform

from kinex import lib
from kinex.communication import ambient
from kinex.values import components, pose
from kinex.errors import RPCError
from kinex.lib.frames import lookup_transform


class Library(unittest.IsolatedAsyncioTestCase):
    def test_modules_load_on_first_use_and_stay_modules(self):
        self.assertIs(lib.frames.lookup_transform, lookup_transform)
        self.assertTrue(callable(lib.images.camera_geometry))
        for name in ("missing", "_private"):
            with self.assertRaises(AttributeError):
                getattr(lib, name)

    def test_workspace_roots_extend_and_override_builtin_modules(self):
        import subprocess
        import tempfile
        with tempfile.TemporaryDirectory() as near, tempfile.TemporaryDirectory() as far:
            Path(near, "motion.py").write_text("ORIGIN = 'near'\n")
            Path(far, "motion.py").write_text("ORIGIN = 'far'\n")
            Path(far, "tasks", "tabletop").mkdir(parents=True)
            Path(far, "tasks", "tabletop", "pick.py").write_text("from kinex.lib import frames\ndef pick(): return frames.__name__\n")
            code = "from kinex import lib; print(lib.motion.ORIGIN, lib.tasks.tabletop.pick.pick(), lib.kinematics.__name__)"
            output = subprocess.run([sys.executable, "-c", code], env={"PYTHONPATH": str(Path(lib.__file__).parents[2]), "KINEX_LIB": f"{near}:{far}"},
                                    capture_output=True, text=True, check=True).stdout
        self.assertEqual(output.split(), ["near", "kinex.lib.frames", "kinex.lib.kinematics"])

    async def test_ambient_scope_is_required_and_scoped_to_its_block(self):
        from kinex import device, world
        with self.assertRaisesRegex(RuntimeError, "no communication scope"):
            device("a")
        with ambient(NS(catalog={"a.b": {}}, world=NS(rate=lambda hz: hz))):
            self.assertEqual((device("a").scope.catalog, world.rate(5)), ({"a.b": {}}, 5))
        with self.assertRaises(RuntimeError):
            world.rate(5)

    def test_a_pose_is_taken_in_any_form_and_written_as_seven_numbers(self):
        message = NS(header=NS(), pose=NS(position=NS(x=1., y=2., z=3.), orientation=NS(x=0., y=0., z=0., w=1.)))
        relation = NS(transform=NS(translation=NS(x=1., y=2., z=3.), rotation=NS(x=0., y=0., z=0., w=1.)))
        for value in ([1, 2, 3, 0, 0, 0, 1], (1, 2, 3, 0, 0, 0, 1), np.array([1, 2, 3, 0, 0, 0, 1.]), message, message.pose, relation, relation.transform):
            self.assertIsInstance(pose(value), RigidTransform)
            self.assertEqual(components(value).tolist(), [1, 2, 3, 0, 0, 0, 1])
        made = pose([1, 2, 3, 0, 0, 0, 1])
        self.assertIs(pose(made), made)
        # Poses compose and invert as objects; several rows are one batch.
        self.assertEqual(components(made * pose([0, 0, .5, 0, 0, 0, 1])).tolist(), [1, 2, 3.5, 0, 0, 0, 1])
        self.assertEqual(components(made.inv() * made).round(12).tolist(), [0, 0, 0, 0, 0, 0, 1])
        batch = pose([[0, 0, 0, 0, 0, 0, 1], [0, 0, 1, 0, 0, 0, 1]])
        self.assertEqual((len(batch), components(batch).shape), (2, (2, 7)))
        with self.assertRaisesRegex(ValueError, "one pose"):
            components(batch, single=True)
        for bad in ([1, 2, 3], [0, 0, 0, 0, 0, 0, 2], [0, 0, 0, 0, 0, 0, float("nan")], "pose", None):
            with self.subTest(bad=bad), self.assertRaises((ValueError, TypeError)):
                pose(bad)

    def test_seconds_reads_numbers_stamps_and_stamped_messages(self):
        from kinex import seconds
        stamp = NS(sec=2, nanosec=500000000)
        self.assertEqual([seconds(value) for value in (2.5, 2, np.float32(2.5), stamp, NS(header=NS(stamp=stamp)))], [2.5, 2., 2.5, 2.5, 2.5])

    def test_kinematics_take_any_sequence_and_return_arrays_and_poses(self):
        import array
        sys.path.insert(0, str(Path(__file__).parent))
        from joint_model import ARM
        from kinex.common.urdf import read_tree
        from kinex.lib.kinematics import JointModel
        arm = JointModel({"type": "joint", "model": {"tip_links": ["tool"]}, "resolved_model": read_tree(None, "base_link", ARM)})
        expected = [1, 0, .2, 0, 0, 0, 1]
        # A joint_state message's position is an array.array; programs also hold tuples and NumPy arrays.
        for positions in ([0, 0, 0], (0, 0, 0), array.array("d", [0, 0, 0]), np.zeros(3), np.zeros(3, dtype=np.float32)):
            found = arm.fk(positions)
            self.assertIsInstance(found, RigidTransform)
            np.testing.assert_allclose(components(found), expected, atol=1e-12)
        goal = arm.fk([.3, -.4, .02])
        for target in (goal, components(goal), components(goal).tolist()):
            solved = arm.ik(target, np.zeros(3))
            self.assertIsInstance(solved, np.ndarray)
            np.testing.assert_allclose(components(arm.fk(solved)), components(goal), atol=1e-3)
        for bad, message in (({"shoulder": 0}, "must be a sequence of 3 numbers, not dict"), ([0, 0], "needs 3 numbers, got 2"), ("000", "not str")):
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, message):
                arm.fk(bad)

    def test_trajectories_are_arrays_from_any_sequence(self):
        joints = [{"name": "a", "type": "revolute", "limits": None}, {"name": "b", "type": "revolute", "limits": None}]
        plan = lib.motion.trajectory(joints, np.zeros(2), (1, .5), .01)
        self.assertEqual((type(plan.actions), plan.actions.shape[1], plan.actions[-1].tolist()), (np.ndarray, 2, [1, .5]))
        self.assertEqual(lib.motion.planning_limits(joints, np.array([.5, .2])).tolist(), [[.5, .2], [3, 3]])


class Transforms(unittest.IsolatedAsyncioTestCase):
    """A lookup reads the scope's tf2 history: the runtime's, which outlives a program, or a standalone scope's own."""

    def setUp(self):
        messages, self.time = ModuleType("builtin_interfaces.msg"), ModuleType("rclpy.time")
        messages.Time = lambda sec=0, nanosec=0: NS(sec=sec, nanosec=nanosec)
        self.time.Time = Mock()
        self.enterContext(patch.dict(sys.modules, {"builtin_interfaces.msg": messages, "rclpy.time": self.time}))
        self.buffer = Mock()
        self.buffer.lookup_transform.return_value = NS(transform=NS(translation=NS(x=1., y=2., z=3.), rotation=NS(x=0., y=0., z=0., w=1.)))
        self.io = self.enterContext(ambient(NS(bridge=NS(transforms=Mock(return_value=self.buffer)), _future=AsyncMock())))

    async def test_lookup_preserves_frames_stamp_and_errors(self):
        io, buffer, time = self.io, self.buffer, self.time.Time
        stamp = NS(sec=2, nanosec=500000000)
        found = await lookup_transform("arm:base", "camera/optical", stamp, 2)
        self.assertEqual(components(found).tolist(), [1, 2, 3, 0, 0, 0, 1])
        time.from_msg.assert_called_once_with(stamp)
        buffer.wait_for_transform_async.assert_called_once_with("arm/base", "camera/optical", time.from_msg.return_value)
        io._future.assert_awaited_once_with(buffer.wait_for_transform_async.return_value, 2)
        buffer.lookup_transform.assert_called_once_with("arm/base", "camera/optical", time.from_msg.return_value)
        # A pose seen in the source frame moves to the target by a product.
        self.assertEqual(components(found * pose([0, 0, .5, 0, 0, 0, 1])).tolist(), [1, 2, 3.5, 0, 0, 0, 1])
        # A stamped message keeps its own stamp; seconds select the same time; None the latest.
        await lookup_transform("arm/base", "camera/optical", NS(header=NS(stamp=stamp)))
        self.assertIs(time.from_msg.call_args.args[0], stamp)
        await lookup_transform("arm/base", "camera/optical", 2.5)
        self.assertEqual(vars(time.from_msg.call_args.args[0]), {"sec": 2, "nanosec": 500000000})
        io._future.reset_mock()
        await lookup_transform("arm/base", "camera/optical", timeout_s=0)  # an immediate lookup waits for nothing
        io._future.assert_not_awaited()
        self.assertEqual(vars(time.from_msg.call_args.args[0]), {"sec": 0, "nanosec": 0})
        # A frame in itself is the identity and asks no one.
        buffer.reset_mock()
        self.assertEqual(components(await lookup_transform("arm:base", "arm/base")).tolist(), [0, 0, 0, 0, 0, 0, 1])
        buffer.lookup_transform.assert_not_called()
        # A lookup that runs out its wait says why; other failures are its own.
        buffer.timed_out.return_value = "camera/optical is not on TF"
        io._future.side_effect = TimeoutError()
        with self.assertRaisesRegex(TimeoutError, "camera/optical is not on TF"):
            await lookup_transform("arm/base", "camera/optical")
        for error in (RPCError("missing frame"), asyncio.CancelledError()):
            io._future.side_effect = error
            with self.assertRaises(type(error)) as caught:
                await lookup_transform("arm/base", "camera/optical")
            self.assertIs(caught.exception, error)

    async def test_an_invalid_timeout_looks_nothing_up(self):
        for timeout in (-1, 31, float("nan"), float("inf")):
            with self.assertRaises(ValueError):
                await lookup_transform("world/base", "arm/tool", timeout_s=timeout)
        self.io.bridge.transforms.assert_not_called()


def scope(catalog, **bridge):
    """A Scope on a bridge whose ROS side is stubbed."""
    from kinex.communication import Scope
    return Scope(NS(**{**dict(catalog=catalog, scopes=set(), spin_error=None, publishers={}, actions={}, clock=None, world_stamp=None,
                              world_epoch=0, budget=None), **bridge}))


SERVICE = {"transport": "service", "direction": "input"}
# The operations every world declares.
WORLD = {"world.now": {**SERVICE, "type": "custom_interfaces/srv/Now", "endpoint": "/now"},
         "world.wait": {**SERVICE, "type": "custom_interfaces/srv/Wait", "endpoint": "/wait"},
         "world.stop": {**SERVICE, "type": "std_srvs/srv/Trigger", "endpoint": "/world/stop"}}


class DeviceRouting(unittest.IsolatedAsyncioTestCase):
    async def test_goal_status_controls_the_outcome_and_only_known_outcomes_have_results(self):
        from kinex.communication import Goal, JSON_ACTION

        statuses = NS(STATUS_SUCCEEDED=4, STATUS_CANCELED=5, STATUS_ABORTED=6, STATUS_UNKNOWN=0)
        messages = ModuleType("action_msgs.msg")
        messages.GoalStatus = statuses

        async def finish(status, kind, result, accepted=True):
            loop = asyncio.get_running_loop()
            answer, reply = loop.create_future(), loop.create_future()
            reply.set_result(NS(status=status, result=result))
            answer.set_result(NS(accepted=accepted, get_result_async=lambda: reply))
            client = NS(server_is_ready=lambda: True, send_goal_async=Mock(return_value=answer))
            io = scope({}, actions={"arm.move": client})
            with patch.dict(sys.modules, {"action_msgs.msg": messages}):
                goal = Goal(io, "arm.move", {"type": kind}, {})
                await asyncio.wait([goal.task])
            return goal

        payload = NS(message="stalled", response='{"x": 0.4}')
        typed = NS(error_string="stalled")
        for kind, result, expected in ((JSON_ACTION, payload, {"x": .4}),
                                       ("control_msgs/action/FollowJointTrajectory", typed, typed)):
            goal = await finish(statuses.STATUS_SUCCEEDED, kind, result)
            self.assertEqual((goal.status, await goal), ("succeeded", expected))
            for status, name in ((statuses.STATUS_ABORTED, "aborted"), (statuses.STATUS_CANCELED, "canceled")):
                goal = await finish(status, kind, result)
                with self.assertRaisesRegex(RPCError, f"arm.move was {name}: stalled") as caught:
                    await goal
                self.assertEqual((caught.exception.code, goal.result, caught.exception.details["result"]),
                                 (f"goal_{name}", expected, expected))
            for accepted, name in ((False, "rejected"), (True, "unknown")):
                goal = await finish(statuses.STATUS_UNKNOWN, kind, result, accepted)
                with self.assertRaises(RPCError) as caught:
                    await goal
                self.assertEqual((goal.status, caught.exception.code, goal.result), (name, f"goal_{name}", None))
                self.assertNotIn("result", caught.exception.details)

    async def test_dotted_device_names_stay_whole_for_commands_stop_and_world_time(self):
        io = scope({"arm.left.move": {**SERVICE, "type": "std_srvs/srv/Trigger"},
                    "arm.stop": WORLD["world.stop"], "arm.left.stop": WORLD["world.stop"],
                    "sim.one.now": WORLD["world.now"]})
        io.enroll = Mock()
        io._request = AsyncMock()
        with self.assertRaises(asyncio.CancelledError):
            async with io:
                await io.device("arm.left").service("move")()
                raise asyncio.CancelledError()
        io.enroll.assert_called_once_with("arm.left")
        self.assertEqual([call.args[0] for call in io._request.await_args_list], ["arm.left.move", "arm.left.stop"])
        self.assertEqual(io.world._operation("now")[0], "sim.one.now")

    def test_unload_destroys_only_the_named_devices_clients(self):
        from kinex.communication import Bridge
        from kinex.host.runtime import Runtime
        for first, second in (("arm", "arm.left"), ("arm.left", "arm")):
            runtime = Runtime({})
            bridge = runtime.bridge = Bridge.__new__(Bridge)
            bridge.node, bridge.tf = Mock(), Mock()
            for name in ("publishers", "clients", "actions"):
                setattr(bridge, name, {f"{first}.move": Mock(), f"{second}.move": Mock()})
            runtime.catalog.update(bridge.clients)
            runtime.unload(first)
            for table in (runtime.catalog, bridge.publishers, bridge.clients, bridge.actions):
                self.assertEqual(list(table), [f"{second}.move"])
            runtime.unload(second)
            self.assertFalse(runtime.catalog)


class Errors(unittest.IsolatedAsyncioTestCase):
    async def test_service_rejection_retains_response_without_replaying_or_stopping(self):
        from kinex.errors import OperationError
        response = NS(success=False, message="episode ended", time_s=1.5)
        convert = ModuleType("rosidl_runtime_py.convert")
        convert.message_to_ordereddict = vars
        with patch.dict(sys.modules, {"rosidl_runtime_py.convert": convert}):
            error = OperationError("world.wait", "custom_interfaces/srv/Wait", response)
        self.assertIs(error.response, response)
        self.assertEqual(error.payload()["details"]["response"]["time_s"], 1.5)
        io, calls = scope(WORLD), []

        async def rejected(*args, **kwargs):
            calls.append((args, kwargs))
            raise error

        io._request = rejected
        with self.assertRaises(OperationError) as caught:
            await io.device("world").service("wait")(seconds=.5)
        self.assertIs(caught.exception, error)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][0][0], "world.wait")
        self.assertEqual(io.enrolled, {"world"})

    async def test_abandoned_wait_stops_its_world(self):
        """A wait the world may still be running, after its request failed or its program stopped waiting."""
        for abandon in ("the request times out", "the program stops waiting"):
            io, endpoints, stopped = scope(WORLD), [], asyncio.Event()

            async def request(reference, spec, fields, timeout_s=None):
                endpoints.append(spec["endpoint"])
                if spec["endpoint"] == "/now":
                    return NS(time_s=0., used_s=float("nan"), max_s=float("nan"))
                if spec["endpoint"] == "/wait":
                    if abandon == "the request times out":
                        raise TimeoutError()
                    await stopped.wait()  # as a world ends the wait its stop cancels
                    return NS(success=False, message="cancelled", time_s=0., ended=[])
                stopped.set()
                return NS(success=True)

            io._request = request
            with self.subTest(abandon), self.assertRaises(TimeoutError):
                await asyncio.wait_for(io.world.wait(60), .05)
            await asyncio.sleep(.01)
            self.assertEqual(endpoints, ["/now", "/wait", "/world/stop"])
            self.assertEqual(io.enrolled, {"world"})
            await io.world.close()

    async def test_scope_failure_stops_commanded_devices_and_success_leaves_them(self):
        for error, stopped in ((None, False), (SystemExit(0), False), (SystemExit(None), False),
                               (SystemExit(1), True), (RuntimeError("failure"), True),
                               (asyncio.CancelledError(), True)):
            io, calls = scope({}), []
            io.enrolled.update({"world", "arm"})

            async def stop(devices):
                calls.append(devices)

            io._stop = stop
            await io.close(error)
            self.assertEqual(calls, [["arm", "world"]] if stopped else [])

    async def test_discovery_failure_releases_the_standalone_bridge(self):
        from kinex.communication import communication
        for error in (asyncio.CancelledError(), ValueError("invalid client")):
            bridge = scope({}, find_actions=AsyncMock(side_effect=error), close=AsyncMock()).bridge
            with patch("kinex.communication.Bridge", return_value=bridge), self.assertRaises(type(error)):
                async with communication():
                    self.fail("discovery failed")
            bridge.close.assert_awaited_once()
            self.assertFalse(bridge.scopes)

    async def test_unacknowledged_commands_fail_the_scope_and_stop_devices(self):
        rclpy, duration = ModuleType("rclpy"), ModuleType("rclpy.duration")
        duration.Duration = lambda **_: None
        io, calls = scope({}, publishers={"arm.joint_target": NS(wait_for_all_acked=lambda timeout: False)}), []
        io.enrolled.add("arm")
        io.unacknowledged.add("arm.joint_target")

        async def stop(devices):
            calls.append(devices)

        io._stop = stop
        with patch.dict(sys.modules, {"rclpy": rclpy, "rclpy.duration": duration}), \
                self.assertRaisesRegex(TimeoutError, "arm.joint_target"):
            await io.close()
        self.assertEqual(calls, [["arm"]])
        self.assertEqual(io.bridge.publishers.keys(), {"arm.joint_target"})  # the bridge keeps what it made

    async def test_stop_calls_each_declared_stop_service(self):
        io, endpoints = scope({**WORLD, "detector.detect": {"type": "custom_interfaces/srv/Json", "endpoint": "/detect"}}), []

        async def request(reference, spec, fields, timeout_s=None):
            endpoints.append((reference, spec["endpoint"], fields))
            return NS(success=True)

        io._request = request
        await io._stop(["detector", "world"])
        self.assertEqual(endpoints, [("world.stop", "/world/stop", {})])


class ProgramLoop(unittest.TestCase):
    """exec releases its scope after the program's own event loop has ended."""

    def test_goal_completed_on_the_program_loop_can_be_closed_on_a_fresh_loop(self):
        async def program():
            stub = StubWorld()
            await stub.io.act("arm.move", 1.)
            return stub.io

        io = asyncio.run(program())
        asyncio.run(io.close())

    def test_naming_a_device_binds_no_loop_and_starts_no_ros(self):
        """A program may name its devices before its loop runs; ROS starts with what it awaits."""
        from kinex.communication import Scope
        catalog = {"arm.joint_state": {"transport": "topic", "direction": "output"}, "arm.move": {"transport": "action", "direction": "input"}}
        io = Scope(catalog=catalog, enroll=AsyncMock())
        arm = io.device("arm")
        self.assertEqual((arm.action("move").spec, arm.topic("joint_state") is arm.topic("joint_state")), (catalog["arm.move"], True))
        self.assertTrue(callable(arm.action("move")))
        self.assertIsNone(io.given)
        for wrong in (lambda: arm.service("move"), lambda: arm.topic("move")):
            with self.assertRaisesRegex(TypeError, "arm.move is a action"):
                wrong()
        with self.assertRaises(RPCError) as caught:
            arm.topic("missing")
        self.assertEqual(caught.exception.code, "operation_unavailable")
        with self.assertRaises(RPCError) as caught:  # only what the host keeps for itself is loaded
            Scope(catalog={"_world.time": {}}, enroll=AsyncMock()).device("arm").topic("joint_state")
        self.assertEqual(caught.exception.code, "devices_not_ready")


class Goals(unittest.TestCase):
    """Calling an action sends its goal, and finishing leaves it to its device."""

    def run_program(self, ready, accepted=True):
        """Send a goal and finish, as exec does with the program's loop ended before its scope closes."""
        from concurrent.futures import Future
        log, answer = [], Future()
        client = NS(server_is_ready=lambda: ready, send_goal_async=lambda goal, feedback_callback: log.append("sent") or answer)
        io = scope({"arm.move": {"transport": "action", "direction": "input", "type": "x/action/Move"}}, actions={"arm.move": client})
        io.enroll, io._stop = lambda device: log.append(f"enrolled {device}"), AsyncMock()

        async def program():
            io.act("arm.move", x=1)
            log.append("returned")
            raise SystemExit(0)

        utilities = ModuleType("rosidl_runtime_py.utilities")
        utilities.get_action = lambda type: NS(Goal=dict)
        with patch.dict(sys.modules, {"rosidl_runtime_py": ModuleType("rosidl_runtime_py"), "rosidl_runtime_py.utilities": utilities}), \
                patch("kinex.communication.message_value", lambda cls, fields: fields):
            try:
                asyncio.run(program())
            except SystemExit as finished:
                asyncio.run(io.close(finished))
        io._stop.assert_not_called()
        # The goal response can arrive after the loop is gone. Collect even a rejection.
        get_result = Mock(return_value=Future())
        answer.set_result(NS(accepted=accepted, get_result_async=get_result))
        get_result.assert_called_once_with()
        return log

    def test_a_goal_leaves_in_its_call_and_finish_does_not_wait_for_its_answer(self):
        for accepted in (True, False):
            self.assertEqual(self.run_program(ready=True, accepted=accepted), ["enrolled arm", "sent", "returned"])

    def test_a_goal_without_a_server_raises_in_its_call(self):
        with self.assertRaisesRegex(RPCError, "no action server"):
            self.run_program(ready=False)


class StubWorld:
    """A world for a scope: its now and wait, over a time the waits advance, as a stepped one's does. It executes
    the goals act gives a time to finish at, and ends a wait when one does."""

    def __init__(self):
        self.time, self.budget, self.late, self.asked, self.finishes = 0., (float("nan"), float("nan")), 0., [], {}
        self.io = scope({**WORLD, "arm.move": {"transport": "action", "direction": "input", "type": "x/action/Move"}}).open()
        self.io._request, self.io.act = self.request, self.act

    def act(self, reference, finishes=None):
        """A goal the world finishes at world time finishes, or with None one it does not execute."""
        from kinex.communication import Goal
        goal, done = Goal.__new__(Goal), asyncio.get_running_loop().create_future()
        goal.scope, goal.status, goal.task = self.io, "executing", done
        goal.handle = NS(goal_id=NS(uuid=bytes([len(self.finishes), finishes is None])))
        if finishes is not None:
            self.finishes[goal.handle.goal_id.uuid] = finishes, goal
        return goal

    async def request(self, reference, spec, fields, timeout_s=None):
        if reference == "world.stop":
            return NS(success=True)
        if reference == "world.now":
            return NS(time_s=self.time, used_s=self.budget[0], max_s=self.budget[1])
        seconds = fields["seconds"]
        self.asked.append((None if seconds == float("inf") else round(self.time + seconds, 9), self.io.world.holds))
        await asyncio.sleep(0)
        executing = [(finishes, goal, uuid) for uuid, (finishes, goal) in self.finishes.items() if not goal.task.done()]
        if seconds == float("inf") and not executing:  # nothing would end the wait
            return NS(success=True, message="ok", time_s=self.time, ended=[])
        self.time, self.late = min([self.time + seconds, *(finishes for finishes, _, _ in executing)]) + self.late, 0.
        ended = [(finishes, goal, uuid) for finishes, goal, uuid in executing if finishes <= self.time]
        for finishes, goal, _ in ended:
            goal.status = "succeeded"
            goal.task.set_result(finishes)
        return NS(success=True, message="ok", time_s=self.time, ended=[NS(uuid=uuid) for _, _, uuid in ended])


class WorldTime(unittest.IsolatedAsyncioTestCase):
    async def test_scope_close_releases_waiters_without_cancelling_a_shared_goal(self):
        stub = StubWorld()
        io, goal = stub.io, stub.io.act("arm.move")
        admitted, stopped = asyncio.Event(), asyncio.Event()

        async def request(reference, spec, fields, timeout_s=None):
            if reference == "world.wait":
                admitted.set()
                await stopped.wait()
            if reference == "world.stop":
                stopped.set()
            return NS(time_s=0., ended=[])

        async def watch():
            await goal

        io._request = request
        before = asyncio.all_tasks()
        first, second = asyncio.create_task(watch()), asyncio.create_task(watch())
        deadline = asyncio.create_task(io.world.wait(30))
        async with asyncio.timeout(2):
            await admitted.wait()
            first.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await first
            self.assertFalse(second.done())
            await io.close()
            self.assertTrue(stopped.is_set())
            await asyncio.wait({second, deadline})
        self.assertTrue(second.cancelled() and deadline.cancelled())
        self.assertFalse(goal.task.done())
        self.assertIsNone(io.world.driver)
        self.assertFalse(asyncio.all_tasks() - before)

    async def test_wait_timeout_resumes_only_its_own_cancellation_with_progress(self):
        """A refusal may already be on its way when the driver calls stop."""
        from kinex.errors import OperationError
        convert = ModuleType("rosidl_runtime_py.convert")
        convert.message_to_ordereddict = vars
        self.enterContext(patch.dict(sys.modules, {"rosidl_runtime_py.convert": convert}))
        for message, reached in (("cancelled", .3), ("cancelled", 0.), ("refused joint target", .3)):
            stub, stopped = StubWorld(), asyncio.Event()
            stub.io.catalog["world.wait"] = {**WORLD["world.wait"], "timeout_s": .02}

            async def slow(reference, spec, fields, timeout_s=None):
                if reference == "world.stop":
                    stopped.set()
                if reference == "world.wait" and not stopped.is_set():
                    await asyncio.wait_for(stopped.wait(), 1)
                    stub.time = reached
                    raise OperationError(reference, spec["type"], NS(success=False, message=message, time_s=reached, ended=[]))
                return await stub.request(reference, spec, fields)

            stub.io._request = slow
            with self.subTest(message=message, reached=reached):
                if message != "cancelled":
                    with self.assertRaisesRegex(OperationError, message):
                        await stub.io.world.wait(1)
                elif not reached:
                    with self.assertRaisesRegex(TimeoutError, "world.wait advanced no world time in 0.02 s"):
                        await stub.io.world.wait(1)
                else:
                    self.assertEqual(await stub.io.world.wait(1), 1.)
                    self.assertEqual(stub.asked, [(1., 0)])
            await stub.io.world.close()

    async def test_now_is_the_worlds_time_and_budget(self):
        stub = StubWorld()
        self.assertEqual(await stub.io.world.now(), (0., None, None))
        stub.time, stub.budget = 2.5, (1.5, float("inf"))
        self.assertEqual(await stub.io.world.now(), (2.5, 1.5, None))
        with self.assertRaises(RPCError) as caught:
            await scope({}).world.now()
        self.assertEqual(caught.exception.code, "world_unavailable")

    async def test_a_program_awaits_time_and_goals_on_the_world(self):
        stub = StubWorld()
        world = stub.io.world
        slow, fast = stub.io.act("arm.move", 2.), stub.io.act("arm.move", 1.)
        # Awaiting a goal lets the world run to its end, and gives its result.
        self.assertEqual((await fast, (await world.now()).time_s), (1., 1.))
        # Tasks wait at once, for time and for a goal: the world is asked for the earliest time, then for the goal alone.
        stub.asked.clear()
        self.assertEqual(await asyncio.gather(slow, world.wait(.5)), [2., 1.5])
        self.assertEqual((stub.asked, (await world.now()).time_s), ([(1.5, 0), (None, 0)], 2.))
        self.assertEqual(await asyncio.gather(world.wait(.3), world.wait(.1)), [2.3, 2.1])
        self.assertEqual((await world.wait(0), await slow), (2.3, 2.))  # a barrier, and a goal that has ended: no time passes
        # A goal the world does not execute ends elsewhere: awaiting it lets no world time pass.
        foreign = stub.io.act("arm.move")
        asyncio.get_running_loop().call_later(.05, foreign.task.set_result, "elsewhere")
        self.assertEqual((await foreign, (await world.now()).time_s), ("elsewhere", 2.3))
        for bad in ("soon", -1, True, None, float("inf")):
            with self.assertRaisesRegex(TypeError, "nonnegative seconds"):
                await world.wait(bad)
        await asyncio.sleep(.01)  # the driver ends once nothing waits
        self.assertEqual((world.holds, world.waits, world.bodies, world.driver), (0, {}, {}, None))

    async def test_loops_at_different_rates_share_the_world_which_rests_while_a_body_runs(self):
        stub = StubWorld()
        world, ticks = stub.io.world, {10: [], 4: []}

        async def loop(hz, count):
            async for now in world.rate(hz):
                ticks[hz].append(round(now, 9))
                with world.hold():  # as a command in flight does
                    await asyncio.sleep(.002)
                await asyncio.sleep(.002)  # a body that awaits anything still holds its tick
                if len(ticks[hz]) == count:
                    break
        await asyncio.gather(loop(10, 6), loop(4, 3))
        self.assertEqual(ticks, {10: [0., .1, .2, .3, .4, .5], 4: [0., .25, .5]})
        # One wait for each deadline, earliest first, and none while a tick's body ran.
        self.assertEqual(stub.asked, [(until, 0) for until in (0., .1, .2, .25, .3, .4, .5)])
        self.assertEqual((world.holds, world.waits, world.bodies, world.driver), (0, {}, {}, None))

    async def test_break_releases_the_tick_even_if_the_rate_is_kept(self):
        world = StubWorld().io.world
        rate = world.rate(10)
        async with asyncio.timeout(1):
            async for now in rate:
                if now >= .2:
                    break
            self.assertAlmostEqual(await world.wait(0), .2)
            self.assertAlmostEqual(await asyncio.create_task(world.wait(.5)), .7)

    async def test_tick_waits_for_time_and_a_goal_then_holds_until_return(self):
        stub = StubWorld()
        world = stub.io.world

        async def control():
            async for _ in world.rate(10):
                peer = asyncio.create_task(world.wait(.5))
                await asyncio.sleep(0)  # register both waits before the driver samples the clock
                self.assertAlmostEqual(await world.wait(.05), .05)
                self.assertAlmostEqual(await stub.io.act("arm.move", .1), .1)
                self.assertFalse(peer.done())
                self.assertIsNone(world._wanted())  # the peer still waits while this body runs
                return peer

        async with asyncio.timeout(1):
            peer = await control()
            self.assertAlmostEqual(await peer, .5)
            self.assertAlmostEqual(await world.wait(.1), .6)

    async def test_late_tick_runs_once_even_on_an_exact_later_deadline(self):
        for start in (0., 1_700_000_000.):  # simulated and system clocks
            stub = StubWorld()
            stub.time = start
            rate = stub.io.world.rate(10)
            self.assertEqual(await anext(rate), start)
            stub.late = .2
            self.assertAlmostEqual(await anext(rate), start + .3)
            self.assertAlmostEqual(await anext(rate), start + .4)

    async def test_cancelled_owner_releases_a_retained_iterator(self):
        world = StubWorld().io.world
        ticks = aiter(world.rate(10))
        ready = asyncio.Event()

        async def control():
            await anext(ticks)
            ready.set()
            await asyncio.Future()

        async with asyncio.timeout(1):
            task = asyncio.create_task(control())
            await ready.wait()
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
            self.assertEqual(await world.wait(.5), .5)

    async def test_a_tick_whose_time_has_passed_is_skipped(self):
        stub = StubWorld()
        ticks, stub.late = [], 0.

        async def loop():
            async for now in stub.io.world.rate(10):
                ticks.append(round(now, 9))
                if len(ticks) == 2:
                    stub.late = .17  # the world is late for the next tick, as a slow body makes it
                if len(ticks) == 5:
                    break
        await loop()
        self.assertEqual(ticks, [0., .1, .37, .4, .5])  # the tick at 0.2 comes late, the one at 0.3 never
        with self.assertRaises(ValueError):
            stub.io.world.rate(0)


class Dialog(unittest.IsolatedAsyncioTestCase):
    def topics(self, retained=True):
        """A Scope whose arm publishes a state, retained or not; send(message) publishes one, and opened counts subscriptions."""
        node = NS(opened=0, kept=None, listeners=[])

        def create_subscription(cls, endpoint, receive, qos):
            node.opened += 1
            node.listeners.append(receive)
            if retained and node.kept is not None:
                receive(node.kept)
            return receive

        def send(message):
            node.kept = message
            for receive in tuple(node.listeners):
                receive(message)

        node.create_subscription, node.destroy_subscription, node.send = create_subscription, node.listeners.remove, send
        utilities = ModuleType("rosidl_runtime_py.utilities")
        utilities.get_message = lambda name: name
        self.enterContext(patch.dict(sys.modules, {"rosidl_runtime_py": ModuleType("rosidl_runtime_py"), "rosidl_runtime_py.utilities": utilities}))
        self.enterContext(patch("kinex.communication.qos", lambda spec, depth=None: NS(depth=depth or 1)))
        state = {"transport": "topic", "direction": "output", "type": "x/msg/State", "endpoint": "/state",
                 **({"qos": {"durability": "transient_local"}} if retained else {})}
        catalog = {"arm.state": state, "arm.target": {"transport": "topic", "direction": "input", "type": "x/msg/State", "endpoint": "/target"},
                   "camera.image": {**state, "endpoint": "/image"}}
        return scope(catalog, node=node).open(), node

    async def test_a_topic_reads_its_stream_and_the_message_it_retains(self):
        io, node = self.topics()
        state = io.device("arm").topic("state")
        self.assertEqual(node.opened, 0)  # naming a topic subscribes to nothing
        self.assertIsNone(state.latest)
        node.send("first")
        self.assertEqual((await state.next(), state.latest, node.opened), ("first", "first", 1))
        # A topic that retains its last message is subscribed to again when none is unread: it is sent that message.
        self.assertEqual((await state.next(timeout_s=1), node.opened, len(node.listeners)), ("first", 2, 1))
        node.send("unread")
        await asyncio.sleep(0)
        self.assertEqual((await state.next(), node.opened), ("unread", 2))
        state.close()
        self.assertFalse(node.listeners)
        async for message in state:  # following it opens it again
            break
        self.assertEqual((message, node.opened), ("unread", 3))
        with self.assertRaisesRegex(TypeError, "not a device output"):
            io.device("arm").topic("target").latest

    async def test_tasks_that_wait_for_one_topic_all_get_its_next_message(self):
        """One coroutine per arm reads the same device: in a paused world, and as it publishes."""
        for retained in (True, False):
            with self.subTest(retained=retained):
                io, node = self.topics(retained)
                state = io.device("arm").topic("state")
                both = asyncio.gather(state.next(timeout_s=1), state.next(timeout_s=1))
                await asyncio.sleep(0)
                node.send("one")
                self.assertEqual(await both, ["one", "one"])
                if retained:
                    self.assertEqual(await asyncio.gather(state.next(timeout_s=1), state.next(timeout_s=1)), ["one", "one"])
                gone = asyncio.ensure_future(state.next())
                await asyncio.sleep(0)
                gone.cancel()  # a task that stopped waiting takes no message
                node.send("two")
                self.assertEqual(await state.next(timeout_s=1), "two")

    async def test_a_camera_read_leaves_other_readers_their_subscriptions(self):
        from kinex.common.camera import frame
        io, node = self.topics(retained=False)
        camera = io.device("camera")
        followed = asyncio.ensure_future(camera.topic("image", depth=1).next(timeout_s=1))
        early, late = asyncio.ensure_future(frame(camera, timeout_s=1)), asyncio.ensure_future(frame(camera, timeout_s=1))
        await asyncio.sleep(0)
        node.listeners[1]("early")  # reaches the first read alone, which then closes its own subscription
        self.assertEqual(await early, ("early", None))
        node.send("late")
        self.assertEqual((await late, await followed), (("late", None), "late"))

    async def test_a_json_service_takes_what_a_json_action_does(self):
        io = scope({"sam.segment": {**SERVICE, "type": "custom_interfaces/srv/Json", "endpoint": "/segment"}})
        io._request = AsyncMock(return_value=NS(response="{}"))
        await io.device("sam").service("segment")(point=np.array([1, 2]), file=Path("a.png"))
        self.assertEqual(json.loads(io._request.await_args.args[2]["request"]), {"point": [1, 2], "file": "a.png"})

    def test_a_recording_keeps_its_rate_as_samples_jitter(self):
        import random
        from kinex.host.recording import Recording
        jitter = random.Random(0)
        for source, rate in ((30, 30), (60, 30), (30, 15), (10, 2)):
            recording = Recording(NS(), ".", {"camera.image": {"rate": rate}})
            stamps = [round((1 + i / source + jitter.uniform(-.001, .001)) * 1e9) for i in range(source * 10)]
            kept = [stamp for stamp in stamps if recording.scheduled("camera.image", 0, stamp)]
            self.assertAlmostEqual(len(kept), rate * 10, delta=1, msg=(source, rate))
        self.assertFalse(recording.scheduled("camera.image", 0, stamps[-1]))  # a paused world repeats no sample
        self.assertTrue(recording.scheduled("camera.image", 1, 0))  # a clock that starts again starts the schedule

    def test_plain_converts_messages_poses_arrays_records_and_non_finite_numbers(self):
        from dataclasses import dataclass
        from kinex.common.plain import image_file, plain

        def message(module, kind, /, **fields):
            cls = type(kind, (), {"get_fields_and_field_types": lambda self: dict.fromkeys(fields, "")})
            cls.__module__ = module
            value = cls()
            vars(value).update(fields)
            return value

        @dataclass
        class Plan:
            actions: object
            duration_s: float

        def header():
            return message("std_msgs.msg._header", "Header", frame_id="camera/color",
                           stamp=message("builtin_interfaces.msg._time", "Time", sec=2, nanosec=500000000))
        state = message("sensor_msgs.msg._joint_state", "JointState", header=header(), name=["j1"], position=np.array([.5, np.nan]))
        self.assertEqual(plain({"state": state, "pair": (np.float32(2), float("inf")), "tcp": pose([1, 2, 3, 0, 0, 0, 1]),
                                "path": pose([[0, 0, 0, 0, 0, 0, 1], [0, 0, 1, 0, 0, 0, 1]]), "plan": Plan(np.array([[0., 1.]]), 2.5), "raw": b"\x01\x02"}),
                         {"state": {"header": {"frame_id": "camera/color", "stamp": 2.5}, "name": ["j1"], "position": [.5, None]},
                          "pair": [2., None], "tcp": [1, 2, 3, 0, 0, 0, 1], "path": [[0, 0, 0, 0, 0, 0, 1], [0, 0, 1, 0, 0, 0, 1]],
                          "plan": {"actions": [[0, 1]], "duration_s": 2.5}, "raw": [1, 2]})
        self.assertEqual(plain({"plot": Path("plot.png")}), {"plot": "plot.png"})
        # Images are files, never data, at any depth; finish and subagent take them as files.
        image = message("sensor_msgs.msg._image", "Image", header=header(), data=b"")
        for value in (image, [image], message("example_interfaces.srv._frame", "Frame_Response", image=image)):
            with self.assertRaisesRegex(TypeError, "images are not data"):
                plain({"view": value})
        with patch("kinex.common.camera.save", lambda image: "/tmp/frame.png"):
            self.assertEqual([image_file(value) for value in (image, "plot.png", Path("plot.png"), state, 3)],
                             ["/tmp/frame.png", "plot.png", "plot.png", None, None])
        compressed = image_file(message("sensor_msgs.msg._compressed_image", "CompressedImage", format="rgb8; png compressed", data=b"\x89PNG"))
        self.addCleanup(Path(compressed).unlink)
        self.assertEqual((Path(compressed).suffix, Path(compressed).read_bytes()), (".png", b"\x89PNG"))


class Messages(unittest.TestCase):
    """Field mappings become messages by each field's declared type, as rosidl describes it."""

    def setUp(self):
        def kind(module, name, **slots):
            cls = type(name, (), {"__slots__": [f"_{slot}" for slot in slots], "SLOT_TYPES": tuple(slots.values())})
            cls.__module__ = module
            return cls

        def nested(cls, many=False):
            reference = NS(namespaces=cls.__module__.split(".")[:2], name=cls.__name__)
            return NS(value_type=reference) if many else reference

        basic = NS()
        Duration = kind("builtin_interfaces.msg._duration", "Duration", sec=basic, nanosec=basic)
        Vector3 = kind("geometry_msgs.msg._vector3", "Vector3", x=basic, y=basic, z=basic)
        Quaternion = kind("geometry_msgs.msg._quaternion", "Quaternion", x=basic, y=basic, z=basic, w=basic)
        Transform = kind("geometry_msgs.msg._transform", "Transform", translation=nested(Vector3), rotation=nested(Quaternion))
        Point = kind("trajectory_msgs.msg._point", "Point", positions=NS(value_type=basic), transforms=nested(Transform, many=True), time_from_start=nested(Duration))
        self.Trajectory = kind("trajectory_msgs.msg._trajectory", "Trajectory", joint_names=NS(value_type=basic), points=nested(Point, many=True))
        modules = {"builtin_interfaces.msg": NS(Duration=Duration), "geometry_msgs.msg": NS(Vector3=Vector3, Quaternion=Quaternion, Transform=Transform),
                   "trajectory_msgs.msg": NS(Point=Point)}

        def set_message_fields(message, values):
            # As rosidl does: a mapping in a list becomes a message inside the list it was given.
            for name, value in values.items():
                if isinstance(value, list):
                    value[:] = [NS(**item) if isinstance(item, dict) else item for item in value]
                object.__setattr__(message, f"_{name}", value)

        setter = ModuleType("rosidl_runtime_py.set_message")
        setter.set_message_fields = set_message_fields
        self.enterContext(patch.dict(sys.modules, {**modules, "rosidl_runtime_py": ModuleType("rosidl_runtime_py"), "rosidl_runtime_py.set_message": setter}))

    def test_converting_a_payload_leaves_the_callers_mappings_and_lists_alone(self):
        from kinex.communication import message_value
        payload = {"joint_names": ["j1"], "points": [{"positions": [.1]}]}
        message = message_value(self.Trajectory, payload)
        self.assertEqual(payload, {"joint_names": ["j1"], "points": [{"positions": [.1]}]})
        self.assertEqual(message._points[0].positions, [.1])
        self.assertIs(message_value(self.Trajectory, message), message)

    def test_seconds_poses_and_vectors_stand_for_their_messages(self):
        from kinex.communication import message_value
        positions, tips = np.array([.1, .2]), pose([[0, 0, .1, 0, 0, 0, 1], [0, 0, .2, 0, 0, 0, 1]])
        message = message_value(self.Trajectory, {"joint_names": ["tcp"], "points": [
            {"positions": positions, "time_from_start": 1.5, "transforms": tips},
            {"time_from_start": {"sec": 2, "nanosec": 0}, "transforms": [[0, 0, .3, 0, 0, 0, 1], {"translation": (1, 2, 3), "rotation": [0, 0, 0, 1]}]},
        ]})
        first, second = message._points
        self.assertIs(first.positions, positions)
        self.assertEqual(first.time_from_start, {"sec": 1, "nanosec": 500000000})
        self.assertEqual(first.transforms, [{"translation": {"x": 0, "y": 0, "z": z}, "rotation": {"x": 0, "y": 0, "z": 0, "w": 1}} for z in (.1, .2)])
        self.assertEqual(second.time_from_start, {"sec": 2, "nanosec": 0})
        self.assertEqual([entry["translation"] for entry in second.transforms], [{"x": 0, "y": 0, "z": .3}, {"x": 1, "y": 2, "z": 3}])
        with self.assertRaisesRegex(TypeError, "expected Trajectory or field mapping"):
            message_value(self.Trajectory, [1, 2])


class FrameGraph(unittest.TestCase):
    """Whose frames a lookup may use across device hosts' lives; tf2's own history is stood in for."""

    def setUp(self):
        class Buffer:
            def __init__(self, cache_time=None):
                pass

            def set_transform(self, value, authority):
                pass

            def set_transform_static(self, value, authority):
                pass

        tf2, duration = ModuleType("tf2_ros"), ModuleType("rclpy.duration")
        tf2.Buffer, tf2.TransformListener = Buffer, None
        tf2.TransformException = type("TransformException", (Exception,), {})
        tf2.LookupException = type("LookupException", (tf2.TransformException,), {})
        duration.Duration = lambda **_: None
        self.enterContext(patch.dict(sys.modules, {"tf2_ros": tf2, "rclpy": ModuleType("rclpy"), "rclpy.duration": duration}))
        from kinex.host.frame_graph import FrameBuffer
        self.graph = FrameBuffer()

    @staticmethod
    def frame(parent, child):
        return NS(header=NS(frame_id=parent, stamp=NS(sec=0, nanosec=0)), child_frame_id=child)

    def test_a_reloaded_device_keeps_what_its_new_host_published_before_it_was_loaded(self):
        graph, mount, link = self.graph, self.frame("world/base", "camera/base"), self.frame("camera/base", "camera/pan")
        graph.set_transform_static(mount, "host")
        graph.device("camera", True)
        self.assertTrue(graph.connected("world/base", "camera/base"))
        graph.device("camera", False)
        self.assertEqual(graph.edges(), {})
        # The next host latches its mounts once, and moves, before its device is announced loaded.
        graph.set_transform_static(mount, "host")
        graph.set_transform(link, "host")
        self.assertFalse(graph.connected("world/base", "camera/pan"))
        self.assertEqual(graph.explain("world/base", "camera/pan", None), "camera is not loaded")
        graph.device("camera", True)
        self.assertTrue(graph.connected("world/base", "camera/pan"))

    def test_a_host_that_never_loaded_leaves_no_frames_to_a_later_one(self):
        graph, mount, lens = self.graph, self.frame("world/base", "camera/base"), self.frame("camera/base", "camera/lens")
        graph.device("camera", False)  # no live host: one is about to start
        graph.set_transform_static(mount, "host")
        graph.set_transform_static(lens, "host")
        self.assertFalse(graph.connected("world/base", "camera/lens"))
        graph.device("camera", False)  # no live host: that one ended without loading
        self.assertEqual(graph.edges(), {})
        # The next host no longer publishes the lens, whose calibration became unknown.
        graph.set_transform_static(mount, "host")
        graph.device("camera", True)
        self.assertTrue(graph.connected("world/base", "camera/base"))
        self.assertFalse(graph.connected("world/base", "camera/lens"))
        self.assertEqual(graph.explain("world/base", "camera/lens", None), "camera/lens is not on TF; camera has camera/base")


class DeviceHostShutdown(unittest.IsolatedAsyncioTestCase):
    async def test_closed_input_unloads_a_loaded_device(self):
        import io
        from kinex.host import device
        calls = []

        class Host:
            io, tasks = object(), {}

            async def run(self, action, args):
                calls.append((action, args))

        with patch.object(device, "DeviceHost", Host), patch.object(sys, "stdin", io.StringIO("")), \
                patch.object(sys, "stdout", io.StringIO()):
            await device.main()
        self.assertEqual(calls, [("unload", {})])

    async def test_unload_stops_only_a_served_device_and_releases_it_whatever_the_stop_does(self):
        """A world that has gone serves no stop: unload skips it at once, and a stop that fails still releases."""
        from kinex.host.device import DeviceHost
        stop = {"endpoint": "/arm/stop", "type": "std_srvs/srv/Trigger"}
        for servers, outcome in ((0, None), (1, RuntimeError("stop timed out"))):
            host, closed = DeviceHost(), []
            request = AsyncMock(side_effect=outcome)
            host.profile = {"name": "arm", "operations": {"stop": stop}}
            host.io = NS(bridge=NS(node=NS(count_services=lambda endpoint, n=servers: n)), _request=request,
                         close=AsyncMock(side_effect=lambda: closed.append(True)))
            if outcome:
                with self.assertRaisesRegex(RuntimeError, "stop timed out"):
                    await host.run("unload", {})
            else:
                self.assertEqual(await host.run("unload", {}), {"unloaded": True})
            self.assertEqual((request.await_count, closed, host.io), (servers, [True], None))


if __name__ == "__main__":
    unittest.main()

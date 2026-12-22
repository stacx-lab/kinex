"""Run real controller cycles, completing detached jobs in a chosen order instead of starting processes."""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SRC = Path(__file__).resolve().parents[2] / "src"
sys.path[:0] = [str(SRC / name) for name in ("campaign", "code-as-skill")]

import config
import controller
import driver
import jobs
import library


class Schedule(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.layout = jobs.campaign_layout(root.name, ("libraries",), ("trials", "principals"))
        library.publish(self.layout.libraries, None, "empty")
        self.started = []
        for module in (controller, driver):
            launch = patch.object(module, "start_job", self.launch)
            launch.start()
            self.addCleanup(launch.stop)

    def launch(self, layout, folder, prefix, input):
        path = jobs.reserve(folder, prefix)
        jobs.write_json(path / "input.json", input)
        jobs.write_json(path / "claim.json", {"pid": os.getpid(), "startedAt": jobs.now()})
        self.started.append((path.name, input))
        return path

    def run_campaign(self, tasks, capacity=2, **policy):
        campaign = config.parse({"tasks": tasks, "capacity": capacity, "worker": {"model": "m"}, "principal": {"model": "m"},
                                 "episodes": {"seeds": [1, 2, 3, 4]}, "sim": {"rampS": 0}, "policy": {"asynchronous": {}, **policy}})
        self.driver = controller.Controller(campaign, self.layout, jobs.read_json(self.layout.state), [], None, lambda line: None, set())

    def cycle(self, *expected):
        self.started.clear()
        end, _ = self.driver.cycle()
        self.assertEqual([(name, spec.get("label", spec.get("base"))) for name, spec in self.started], list(expected))
        return end

    def finish(self, name, success):
        jobs.write_json(self.layout.trials / name / "result.json", {"scored": True, "success": success, "episodes": [{}]})

    def publish(self, name):
        version = library.publish(self.layout.libraries, None, name)
        jobs.write_json(self.layout.principals / name / "result.json", {"version": version})

    def test_backtest_waits_for_its_success_and_takes_latest_at_dispatch(self):
        self.run_campaign(["a", "b"], asynchronous={"first": 1, "then": 1})
        self.cycle(("t0001", "V0"), ("t0002", "V0"))
        self.finish("t0001", True)
        self.cycle(("p0001", "V0"))
        self.finish("t0002", True)
        self.publish("p0001")
        self.cycle(("t0003", "back-V1"), ("p0002", "V1"))
        self.assertEqual(self.started[0][1]["task"], "a")
        self.assertEqual(self.started[1][1]["fresh"], ["t0002"])
        self.finish("t0003", False)
        self.cycle(("t0004", "V1"))
        self.finish("t0004", True)
        # b's backtest is eligible at V2 but the simulator ramp holds it until V3.
        self.driver.campaign.sim.rampS = 3600
        self.publish("p0002")
        self.cycle(("p0003", "V2"))
        self.assertEqual(self.started[0][1]["fresh"], ["t0003", "t0004"])
        self.publish("p0003")
        self.driver.campaign.sim.rampS = 0
        self.cycle(("t0005", "back-V3"), ("t0006", "back-V3"))
        self.assertEqual([(job["task"], job["seeds"]) for _, job in self.started], [("b", [2]), ("a", [4])])
        self.finish("t0005", True)
        self.assertIsNone(self.cycle())  # One eligible backtest remains, even with enough new evidence.
        self.finish("t0006", True)
        self.assertIn("every task passed", self.cycle())

    def test_warmup_and_publication_each_open_once_across_restart(self):
        tasks = [{"name": n, "sim": "sim/task", "part": "shared"} for n in ("a", "b", "c", "d")]
        settings = dict(batches=[1, 1], maxAttempts=3, asynchronous={"warmup": 1}, capacity=4)
        self.run_campaign(tasks, **settings)
        self.cycle(("t0001", "V0"))
        self.finish("t0001", False)
        self.cycle(("p0001", "V0"))  # Below the threshold, with no eligible trial.
        self.cycle(("t0002", "V0"))
        self.run_campaign(tasks, **settings)
        self.assertIsNone(self.cycle())
        self.publish("p0001")
        self.cycle(("t0003", "V1"), ("t0004", "V1"))
        self.assertEqual([job["task"] for _, job in self.started], ["c", "a"])
        self.run_campaign(tasks, **settings)
        self.assertIsNone(self.cycle())
        self.assertEqual(self.driver.state["opened"], ["a", "b", "c"])

    def test_retry_keeps_snapshot_and_rejected_evidence_does_not_loop(self):
        self.run_campaign(["a", "b"], asynchronous={"first": 1})
        self.cycle(("t0001", "V0"), ("t0002", "V0"))
        self.finish("t0001", False)
        self.cycle(("p0001", "V0"))
        original = self.started[0][1]
        self.finish("t0002", False)
        jobs.write_json(self.layout.principals / "p0001/result.json", {"error": "interrupted"})
        self.cycle(("p0002", "V0"))
        self.assertEqual(self.started[0][1], {**original, "retryOf": "p0001"})
        jobs.write_json(self.layout.principals / "p0002/result.json", {"problems": ["rejected"]})
        self.cycle(("p0003", "V0"))
        self.assertEqual(self.started[0][1]["fresh"], ["t0001", "t0002"])
        jobs.write_json(self.layout.principals / "p0003/result.json", {"problems": ["rejected"]})
        self.assertIn("stalled", self.cycle())

    def test_last_publication_unlocks_only_the_trials_it_saw(self):
        self.run_campaign(["a", "b", "c"], capacity=3, maxVersions=1, asynchronous={"first": 1})
        self.cycle(("t0001", "V0"), ("t0002", "V0"), ("t0003", "V0"))
        self.finish("t0001", True)
        self.cycle(("p0001", "V0"))
        self.finish("t0002", True)
        self.finish("t0003", False)
        # The principal died between the atomic rename and writing its result.
        library.publish(self.layout.libraries, None, "p0001")
        (self.layout.principals / "p0001/claim.json").unlink()
        self.cycle(("t0004", "back-V1"))
        self.finish("t0004", True)
        self.assertIn("version budget reached: 1/3", self.cycle())


if __name__ == "__main__":
    unittest.main()

"""Every grasp of a batch's trials: python3 grasps.py BATCH SCENARIO...

For each gripper.grasp: whether the bowl then rose 2 cm (H) or not (m), the angle between the grasp's offset from the
bowl centre and the finger closing axis, and that offset. The fingers close along the flange's y axis, so a rim
grasp holds when the offset runs along it (a small angle).
"""
import bisect, json, math, os, sys
from build import batch


def finger_yaw(q):
    """The heading of the flange's y axis in arm/base, in degrees."""
    x, y, z, w = q
    return math.degrees(math.atan2(1 - 2 * (x * x + z * z), 2 * (x * y - w * z)))


run, scenarios = sys.argv[1], sys.argv[2:]
buckets = {"<=20": [0, 0], "20-60": [0, 0], ">=60": [0, 0]}
for scenario in batch(run, scenarios):
    for r in scenario["runs"]:
        d = os.path.join(run, r["name"])
        t0 = next(json.loads(line)["wall_ms"] for line in open(d + "/events.jsonl"))
        states = [json.loads(line) for line in open(d + "/physics.jsonl") if '"state"' in line]
        times = [(s["wall_ms"] - t0) / 1000 for s in states]
        grips = [a for a in r["actions"] if a["name"].startswith("gripper")]
        line = []
        for a in grips:
            if a["name"] != "gripper.grasp":
                continue
            s = states[max(0, bisect.bisect(times, a["start"]) - 1)]
            (bx, by, bz), (tx, ty, _) = s["bowl"], s["tcp"]
            angle = (math.degrees(math.atan2(ty - by, tx - bx)) - finger_yaw(s["pose"][3:]) + 180) % 180
            angle = min(angle, 180 - angle)
            later = [g["start"] for g in grips if g["start"] > a["end"] + .1]
            window = states[bisect.bisect(times, a["end"]):bisect.bisect(times, min(later) if later else a["end"] + 8)]
            held = max((q["bowl"][2] for q in window), default=bz) > bz + .02
            bucket = buckets["<=20" if angle <= 20 else "20-60" if angle < 60 else ">=60"]
            bucket[0] += held
            bucket[1] += 1
            line.append(f"{'H' if held else 'm'}{angle:.0f}°/{math.hypot(tx - bx, ty - by) * 100:.0f}cm")
        print(f"{r['name']:9s} {' '.join(line)}")
print("held/grasps by angle:", {k: f"{h}/{n}" for k, (h, n) in buckets.items()})

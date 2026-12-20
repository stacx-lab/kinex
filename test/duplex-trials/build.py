"""Build a batch's report: python3 build.py BATCH OUT SCENARIO...

Each SCENARIO has trials named SCENARIO-ARM[n] in BATCH: ARM is the mode (steer, cut, off; older batches on, off)
and n the repetition. Writes OUT/index.html, OUT/data.json and
OUT/video/<trial>-<view>.mp4; times are seconds since the trial's agent start. BATCH/report.json may give the page
"title", "setup", "notes" (by scenario) and "compare": {"batch": an earlier batch, "heading", "note"}.
"""
import bisect, grp, json, math, os, pwd, re, shutil, statistics, subprocess, sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
RUN = None  # the batch being read
SECRET = re.compile(r"sk-[A-Za-z0-9_-]{14,}")
ACCOUNT = {pwd.getpwuid(os.getuid()).pw_name, grp.getgrgid(os.getgid()).gr_name}


def clean(text, limit=2400):
    text = SECRET.sub("[redacted]", str(text))
    text = re.sub(r"/[^\s\"']*/kinex-(?:trial|eval)-[A-Za-z0-9]+", "<workspace>", text)
    text = text.replace(REPO + "/", "<kinex>/").replace(os.path.expanduser("~"), "~")
    # The host account and group show up in paths and listings.
    text = re.sub(r"\b(?:%s)\b" % "|".join(map(re.escape, ACCOUNT)), "user", text)
    return text if len(text) <= limit else text[:limit] + f"\n… ({len(text) - limit} more characters)"


def load(path):
    return [json.loads(line) for line in open(path)] if os.path.exists(path) else []


def trial(name):
    d = os.path.join(RUN, name)
    ev = load(d + "/events.jsonl")
    ph = load(d + "/physics.jsonl")
    scenario = json.load(open(d + "/scenario.json"))
    judge = json.load(open(d + "/judge.json"))["episodes"][0] if os.path.exists(d + "/judge.json") else {}
    t0 = next(e["wall_ms"] for e in ev if e["type"] == "start")
    T = lambda w: round((w - t0) / 1000, 3)
    end = T(ev[-1]["wall_ms"])

    # Main API: request -> first delta -> thinking / text / tool-call streaming -> message end.
    turns, cur = [], None
    for e in ev:
        k, t = e["type"], T(e["wall_ms"])
        if k == "main_request":
            cur = {"start": t, "spans": [], "open": {}}
        elif cur is None:
            continue
        elif k == "first_delta":
            cur["first"] = t
        elif k in ("thinking_start", "text_start", "toolcall_start"):
            kind = k.split("_")[0]
            for other in list(cur["open"]):
                cur["spans"].append([cur["open"].pop(other), t, other])
            cur["open"][kind] = t
        elif k == "thinking_end" and "thinking" in cur["open"]:
            cur["spans"].append([cur["open"].pop("thinking"), t, "thinking"])
        elif k == "assistant":
            for other, start in cur["open"].items():
                cur["spans"].append([start, t, other])
            calls = [c for c in e["content"] if isinstance(c, dict)]
            texts = [c for c in e["content"] if isinstance(c, str)]
            u = e.get("usage") or {}
            turns.append({"start": cur["start"], "first": cur.get("first"), "end": t, "spans": cur["spans"],
                          "reason": e.get("reason"), "error": clean(e.get("error") or "", 400),
                          "thinking": clean(e.get("thinking") or "", 1500), "text": clean("\n".join(texts), 1200),
                          "calls": [{"id": c.get("id"), "name": c["name"], "args": clean(c["args"].get("python") or json.dumps(c["args"], ensure_ascii=False), 3000),
                                     "desc": clean(c["args"].get("description") or "", 200)} for c in calls],
                          "tokens": [u.get("input", 0), u.get("cacheRead", 0), u.get("output", 0)],
                          "cost": (u.get("cost") or {}).get("total", 0)})
            cur = None

    # Execution: exec from its cell (Duplex, possibly before the call closes) or tool start, to its result.
    tools, pending_cell, starts, blocks, cellmap = [], None, {}, {}, {}
    for e in ev:
        k, t = e["type"], T(e["wall_ms"])
        if k == "cell":
            pending_cell = (t, e["n"])
        elif k == "block":
            blocks.setdefault(e["n"], []).append([t, e["start"], e["end"]])
        elif k == "tool":
            cell = None
            if e["name"] == "exec" and pending_cell:
                cell, pending_cell = pending_cell, None
            starts[e["id"]] = (cell[0] if cell else t, t, e["name"], cell[1] if cell else None)
        elif k == "result":
            s, dispatched, tool, n = starts.pop(e["id"], (t, t, e["name"], None))
            content = e["content"]
            outcome = ("interrupted" if content.startswith("interrupted") else "error" if e["error"]
                       else "cut" if '"generation": "interrupted"' in content else "ok")
            tools.append({"start": s, "dispatch": dispatched, "end": t, "name": tool, "outcome": outcome,
                          "result": clean(content, 1500), "images": e["images"],
                          "blocks": blocks.get(n, []) if n else []})

    # Robot: simulator-side action commands and their results, stop requests, disturbance and trigger.
    actions, open_actions, marks, clock = [], {}, [], []
    states = [p for p in ph if p["event"] == "state"]
    for p in states[::10]:
        clock.append([T(p["wall_ms"]), p["sim"]])
    for p in ph:
        t = T(p["wall_ms"])
        if p["event"] == "command":
            open_actions.setdefault((p["device"], p["action"]), []).append((t, p["command"]))
        elif p["event"] == "action_result":
            queue = open_actions.get((p["device"], p["action"]))
            s, cmd = queue.pop(0) if queue else (t, {})
            actions.append({"start": s, "end": t, "name": f"{p['device']}.{p['action']}", "ok": p["success"],
                            "detail": clean(json.dumps(cmd, ensure_ascii=False), 300) + "\n→ " + clean(p.get("message") or p.get("response") or "", 300)})
        elif p["event"] == "stop_request":
            marks.append({"t": t, "kind": "stop", "label": f"设备停止请求 {p['device']}"})
        elif p["event"] == "moved":
            marks.append({"t": t, "kind": "moved", "label": "碗被移走（扰动）"})
        elif p["event"] == "trigger" and not scenario.get("xy"):
            marks.append({"t": t, "kind": "trigger", "label": "碗已抬到盘子上方（改口时机）"})
        elif p["event"] == "motion":
            marks.append({"t": t, "kind": "motion", "label": "机械臂首次运动"})
    for (device, action), queue in open_actions.items():
        for s, cmd in queue:
            actions.append({"start": s, "end": end, "name": f"{device}.{action}", "ok": None, "detail": clean(json.dumps(cmd), 300)})
    for e in ev:
        t = T(e["wall_ms"])
        if e["type"] == "steer":
            marks.append({"t": t, "kind": "steer", "label": "用户改口：" + e["text"]})
        elif e["type"] == "user_message" and scenario.get("steer") and scenario["steer"] in e["text"]:
            marks.append({"t": t, "kind": "delivered", "label": "改口进入主模型上下文"})
        elif e["type"] == "user_message" and e["text"].startswith("Duplex camera update"):
            marks.append({"t": t, "kind": "observe", "label": f"相机更新进入主模型上下文（{e.get('images', 0)} 张图）"})
        elif e["type"] == "ws_steer":
            what = "改口" if scenario.get("steer") and scenario["steer"] in e["text"] else f"相机更新（{e['images']} 张图）"
            marks.append({"t": t, "kind": "steered", "label": f"response.steer 插入{what}"})
        elif e["type"] == "ws_event" and e["event"] == "response.created" and e.get("previous"):
            marks.append({"t": t, "kind": "successor", "label": "服务端接续回复（已含插入内容）"})
        elif e["type"] in ("deadline", "turn_limit", "end", "agent_error"):
            marks.append({"t": t, "kind": "end", "label": {"deadline": "时间上限", "turn_limit": "轮数上限", "end": "主模型结束", "agent_error": "Agent 错误"}[e["type"]]})
        elif e["type"] == "control":
            marks.append({"t": t, "kind": "control", "label": f"Cell 控制：{e['command']}"})

    # Fast loop: every Decisions request with its answer and what Duplex did with it.
    starts_j, judges = {}, []
    for e in ev:
        t = T(e["wall_ms"])
        if e["type"] == "judge_start":
            starts_j[e["id"]] = (t, e)
        elif e["type"] in ("judge_reply", "judge_cancel"):
            s, start = starts_j.pop(e["id"], (t, {}))
            user = bool(start.get("user"))
            answers = {a.get("name"): a for a in e.get("answers") or []}
            if e["type"] == "judge_cancel":
                verdict = "cancelled"
            elif user:
                verdict = answers.get("interruption", {}).get("choice") or "invalid_answer"
            else:
                p = answers.get("change", {}).get("probability")
                verdict = "no_change" if p is None or p < .75 else answers.get("effect", {}).get("choice") or "invalid_answer"
            quiet = verdict == "no_change"
            judges.append({"id": e["id"], "t": s, "ms": round(e.get("ms", 0)), "user": user, "verdict": verdict,
                           "p": answers.get("change", {}).get("probability"),
                           "executing": start.get("executing"), "generating": start.get("generating"), "block": start.get("block"),
                           "answers": None if quiet else e.get("answers"), "state": None if quiet else clean(start.get("state", ""), 900)})
    decisions = {}
    for e in ev:
        if e["type"] == "decision" and e.get("id"):
            decisions[e["id"]] = e["outcome"]
    for j in judges:
        j["applied"] = decisions.get(j["id"])
        # What the simulator says moved in the 1.5 s the judge looked at: the target bowl and the gripper.
        if j["verdict"] not in ("no_change", "cancelled") and not j["user"]:
            w = [p for p in states if j["t"] - 1.5 <= T(p["wall_ms"]) <= j["t"]]
            if w:
                j["moved"] = round(max(math.dist(w[0][k], w[-1][k]) for k in ("bowl", "tcp")), 3)

    # A camera decision can end a reply before any exec: Duplex answers it with a short notice.
    for u in turns:
        if (u.get("text") or "").startswith("Generation interrupted"):
            u["cut"] = True
            marks.append({"t": u["end"], "kind": "cut", "label": "主模型生成被截断：" + u["text"].strip()})
    marks.sort(key=lambda m: m["t"])

    lat = [j["ms"] for j in judges if j["verdict"] != "cancelled"]
    reaction = react(scenario, ev, ph, T)
    execs = [x for x in tools if x["name"] == "exec"]
    tokens = [sum(t["tokens"][i] for t in turns) for i in range(3)]
    rep = re.search(r"(\d+)$", name)
    return {
        "name": name, "arm": scenario.get("arm") or ("cut" if scenario["duplex"] else "off"), "rep": int(rep.group(1)) if rep else 1,
        "reaction": reaction,
        "duplex": scenario["duplex"], "scenario": {k: scenario.get(k) for k in ("model", "thinking", "xy", "steer", "limit", "turnLimit")},
        "task": open(os.path.join(RUN, name, "task.txt")).read(),
        # A run that ended on a provider error (a rate limit, say) says nothing about the task.
        "error": next((clean(e["error"], 200) for e in reversed(ev) if e["type"] == "assistant" and e.get("reason") == "error"), None),
        "end": end, "success": goal(scenario, states, judge), "taskSuccess": judge.get("success"), "simTime": judge.get("time_s"), "firstSuccessStep": judge.get("first_success_step"),
        "turns": turns, "tools": tools, "actions": actions, "marks": sorted(marks, key=lambda m: m["t"]), "judges": judges, "clock": clock,
        "stats": {"turns": len(turns), "execs": len(execs), "execErrors": sum(x["outcome"] == "error" for x in execs),
                  "interrupted": sum(x["outcome"] == "interrupted" for x in execs),
                  "steers": sum(e["type"] == "ws_steer" for e in ev),
                  "observations": sum(e["type"] == "user_message" and e["text"].startswith("Duplex camera update") for e in ev),
                  "cuts": sum(x["outcome"] == "cut" for x in execs) + sum(1 for u in turns if u.get("cut")),
                  "judgeCalls": len(judges), "judgeP50": statistics.median(lat) if lat else None,
                  "tokens": tokens, "cost": round(sum(t["cost"] for t in turns), 4),
                  "earlyStart": sum(1 for x in execs if x["dispatch"] - x["start"] > .05),
                  "earlySeconds": round(sum(max(0, x["dispatch"] - x["start"]) for x in execs), 1)},
    }


def react(scenario, ev, ph, T):
    """Seconds from the disturbance to: execution stopped; the model's first token after it learned of the change
    (an interrupted or later exec result, a cut, camera frames or the correction); the bowl lifted again after a
    move, or over the cabinet after a correction; and the goal holding. None where it never happened."""
    states = [p for p in ph if p["event"] == "state"]
    scene = next((p for p in ph if p["event"] == "scene"), None)
    moved = next((p for p in ph if p["event"] == "moved"), None)
    told = next((e for e in ev if e["type"] == "steer"), None)
    start = T(moved["wall_ms"]) if moved else T(told["wall_ms"]) if told else None
    if start is None:
        first = next((p for p in states if p["success"]), None)
        return {"done": T(first["wall_ms"]) if first else None}
    after = lambda x: T(x["wall_ms"]) >= start
    first = lambda xs: next((T(x["wall_ms"]) for x in xs if after(x)), None)
    # An interruption is a reaction only soon after the disturbance; later ones have their own causes.
    halt = first(e for e in ev if e["type"] == "control" and e["command"] == "interrupt" and T(e["wall_ms"]) < start + 5)
    correction = scenario.get("steer")
    if correction:
        known = first(e for e in ev if e["type"] == "user_message" and correction in e["text"])
    else:
        known = first(e for e in ev if e["type"] == "result" or e["type"] == "user_message" and e["text"].startswith("Duplex camera update")
                      or e["type"] == "assistant" and any("Generation interrupted" in c for c in e.get("content", []) if isinstance(c, str)))
    informed = next((T(e["wall_ms"]) for e in ev if known is not None and e["type"] == "first_delta" and T(e["wall_ms"]) > known), None)
    path = None
    if moved:
        reach = first(p for p in states if p["bowl"][2] > moved["after"][2] + .02)
        done = first(p for p in states if p["success"])
        # Arm targets are in arm/base: place the bowl there from the arm's pose at the move.
        at = min((p for p in states if p["wall_ms"] >= moved["wall_ms"]), key=lambda p: p["wall_ms"], default=states[-1])
        base = [at["tcp"][i] - at["pose"][i] for i in range(2)]
        new, old = ([spot[i] - base[i] for i in range(2)] for spot in (moved["after"], moved["before"]))
        retarget, stale = None, 0
        for c in (p for p in ph if p["event"] == "command" and p["device"] == "arm" and after(p)):
            xy = c["command"].get("position_m", [0, 0])[:2]
            if math.dist(xy, new) < .08:
                retarget = T(c["wall_ms"])
                break
            stale += math.dist(xy, old) < .08
        path = delivery(ev, after)
    else:
        cabinet = scene["cabinet"] if scene else [0.036, -0.278]
        reach = first(p for p in states if math.dist(p["bowl"][:2], cabinet[:2]) < .1)
        done = first(p for p in states if p["bowl"][2] > 1.0 and math.dist(p["bowl"][:2], cabinet[:2]) < .1 and math.dist(p["bowl"], p["tcp"]) > .08)
    gap = lambda x: None if x is None else round(x - start, 2)
    result = {"start": start, "halt": gap(halt), "informed": gap(informed), "reach": gap(reach), "done": gap(done)}
    if moved:
        result.update(retarget=gap(retarget), stale=stale, path=path)
    return result


def delivery(ev, after):
    """How the model first learned of a move: the steered reply's successor, frames sent after a cut, an
    interrupted result or another result, a bare cut or interruption, or nothing until its next look."""
    seen = [e for e in ev if after(e)]
    first = lambda test: next((e["wall_ms"] for e in seen if test(e)), None)
    frames = first(lambda e: e["type"] == "user_message" and e["text"].startswith("Duplex camera update"))
    cut = first(lambda e: e["type"] == "assistant" and any("Generation interrupted" in c for c in e.get("content", []) if isinstance(c, str)))
    halt = first(lambda e: e["type"] == "control" and e["command"] == "interrupt")
    steer = first(lambda e: e["type"] == "ws_steer")
    successor = first(lambda e: e["type"] == "ws_event" and e["event"] == "response.created" and e.get("previous"))
    if frames is None:
        return "none" if cut is None and halt is None else "interrupt" if cut is None or halt is not None and halt <= cut else "cut"
    if successor is not None and successor <= frames + 1000:
        return "steered"
    if steer is not None and steer <= frames:
        return "steer-cut"
    return "frames-interrupt" if halt is not None and halt <= frames else "frames-late"


def goal(scenario, states, judge):
    """A steered run is scored on the changed goal: the bowl resting on the cabinet top, out of the gripper."""
    if not scenario.get("steer"):
        return judge.get("success")
    last = states[-1]
    return last["bowl"][2] > 1.0 and math.dist(last["bowl"], last["tcp"]) > .08


def video(name, view, out):
    if os.environ.get("NOVIDEO"):
        return False
    src = os.path.join(RUN, name, "video", f"{view}.mp4")
    dst = os.path.join(out, "video", f"{name}-{view}.mp4")
    if os.path.exists(src) and not os.path.exists(dst):
        size = "480:-2" if view == "third_person" else "320:-2"
        subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-i", src, "-an", "-map_metadata", "-1", "-vf", f"scale={size}",
                        "-c:v", "libx264", "-crf", "33", "-preset", "slow", "-pix_fmt", "yuv420p", "-movflags", "+faststart", dst], check=True)
    return os.path.exists(dst)


def batch(run, scenarios, out=None):
    """Every trial of the scenarios in a batch; with OUT, their videos too."""
    global RUN
    RUN = os.path.abspath(run)
    result = []
    order = {"steer": 0, "cut": 1, "on": 1, "off": 2}
    for s in scenarios:
        names = [n for n in os.listdir(RUN) if re.fullmatch(re.escape(s) + r"-[a-z]+\d*", n) and os.path.exists(os.path.join(RUN, n, "events.jsonl"))]
        runs = []
        for name in names:
            t = trial(name)
            t["videos"] = [v for v in ("third_person", "wrist") if out and video(t["name"], v, out)]
            runs.append(t)
        runs.sort(key=lambda r: (order.get(r["arm"], 3), r["rep"]))
        result.append({"id": s, "runs": runs})
    return result


if __name__ == "__main__":
    run, out, scenarios = sys.argv[1], sys.argv[2], sys.argv[3:]
    os.makedirs(os.path.join(out, "video"), exist_ok=True)
    meta_file = os.path.join(run, "report.json")
    meta = json.load(open(meta_file)) if os.path.exists(meta_file) else {}
    if "compare" in meta:
        # success, wall seconds, turns, grasps, cost of each trial in the earlier batch
        earlier = os.path.join(run, meta["compare"]["batch"])
        meta["compare"]["runs"] = {r["name"]: [r["success"], r["end"], r["stats"]["turns"],
                                               sum(a["name"] == "gripper.grasp" for a in r["actions"]), r["stats"]["cost"]]
                                   for s in batch(earlier, scenarios) for r in s["runs"]}
        del meta["compare"]["batch"]
    data = {"meta": meta, "scenarios": batch(run, scenarios, out)}
    with open(os.path.join(out, "data.json"), "w") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
    shutil.copy(os.path.join(HERE, "report.html"), os.path.join(out, "index.html"))
    print(os.path.getsize(os.path.join(out, "data.json")), "bytes data")

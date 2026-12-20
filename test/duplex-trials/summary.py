"""Summarize one trial: python3 summary.py TRIAL [--turns]"""
import json, sys, collections, statistics
d = sys.argv[1]
ev = [json.loads(l) for l in open(f"{d}/events.jsonl")]
t0 = next(e["wall_ms"] for e in ev if e["type"] == "start")
rel = lambda e: (e["wall_ms"] - t0) / 1000
judge = json.load(open(f"{d}/judge.json"))["episodes"][0] if __import__("os").path.exists(f"{d}/judge.json") else {}
scen = json.load(open(f"{d}/scenario.json"))
print(f"== {d}: {scen['model']} xy={scen['xy']} steer={scen['steer']}")
print(f"   success={judge.get('success')} sim_time={judge.get('time_s', 0):.0f}s wall={rel(ev[-1]):.0f}s")
turns = [e for e in ev if e["type"] == "assistant"]
print(f"   turns={len(turns)} cells={sum(e['type']=='cell' for e in ev)}")
usage = collections.Counter()
for e in turns:
    for k in ("input", "output", "cacheRead"):
        usage[k] += (e.get("usage") or {}).get(k, 0)
cost = sum(((e.get("usage") or {}).get("cost") or {}).get("total", 0) for e in turns)
print(f"   main tokens in={usage['input']} cached={usage['cacheRead']} out={usage['output']} cost=${cost:.3f}")

# Fast loop
starts = {e["id"]: e for e in ev if e["type"] == "judge_start"}
replies = [e for e in ev if e["type"] == "judge_reply"]
lat = [r["ms"] for r in replies]
kinds = collections.Counter()
for r in replies:
    s = starts[r["id"]]
    a = {x.get("name"): x for x in (r.get("answers") or [])}
    user = s["questions"][0]["name"] == "interruption"
    if user:
        kinds[("user", a["interruption"].get("choice"))] += 1
    else:
        p = a.get("change", {}).get("probability")
        eff = a.get("effect", {}).get("choice")
        kinds[("visual", "change>=.75" if p is not None and p >= .75 else "no-change", eff if p is not None and p >= .75 else "-")] += 1
print(f"   judge calls={len(starts)} replies={len(replies)} cancelled={sum(e['type']=='judge_cancel' for e in ev)}"
      + (f" latency p50={statistics.median(lat):.0f}ms p90={sorted(lat)[int(.9*len(lat))-1]:.0f}ms" if lat else ""))
for k, v in sorted(kinds.items(), key=lambda x: -x[1]):
    print(f"     {v:4d} {k}")
outcomes = collections.Counter((e.get("executing"), e.get("outcome")) for e in ev if e["type"] == "decision")
print("   decision outcomes (executing, outcome):", dict(outcomes))
for e in ev:
    if e["type"] in ("steer", "report", "extension_error", "deadline", "steer_error", "watch_end"):
        print(f"   [{rel(e):6.1f}s] {e['type']}: {json.dumps({k: v for k, v in e.items() if k not in ('type', 'wall_ms')}, ensure_ascii=False)[:200]}")
phys = [json.loads(l) for l in open(f"{d}/physics.jsonl")] if __import__("os").path.exists(f"{d}/physics.jsonl") else []
for p in phys:
    if p["event"] in ("moved", "motion", "stop_request"):
        print(f"   [{(p['wall_ms'] - t0) / 1000:6.1f}s] sim {p['event']} {json.dumps({k: v for k, v in p.items() if k in ('before', 'after', 'device')})}")
for e in ev:
    if e["type"] == "result" and (e["content"].startswith("interrupted") or '"generation"' in e["content"] or e["error"]):
        print(f"   [{rel(e):6.1f}s] result{' ERROR' if e['error'] else ''}: {e['content'][:160]!r}")
if "--turns" in sys.argv:
    for e in ev:
        if e["type"] == "assistant":
            for c in e["content"]:
                if isinstance(c, str):
                    print(f"\n[{rel(e):6.1f}s] TEXT: {c[:400]}")
                else:
                    print(f"\n[{rel(e):6.1f}s] {c['name']}: {json.dumps(c['args'])[:900]}")
        if e["type"] == "result":
            print(f"   -> {e['content'][:400]!r} images={e['images']}")
        if e["type"] == "steer":
            print(f"\n[{rel(e):6.1f}s] >>> USER STEER: {e['text']}")

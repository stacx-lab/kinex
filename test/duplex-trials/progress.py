import json, sys, collections, os
for t in sys.argv[1:]:
    if not os.path.exists(t + "/events.jsonl"):
        print(t, "no events yet"); continue
    ev = [json.loads(l) for l in open(t + "/events.jsonl")]
    c = collections.Counter(e["type"] for e in ev)
    t0 = ev[0]["wall_ms"]
    print(f"{t:10s} {(ev[-1]['wall_ms'] - t0) / 1000:6.0f}s turns={c['generation']} results={c['result']} judge={c['judge_start']} steer={c['steer']} errs={c['agent_error'] + c['extension_error']} end={c['end'] + c['deadline'] + c['turn_limit']}")

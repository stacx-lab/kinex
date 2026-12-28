"""A worker's transcript as a model that studies it reads it, rendered from the session
file Kinex wrote, which holds every image inline and is too large to read raw:
  summary.md    the transcript in a page, read first
  history.md    every turn and every tool call, input and output bounded per call
  history.json  the same, with every call complete
  images/       the images the calls returned"""

import base64
import json
import re

from ..jobs import sessions, spent, usage
from .native import turns

INPUT_CHARS, OUTPUT_CHARS = 1200, 2000


def _clip(text, most):
    return (
        text
        if len(text) <= most
        else f"{text[:most]}\n…({len(text) - most} more characters; the full text is in history.json)"
    )


def _short(text, most):
    return f"{text[:most]}…" if len(text) > most else text


def _one_line(text):
    return re.sub(r"\s+", " ", text).strip()


def _input(call):
    return json.dumps(call["input"] or {}, separators=(",", ":"), ensure_ascii=False)


def _read(record):
    """What each turn said, or one tool call with what it returned; a result joins the call it answers, so a call
    reads as one unit however many ran at once."""
    entries, calls, images, records = [], {}, 0, list(sessions(record / "session.jsonl"))
    for entry in records:
        message = entry.get("message") if entry.get("type") == "message" else None
        if not message or message.get("role") == "system":
            continue
        content = message.get("content") or []
        answered = calls.get(message.get("toolCallId") or "") if message["role"] == "toolResult" else None
        if answered and message.get("isError"):
            answered["error"] = True
        for block in [{"type": "text", "text": content}] if isinstance(content, str) else content:
            if block.get("type") == "toolCall":
                call = {
                    "call": len(calls) + 1,
                    "name": block.get("name", "").removeprefix("mcp__kinex__"),
                    "input": block.get("arguments"),
                    "output": "",
                    "error": False,
                    "images": [],
                }
                calls[block.get("id") or f"call {call['call']}"] = call
                entries.append(call)
            elif block.get("type") == "text" and (block.get("text") or "").strip():
                if answered:
                    answered["output"] += ("\n" if answered["output"] else "") + block["text"]
                else:
                    entries.append({"role": message["role"], "text": block["text"].strip(), "images": []})
            elif block.get("type") == "image" and block.get("data"):
                images += 1
                name = f"images/{images:03d}.{(block.get('mimeType') or 'image/png').split('/')[1]}"
                (record / "images").mkdir(exist_ok=True)
                (record / name).write_bytes(base64.b64decode(block["data"]))
                if answered:
                    answered["images"].append(name)
                else:
                    entries.append({"role": message["role"], "text": "", "images": [name]})
    if not records:
        entries.append(dict(role="user", text=(record / "prompt.md").read_text(), images=[]))
        evidence = record / ".host" / "tools.jsonl"
        for index, call in enumerate(sessions(evidence), 1):
            entries.append(dict(call, call=index, images=[]))
        for turn in turns(record):
            entries.append(
                dict(role="assistant", text=turn.get("answer") or turn.get("error") or "", images=[])
            )
        if not turns(record):
            entries.append(
                dict(
                    role="program",
                    text=(record / "output.log").read_text(errors="replace")[-8192:],
                    images=[],
                )
            )
        return entries, usage(record)
    return entries, spent(records)


def _history(entries):
    lines = []
    for entry in entries:
        if "call" not in entry:
            if entry["text"]:
                lines.append(f"## {entry['role']}\n\n{entry['text']}\n")
            lines += [f"![{entry['role']}]({name})\n" for name in entry["images"]]
            continue
        lines.append(
            f"### call {entry['call']}: {entry['name']}{' (error)' if entry['error'] else ''}\n\n```json\n{_clip(_input(entry), INPUT_CHARS)}\n```"
        )
        if entry["output"]:
            lines.append(f"\n```\n{_clip(entry['output'], OUTPUT_CHARS)}\n```")
        lines += [f"\n![call {entry['call']}]({name})" for name in entry["images"]]
        lines.append("")
    return "\n".join(lines)


def _summary(facts, entries, tokens):
    """The verdict and cost, the skills loaded, where the worker ended (its last calls, errors marked) and what it said
    last: enough to decide where the transcript is worth reading."""
    calls = [entry for entry in entries if "call" in entry]
    errors = [call for call in calls if call["error"]]
    words = next(
        (
            entry["text"]
            for entry in reversed(entries)
            if "call" not in entry and entry["role"] == "assistant" and entry["text"]
        ),
        None,
    )
    counts = {}
    for call in calls:
        counts[call["name"]] = counts.get(call["name"], 0) + 1
    loaded = dict.fromkeys(
        call["input"]["name"]
        for call in calls
        if call["name"] == "skill"
        and isinstance(call["input"], dict)
        and isinstance(call["input"].get("name"), str)
        and call["input"]["name"]
    )

    def line(call, inputs, outputs):
        return (
            f"{call['call']}. {call['name']}({_short(_one_line(_input(call)), inputs)})"
            f"{' → error' if call['error'] else ''}: {_short(_one_line(call['output']), outputs)}"
        )

    reason = (
        None
        if facts.get("reason") == "success"
        else f"{facts['reason']} ({facts['cause']})"
        if facts.get("cause")
        else facts.get("reason")
    )
    verdict = (
        f"no verdict, the episode did not run ({facts['error']})"
        if facts.get("error")
        else ", ".join(
            filter(
                None,
                [
                    "success" if facts.get("success") else "failure",
                    "the wall time ran out" if facts.get("status") == "timeout" else None,
                    reason,
                    None if facts.get("steps") is None else f"{facts['steps']} steps",
                ],
            )
        )
    )
    return (
        "\n".join(
            [
                f"# {facts['id']} — {facts['task']}",
                "",
                f"Verdict: {verdict}. Cost: {len(calls)} tool calls, {facts.get('wallS', '?')} s, {tokens['input'] + tokens['cacheRead'] + tokens['cacheWrite']} input / {tokens['output']} output tokens.",
                f"{facts['shipped'] + '. ' if facts.get('shipped') else ''}Skills loaded: [{', '.join(loaded)}].",
                "",
                f"## Tools called ({len(calls)})",
                ", ".join(
                    f"{name} ×{count}" for name, count in sorted(counts.items(), key=lambda item: -item[1])
                )
                or "none",
                "",
                f"## Errors ({len(errors)})",
                *([line(call, 160, 200) for call in errors[:12]] or ["none"]),
                "",
                "## Last 12 calls",
                *([line(call, 200, 300) for call in calls[-12:]] or ["none"]),
                "",
                "## Last words",
                _short(_one_line(words), 800) if words else "(none)",
                "",
                "The full transcript is history.md (history.json has every call complete).",
            ]
        )
        + "\n"
    )


def write_transcript(record, facts):
    """Writes summary.md, history.md, history.json and images/ beside the session file of a finished session.
    `facts` is the episode's verdict for the summary's head, with `shipped`: what the worker was given, "Library: V1"."""
    entries, tokens = _read(record)
    (record / "history.md").write_text(_history(entries))
    (record / "history.json").write_text(json.dumps(entries, indent=1, ensure_ascii=False) + "\n")
    (record / "summary.md").write_text(_summary(facts, entries, tokens))

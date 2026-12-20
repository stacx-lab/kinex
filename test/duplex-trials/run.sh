#!/bin/bash
# One libero-spatial-01 trial: run.sh BATCH NAME DOMAIN MODEL MODE [XY|null] [STEER_TEXT]
#   MODE: off (no Duplex), cut (Duplex cuts the reply on a decision) or steer (Duplex with --duplex-steer)
#   XY: where the bowl moves while the arm closes in on it (a visual disturbance), or null
#   STEER_TEXT: a user correction sent once the arm has lifted the bowl over the plate
#   TRIGGER (env) moves the bowl at another phase instead: hover, once the arm has stood still near it
# Env: KINEX_SIM (a kinex-sim checkout, required), KINEX_ENV (a file to source for API keys),
#   KINEX_PYTHON (a prepared Kinex Python environment to link instead of preparing one), THINKING (default
#   high), TURNS (default 150), LIMIT wall seconds (default 900), TASK_NOTE appended to the task instruction. Duplex judges with OpenAI Decisions (OPENAI_API_KEY).
set -euo pipefail
umask 077
here="$(cd "$(dirname "$0")" && pwd)"
batch="$(mkdir -p "$1" && cd "$1" && pwd)"; name=$2; domain=$3; model=$4; mode=$5; xy=${6:-null}; steer=${7:-}
case $mode in off|cut|steer) ;; *) echo "MODE must be off, cut or steer" >&2; exit 2;; esac
sim="$KINEX_SIM/.venv/bin/kinex-sim"
[ -n "${KINEX_ENV:-}" ] && source "$KINEX_ENV"
export TRIAL_DIR="$batch/$name" OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1
d="$TRIAL_DIR"
mkdir "$d" "$d/frames"
workspace=$(mktemp -d "${TMPDIR:-/tmp}/kinex-trial-XXXXXXXX")
# A batch may carry its own device profiles; otherwise the template here.
cp -a "$([ -d "$batch/workspace" ] && echo "$batch/workspace" || echo "$here/workspace")" "$workspace/.kinex"
[ -n "${KINEX_PYTHON:-}" ] && ln -s "$KINEX_PYTHON" "$workspace/.kinex/python"
sed -i "s/domain_id: [0-9]*/domain_id: $domain/" "$workspace"/.kinex/devices/*/profile.yaml
ln -s "$workspace" "$d/workspace"
limit=${LIMIT:-900}
python3 -c 'import json,sys;a=sys.argv;on=a[2]!="off";xy=json.loads(a[4]);print(json.dumps({"model":a[1],"arm":a[2],"duplex":on,"steering":a[2]=="steer","judge":"gpt-6-luna" if on else None,"thinking":a[3],"xy":xy,"steer":a[5] or None,"trigger":a[8] or ("approach" if xy else "place" if a[5] else None),"simSeconds":int(a[6])+120,"limit":int(a[6]),"turnLimit":int(a[7])}))' \
  "$model" "$mode" "${THINKING:-high}" "$xy" "$steer" "$limit" "${TURNS:-150}" "${TRIGGER:-}" > "$d/scenario.json"
cd "$KINEX_SIM"
PYTHONPATH="$here/hook" "$sim" launch libero/libero-spatial-01 --config visual --domain-id "$domain" --seed 0 --execution-mode realtime \
  --record "$d/video" --record-rate 10 --record-size 960x720 --detach --timeout 80 --json > "$d/launch.json"
id=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["id"])' "$d/launch.json")
finalize() {
  cd "$KINEX_SIM"; "$sim" stop "$id" --json > "$d/stop.json" || true
  "$sim" judge "$id" --json > "$d/judge.json" || true
}
trap finalize EXIT
"$sim" describe --domain-id "$domain" --json > "$d/description.json"
python3 -c 'import json,sys;sys.stdout.write(json.load(open(sys.argv[1]))["instruction"])' "$d/description.json" > "$d/task.txt"
[ -n "${TASK_NOTE:-}" ] && printf '\n\n%s' "$TASK_NOTE" >> "$d/task.txt"
timeout -k 10s $((limit + 60)) node "$here/agent.mjs" > "$d/agent.log" 2>&1 || echo "agent exit $?"
sleep 1

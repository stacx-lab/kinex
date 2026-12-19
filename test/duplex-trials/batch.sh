#!/bin/bash
# Three scenarios, each with Duplex on and off, all in parallel on six ROS domains from BASE:
#   batch.sh BATCH MODEL [BASE]   (BASE defaults to 94; the env of run.sh applies)
set -u
here="$(cd "$(dirname "$0")" && pwd)"
batch=$1; model=$2; base=${3:-94}
mkdir -p "$batch"
xy='[-0.0635,-0.12]'
steer="Change of plan: do not put the bowl on the plate. Put it on top of the wooden cabinet instead."
run() { bash "$here/run.sh" "$batch" "$1" $((base + $2)) "$model" "$3" "$4" "${5:-}" > "$batch/$1.log" 2>&1 & }
run still-on  0 true  null
run still-off 1 false null
run moved-on  2 true  "$xy"
run moved-off 3 false "$xy"
run steer-on  4 true  null "$steer"
run steer-off 5 false null "$steer"
wait
echo all done

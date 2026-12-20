#!/bin/bash
# A batch of libero-spatial-01 trials: batch.sh BATCH MODEL [BASE]   (the env of run.sh applies)
#   SCENARIOS (default "still moved steer"; also hover), ARMS (modes, default "cut off") and REPS (default 1) choose the
#   trials, each named SCENARIO-ARM or, with REPS above 1, SCENARIO-ARMn. PARALLEL (default all) trials run
#   at once; each trial has its own ROS domain, counting up from BASE (default 30; kinex-sim takes 0-101).
set -u
here="$(cd "$(dirname "$0")" && pwd)"
batch=$1; model=$2; base=${3:-30}
mkdir -p "$batch"
# A clear spot: the earlier [-0.0635,-0.12] overlapped something and kicked the bowl here 1.5 s later.
xy='[-0.12,-0.035]'
steer="Change of plan: do not put the bowl on the plate. Put it on top of the wooden cabinet instead."
reps=${REPS:-1}; trials=()
for rep in $(seq "$reps"); do for scenario in ${SCENARIOS:-still moved steer}; do for arm in ${ARMS:-cut off}; do
  trials+=("$scenario $arm $([ "$reps" -gt 1 ] && echo "$scenario-$arm$rep" || echo "$scenario-$arm")")
done; done; done
parallel=${PARALLEL:-${#trials[@]}}; i=0
for trial in "${trials[@]}"; do
  read -r scenario arm name <<< "$trial"
  case $scenario in moved|hover) args=("$xy");; steer) args=(null "$steer");; *) args=(null);; esac
  while [ "$(jobs -rp | wc -l)" -ge "$parallel" ]; do wait -n; done
  TRIGGER=$([ "$scenario" = hover ] && echo hover) bash "$here/run.sh" "$batch" "$name" $((base + i)) "$model" "$arm" "${args[@]}" > "$batch/$name.log" 2>&1 &
  i=$((i + 1))
done
wait
echo all done

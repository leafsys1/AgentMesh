#!/usr/bin/env bash
set -euo pipefail

if [[ $# == 1 && $1 == --help ]]; then
  exec "$SGLANG_TRACE_CANN_ROOT/bin/msprof" --help
fi

if [[ $# != 2 || $2 != --output="$SGLANG_TRACE_CANN_COPY"/PROF_* ]]; then
  printf 'Unexpected arguments for the offline CANN TEXT adapter\n' >&2
  exit 2
fi

profile=${2#--output=}
[[ $(dirname "$profile") == "$SGLANG_TRACE_CANN_COPY" && ! -L "$profile" ]]
[[ -d "$profile/host" && ! -L "$profile/host" ]]
shopt -s nullglob
devices=("$profile/"device_*)
[[ ${#devices[@]} -ge 1 ]]
for device in "${devices[@]}"; do
  [[ -d "$device" && ! -L "$device" ]]
done

msprof_py="$SGLANG_TRACE_CANN_ROOT/tools/profiler/profiler_tool/analysis/msprof/msprof.py"
case $1 in
  --export=on)
    [[ ! -L "$profile/mindstudio_profiler_output" ]]
    "$SGLANG_TRACE_CANN_PYTHON" "$msprof_py" import -dir "$profile"
    [[ ! -L "$profile/mindstudio_profiler_output" ]]
    "$SGLANG_TRACE_CANN_PYTHON" "$msprof_py" export timeline -dir "$profile"
    "$SGLANG_TRACE_CANN_PYTHON" "$msprof_py" export summary -dir "$profile"
    timeline=("$profile/mindstudio_profiler_output/"msprof*.json)
    operations=("$profile/mindstudio_profiler_output/"op_summary*.csv)
    [[ ${#timeline[@]} -ge 1 && ${#operations[@]} -ge 1 ]]
    for output in "${timeline[@]}" "${operations[@]}"; do
      [[ -f "$output" && ! -L "$output" && -s "$output" ]]
    done
    ;;
  --analyze=on)
    exec "$SGLANG_TRACE_CANN_PYTHON" "$msprof_py" analyze -dir "$profile" --rule communication,communication_matrix --type text
    ;;
  *)
    printf 'Unsupported msprof mode for the offline CANN TEXT adapter\n' >&2
    exit 2
    ;;
esac

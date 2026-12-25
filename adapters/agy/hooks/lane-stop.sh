#!/usr/bin/env bash
# Stop hook for Antigravity (agy). Computes whether the stop is allowed by delegating to
# skills/herdr-spawn/scripts/lane-stop-check.sh, the check every harness shares, then answers in
# Antigravity's strict protojson Stop contract: {"decision":"continue","reason":"..."} to hold the
# lane or coordinator, or {} to let it stop. Antigravity reports `fullyIdle` (false while background
# work runs) and `terminationReason` (USER_CANCELED must never be trapped).
set -uo pipefail

input=$(cat 2>/dev/null) || input=''
command -v jq >/dev/null 2>&1 || { printf '{}\n'; exit 0; }

reason_field=$(jq -r '.terminationReason // "" | tostring' <<<"$input" 2>/dev/null) || reason_field=''
if [ "$reason_field" = USER_CANCELED ]; then
  printf '{}\n'
  exit 0
fi

fully_idle=$(jq -r 'if .fullyIdle == false then "false" else "true" end' <<<"$input" 2>/dev/null) || fully_idle=true
pending=''
[ "$fully_idle" = false ] && pending=1

scripts=$(CDPATH='' cd -P -- "$(dirname -- "$0")" && cd -P -- ../../../skills/herdr-spawn/scripts && pwd) || { printf '{}\n'; exit 0; }
check=$scripts/lane-stop-check.sh
reason=$(LANE_PENDING=$pending "$check") || reason=''
if [ -z "$reason" ]; then
  printf '{}\n'
  exit 0
fi

# Every reason names a lane.sh command, and agy's terminal sandbox cannot see that script.
reason+=' Run lane.sh outside your terminal sandbox, which hides it.'
jq -cn --arg r "$reason" '{decision: "continue", reason: $r}'

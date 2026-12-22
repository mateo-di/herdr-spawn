#!/usr/bin/env bash
# PreToolUse hook for Antigravity's ask_question tool. A coordinator may not open a question dialog
# while any of its lanes is still working or waiting on its answer: the dialog blocks lane notices
# until the human answers it. Deny with Antigravity's protojson PreToolUse contract so the
# coordinator asks in plain text and ends its turn instead. An orchestrator lane may never ask the
# human directly, so it is always denied with instructions to escalate to its coordinator, without
# leaving the asked-<pane> marker that lets a coordinator stop. Outside Herdr the question goes through.
set -uo pipefail

if [ "${HERDR_ENV:-}" = 1 ] && [ -n "${HERDR_PANE_ID:-}" ]; then
  mode=tui
  pane=$HERDR_PANE_ID
elif [ "${HERDR_ENV:-}" != 1 ] && [ -n "${HC_TERMINAL_ID:-}" ]; then
  mode=app
  pane=$HC_TERMINAL_ID
else
  printf '{}\n'
  exit 0
fi

if [ "${LANE_MODE:-}" = orchestrator ]; then
  reason='You are an orchestrator lane. Never ask the human directly; escalate open questions to your coordinator with lane.sh escalate.'
  if command -v jq >/dev/null 2>&1; then
    jq -cn --arg reason "$reason" '{decision: "deny", reason: $reason}'
  else
    printf '{"decision":"deny","reason":"%s"}\n' "$reason"
  fi
  exit 0
fi

command -v jq >/dev/null 2>&1 || { printf '{}\n'; exit 0; }

scripts=$(CDPATH='' cd -P -- "$(dirname -- "$0")" && cd -P -- ../../../skills/herdr-spawn/scripts && pwd) || { printf '{}\n'; exit 0; }
lanes_of=$scripts/lanes-of.sh
lanes=$("$lanes_of" "$mode" "$pane" | jq -rs '
  [.[] | select((.l.lane_mode == "unit" or .l.lane_mode == "driver" or .l.lane_mode == "orchestrator")
    and (.l.lane_state == "working" or .l.lane_state == "escalated"))
    | .shown]
  | (.[:5] | join(", ")) + (if length > 5 then " and \(length - 5) more" else "" end)
  | select(length > 0)
' 2>/dev/null) || lanes=''
if [ -z "$lanes" ]; then
  printf '{}\n'
  exit 0
fi

state=${XDG_STATE_HOME:-$HOME/.local/state}/herdr-spawn
mkdir -p "$state" 2>/dev/null && : >"$state/asked-${pane//[!A-Za-z0-9_-]/_}" 2>/dev/null

reason="Lanes still active: $lanes. A question dialog here blocks their notices until it is answered. Ask the human in plain text in your reply instead, then end your turn; the answer arrives as the next message."
jq -cn --arg reason "$reason" '{decision: "deny", reason: $reason}'

#!/usr/bin/env bash
# SessionStart and PreInvocation hook for Antigravity (agy): injects the short coordinator rules (or
# orchestrator header plus rules) into the model context via Antigravity's strict protojson
# {"injectSteps":[{"systemMessage":{"systemMessage":"..."}}]} contract.
# Role is resolved from LANE_MODE or Herdr markers:
# - orchestrator: LANE_MODE=orchestrator, or (when LANE_MODE unset and an orchestrator goal manifest
#   exists) pane tokens / terminal labels with lane_mode=orchestrator and a valid lane_of.
# - coordinator: only when LANE_MODE is unset, from herdr pane tokens or hc terminal labels with
#   lane_role=coordinator.
# SessionStart always injects and records state. PreInvocation runs before every model call, so it
# fast-exits unless invocationNum == 0; then it injects once when the state file is missing or the
# role changed, or again after compaction (initialNumSteps dropped below the stored steps), and
# records the new step count so the next compaction is detected.
set -uo pipefail

command -v jq >/dev/null 2>&1 || { printf '{}\n'; exit 0; }

input=$(cat 2>/dev/null) || input=''
event=$(jq -r '.hookEventName // "" | tostring' <<<"$input" 2>/dev/null) || event=''
invocation=$(jq -r '.invocationNum // "" | tostring' <<<"$input" 2>/dev/null) || invocation=''

if [ "$event" = PreInvocation ] && [ "$invocation" != 0 ]; then
  printf '{}\n'
  exit 0
fi
case $event in
  SessionStart|PreInvocation) ;;
  *) printf '{}\n'; exit 0 ;;
esac

conv=$(jq -r '.conversationId // "" | tostring' <<<"$input" 2>/dev/null) || conv=''
if ! [[ $conv =~ ^[A-Za-z0-9._-]{1,128}$ ]] || [[ $conv == *..* ]]; then
  printf '{}\n'
  exit 0
fi

steps=$(jq -r '(.initialNumSteps // null)
  | if type == "number" and floor == . and . >= 0 then tostring
    elif type == "string" and test("^[0-9]+$") then .
    else "" end' <<<"$input" 2>/dev/null) || steps=''

state=${XDG_STATE_HOME:-$HOME/.local/state}/herdr-spawn

has_orchestrator_manifest() {
  [ -n "$(find "$state/goals" -mindepth 2 -maxdepth 2 -name goal.json \
    -exec grep -lE '"lane_mode": *"orchestrator"' {} + 2>/dev/null)" ]
}

read_record() {
  # Prints "<lane_mode>\x1f<lane_of>" from Herdr pane tokens or hc terminal labels.
  local mode=$1 id=$2
  if [ "$mode" = tui ]; then
    herdr agent get "$id" 2>/dev/null | jq -r '
      (.result.agent.tokens // .result.pane.tokens // {})
      | [(.lane_mode // "" | tostring), (.lane_of // "" | tostring)] | join("\u001f")' 2>/dev/null
  else
    (unset HC_TERMINAL_ID; hc get "$id" --json 2>/dev/null) | jq -r '
      (.labels // {})
      | [(.lane_mode // "" | tostring), (.lane_of // "" | tostring)] | join("\u001f")' 2>/dev/null
  fi
}

record_is_orchestrator() {
  local record=$1 rec_mode lane_of
  local IFS=$'\x1f'
  read -r rec_mode lane_of <<<"$record"
  [ "$rec_mode" = orchestrator ] && [[ $lane_of =~ ^[A-Za-z0-9][A-Za-z0-9_:.-]*$ ]]
}

role=''
if [ "${LANE_MODE:-}" = orchestrator ]; then
  role=orchestrator
elif [ -z "${LANE_MODE:-}" ]; then
  if [ "${HERDR_ENV:-}" = 1 ] && [ -n "${HERDR_PANE_ID:-}" ]; then
    mode=tui
    id=$HERDR_PANE_ID
  elif [ "${HERDR_ENV:-}" != 1 ] && [ -n "${HC_TERMINAL_ID:-}" ]; then
    mode=app
    id=$HC_TERMINAL_ID
  else
    mode=''
    id=''
  fi

  if [ -n "$mode" ] && has_orchestrator_manifest; then
    if [ "$mode" = tui ]; then
      command -v herdr >/dev/null 2>&1 &&
        record_is_orchestrator "$(read_record tui "$id")" && role=orchestrator
    else
      command -v hc >/dev/null 2>&1 &&
        record_is_orchestrator "$(read_record app "$id")" && role=orchestrator
    fi
  fi

  if [ -z "$role" ] && [ -n "$mode" ]; then
    if [ "$mode" = tui ]; then
      command -v herdr >/dev/null 2>&1 &&
        herdr pane get "$id" 2>/dev/null | jq -e '(.result.pane.tokens.lane_role // "") == "coordinator"' >/dev/null 2>&1 &&
        role=coordinator
    else
      command -v hc >/dev/null 2>&1 &&
        (unset HC_TERMINAL_ID; hc get "$id" --json 2>/dev/null) | jq -e '(.labels.lane_role // "") == "coordinator"' >/dev/null 2>&1 &&
        role=coordinator
    fi
  fi
fi
if [ -z "$role" ]; then
  printf '{}\n'
  exit 0
fi

file=$state/agy-ctx-$conv.json
write_state() {
  local new_role=$1 new_steps=$2 tmp
  mkdir -p "$state" 2>/dev/null || return 0
  chmod 700 "$state" 2>/dev/null || true
  tmp=$file.tmp.$$
  if (umask 077; jq -cn --arg role "$new_role" --argjson steps "$new_steps" '{role: $role, steps: $steps}' >"$tmp" 2>/dev/null); then
    mv -f "$tmp" "$file" 2>/dev/null || rm -f "$tmp" 2>/dev/null
    chmod 600 "$file" 2>/dev/null || true
  else
    rm -f "$tmp" 2>/dev/null
  fi
}

inject=0
new_steps=0
stored_role=''
stored_steps=''
if [ -r "$file" ]; then
  stored_role=$(jq -r '.role // "" | tostring' "$file" 2>/dev/null) || stored_role=''
  stored_steps=$(jq -r '(.steps // null)
    | if type == "number" and floor == . and . >= 0 then tostring
      elif type == "string" and test("^[0-9]+$") then .
      else "" end' "$file" 2>/dev/null) || stored_steps=''
fi

if [ "$event" = SessionStart ]; then
  inject=1
  new_steps=0
else
  if [ ! -e "$file" ] || [ -z "$stored_role" ] || [ "$stored_role" != "$role" ]; then
    inject=1
  elif [ -n "$steps" ] && [ -n "$stored_steps" ] && [ "$stored_steps" -gt 0 ] && [ "$steps" -lt "$stored_steps" ]; then
    inject=1
  fi
  if [ -n "$steps" ]; then
    new_steps=$steps
  elif [ -n "$stored_steps" ]; then
    new_steps=$stored_steps
  fi
fi

if [ "$inject" = 0 ]; then
  write_state "$role" "$new_steps"
  printf '{}\n'
  exit 0
fi

rules=$("$(CDPATH='' cd -- "$(dirname -- "$0")/../../../skills/herdr-spawn/scripts" && pwd)/lane.sh" coordinator --rules 2>/dev/null) || rules=''
if [ -z "$rules" ]; then
  printf '{}\n'
  exit 0
fi

header=''
if [ "$role" = orchestrator ]; then
  header="You are an orchestrator lane (LANE_MODE=orchestrator). You coordinate your own unit/driver lanes and report to your parent coordinator — NOT directly to the human.
- Never answer a child lane's approval dialog yourself (no hc keys/send or pane input): escalate it to your coordinator.
- Escalate to your coordinator only what needs the human, bundled in one decision table with recommendations.
- Report done once to your coordinator with an integrated, verified result and a compact sub-lane activity summary table.

"
fi
write_state "$role" "$new_steps"
jq -cn --arg msg "$header$rules" '{injectSteps: [{systemMessage: {systemMessage: $msg}}]}'

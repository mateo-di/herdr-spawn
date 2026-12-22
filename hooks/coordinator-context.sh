#!/usr/bin/env bash
# SessionStart hook (compact|resume): re-injects the short coordinator rules derived from SKILL.md and lanes.md when the
# starting session was declared a coordinator, and on resume re-applies the lane_role=coordinator Herdr marker
# so a session resumed in a new terminal or after a Herdr restart stays identifiable.
# An orchestrator lane coordinates too, but spawn.sh writes it no identity file so that it keeps its lane name and
# color. It is recognized by LANE_MODE or its Herdr record instead, gets the same rules under a header that names its
# own limits, and is never labeled here.
set -uo pipefail
command -v jq >/dev/null || exit 0

input=$(cat)
IFS=$'\x1f' read -r id source < <(jq -r '[(.session_id // "" | tostring), (.source // "" | tostring)] | join("\u001f")' <<<"$input" 2>/dev/null) || exit 0
id=$(printf '%s' "$id" | LC_ALL=C tr 'A-F' 'a-f')
state=${XDG_STATE_HOME:-$HOME/.local/state}/herdr-spawn

is_declared() {
  local file=$state/identity/$id.json
  [[ $id =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]] || return 1
  [ -f "$file" ] && [ -r "$file" ] || return 1
  jq -e --arg id "$id" 'objects | select(.sessionId == $id)' "$file" >/dev/null 2>&1
}

# A Herdr restart or a resume in another shell drops LANE_MODE, so the pane tokens or terminal labels also count:
# the same lane_of and lane_mode pair lane-stop-check.sh trusts. spawn.sh records every lane's mode in a goal
# manifest, so without an orchestrator manifest there is none to find and an ordinary session costs no Herdr call.
is_orchestrator() {
  local pair='(.lane_of // "" | test("^[A-Za-z0-9][A-Za-z0-9_:.-]*$")) and .lane_mode == "orchestrator"'
  case $source in compact|resume) ;; *) return 1 ;; esac
  [ -z "${LANE_MODE:-}" ] || { [ "$LANE_MODE" = orchestrator ]; return; }
  [ -n "$(find "$state/goals" -mindepth 2 -maxdepth 2 -name goal.json \
    -exec grep -lE '"lane_mode": *"orchestrator"' {} + 2>/dev/null)" ] || return 1
  if [ "${HERDR_ENV:-}" = 1 ] && [ -n "${HERDR_PANE_ID:-}" ]; then
    herdr agent get "$HERDR_PANE_ID" 2>/dev/null | jq -e ".result.agent.tokens | $pair" >/dev/null 2>&1
  elif [ "${HERDR_ENV:-}" != 1 ] && [ -n "${HC_TERMINAL_ID:-}" ]; then
    (unset HC_TERMINAL_ID; hc get "$1" --json 2>/dev/null) | jq -e ".labels | $pair" >/dev/null 2>&1
  else
    return 1
  fi
}

header=''
if is_declared; then
  if [ "$source" = resume ]; then
    if [ "${HERDR_ENV:-}" = 1 ] && [ -n "${HERDR_PANE_ID:-}" ]; then
      command -v herdr >/dev/null &&
        herdr pane report-metadata "$HERDR_PANE_ID" --source herdr-spawn-role --token lane_role=coordinator >/dev/null 2>&1 || true
    elif [ "${HERDR_ENV:-}" != 1 ] && [ -n "${HC_TERMINAL_ID:-}" ]; then
      command -v hc >/dev/null &&
        hc label "$HC_TERMINAL_ID" lane_role=coordinator >/dev/null 2>&1 || true
    fi
  fi
elif is_orchestrator "${HC_TERMINAL_ID:-}"; then
  header='You are an orchestrator lane (LANE_MODE=orchestrator). You coordinate your own unit/driver lanes and report to your parent coordinator — NOT directly to the human.
- Never answer a child lane'\''s approval dialog yourself (no hc keys/send or pane input): escalate it to your coordinator.
- Escalate to your coordinator only what needs the human, bundled in one decision table with recommendations.
- Report done once to your coordinator with an integrated, verified result and a compact sub-lane activity summary table.

'
else
  exit 0
fi

rules=$("$(dirname -- "$0")/../skills/herdr-spawn/scripts/lane.sh" coordinator --rules 2>/dev/null) || exit 0
[ -n "$rules" ] || exit 0
jq -cn --arg ctx "$header$rules" '{hookSpecificOutput: {hookEventName: "SessionStart", additionalContext: $ctx}}'

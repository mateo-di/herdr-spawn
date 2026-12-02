#!/usr/bin/env bash
# SessionStart hook (compact|resume): re-injects the short coordinator rules derived from SKILL.md when the
# starting session was declared a coordinator, and on resume re-applies the lane_role=coordinator Herdr marker
# so a session resumed in a new terminal or after a Herdr restart stays identifiable.
set -uo pipefail
command -v jq >/dev/null || exit 0

input=$(cat)
read -r id source < <(jq -r '[(.session_id // "" | tostring), (.source // "" | tostring)] | join(" ")' <<<"$input" 2>/dev/null) || exit 0
id=$(printf '%s' "$id" | LC_ALL=C tr 'A-F' 'a-f')
[[ $id =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]] || exit 0

state=${XDG_STATE_HOME:-$HOME/.local/state}/herdr-spawn
file=$state/identity/$id.json
[ -f "$file" ] && [ -r "$file" ] || exit 0
jq -e --arg id "$id" 'objects | select(.sessionId == $id)' "$file" >/dev/null 2>&1 || exit 0

if [ "$source" = resume ]; then
  if [ "${HERDR_ENV:-}" = 1 ] && [ -n "${HERDR_PANE_ID:-}" ]; then
    command -v herdr >/dev/null &&
      herdr pane report-metadata "$HERDR_PANE_ID" --source herdr-spawn-role --token lane_role=coordinator >/dev/null 2>&1 || true
  elif [ "${HERDR_ENV:-}" != 1 ] && [ -n "${HC_TERMINAL_ID:-}" ]; then
    command -v hc >/dev/null &&
      hc label "$HC_TERMINAL_ID" lane_role=coordinator >/dev/null 2>&1 || true
  fi
fi

rules=$("$(dirname -- "$0")/../skills/herdr-spawn/scripts/lane.sh" coordinator --rules 2>/dev/null) || exit 0
[ -n "$rules" ] || exit 0
jq -cn --arg ctx "$rules" '{hookSpecificOutput: {hookEventName: "SessionStart", additionalContext: $ctx}}'

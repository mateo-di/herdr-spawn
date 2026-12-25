#!/usr/bin/env bash
# Usage: lane-stop-check.sh
# Each harness's stop hook runs this (hooks/ for Claude Code and Codex, adapters/ for OpenCode and oh-my-pi) and
# blocks the stop with what it prints; no output lets the session stop. Checking state in one script keeps the
# roles the same in every harness.
# A lane (LANE_MODE set, or in the herdr TUI a lane_mode token on its pane) ends each stretch of work by
# reporting done or escalating, so it may not stop while its lane_state is still working, unless the harness
# reports background work that will wake it (LANE_PENDING, set by hooks/lane-stop.sh): a lane that waits on its
# worker is not stopping. An orchestrator lane waiting idle while its own lanes are working may stop (its watcher or
# hc send wakes it); escalated own lanes block it like a coordinator, and so does an own lane blocked on a dialog,
# which only its coordinator can take to the human. A coordinator may not stop while one of its
# lanes waits on its answer. Working lanes never hold a coordinator: waiting idle for notices is its normal state,
# and the watcher wakes it.
# A coordinator or orchestrator that leaves lanes open after they reported done is told to close them, in one block per
# report, again after HERDR_SPAWN_CLOSE_REMIND_MINUTES (default 60, 0 turns it off) while they stay open. A lane whose
# done notice is still queued is not counted: its coordinator has not heard of it yet. One whose agent still works is:
# it declares done in mid-turn, its coordinator may never stop again, and lane.sh close waits for that turn. Any
# session is told the same of the ordinary sessions it spawned, once they are idle after a turn.
# After three blocks in a row the stop goes through and the watcher's stopped notice takes over, rather than
# spinning the agent. The count starts over when the lane's lane_report token changes (lane.sh, including a
# coordinator's reply, sets a fresh one), so the count file is the only state this script keeps.
# In the Herdr app (HERDR_ENV not 1, HC_TERMINAL_ID set) the state comes from hc labels. No watcher runs there,
# so the pass after three blocks sends the coordinator the stopped notice itself, once per stretch, and records
# that in the count file.
set -uo pipefail

app=0
if [ "${HERDR_ENV:-}" = 1 ] && [ -n "${HERDR_PANE_ID:-}" ]; then
  pane=$HERDR_PANE_ID
  { command -v herdr && command -v jq; } >/dev/null || exit 0
elif [ "${HERDR_ENV:-}" != 1 ] && [ -n "${HC_TERMINAL_ID:-}" ]; then
  app=1
  pane=$HC_TERMINAL_ID
  { command -v hc && command -v jq; } >/dev/null || exit 0
else
  exit 0
fi
dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
mode=tui
[ "$app" = 0 ] || mode=app
state=${XDG_STATE_HOME:-$HOME/.local/state}/herdr-spawn
count=$state/stopblock-${pane//[!A-Za-z0-9_-]/_}
asked=$state/asked-${pane//[!A-Za-z0-9_-]/_}

# Prints "<working> <key> <names>" for the escalated own lanes, then "<key> <names>" for the ones blocked on a dialog.
own_lanes() {
  "$dir/lanes-of.sh" "$mode" "$pane" | jq -rs '
    def key: map("\(.name):\(.l.lane_report // "-")") | join(",") | gsub("\\s"; "_") | if . == "" then "-" else . end;
    def names: map(.shown) | join(", ");
    ([.[] | select(.state == "live" and .l.lane_state == "working" and .agent_status != "blocked")] | length) as $working
    | [.[] | select(.l.lane_state == "escalated")] as $escalated
    | [.[] | select(.state == "live" and .agent_status == "blocked")] as $blocked
    | "\($working) \($escalated | key) \($escalated | names)", "\($blocked | key) \($blocked | names)"
  '
}

# Prints what to close now among the finished own lanes and spawned sessions, and records when each was last named.
to_close() {
  local every=${HERDR_SPAWN_CLOSE_REMIND_MINUTES:-60} out lanes sessions key=${pane//[!A-Za-z0-9_-]/_} asked
  asked=$state/closeask-$key
  [[ $every =~ ^[0-9]{1,6}$ ]] || every=60
  every=$((10#$every * 60))
  [ "$every" -gt 0 ] || return 0
  out=$("$dir/lanes-of.sh" "$mode" "$pane" --children | jq -rs --argjson now "$(date +%s)" --argjson every "$every" \
    --arg asked "$(cat "$asked" 2>/dev/null)" --arg queued "$(cat "$state/queue-$key.txt" "$state/app-queue-$key.txt"* 2>/dev/null)" '
    ([$asked | split("\n")[] | capture("^(?<t>[0-9]+) (?<r>.+)$") | {key: .r, value: (.t | tonumber)}] | from_entries) as $last
    | [.[] | .lane = (.l.lane_of != null)
      | select(.state == "live" and if .lane then .l.lane_state == "done" and .agent_status != "blocked"
          else .turns > 0 and (.agent_status | IN("idle", "done")) end)
      | .r = (.l.lane_report // .at | tostring | gsub("\\s"; "_")) | "\t\(.l.lane_report // .at)\t" as $q | select($queued | contains($q) | not)
      | .t = ($last[.r] // 0) | .due = ($now - .t >= $every)] | select(length > 0) | . as $all
    | ([true, false] | map(. as $lane | $all | map(select(.due and .lane == $lane) | .shown) | join(", ")) | join("\u001f")), (.[] | "\(if .due then $now else .t end) \(.r)")') || return 0
  if [ -z "$out" ]; then rm -f "$asked"; return 0; fi
  (umask 077; mkdir -p "$state" && printf '%s\n' "${out#*$'\n'}" >"$asked") || return 0
  IFS=$'\x1f' read -r lanes sessions <<<"${out%%$'\n'*}"
  [ -z "$lanes" ] || echo "Lanes done but still open: $lanes. Close each one whose result you have verified and integrated: $dir/lane.sh close <lane>... (it records how to reopen the conversation). Leave open only a lane you are about to send corrections or more work."
  [ -z "$sessions" ] || echo "Sessions you started, now idle: $sessions. Close each one that finished its task and that neither you nor the user will use again: $dir/lane.sh close <name>... Leave the others open."
}

hold_for() { # <names> <last sentence>
  reason="Lanes waiting on your answer: $1. Answer each with: $dir/lane.sh reply <lane> \"<answer>\". $2"
}

reason='' report=-
lane=${LANE_MODE:-} coord=${LANE_COORDINATOR:-}
if [ -z "$lane" ] || [ -z "$coord" ]; then
  # A Herdr restart drops the lane's LANE_* exports; the app's labels survive it, and in the TUI lane.sh restore
  # puts the lane_mode token back. Any pane can set them, so only a lane's own pair counts: a lane_of and a
  # lane_mode that spawn.sh could have written.
  read -r label_mode label_of < <(if [ "$app" = 1 ]; then (unset HC_TERMINAL_ID; hc get "$pane" --json 2>/dev/null) | jq '.labels'
    else herdr agent get "$pane" 2>/dev/null | jq '.result.agent.tokens'; fi | jq -r '
    select((.lane_of // "" | test("\\A[A-Za-z0-9][A-Za-z0-9_:.-]*\\z")) and (.lane_mode == "unit" or .lane_mode == "driver" or .lane_mode == "orchestrator"))
    | "\(.lane_mode) \(.lane_of)"') && lane=${lane:-$label_mode} coord=${coord:-$label_of}
fi
if [ -n "$lane" ]; then
  if [ "$app" = 1 ]; then
    read -r st report < <(hc get "$pane" --json 2>/dev/null |
      jq -r '.labels | "\(.lane_state // "-") \(.lane_report // "-")"') || st=-
  else
    read -r st report < <(herdr agent get "$pane" 2>/dev/null |
      jq -r '.result.agent.tokens | "\(.lane_state // "-") \(.lane_report // "-")"') || st=-
  fi
  if [ "$st" = working ] && [ -z "${LANE_PENDING:-}" ]; then
    reason="You are a lane and have not reported yet. If your goal's done criterion holds and you verified it, write the full report to a file outside your repo, then run: $dir/lane.sh done \"<one-line summary>\" <report file>. If you are blocked on something only your coordinator can decide, write the full question with options and your recommendation to a file, then run: $dir/lane.sh escalate \"<one-line summary>\" <question file>. Otherwise keep working toward the goal."
    if [ "$lane" = orchestrator ]; then
      # An orchestrator may stop while its own lanes are working; only escalated or blocked ones hold it.
      { read -r working ekey waiting && read -r bkey blocked; } < <(own_lanes) || { working=0; waiting=''; blocked=''; }
      if [ -n "$waiting" ]; then
        report=$ekey
        hold_for "$waiting" "If only the human can decide, escalate it to your coordinator with: $dir/lane.sh escalate \"<one-line summary>\" <question file>."
      elif [ -n "$blocked" ]; then
        report=$bkey
        reason="Child lane(s) blocked on an approval or question: $blocked. Never answer a lane's dialog yourself; escalate it to your coordinator with: $dir/lane.sh escalate \"<one-line summary>\" <question file>."
      elif [ "$working" -gt 0 ]; then
        reason=''
      fi
    fi
  fi
elif [ -e "$asked" ] && [ -n "$(find "$asked" -mmin -10 2>/dev/null)" ]; then
  # hooks/coordinator-ask.sh turned this coordinator's question dialog into a plain-text question: it is
  # waiting on the human, so this one stop goes through. An older marker was left by an interrupted turn.
  rm -f "$asked" "$count"
  exit 0
else
  [ ! -e "$asked" ] || rm -f "$asked"
  # The waiting lanes' reports are the count's key, so a new escalation gets fresh blocks. The key is read back
  # as one word, so it keeps no whitespace from a name or report.
  read -r _ report waiting < <(own_lanes) || report=- waiting=''
  [ -z "$waiting" ] || hold_for "$waiting" "Ask the human first only if the decision is critical and was never settled."
fi

if [ -z "$reason" ]; then
  rm -f "$count"
  if [ -z "$lane" ] || [ "$lane" = orchestrator ]; then
    to_close
  fi
  exit 0
fi
{ read -r n last sent <"$count"; } 2>/dev/null || n=0
[ "${last:-}" = "$report" ] || { n=0; sent=; }
if [ "$n" -ge 3 ]; then
  if [ "$app" = 1 ] && [ -n "$lane" ] && [ -z "${sent:-}" ] && [ -n "$coord" ]; then
    echo "$n $report sent" >"$count"
    name=$(hc get "$pane" --json 2>/dev/null | jq -r '.name // empty') || name=''
    [ -n "$name" ] || name=$pane
    detach='nohup'
    if command -v setsid >/dev/null; then detach=setsid; fi
    "$detach" hc send "$coord" -- "[lane $name] stopped without reporting done or escalating (mode $lane, terminal $pane). Check it: hc read $name --lines 120; nudge it with: $dir/lane.sh reply $name \"<what to do next>\"" </dev/null >/dev/null 2>&1 &
  fi
  exit 0
fi
mkdir -p "$state"
echo "$((n + 1)) $report" >"$count"
printf '%s\n' "$reason"

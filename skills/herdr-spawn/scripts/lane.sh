#!/usr/bin/env bash
# Usage (in a lane):        lane.sh done "<one-line summary>" <report-file>
#                           lane.sh escalate "<one-line summary>" <question-file> | milestone "<one-line summary>" <report-file> | working
#       (in the coordinator): lane.sh reply <lane-name|pane> "<answer>" | goal <lane-name|pane-or-terminal> | restore | board [<coordinator>]
# A lane declares its state in the lane_state pane token (working, done, escalated) instead of the watcher
# guessing it, and otherwise only talks to herdr. milestone is the rare third notice: it stores a report like done
# but leaves the lane working, so the coordinator hears of an important step without the lane stopping. done, escalate
# and milestone copy the lane's report file into a private per-user directory under /tmp before setting any token,
# so the report outlives its pane and lane_report carries
# the copy's path. Most lane sandboxes can write there (Codex workspace-write includes /tmp); a read-only one
# cannot, and such a lane cannot report done. All three also set lane_note (the summary on one line, capped at 76
# characters plus "..." because herdr cuts a token value at 79 silently); every call sets lane_report afresh (a
# stamp, or that copy's path for done, escalate and milestone), which is how lanes-watch.sh sees a new declaration
# and queues the notice. reply sends the coordinator's answer to a lane, marks it working again and makes sure the
# coordinator's watcher runs. Needs HERDR_PANE_ID, LANE_COORDINATOR and LANE_MODE in a lane (spawn.sh --lane
# exports the last two). spawn.sh records each TUI lane in goals/<id>/lane.json with its Herdr agent_session; a
# Herdr restart drops the names, tokens and the lane's LANE_* exports, so restore re-applies them in the
# coordinator, and a lane without the exports reads its pane tokens or restores itself from that record.
# In the Herdr app (HERDR_ENV not 1, HC_TERMINAL_ID set) the same state lives in hc labels on the lane's terminal.
# No watcher runs there, so done, escalate and milestone send the notice to the coordinator themselves (or queue it for a
# detached deliverer when the coordinator is busy), and hc notes the parent when a child is blocked, errors or exits.
# Needs HC_TERMINAL_ID, LANE_COORDINATOR and LANE_MODE in a lane.
set -euo pipefail

die() { echo "lane.sh: $*" >&2; exit 1; }
usage="usage: lane.sh done \"<one-line summary>\" <report-file> | escalate \"<one-line summary>\" <question-file> | milestone \"<one-line summary>\" <report-file> | working | reply <lane> \"<answer>\" | goal <lane-name|pane-or-terminal> | restore | board [<coordinator>]"
[ $# -ge 1 ] || die "$usage"
cmd=$1
command -v jq >/dev/null || die "jq is required"
app=0
touched=0
if [ "${HERDR_ENV:-}" != 1 ] && [ -n "${HC_TERMINAL_ID:-}" ]; then
  app=1
  command -v hc >/dev/null || die "hc is required"
fi
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
statedir=${XDG_STATE_HOME:-$HOME/.local/state}/herdr-spawn

# One stamp per call. reply and working report it plainly; done, escalate and milestone replace it with their report copy.
stamp=$(date +%s)-$$-$RANDOM
report=$stamp

# Copies the lane's report file into a private per-user directory and prints the copy's path. The directory is
# made on every call (age-based /tmp cleaning removes it) and must be ours, a real directory and mode 0700.
store_report() { # <file>
  local LC_ALL=C
  local src=$1 dir=${HERDR_SPAWN_REPORT_DIR:-/tmp/herdr-spawn-reports-$(id -u)} path size
  # ASCII only (in the C locale, so bytes) and absolute: the path rides in tab- and space-split fields and
  # herdr's 79 cap counts bytes.
  [[ $dir =~ ^/[A-Za-z0-9._/-]+$ ]] ||
    die "HERDR_SPAWN_REPORT_DIR must be an absolute path of letters, digits and . _ - /: $dir"
  path=$dir/$stamp.md
  [ ${#path} -le 79 ] ||
    die "the report path is ${#path} characters and herdr cuts token values at 79; set HERDR_SPAWN_REPORT_DIR to a shorter directory"
  [ -f "$src" ] && [ -r "$src" ] || die "report file is not a readable regular file: $src"
  [ -s "$src" ] || die "report file is empty: $src"
  size=$(wc -c <"$src") || die "could not read the report file: $src"
  size=$(printf '%s' "$size" | tr -d '[:space:]')
  [ "$size" -le 262144 ] || die "report file is larger than 262144 bytes: $src"
  # shellcheck disable=SC2174 # only the deepest directory is ours; the check below rejects a wrong mode
  [ -L "$dir" ] || mkdir -p -m 700 "$dir" 2>/dev/null || die "could not create the report directory $dir; set HERDR_SPAWN_REPORT_DIR to an absolute directory you can write, such as one under your TMPDIR"
  [ -d "$dir" ] && [ ! -L "$dir" ] && [ -O "$dir" ] &&
    [ -n "$(find "$dir" -prune -perm 0700 -print)" ] ||
    die "the report directory $dir is not private; it must be a real directory owned by you with mode 0700; set HERDR_SPAWN_REPORT_DIR to another directory"
  (umask 077; cp -- "$src" "$path") 2>/dev/null || die "could not copy the report file to $path"
  chmod 600 -- "$path" 2>/dev/null || die "could not restrict the report copy to mode 600: $path"
  printf '%s\n' "$path"
}

# One report that re-sends lane_of and lane_mode with the state, so it is correct whether a report merges or
# replaces a source's tokens. Further tokens (lane_note) follow as extra arguments.
set_state() { # <pane> <coordinator> <mode> <state> [--token k=v ...]
  local pane=$1 of=$2 mode=$3 state=$4
  shift 4
  herdr pane report-metadata "$pane" --source herdr-spawn --token "lane_of=$of" --token "lane_mode=$mode" \
    --token "lane_state=$state" --token "lane_report=$report" "$@" >/dev/null ||
    die "could not record lane_state=$state on $pane"
}

# One watcher per coordinator pane: detached so it outlives this script, and a no-op if one already runs.
start_watcher() { # <coordinator>
  local of=$1 detach=nohup
  mkdir -p "$statedir"
  if command -v setsid >/dev/null; then detach=setsid; fi
  "$detach" "$here/lanes-watch.sh" "$of" \
    >>"$statedir/watch-${of//[!A-Za-z0-9_-]/_}.log" 2>&1 </dev/null &
}

# Re-apply a recorded lane's name and tokens to its surviving pane, using one `herdr agent list` snapshot.
restore_one() { # <lane.json> <agents-json>
  local record_file=$1 agents=$2 dir record recorded_pane name session count pane holder goal_mode of mode
  dir=${record_file%/*}
  # A lane record is a private, write-once file in a private goal directory.
  [[ ${dir##*/} =~ ^g\.[[:alnum:]]{12}$ ]] || return 0
  if ! { [ ! -L "$dir" ] && [ -O "$dir" ] && [ ! -L "$record_file" ] && [ -O "$record_file" ]; }; then
    echo "$record_file: skipped, not a valid lane record"
    return 0
  fi
  record=$(jq -c 'select((.name | type) == "string" and (.lane_of | type) == "string"
    and (.lane_of | test("^[A-Za-z0-9][A-Za-z0-9_:.-]*$"))
    and (.lane_mode | type) == "string" and (.lane_mode == "unit" or .lane_mode == "driver"))' \
    "$record_file" 2>/dev/null) || record=
  if [ -z "$record" ]; then
    echo "$record_file: skipped, not a valid lane record"
    return 0
  fi
  name=$(jq -r '.name' <<<"$record")
  of=$(jq -r '.lane_of' <<<"$record")
  recorded_pane=$(jq -r '.pane // empty' <<<"$record")
  if jq -e --arg name "$name" --arg of "$of" --arg rp "$recorded_pane" \
    'any(.result.agents[]?; .name == $name and .tokens.lane_of == $of and .pane_id == $rp)' <<<"$agents" >/dev/null; then
    echo "$name: present"
    touched=1
    return 0
  fi
  session=$(jq -r '.agent_session // empty' <<<"$record")
  if [ -z "$session" ]; then
    echo "$name: cannot restore, no agent_session recorded"
    return 0
  fi
  count=$(jq -r --arg s "$session" '[.result.agents[]? | select(.agent_session.value == $s)] | length' <<<"$agents")
  case $count in
    0) echo "$name: not running"; return 0 ;;
    1) pane=$(jq -r --arg s "$session" '.result.agents[]? | select(.agent_session.value == $s) | .pane_id' <<<"$agents") ;;
    *) echo "$name: ambiguous, $count panes share its session"; return 0 ;;
  esac
  [ -n "$pane" ] || return 0
  holder=$(jq -r --arg n "$name" --arg p "$pane" '[.result.agents[]? | select(.name == $n and .pane_id != $p)][0].pane_id // empty' <<<"$agents")
  if [ -n "$holder" ]; then
    echo "$name: cannot restore, pane $holder holds the name"
    return 0
  fi
  goal_mode=$(jq -r '.goal_mode // empty' "$dir/goal.json" 2>/dev/null) || goal_mode=
  if [ -z "$goal_mode" ]; then
    echo "$name: cannot restore, no goal_mode in $dir/goal.json"
    return 0
  fi
  mode=$(jq -r '.lane_mode' <<<"$record")
  # A half-restored pane that kept its name only lost its tokens; renaming it to itself would be a needless call.
  if [ "$(jq -r --arg p "$pane" '[.result.agents[]? | select(.pane_id == $p) | .name // ""][0] // ""' <<<"$agents")" != "$name" ]; then
    if ! herdr agent rename "$pane" "$name" >/dev/null; then
      echo "$name: cannot restore, rename failed"
      return 0
    fi
  fi
  if ! herdr pane report-metadata "$pane" --source herdr-spawn-goal --token "goal_id=${dir##*/}" \
    --token "goal_mode=$goal_mode" --token goal_startup=ready >/dev/null; then
    echo "$name: cannot restore, could not record goal metadata"
    return 0
  fi
  set_state "$pane" "$of" "$mode" working
  echo "$name: restored on $pane"
  touched=1
}

# App-mode twin of set_state: the same labels in one hc call.
app_state() { # <terminal> <coordinator> <mode> <state> [k=v ...]
  local term=$1 of=$2 mode=$3 state=$4
  shift 4
  hc label "$term" "lane_of=$of" "lane_mode=$mode" "lane_state=$state" "lane_report=$report" "$@" >/dev/null ||
    die "could not record lane_state=$state on $term"
}

# One line, capped so herdr's silent cut at 79 characters shows as "...".
note() {
  local t
  t=$(printf '%s' "$1" | tr '\r\n' '  ')
  if [ ${#t} -gt 79 ]; then t="${t:0:76}..."; fi
  printf '%s' "$t"
}

_claude_transcript_has_goal() { # <transcript-file> <goal-id>
  local f=$1 ref=$2
  [ -f "$f" ] && [ -r "$f" ] || return 1
  grep -Fq '"goal_status"' "$f" 2>/dev/null || return 1
  grep -Fq "goals/$ref/brief.md" "$f" 2>/dev/null || return 1
  # shellcheck disable=SC2016 # $needle is a jq variable, not a shell variable.
  jq -nRe --arg needle "goals/$ref/brief.md" '
    any(inputs | select(contains("\"goal_status\"")) | fromjson? | objects;
      .type == "attachment" and .isSidechain != true
      and (.attachment | type == "object" and .type == "goal_status" and .sentinel == true
        and (.condition | type) == "string" and (.condition | contains($needle))))
  ' "$f" >/dev/null 2>&1
}

# Verifies from Claude Code's own transcript that /goal took for this lane's brief.
claude_goal_verified() { # <manifest> <goal-id> <session-id> <claude-cwd>
  local manifest=$1 ref=$2 session_id=${3:-} claude_cwd=${4:-} projects_dir workdir pdir f prev dup
  local -a seen=()
  projects_dir=${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects
  [ -d "$projects_dir" ] || return 1
  if [ "$app" = 0 ] && [ -z "$session_id" ] && [ -r "${manifest%/*}/lane.json" ]; then
    session_id=$(jq -r '.agent_session // empty' "${manifest%/*}/lane.json" 2>/dev/null) || session_id=
  fi
  if [[ $session_id =~ ^[A-Za-z0-9._-]+$ ]]; then
    for f in "$projects_dir"/*/"$session_id.jsonl"; do
      [ -f "$f" ] && [ -r "$f" ] || continue
      _claude_transcript_has_goal "$f" "$ref" && return 0
      seen+=("$f")
    done
  fi
  workdir=$(jq -r '.workdir // empty' "$manifest" 2>/dev/null) || workdir=
  if [ "$claude_cwd" = "$workdir" ]; then claude_cwd=; fi
  for pdir in "$workdir" "$claude_cwd"; do
    [ -n "$pdir" ] || continue
    # shellcheck disable=SC2016 # $d is a jq variable, not a shell variable.
    pdir=$(jq -rn --arg d "$pdir" '$d | gsub("[^A-Za-z0-9-]"; "-")')
    [ -d "$projects_dir/$pdir" ] || continue
    for f in "$projects_dir/$pdir"/*.jsonl; do
      [ -f "$f" ] && [ -r "$f" ] || continue
      dup=0
      for prev in ${seen[@]+"${seen[@]}"}; do
        if [ "$prev" = "$f" ]; then dup=1; break; fi
      done
      [ "$dup" = 0 ] || continue
      seen+=("$f")
      _claude_transcript_has_goal "$f" "$ref" && return 0
    done
  done
  return 1
}

case $cmd in
  done|escalate|milestone)
    [ $# -eq 3 ] && [ -n "$2" ] && [ -n "$3" ] || die "$usage"
    ;;
  working) [ $# -eq 1 ] || die "$usage" ;;
  reply) [ $# -eq 3 ] && [ -n "$3" ] || die "$usage" ;;
  goal) [ $# -eq 2 ] && [ -n "$2" ] || die "$usage" ;;
  restore) [ $# -eq 1 ] || die "$usage" ;;
  board) { [ $# -eq 1 ] || { [ $# -eq 2 ] && [ -n "$2" ]; }; } || die "$usage" ;;
  *) die "$usage" ;;
esac

if [ "$cmd" = goal ]; then
  lane=$2
  if [ "$app" = 1 ]; then
    # Without the caller address, hc cannot acknowledge the coordinator's child news.
    info=$(unset HC_TERMINAL_ID; hc get "$lane" --json) || die "no terminal $lane"
    metadata=$(jq -c '.labels // {}' <<<"$info")
  elif [[ "$lane" == *:* ]]; then
    info=$(herdr pane get "$lane") || die "no pane $lane"
    metadata=$(jq -c '.result.pane.tokens // {}' <<<"$info")
  else
    info=$(herdr agent get "$lane") || die "no agent $lane"
    metadata=$(jq -c '.result.agent.tokens // {}' <<<"$info")
  fi
  ref=$(jq -r '.goal_id // empty' <<<"$metadata")
  [ -n "$ref" ] || die "$lane has no goal manifest (older lane or not a lane)"
  [[ "$ref" =~ ^g\.[[:alnum:]]{12}$ ]] || die "invalid goal manifest reference on $lane"
  manifest=${XDG_STATE_HOME:-$HOME/.local/state}/herdr-spawn/goals/$ref/goal.json
  [ -r "$manifest" ] || die "goal manifest $ref is not readable for $lane"
  claude_verified=0
  if jq -e --argjson meta "$metadata" \
    'select(.goal_id == $meta.goal_id and .goal_mode == $meta.goal_mode and (.objective | type) == "string" and .agent == "claude" and .goal_mode != "managed")' \
    "$manifest" >/dev/null 2>&1; then
    if [ "$app" = 1 ]; then
      session_id=$(jq -r '.labels["claude.session"] // empty' <<<"$info" 2>/dev/null) || session_id=
      claude_cwd=$(jq -r '.labels["claude.cwd"] // empty' <<<"$info" 2>/dev/null) || claude_cwd=
    else
      session_id=$(jq -r '(.result.agent.agent_session.value // .result.pane.agent_session.value) // empty' <<<"$info" 2>/dev/null) || session_id=
      claude_cwd=
    fi
    if claude_goal_verified "$manifest" "$ref" "$session_id" "$claude_cwd"; then
      claude_verified=1
    fi
  fi
  # Startup status only outranks the initial "working" state, not a lane's own report.
  jq -e --argjson meta "$metadata" --argjson claude_verified "$claude_verified" '
    select(.goal_id == $meta.goal_id and .goal_mode == $meta.goal_mode and (.objective | type) == "string")
    | .goal_startup = ($meta.goal_startup // "unknown")
    | .goal_verification = (if .goal_mode == "managed" then "not_applicable"
        elif .goal_mode == "native" and .agent == "codex" and .goal_startup == "ready" then "verified"
        elif .agent == "claude" and $claude_verified == 1 then "verified"
        else "unverified" end)
    | .goal_status = (if $meta.lane_state == "done" or $meta.lane_state == "escalated" then $meta.lane_state
        elif (.goal_startup == "pending" or .goal_startup == "failed" or .goal_startup == "blocked")
          and ($meta.lane_report == ("start-" + .goal_id) or $meta.lane_report == null) then .goal_startup
        elif $meta.lane_state == "working" then "active"
        else "unknown" end)
  ' "$manifest" || die "invalid goal manifest $ref for $lane"
  exit 0
fi

if [ "$cmd" = reply ] && [ "$app" = 1 ]; then
  lane=$2
  info=$(hc get "$lane" --json) || die "no terminal $lane"
  read -r term of mode < <(jq -r '"\(.address) \(.labels.lane_of // "-") \(.labels.lane_mode // "-")"' <<<"$info")
  [ "$of" != - ] || die "$lane is not a lane (no lane_of label)"
  app_state "$term" "$of" "$mode" working
  if ! hc send "$term" -- "$3" >/dev/null; then
    hc label "$term" "lane_state=$(jq -r '.labels.lane_state // ""' <<<"$info")" \
      "lane_report=$(jq -r '.labels.lane_report // ""' <<<"$info")" \
      "lane_note=$(jq -r '.labels.lane_note // ""' <<<"$info")" >/dev/null || true
    die "send to $lane was rejected (blocked?); its state is unchanged"
  fi
  exit 0
fi

if [ "$cmd" = reply ]; then
  lane=$2
  info=$(herdr agent get "$lane") || die "no agent $lane"
  read -r pane of mode < <(jq -r '.result.agent | "\(.pane_id) \(.tokens.lane_of // "-") \(.tokens.lane_mode // "-")"' <<<"$info")
  [ "$of" != - ] || die "$lane is not a lane (no lane_of token)"
  # Working first, so the watcher never sees the answered lane as still escalated or done; undone if the prompt fails.
  set_state "$pane" "$of" "$mode" working
  if ! herdr agent prompt "$lane" "$3" >/dev/null; then
    herdr pane report-metadata "$pane" --source herdr-spawn --token "lane_of=$of" --token "lane_mode=$mode" \
      --token "lane_state=$(jq -r '.result.agent.tokens.lane_state // ""' <<<"$info")" \
      --token "lane_report=$(jq -r '.result.agent.tokens.lane_report // ""' <<<"$info")" \
      --token "lane_note=$(jq -r '.result.agent.tokens.lane_note // ""' <<<"$info")" >/dev/null || true
    die "prompt to $lane was rejected (blocked?); its state is unchanged"
  fi
  start_watcher "$of"
  exit 0
fi

if [ "$cmd" = restore ]; then
  [ "$app" = 0 ] || die "lane.sh restore works in the herdr TUI only"
  : "${HERDR_PANE_ID:?lane.sh restore needs HERDR_PANE_ID, the coordinator pane}"
  agents=$(herdr agent list) || die "could not list agents"
  for record in "$statedir"/goals/g.*/lane.json; do
    [ -f "$record" ] || continue
    of=$(jq -r '.lane_of // empty' "$record" 2>/dev/null) || of=
    [ "$of" = "$HERDR_PANE_ID" ] || continue
    restore_one "$record" "$agents"
  done
  [ "$touched" = 0 ] || start_watcher "$HERDR_PANE_ID"
  exit 0
fi

if [ "$cmd" = board ]; then
  coord_arg=${2:-}
  if [ "$app" = 1 ]; then
    if [ -n "$coord_arg" ]; then
      info=$(unset HC_TERMINAL_ID; hc get "$coord_arg" --json 2>/dev/null) || die "no terminal $coord_arg"
      coordinator=$(jq -r '.address // empty' <<<"$info")
      [ -n "$coordinator" ] || die "no terminal $coord_arg"
    else
      [ -n "${HC_TERMINAL_ID:-}" ] || die "$usage"
      coordinator=$HC_TERMINAL_ID
    fi
  else
    if [ -n "$coord_arg" ]; then
      coordinator=$coord_arg
    else
      [ -n "${HERDR_PANE_ID:-}" ] || die "$usage"
      coordinator=$HERDR_PANE_ID
    fi
  fi

  failed=0
  total=0
  if [ "$app" = 0 ]; then
    lanes_json=$(herdr agent list 2>/dev/null | jq -nc --arg c "$coordinator" '
      def s: if . == null then null else tostring end;
      input | if (.result.agents | type) != "array" then error("no agents array") else
      [.result.agents[] | select(type == "object")
        | (.tokens | if type == "object" then . else {} end) as $t
        | select(($t.lane_of | s) == $c)
        | {mode:"tui", name:(if .name == null or .name == "" then .pane_id else .name end | s), at:(.pane_id | s), lane_state:($t.lane_state | s), lane_note:($t.lane_note | s), lane_report:($t.lane_report | s), goal_startup:($t.goal_startup | s), goal_id:($t.goal_id | s), session_id:((.agent_session | if type == "object" then .value else null end) | s), claude_cwd:null, agent_status:((.agent_status // "unknown") | s)}] end') || die "could not list agents"
  else
    ls_json=$(unset HC_TERMINAL_ID; hc ls --json 2>/dev/null) || die "could not list terminals"
    addresses=$(jq -nr --arg c "$coordinator" 'input | if (.terminals | type) != "array" then error("no terminals array") else .terminals[] | select(type == "object" and .parent == $c) | .address | strings end' <<<"$ls_json" 2>/dev/null) || die "could not list terminals"
    gets=
    while IFS= read -r addr; do
      [ -n "$addr" ] || continue
      total=$((total + 1))
      info=$(unset HC_TERMINAL_ID; hc get "$addr" --json 2>/dev/null) || { failed=$((failed + 1)); continue; }
      rec=$(jq -c 'if type == "object" then . else empty end' <<<"$info" 2>/dev/null) || rec=
      [ -n "$rec" ] || { failed=$((failed + 1)); continue; }
      gets="$gets$rec"$'\n'
    done <<<"$addresses"
    lanes_json=$(jq -s --arg c "$coordinator" '
      def s: if . == null then null else tostring end;
      [.[] | (.labels | if type == "object" then . else {} end) as $l
        | (.status | if type == "object" then . else {} end) as $st
        | select(($l.lane_of | s) == $c)
        | ((.state == "live") and (.argv | type) == "array" and (.argv | length) > 1
            and (.foreground | type) == "object" and (.foreground.argv | type) == "array"
            and .foreground.argv != [.argv[0]]) as $launch_live
        | {mode:"app", name:(if .name == null or .name == "" then .address else .name end | s), at:(.address | s), lane_state:($l.lane_state | s), lane_note:($l.lane_note | s), lane_report:($l.lane_report | s), goal_startup:($l.goal_startup | s), goal_id:($l.goal_id | s), session_id:($l["claude.session"] | s), claude_cwd:($l["claude.cwd"] | s), agent_status:($st.state | s), agent_msg:($st.msg | s), term_state:(.state | s), launch_live:$launch_live, created_at:(if (.created_ms | type) == "number" then (.created_ms / 1000 | floor) else null end)}]' <<<"$gets")
  fi
  unread="lane.sh: could not read $failed of $total lane terminals"

  if [ "$(jq 'length' <<<"$lanes_json")" -eq 0 ]; then
    [ "$failed" = 0 ] || [ "$failed" -lt "$total" ] || die "could not read $failed of $total lane terminals"
    echo "no lanes for $coordinator"
    [ "$failed" = 0 ] || echo "$unread" >&2
    exit 0
  fi

  unverified_ids=()
  while IFS=$'\x1f' read -r gid sid ccwd; do
    [[ $gid =~ ^g\.[[:alnum:]]{12}$ ]] || continue
    gmanifest=$statedir/goals/$gid/goal.json
    [ -r "$gmanifest" ] || continue
    if jq -e '.agent == "claude" and .goal_mode != "managed"' "$gmanifest" >/dev/null 2>&1 &&
      ! claude_goal_verified "$gmanifest" "$gid" "$sid" "$ccwd"; then
      unverified_ids+=("$gid")
    fi
  done < <(jq -r '
    .[]
    | select(.lane_state == "working" and .goal_startup == "ready" and (.goal_id | type) == "string")
    | [.goal_id, (.session_id // "" | gsub("[\r\n\u001f]"; "")), (.claude_cwd // "" | gsub("[\r\n\u001f]"; ""))]
    | join("\u001f")
  ' <<<"$lanes_json")
  if [ "${#unverified_ids[@]}" -gt 0 ]; then
    unverified_json=$(printf '%s\n' "${unverified_ids[@]}" | jq -R . | jq -sc .)
  else
    unverified_json='[]'
  fi

  fmt='%-17s %-20s %-18s %-6s %s\n'
  # shellcheck disable=SC2059
  printf "$fmt" "STATUS" "LANE" "AT" "AGE" "NOTE"
  jq -r --argjson unverified "$unverified_json" '
    def clean: gsub("[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]"; " ");
    def pad2(n): if n < 10 then "0\(n)" else "\(n)" end;
    def epoch_of($r):
      (($r // "") | split("/") | (last // "") | rtrimstr(".md")) as $base
      | ($base | split("-")[0] // "") as $e
      | (if ($e | test("^[0-9]+$")) then ($e | tonumber) else null end);
    map(
      (epoch_of(.lane_report) // .created_at) as $epoch
      | (if .agent_status == "blocked" or .goal_startup == "blocked" or .goal_startup == "failed" then "needs-human"
         elif .lane_state == "escalated" then "needs-coordinator"
         elif .goal_startup == "pending" then "starting"
         elif (.mode == "app") and .lane_state != "done" and ((.term_state != "live") or (.agent_status == null and (.launch_live != true))) then "exited"
         elif .lane_state == "working" and (.agent_status == "idle" or .agent_status == "done") then "stopped"
         elif .lane_state == "working" then "working"
         elif .lane_state == "done" then "done"
         else "unknown" end) as $status
      | (["needs-human","needs-coordinator","exited","stopped","starting","working","done","unknown"] | index($status)) as $rank
      | (now | floor) as $now
      | (($epoch // $now)) as $sortepoch
      | (if $epoch == null then "-"
         else
           ([($now - $epoch), 0] | max) as $a
           | if $a < 60 then "\($a)s"
             elif $a < 3600 then "\($a / 60 | floor)m"
             elif $a < 86400 then "\($a / 3600 | floor)h\(pad2($a % 3600 / 60 | floor))m"
             else "\($a / 86400 | floor)d\(pad2($a % 86400 / 3600 | floor))h"
             end
         end) as $age
      | (if (.mode == "app") and ($status | IN("stopped","working","needs-human")) and (.agent_msg != null and .agent_msg != "") then .agent_msg else .lane_note end) as $rawnote
      | (($rawnote // "") | clean) as $n1
      | (if ($n1 | length) > 60 then ($n1 | .[0:57] + "...") else $n1 end) as $n2
      | (if (.lane_report | type) == "string" and (.lane_report | startswith("/")) and ($status | IN("done", "needs-coordinator", "working")) then ($n2 + "  " + (.lane_report | clean | if length > 120 then .[0:117] + "..." else . end)) else $n2 end) as $n3
      | (if $status == "working" and (.goal_id | type) == "string" and (.goal_id | IN($unverified[])) then (if $n3 == "" then "(goal unverified)" else $n3 + "  (goal unverified)" end) else $n3 end) as $note
      | (.name // "" | clean) as $name
      | {status: $status, rank: $rank, sortepoch: $sortepoch, name: $name, at: (.at // "" | clean), age: $age, note: $note}
    )
    | sort_by([.rank, .sortepoch])
    | .[]
    | [.status, .name, .at, .age, .note]
    | join("\u001f")
  ' <<<"$lanes_json" | while IFS=$'\x1f' read -r status name at age note; do
    # shellcheck disable=SC2059
    printf "$fmt" "$status" "$name" "$at" "$age" "$note"
  done
  [ "$failed" = 0 ] || echo "$unread" >&2
  exit 0
fi

if [ "$app" = 1 ]; then
  : "${LANE_COORDINATOR:?lane.sh $cmd runs inside a lane: LANE_COORDINATOR is not set (spawn with --lane)}"
  : "${LANE_MODE:?lane.sh $cmd runs inside a lane: LANE_MODE is not set (spawn with --lane)}"
  if [ "$cmd" = working ]; then
    app_state "$HC_TERMINAL_ID" "$LANE_COORDINATOR" "$LANE_MODE" working
    exit 0
  fi
  state="done"
  if [ "$cmd" = escalate ]; then state=escalated; fi
  if [ "$cmd" = milestone ]; then state=working; fi
  report=$(store_report "$3") || exit 1
  n=$(note "$2" | tr -d '[:cntrl:]')
  info=$(hc get "$HC_TERMINAL_ID" --json 2>/dev/null) || info='{}'
  name=$(jq -r '.name // empty' <<<"$info" 2>/dev/null) || name=''
  [ -n "$name" ] || name=$HC_TERMINAL_ID
  app_state "$HC_TERMINAL_ID" "$LANE_COORDINATOR" "$LANE_MODE" "$state" "lane_note=$n"
  if [ "$cmd" = "done" ]; then
    msg="[lane $name] done: $n. Read its report: $report"
  elif [ "$cmd" = milestone ]; then
    msg="[lane $name] milestone: $n. Read its report: $report"
  else
    msg="[lane $name] escalation: $n. Read the full question: $report; answer with: $here/lane.sh reply $name \"<answer>\""
  fi
  sendrc=0
  hc send "$LANE_COORDINATOR" -- "$msg" >/dev/null || sendrc=$?
  if [ "$sendrc" -eq 0 ]; then
    printf 'lane.sh: stored the report at %s\n' "$report"
    exit 0
  fi
  if [ "$sendrc" -ne 9 ]; then
    hc label "$HC_TERMINAL_ID" "lane_state=$(jq -r '.labels.lane_state // "working"' <<<"$info")" \
      "lane_report=$(jq -r '.labels.lane_report // ""' <<<"$info")" \
      "lane_note=$(jq -r '.labels.lane_note // ""' <<<"$info")" >/dev/null || true
    die "the coordinator $LANE_COORDINATOR did not take the notice (blocked or gone?); lane_state is unchanged, run lane.sh $cmd again"
  fi
  # Coordinator refused (blocked) and keeps the new labels: queue the notice for a detached deliverer.
  umask 077
  mkdir -p "$statedir"
  case $cmd in escalate) kind=escalation ;; milestone) kind=milestone ;; *) kind="done" ;; esac
  msg_q=$(printf '%s' "$msg" | tr '\t\n\r' '   ')
  key=${LANE_COORDINATOR//[!A-Za-z0-9_-]/_}
  printf '%s\t%s\t%s\t%s\n' "$kind" "$HC_TERMINAL_ID" "$report" "$msg_q" >>"$statedir/app-queue-$key.txt"
  detach="nohup"
  if command -v setsid >/dev/null; then detach="setsid"; fi
  "$detach" "$here/lanes-deliver.sh" "$LANE_COORDINATOR" \
    >>"$statedir/deliver-$key.log" 2>&1 </dev/null &
  printf 'lane.sh: stored the report at %s; %s is busy, so the notice is queued and goes out when it can take it\n' "$report" "$LANE_COORDINATOR"
  exit 0
fi

# A Herdr restart drops the lane's LANE_* exports but keeps HERDR_PANE_ID and the agent_session. Read the tokens
# from this pane, or restore them from the record spawn.sh left, before the usual "is not set" checks. A lane with
# both exports set never calls herdr here.
if [ "$cmd" = "done" ] || [ "$cmd" = escalate ] || [ "$cmd" = milestone ] || [ "$cmd" = working ]; then
  fallback=0
  if { [ -z "${LANE_COORDINATOR:-}" ] || [ -z "${LANE_MODE:-}" ]; } && [ -n "${HERDR_PANE_ID:-}" ]; then
    fallback=1
    info=$(herdr agent get "$HERDR_PANE_ID" 2>/dev/null) || info=
    if [ -n "$info" ]; then
      read -r of mode < <(jq -r '.result.agent | "\(.tokens.lane_of // "-") \(.tokens.lane_mode // "-")"' <<<"$info") || of=-
      if [[ $of =~ ^[A-Za-z0-9][A-Za-z0-9_:.-]*$ ]] && { [ "$mode" = unit ] || [ "$mode" = driver ]; }; then
        LANE_COORDINATOR=$of LANE_MODE=$mode
      else
        session=$(jq -r '.result.agent.agent_session.value // empty' <<<"$info")
        if [ -n "$session" ]; then
          match=
          count=0
          for record in "$statedir"/goals/g.*/lane.json; do
            [ -f "$record" ] || continue
            rs=$(jq -r '.agent_session // empty' "$record" 2>/dev/null) || rs=
            [ "$rs" = "$session" ] || continue
            match=$record
            count=$((count + 1))
          done
          agents=$(herdr agent list 2>/dev/null) || agents=
          if [ "$count" -eq 1 ] && [ -n "$agents" ]; then
            touched=0
            restore_one "$match" "$agents"
            if [ "$touched" = 1 ]; then
              of=$(jq -r '.lane_of // empty' "$match")
              mode=$(jq -r '.lane_mode // empty' "$match")
              start_watcher "$of"
              LANE_COORDINATOR=$of LANE_MODE=$mode
            fi
          fi
        fi
      fi
    fi
  fi
  if [ "$fallback" = 1 ] && { [ -z "${LANE_COORDINATOR:-}" ] || [ -z "${LANE_MODE:-}" ]; }; then
    die "pane $HERDR_PANE_ID has no lane tokens and no single lane record matches its agent_session; if Herdr restarted, ask your coordinator to run lane.sh restore, otherwise spawn with --lane"
  fi
fi

: "${HERDR_PANE_ID:?lane.sh $cmd runs inside a lane: HERDR_PANE_ID is not set}"
: "${LANE_COORDINATOR:?lane.sh $cmd runs inside a lane: LANE_COORDINATOR is not set (spawn with --lane)}"
: "${LANE_MODE:?lane.sh $cmd runs inside a lane: LANE_MODE is not set (spawn with --lane)}"

if [ "$cmd" != working ]; then
  report=$(store_report "$3") || exit 1
fi

case $cmd in
  working) set_state "$HERDR_PANE_ID" "$LANE_COORDINATOR" "$LANE_MODE" working ;;
  "done") set_state "$HERDR_PANE_ID" "$LANE_COORDINATOR" "$LANE_MODE" "done" --token "lane_note=$(note "$2")" ;;
  escalate) set_state "$HERDR_PANE_ID" "$LANE_COORDINATOR" "$LANE_MODE" escalated --token "lane_note=$(note "$2")" ;;
  milestone) set_state "$HERDR_PANE_ID" "$LANE_COORDINATOR" "$LANE_MODE" working --token "lane_note=$(note "$2")" ;;
esac
if [ "$cmd" != working ]; then printf 'lane.sh: stored the report at %s\n' "$report"; fi

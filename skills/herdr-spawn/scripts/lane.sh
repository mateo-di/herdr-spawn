#!/usr/bin/env bash
# Usage (in a lane):        lane.sh done "<one-line summary>" <report-file>
#                           lane.sh escalate "<one-line summary>" <question-file> | milestone "<one-line summary>" <report-file> | working
#                           lane.sh post <type> --ref <ref> [--to <lane>] [--ttl <s>] "<summary>" <detail-file>
#       (lane or coord):    lane.sh events [--coordinator <coord>] [--lane <name>] [--type <type>] | peers [--coordinator <coord>]
#                           lane.sh wait-event --type <type> --ref <ref> [--coordinator <coord>] [--timeout <s>] [--poll <s>]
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
# post, events, peers and wait-event implement the pull-only shared typed board under /tmp/herdr-spawn-board-<uid>/
# (override HERDR_SPAWN_BOARD_DIR) with zero coordinator wakes.
set -euo pipefail

die() { echo "lane.sh: $*" >&2; exit 1; }
usage="usage: lane.sh done \"<one-line summary>\" <report-file> | escalate \"<one-line summary>\" <question-file> | milestone \"<one-line summary>\" <report-file> | working | post <type> --ref <ref> [--to <lane>] [--ttl <s>] \"<summary>\" <detail-file> | events [--coordinator <coord>] [--lane <name>] [--type <type>] | peers [--coordinator <coord>] | wait-event --type <type> --ref <ref> [--coordinator <coord>] [--timeout <s>] [--poll <s>] | reply <lane> \"<answer>\" | goal <lane-name|pane-or-terminal> | restore | board [<coordinator>]"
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

# Shared typed board helpers (pull-only, zero coordinator wakes).
is_private_dir() { # <dir>
  local d=$1
  [ -d "$d" ] && [ ! -L "$d" ] && [ -O "$d" ] && [ -n "$(find "$d" -prune -perm 0700 -print 2>/dev/null)" ]
}

board_root_ok() { # <dir>
  local LC_ALL=C dir=$1
  [[ $dir =~ ^/[A-Za-z0-9._/-]+$ ]] || return 1
  [[ $dir != *"/../"* && $dir != *"/.." && $dir != "/.." ]] || return 1
}

validate_board_root_path() { # <dir>
  local dir=$1
  board_root_ok "$dir" ||
    die "HERDR_SPAWN_BOARD_DIR must be an absolute path of letters, digits and . _ - / without .. segments: $dir"
}

ensure_private_dir() { # <dir> <label>
  local d=$1 label=$2
  # shellcheck disable=SC2174 # only the deepest directory is ours; the check below rejects a wrong mode
  [ -L "$d" ] || (umask 077; mkdir -p -m 700 "$d") 2>/dev/null ||
    die "could not create $label $d; set HERDR_SPAWN_BOARD_DIR to an absolute directory you can write"
  is_private_dir "$d" ||
    die "$label $d is not private; it must be a real directory owned by you with mode 0700; set HERDR_SPAWN_BOARD_DIR to another directory"
}

board_event_files=()
collect_valid_events() { # <events_dir> -> populates board_event_files
  local dir=$1 f
  board_event_files=()
  for f in "$dir"/*.json; do
    [ -f "$f" ] && [ ! -L "$f" ] || continue
    jq -e 'type == "object"' "$f" >/dev/null 2>&1 || continue
    board_event_files+=("$f")
  done
}

_acquire_reclaim_guard() { # <reclaim-dir>
  local reclaim=$1
  if mkdir "$reclaim" 2>/dev/null; then
    return 0
  fi
  if [ -d "$reclaim" ] && [ ! -L "$reclaim" ] && [ -n "$(find "$reclaim" -maxdepth 0 -mmin +1 -print 2>/dev/null)" ]; then
    rmdir "$reclaim" 2>/dev/null || rm -rf "$reclaim" 2>/dev/null || true
    mkdir "$reclaim" 2>/dev/null && return 0
  fi
  return 1
}

_post_tmp_payload=""
_post_tmp_event=""
_post_tmp_lock=""
_post_cleanup() {
  [ -z "$_post_tmp_payload" ] || rm -f "$_post_tmp_payload" 2>/dev/null || true
  [ -z "$_post_tmp_event" ] || rm -f "$_post_tmp_event" 2>/dev/null || true
  [ -z "$_post_tmp_lock" ] || rm -f "$_post_tmp_lock" 2>/dev/null || true
}

_rollback_lock() { # <op> <lock-path> <our-val> <prev-val> <reclaim-dir> <locks-dir> <id>
  local op=$1 lp=$2 our_val=$3 prev=$4 reclaim=$5 ldir=$6 lid=$7 tmp_rb
  case $op in
    free)
      [ -n "$prev" ] || return 0
      ln -s "$prev" "$lp" 2>/dev/null || true
      ;;
    refresh)
      [ -n "$prev" ] || return 0
      if _acquire_reclaim_guard "$reclaim"; then
        if [ "$(readlink "$lp" 2>/dev/null || true)" = "$our_val" ]; then
          tmp_rb=$ldir/.tmp-rb-$lid
          if ln -s "$prev" "$tmp_rb" 2>/dev/null; then
            mv -f "$tmp_rb" "$lp" 2>/dev/null || rm -f "$tmp_rb" 2>/dev/null || true
          fi
        fi
        rmdir "$reclaim" 2>/dev/null || true
      fi
      ;;
    create)
      if _acquire_reclaim_guard "$reclaim"; then
        if [ "$(readlink "$lp" 2>/dev/null || true)" = "$our_val" ]; then
          rm -f "$lp" 2>/dev/null || true
        fi
        rmdir "$reclaim" 2>/dev/null || true
      fi
      ;;
  esac
}

sha256_file() { # <file>
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -- "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -- "$1" | awk '{print $1}'
  else
    die "sha256sum or shasum is required"
  fi
}

sha256_str() { # <string>
  if command -v sha256sum >/dev/null 2>&1; then
    printf '%s' "$1" | sha256sum | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    printf '%s' "$1" | shasum -a 256 | awk '{print $1}'
  else
    die "sha256sum or shasum is required"
  fi
}

safe_ref_key() { # <ref>
  local LC_ALL=C ref=$1 clean hash
  if [[ $ref =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ ]] && [ "$ref" != "." ] && [ "$ref" != ".." ]; then
    printf '%s' "$ref"
    return 0
  fi
  clean=${ref//[!A-Za-z0-9_-]/_}
  clean=${clean:0:64}
  [ -n "$clean" ] || clean=ref
  hash=$(sha256_str "$ref")
  printf 'k_%s_%s' "$clean" "${hash:0:12}"
}

resolve_coordinator() { # [coord_arg]
  local coord_arg=${1:-} info addr of self_id
  if [ -n "$coord_arg" ]; then
    if [ "$app" = 1 ]; then
      info=$(unset HC_TERMINAL_ID; hc get "$coord_arg" --json 2>/dev/null) || info=
      addr=$(jq -r '.address // empty' <<<"$info" 2>/dev/null) || addr=
      if [ -n "$addr" ]; then
        printf '%s' "$addr"
        return 0
      fi
    fi
    printf '%s' "$coord_arg"
    return 0
  fi
  if [ -n "${LANE_COORDINATOR:-}" ]; then
    printf '%s' "$LANE_COORDINATOR"
    return 0
  fi
  if [ "$app" = 1 ] && [ -n "${HC_TERMINAL_ID:-}" ]; then
    self_id=$HC_TERMINAL_ID
    info=$(unset HC_TERMINAL_ID; hc get "$self_id" --json 2>/dev/null) || info=
    of=$(jq -r '.labels.lane_of // empty' <<<"$info" 2>/dev/null) || of=
    if [[ $of =~ ^[A-Za-z0-9][A-Za-z0-9_:.-]*$ ]]; then
      printf '%s' "$of"
      return 0
    fi
    printf '%s' "$self_id"
    return 0
  fi
  if [ "$app" = 0 ] && [ -n "${HERDR_PANE_ID:-}" ]; then
    info=$(herdr agent get "$HERDR_PANE_ID" 2>/dev/null) || info=
    of=$(jq -r '.result.agent.tokens.lane_of // empty' <<<"$info" 2>/dev/null) || of=
    if [[ $of =~ ^[A-Za-z0-9][A-Za-z0-9_:.-]*$ ]]; then
      printf '%s' "$of"
      return 0
    fi
    printf '%s' "$HERDR_PANE_ID"
    return 0
  fi
  die "could not determine coordinator; pass --coordinator <coord> or set LANE_COORDINATOR"
}

# A Herdr restart drops the lane's LANE_* exports but keeps HERDR_PANE_ID and the agent_session. Read the tokens
# from this pane, or restore them from the record spawn.sh left, before the usual "is not set" checks. A lane with
# the needed exports set never calls herdr here.
restore_tui_lane_env() { # <need_mode: 0|1>
  local need_mode=$1 fallback=0 info of mode session match count record rs agents
  if { [ -z "${LANE_COORDINATOR:-}" ] || { [ "$need_mode" = 1 ] && [ -z "${LANE_MODE:-}" ]; }; } && [ -n "${HERDR_PANE_ID:-}" ]; then
    fallback=1
    info=$(herdr agent get "$HERDR_PANE_ID" 2>/dev/null) || info=
    if [ -n "$info" ]; then
      read -r of mode < <(jq -r '.result.agent | "\(.tokens.lane_of // "-") \(.tokens.lane_mode // "-")"' <<<"$info") || of=-
      if [[ $of =~ ^[A-Za-z0-9][A-Za-z0-9_:.-]*$ ]] && { [ "$need_mode" = 0 ] || [ "$mode" = unit ] || [ "$mode" = driver ]; }; then
        LANE_COORDINATOR=$of
        if [ "$mode" = unit ] || [ "$mode" = driver ]; then LANE_MODE=$mode; fi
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
  if [ "$fallback" = 1 ] && { [ -z "${LANE_COORDINATOR:-}" ] || { [ "$need_mode" = 1 ] && [ -z "${LANE_MODE:-}" ]; }; }; then
    die "pane $HERDR_PANE_ID has no lane tokens and no single lane record matches its agent_session; if Herdr restarted, ask your coordinator to run lane.sh restore, otherwise spawn with --lane"
  fi
}

print_board_events_footer() { # <coordinator>
  local LC_ALL=C coord=$1 root coord_key coord_dir events_dir now footer
  root=${HERDR_SPAWN_BOARD_DIR:-/tmp/herdr-spawn-board-$(id -u)}
  board_root_ok "$root" || return 0
  is_private_dir "$root" || return 0
  coord_key=${coord//[!A-Za-z0-9_-]/_}
  coord_dir=$root/$coord_key
  events_dir=$coord_dir/events
  is_private_dir "$coord_dir" || return 0
  is_private_dir "$events_dir" || return 0
  collect_valid_events "$events_dir"
  [ "${#board_event_files[@]}" -gt 0 ] || return 0
  now=$(date +%s)
  footer=$(jq -sr --argjson now "$now" '
    length as $n
    | ([.[] | select(.type == "dep-changed")] | length) as $dep
    | ([.[] | select((.expires_at // 0) > 0 and $now >= (.expires_at // 0))] | length) as $exp
    | if $n > 0 then "board: \($n) events (\($dep) dep-changed, \($exp) expired)" else empty end
  ' "${board_event_files[@]}" 2>/dev/null) || footer=
  [ -z "$footer" ] || printf '%s\n' "$footer"
}

cmd_post() {
  local LC_ALL=C
  local ref="" to="" ttl="" has_to=false has_ttl=0
  local pos=()
  while [ $# -gt 0 ]; do
    case $1 in
      --ref) [ $# -ge 2 ] || die "post: --ref requires a value"; ref=$2; shift 2 ;;
      --to) [ $# -ge 2 ] || die "post: --to requires a value"; to=$2; has_to=true; shift 2 ;;
      --ttl) [ $# -ge 2 ] || die "post: --ttl requires a value"; ttl=$2; has_ttl=1; shift 2 ;;
      --) shift; while [ $# -gt 0 ]; do pos+=("$1"); shift; done ;;
      -*) die "post: unknown option: $1" ;;
      *) pos+=("$1"); shift ;;
    esac
  done
  [ "${#pos[@]}" -eq 3 ] || die "usage: lane.sh post <type> --ref <ref> [--to <lane>] [--ttl <s>] \"<summary>\" <detail-file>"
  local type=${pos[0]} summary_raw=${pos[1]} detail_file=${pos[2]}

  case $type in
    artifact-ready|dep-changed|resource-lock|resource-free) ;;
    *) die "post: invalid event type '$type' (allowed: artifact-ready, dep-changed, resource-lock, resource-free)" ;;
  esac

  [ -n "$ref" ] || die "post: --ref is required and must be non-empty"
  [ "${#ref}" -le 128 ] || die "post: --ref must be at most 128 characters"
  [[ $ref =~ ^[[:print:]]+$ ]] && [[ $ref =~ [^[:space:]] ]] ||
    die "post: --ref must be single-line printable ASCII"
  if [ "$ref" = ".." ] || [[ $ref == "../"* ]] || [[ $ref == *"/.." ]] || [[ $ref == *"/../"* ]]; then
    die "post: --ref must not contain .. path segments"
  fi

  if [ "$has_to" = true ]; then
    [[ $to =~ ^[a-z][a-z0-9_-]{0,31}$ ]] ||
      die "post: --to must match ^[a-z][a-z0-9_-]{0,31}$ (got '$to')"
  fi

  if [ "$has_ttl" = 0 ]; then
    case $type in
      dep-changed) ttl=900 ;;
      resource-lock) ttl=180 ;;
      artifact-ready|resource-free) ttl=0 ;;
    esac
  else
    [[ $ttl =~ ^[0-9]{1,9}$ ]] || die "post: --ttl must be a non-negative integer (0..999999999, got '$ttl')"
    ttl=$((10#$ttl))
    [ "$type" != resource-lock ] || [ "$ttl" -gt 0 ] || die "post: resource-lock requires --ttl > 0"
  fi

  local summary
  summary=$(printf '%s' "$summary_raw" | tr -d '[:cntrl:]')
  [[ $summary =~ [^[:space:]] ]] || die "post: summary must be non-empty"
  [ "${#summary}" -le 79 ] || die "post: summary must be at most 79 characters (got ${#summary})"

  [ -f "$detail_file" ] && [ -r "$detail_file" ] || die "post: detail file is not a readable regular file: $detail_file"

  local dedup_window=${HERDR_SPAWN_DEDUP_WINDOW:-120}
  local budget=${HERDR_SPAWN_PEER_BUDGET:-5}
  [[ $dedup_window =~ ^[0-9]{1,9}$ ]] || die "post: HERDR_SPAWN_DEDUP_WINDOW must be a non-negative integer (0..999999999)"
  [[ $budget =~ ^[0-9]{1,9}$ ]] || die "post: HERDR_SPAWN_PEER_BUDGET must be a non-negative integer (0..999999999)"
  dedup_window=$((10#$dedup_window))
  budget=$((10#$budget))

  local info from from_id of
  if [ "$app" = 1 ]; then
    : "${HC_TERMINAL_ID:?lane.sh post runs inside a lane: HC_TERMINAL_ID is not set}"
    from_id=$HC_TERMINAL_ID
    info=$(hc get "$HC_TERMINAL_ID" --json 2>/dev/null) || info='{}'
    if [ -z "${LANE_COORDINATOR:-}" ]; then
      of=$(jq -r '.labels.lane_of // empty' <<<"$info" 2>/dev/null) || of=''
      if [[ $of =~ ^[A-Za-z0-9][A-Za-z0-9_:.-]*$ ]]; then LANE_COORDINATOR=$of; fi
    fi
    : "${LANE_COORDINATOR:?lane.sh post runs inside a lane: LANE_COORDINATOR is not set (spawn with --lane)}"
    from=$(jq -r '.name // empty' <<<"$info" 2>/dev/null) || from=''
    from=$(printf '%s' "$from" | tr -d '[:cntrl:]')
    [ -n "$from" ] || from=$from_id
  else
    restore_tui_lane_env 0
    : "${HERDR_PANE_ID:?lane.sh post runs inside a lane: HERDR_PANE_ID is not set}"
    : "${LANE_COORDINATOR:?lane.sh post runs inside a lane: LANE_COORDINATOR is not set (spawn with --lane)}"
    from_id=$HERDR_PANE_ID
    info=$(herdr agent get "$HERDR_PANE_ID" 2>/dev/null) || info='{}'
    from=$(jq -r '.result.agent.name // empty' <<<"$info" 2>/dev/null) || from=''
    from=$(printf '%s' "$from" | tr -d '[:cntrl:]')
    [ -n "$from" ] || from=$from_id
  fi

  local root=${HERDR_SPAWN_BOARD_DIR:-/tmp/herdr-spawn-board-$(id -u)}
  validate_board_root_path "$root"
  ensure_private_dir "$root" "the board directory"
  local coord_key=${LANE_COORDINATOR//[!A-Za-z0-9_-]/_}
  local coord_dir=$root/$coord_key
  local events_dir=$coord_dir/events
  local payloads_dir=$coord_dir/payloads
  local locks_dir=$coord_dir/locks
  ensure_private_dir "$coord_dir" "the coordinator board directory"
  ensure_private_dir "$events_dir" "the board events directory"
  ensure_private_dir "$payloads_dir" "the board payloads directory"
  ensure_private_dir "$locks_dir" "the board locks directory"

  local now id
  now=$(date +%s)
  printf -v id '%s-%06d-%05d' "$now" "$$" "$RANDOM"
  local expires_at=0
  if [ "$ttl" -gt 0 ]; then expires_at=$((now + ttl)); fi

  # Snapshot detail_file to a private temp copy before size/hash checks to eliminate TOCTOU.
  local payload_path=$payloads_dir/$id.md
  local tmp_payload=$payloads_dir/.tmp-$id.md
  local event_path=$events_dir/$id.json
  local tmp_event=$events_dir/.tmp-$id.json
  _post_tmp_payload=$tmp_payload
  _post_tmp_event=$tmp_event
  _post_tmp_lock=""
  trap '_post_cleanup' EXIT

  (umask 077; cp -- "$detail_file" "$tmp_payload") 2>/dev/null || die "post: could not copy detail file: $detail_file"
  chmod 600 -- "$tmp_payload" 2>/dev/null || die "post: could not restrict payload copy to mode 600"

  local size sha
  size=$(wc -c <"$tmp_payload") || die "post: could not read detail file: $detail_file"
  size=$(printf '%s' "$size" | tr -d '[:space:]')
  [ "$size" -gt 0 ] || die "post: detail file is empty: $detail_file"
  [ "$size" -le 262144 ] || die "post: detail file is larger than 262144 bytes: $detail_file"
  sha=$(sha256_file "$tmp_payload") || die "post: could not compute sha256 for $detail_file"
  [ -n "$sha" ] || die "post: could not compute sha256 for $detail_file"

  collect_valid_events "$events_dir"

  if [ "${#board_event_files[@]}" -gt 0 ] && [ "$dedup_window" -gt 0 ]; then
    local dedup_rc=0
    jq -s -e \
      --arg from_id "$from_id" \
      --arg to "$to" \
      --argjson has_to "$has_to" \
      --arg type "$type" \
      --arg ref "$ref" \
      --arg sha "$sha" \
      --argjson now "$now" \
      --argjson win "$dedup_window" \
      '(if $has_to then $to else null end) as $target
       | any(.[]; (.from_id // .from) == $from_id and .to == $target and .type == $type and .ref == $ref and .sha256 == $sha and (($now - (.ts // 0)) < $win))' \
      "${board_event_files[@]}" >/dev/null 2>&1 || dedup_rc=$?
    if [ "$dedup_rc" -eq 0 ]; then
      die "post: duplicate $type event for ref '$ref' within ${dedup_window}s window"
    elif [ "$dedup_rc" -ne 1 ]; then
      die "post: could not read board events"
    fi
  fi

  local lock_key="" lock_path="" is_refresh=false is_owner_free=false posted_count=0
  if [ "$type" = resource-lock ] || [ "$type" = resource-free ]; then
    lock_key=$(safe_ref_key "$ref")
    lock_path=$locks_dir/$lock_key
  fi

  if [ "${#board_event_files[@]}" -gt 0 ]; then
    posted_count=$(jq -s --arg from_id "$from_id" \
      '[.[] | select((.from_id // .from) == $from_id and (.refresh // false) != true and (.owner_free // false) != true)] | length' \
      "${board_event_files[@]}") || die "post: could not read board events"
  fi

  if [ "$type" = resource-lock ] && [ -L "$lock_path" ]; then
    local pre_cur pre_owner_id
    pre_cur=$(readlink "$lock_path" 2>/dev/null) || pre_cur=""
    if [[ $pre_cur == *:*:* ]]; then
      pre_owner_id=${pre_cur%%:*}
      if [ "$pre_owner_id" = "$from_id" ]; then
        is_refresh=true
      fi
    fi
  fi

  if [ "$type" != resource-free ] && [ "$is_refresh" != true ] && [ "$posted_count" -ge "$budget" ]; then
    die "post: peer post budget reached ($posted_count/$budget for $from); use lane.sh escalate to contact your coordinator"
  fi

  local lock_op="" lock_our_val="" lock_prev_val="" reclaim=""
  if [ "$type" = resource-lock ] || [ "$type" = resource-free ]; then
    local lock_val cur owner_id rest owner_name cur_exp holder tmp_lock
    reclaim=$locks_dir/.reclaim-$lock_key
    if [ "$type" = resource-lock ]; then
      lock_val="${from_id}:${from}:${expires_at}"
      if [ "$is_refresh" = false ] && ln -s "$lock_val" "$lock_path" 2>/dev/null; then
        lock_op=create
        lock_our_val=$lock_val
      else
        if [ ! -L "$lock_path" ]; then
          [ ! -e "$lock_path" ] || die "post: lock path $lock_path is not a symlink"
          if [ "$posted_count" -ge "$budget" ]; then
            die "post: peer post budget reached ($posted_count/$budget for $from); use lane.sh escalate to contact your coordinator"
          fi
          is_refresh=false
          ln -s "$lock_val" "$lock_path" 2>/dev/null || die "post: could not claim lock for $ref"
          lock_op=create
          lock_our_val=$lock_val
        else
          cur=$(readlink "$lock_path" 2>/dev/null) || cur=""
          if [[ $cur == *:*:* ]]; then
            owner_id=${cur%%:*}
            rest=${cur#*:}
            owner_name=${rest%:*}
            cur_exp=${cur##*:}
          else
            owner_id=""
            owner_name=$cur
            cur_exp=""
          fi
          if [ "$owner_id" = "$from_id" ]; then
            _acquire_reclaim_guard "$reclaim" || die "post: resource '$ref' lock is busy; retry"
            cur=$(readlink "$lock_path" 2>/dev/null) || cur=""
            if [[ $cur == *:*:* ]]; then
              owner_id=${cur%%:*}
              rest=${cur#*:}
              owner_name=${rest%:*}
            else
              owner_id=""
              owner_name=$cur
            fi
            if [ "$owner_id" != "$from_id" ]; then
              rmdir "$reclaim" 2>/dev/null || true
              die "post: resource '$ref' is locked by ${owner_name:-another lane}"
            fi
            lock_prev_val=$cur
            tmp_lock=$locks_dir/.tmp-$id
            _post_tmp_lock=$tmp_lock
            if ! ln -s "$lock_val" "$tmp_lock" 2>/dev/null || ! mv -f "$tmp_lock" "$lock_path" 2>/dev/null; then
              rmdir "$reclaim" 2>/dev/null || true
              die "post: could not refresh lock for $ref"
            fi
            _post_tmp_lock=""
            rmdir "$reclaim" 2>/dev/null || true
            is_refresh=true
            lock_op=refresh
            lock_our_val=$lock_val
          elif [[ $cur_exp =~ ^[0-9]{1,11}$ ]] && [ "$cur_exp" -gt 0 ] && [ "$now" -ge "$cur_exp" ]; then
            if [ "$posted_count" -ge "$budget" ]; then
              die "post: peer post budget reached ($posted_count/$budget for $from); use lane.sh escalate to contact your coordinator"
            fi
            _acquire_reclaim_guard "$reclaim" || die "post: resource '$ref' lock reclaim is busy; retry"
            # Re-verify expiry inside the atomic reclaim guard so we never unlink a fresh claim.
            cur=$(readlink "$lock_path" 2>/dev/null) || cur=""
            if [[ $cur == *:*:* ]]; then
              cur_exp=${cur##*:}
            else
              cur_exp=""
            fi
            if [[ $cur_exp =~ ^[0-9]{1,11}$ ]] && [ "$cur_exp" -gt 0 ] && [ "$now" -ge "$cur_exp" ]; then
              if ! rm -f "$lock_path" 2>/dev/null; then
                rmdir "$reclaim" 2>/dev/null || true
                die "post: could not clear expired lock for $ref"
              fi
            fi
            if ! ln -s "$lock_val" "$lock_path" 2>/dev/null; then
              holder=$(readlink "$lock_path" 2>/dev/null) || holder=""
              rmdir "$reclaim" 2>/dev/null || true
              if [[ $holder == *:*:* ]]; then
                rest=${holder#*:}
                holder=${rest%:*}
              fi
              die "post: resource '$ref' is locked by ${holder:-another lane}"
            fi
            rmdir "$reclaim" 2>/dev/null || true
            is_refresh=false
            lock_op=create
            lock_our_val=$lock_val
          else
            die "post: resource '$ref' is locked by ${owner_name:-another lane} (expires at ${cur_exp:-unknown})"
          fi
        fi
      fi
    else
      if [ ! -L "$lock_path" ]; then
        [ ! -e "$lock_path" ] || die "post: lock path $lock_path is not a symlink"
        die "post: resource '$ref' is not locked"
      fi
      _acquire_reclaim_guard "$reclaim" || die "post: resource '$ref' lock is busy; retry"
      if [ ! -L "$lock_path" ]; then
        rmdir "$reclaim" 2>/dev/null || true
        die "post: resource '$ref' is not locked"
      fi
      cur=$(readlink "$lock_path" 2>/dev/null) || cur=""
      if [[ $cur == *:*:* ]]; then
        owner_id=${cur%%:*}
        rest=${cur#*:}
        owner_name=${rest%:*}
        cur_exp=${cur##*:}
      else
        owner_id=""
        owner_name=$cur
        cur_exp=""
      fi
      if [ "$owner_id" = "$from_id" ]; then
        is_owner_free=true
      elif [[ $cur_exp =~ ^[0-9]{1,11}$ ]] && [ "$cur_exp" -gt 0 ] && [ "$now" -ge "$cur_exp" ]; then
        if [ "$posted_count" -ge "$budget" ]; then
          rmdir "$reclaim" 2>/dev/null || true
          die "post: peer post budget reached ($posted_count/$budget for $from); use lane.sh escalate to contact your coordinator"
        fi
        is_owner_free=false
      else
        rmdir "$reclaim" 2>/dev/null || true
        die "post: resource '$ref' is locked by ${owner_name:-another lane} (expires at ${cur_exp:-unknown})"
      fi
      lock_prev_val=$cur
      if ! rm -f "$lock_path" 2>/dev/null; then
        rmdir "$reclaim" 2>/dev/null || true
        die "post: could not remove lock for $ref"
      fi
      rmdir "$reclaim" 2>/dev/null || true
      lock_op=free
    fi
  fi

  if ! (
    umask 077
    jq -nc \
      --arg id "$id" \
      --argjson ts "$now" \
      --arg from "$from" \
      --arg from_id "$from_id" \
      --arg to "$to" \
      --argjson has_to "$has_to" \
      --arg type "$type" \
      --arg ref "$ref" \
      --arg summary "$summary" \
      --arg file "$payload_path" \
      --arg sha256 "$sha" \
      --argjson expires_at "$expires_at" \
      --argjson is_refresh "$is_refresh" \
      --argjson is_owner_free "$is_owner_free" \
      '{id: $id, ts: $ts, from: $from, from_id: $from_id, to: (if $has_to then $to else null end), type: $type, ref: $ref, summary: $summary, file: $file, sha256: $sha256, expires_at: $expires_at}
       + (if $is_refresh then {refresh: true} else {} end)
       + (if $is_owner_free then {owner_free: true} else {} end)' \
      >"$tmp_event"
  ); then
    _rollback_lock "$lock_op" "$lock_path" "$lock_our_val" "$lock_prev_val" "$reclaim" "$locks_dir" "$id"
    die "post: could not write event file"
  fi
  if ! chmod 600 -- "$tmp_event" 2>/dev/null; then
    _rollback_lock "$lock_op" "$lock_path" "$lock_our_val" "$lock_prev_val" "$reclaim" "$locks_dir" "$id"
    die "post: could not restrict event file to mode 600"
  fi
  if ! mv -f -- "$tmp_payload" "$payload_path" 2>/dev/null; then
    _rollback_lock "$lock_op" "$lock_path" "$lock_our_val" "$lock_prev_val" "$reclaim" "$locks_dir" "$id"
    die "post: could not publish payload file"
  fi
  _post_tmp_payload=""
  if ! mv -f -- "$tmp_event" "$event_path" 2>/dev/null; then
    rm -f "$payload_path" 2>/dev/null || true
    _rollback_lock "$lock_op" "$lock_path" "$lock_our_val" "$lock_prev_val" "$reclaim" "$locks_dir" "$id"
    die "post: could not publish event file"
  fi
  _post_tmp_event=""
  trap - EXIT

  printf 'lane.sh: posted %s %s (%s)\n' "$type" "$id" "$payload_path"
}

cmd_events() {
  local coord_arg="" filter_lane="" filter_type=""
  while [ $# -gt 0 ]; do
    case $1 in
      --coordinator) [ $# -ge 2 ] && [ -n "$2" ] || die "events: --coordinator requires a value"; coord_arg=$2; shift 2 ;;
      --lane) [ $# -ge 2 ] && [ -n "$2" ] || die "events: --lane requires a value"; filter_lane=$2; shift 2 ;;
      --type) [ $# -ge 2 ] && [ -n "$2" ] || die "events: --type requires a value"; filter_type=$2; shift 2 ;;
      *) die "usage: lane.sh events [--coordinator <coord>] [--lane <name>] [--type <type>]" ;;
    esac
  done
  local coordinator
  coordinator=$(resolve_coordinator "$coord_arg") || exit 1
  local root=${HERDR_SPAWN_BOARD_DIR:-/tmp/herdr-spawn-board-$(id -u)}
  validate_board_root_path "$root"
  if [ ! -e "$root" ] && [ ! -L "$root" ]; then
    echo "no events"
    return 0
  fi
  is_private_dir "$root" ||
    die "the board directory $root is not private; it must be a real directory owned by you with mode 0700"
  local coord_key=${coordinator//[!A-Za-z0-9_-]/_}
  local coord_dir=$root/$coord_key
  local events_dir=$coord_dir/events
  if [ ! -e "$coord_dir" ] && [ ! -L "$coord_dir" ]; then
    echo "no events"
    return 0
  fi
  is_private_dir "$coord_dir" || die "the coordinator board directory $coord_dir is not private"
  if [ ! -e "$events_dir" ] && [ ! -L "$events_dir" ]; then
    echo "no events"
    return 0
  fi
  is_private_dir "$events_dir" || die "the board events directory $events_dir is not private"

  collect_valid_events "$events_dir"
  if [ "${#board_event_files[@]}" -eq 0 ]; then
    echo "no events"
    return 0
  fi
  local now out
  now=$(date +%s)
  out=$(jq -sc \
    --arg lane "$filter_lane" \
    --arg type "$filter_type" \
    --argjson now "$now" \
    '[.[] | select(($lane == "" or .from == $lane or .to == $lane) and ($type == "" or .type == $type))
       | . + {expired: ((.expires_at // 0) > 0 and $now >= (.expires_at // 0))}]
     | sort_by([.ts, .id])
     | .[]' "${board_event_files[@]}") || die "events: could not read board events"
  if [ -z "$out" ]; then
    echo "no events"
  else
    printf '%s\n' "$out"
  fi
}

cmd_peers() {
  local coord_arg=""
  while [ $# -gt 0 ]; do
    case $1 in
      --coordinator) [ $# -ge 2 ] && [ -n "$2" ] || die "peers: --coordinator requires a value"; coord_arg=$2; shift 2 ;;
      *) die "usage: lane.sh peers [--coordinator <coord>]" ;;
    esac
  done
  local coordinator surface self_id="" self_name="" self_info
  coordinator=$(resolve_coordinator "$coord_arg") || exit 1
  if [ "$app" = 1 ]; then
    surface=app
    if [ -n "${HC_TERMINAL_ID:-}" ] && [ "$HC_TERMINAL_ID" != "$coordinator" ]; then
      self_id=$HC_TERMINAL_ID
      self_info=$(unset HC_TERMINAL_ID; hc get "$self_id" --json 2>/dev/null) || self_info='{}'
      self_name=$(jq -r '.name // empty' <<<"$self_info" 2>/dev/null) || self_name=''
      [ -n "$self_name" ] || self_name=$self_id
    fi
  else
    surface=tui
    if [ -n "${HERDR_PANE_ID:-}" ] && [ "$HERDR_PANE_ID" != "$coordinator" ]; then
      self_id=$HERDR_PANE_ID
      self_info=$(herdr agent get "$self_id" 2>/dev/null) || self_info='{}'
      self_name=$(jq -r '.result.agent.name // empty' <<<"$self_info" 2>/dev/null) || self_name=''
      [ -n "$self_name" ] || self_name=$self_id
    fi
  fi
  "$here/lanes-of.sh" "$surface" "$coordinator" |
    jq -r --arg self "$self_name" 'select((.name // "") != "" and .name != $self and .shown != $self) | .shown'
}

cmd_wait_event() {
  local LC_ALL=C
  local wtype="" wref="" coord_arg="" timeout=60 poll=1
  while [ $# -gt 0 ]; do
    case $1 in
      --type) [ $# -ge 2 ] && [ -n "$2" ] || die "wait-event: --type requires a value"; wtype=$2; shift 2 ;;
      --ref) [ $# -ge 2 ] && [ -n "$2" ] || die "wait-event: --ref requires a value"; wref=$2; shift 2 ;;
      --coordinator) [ $# -ge 2 ] && [ -n "$2" ] || die "wait-event: --coordinator requires a value"; coord_arg=$2; shift 2 ;;
      --timeout) [ $# -ge 2 ] && [ -n "$2" ] || die "wait-event: --timeout requires a value"; timeout=$2; shift 2 ;;
      --poll) [ $# -ge 2 ] && [ -n "$2" ] || die "wait-event: --poll requires a value"; poll=$2; shift 2 ;;
      *) die "usage: lane.sh wait-event --type <type> --ref <ref> [--coordinator <coord>] [--timeout <s>] [--poll <s>]" ;;
    esac
  done
  [ -n "$wtype" ] && [ -n "$wref" ] ||
    die "usage: lane.sh wait-event --type <type> --ref <ref> [--coordinator <coord>] [--timeout <s>] [--poll <s>]"
  case $wtype in
    artifact-ready|dep-changed|resource-lock|resource-free) ;;
    *) die "wait-event: invalid event type '$wtype'" ;;
  esac
  [[ $timeout =~ ^[0-9]{1,9}$ ]] || die "wait-event: --timeout must be a non-negative integer (0..999999999)"
  timeout=$((10#$timeout))
  [[ $poll =~ ^[0-9]{1,6}(\.[0-9]{1,3})?$ && $poll =~ [1-9] ]] ||
    die "wait-event: --poll must be a positive number of seconds"

  local coordinator
  coordinator=$(resolve_coordinator "$coord_arg") || exit 1
  local root=${HERDR_SPAWN_BOARD_DIR:-/tmp/herdr-spawn-board-$(id -u)}
  validate_board_root_path "$root"
  local coord_key=${coordinator//[!A-Za-z0-9_-]/_}
  local coord_dir=$root/$coord_key
  local events_dir=$coord_dir/events
  local locks_dir=$coord_dir/locks
  local deadline=$(( $(date +%s) + timeout ))
  local now match lock_active wlock_key wlock_path wcur wexp

  while :; do
    if [ -L "$root" ] || [ -e "$root" ]; then
      is_private_dir "$root" ||
        die "the board directory $root is not private; it must be a real directory owned by you with mode 0700"
      if [ -L "$coord_dir" ] || [ -e "$coord_dir" ]; then
        is_private_dir "$coord_dir" || die "the coordinator board directory $coord_dir is not private"
      fi
      if [ -L "$locks_dir" ] || [ -e "$locks_dir" ]; then
        is_private_dir "$locks_dir" || die "the board locks directory $locks_dir is not private"
      fi
      if [ -L "$events_dir" ] || [ -e "$events_dir" ]; then
        is_private_dir "$events_dir" || die "the board events directory $events_dir is not private"
        collect_valid_events "$events_dir"
        if [ "${#board_event_files[@]}" -gt 0 ]; then
          now=$(date +%s)
          lock_active=0
          if [ "$wtype" = resource-free ]; then
            wlock_key=$(safe_ref_key "$wref")
            wlock_path=$locks_dir/$wlock_key
            if [ -L "$wlock_path" ]; then
              wcur=$(readlink "$wlock_path" 2>/dev/null) || wcur=""
              wexp=${wcur##*:}
              if ! { [[ $wexp =~ ^[0-9]{1,11}$ ]] && [ "$wexp" -gt 0 ] && [ "$now" -ge "$wexp" ]; }; then
                lock_active=1
              fi
            elif [ -e "$wlock_path" ]; then
              lock_active=1
            fi
          fi
          if [ "$lock_active" = 0 ]; then
            if [ "$wtype" = resource-free ]; then
              match=$(jq -sc \
                --arg ref "$wref" \
                --argjson now "$now" \
                '([.[] | select(.type == "resource-free" and .ref == $ref and (((.expires_at // 0) == 0) or ($now < (.expires_at // 0))))
                   | . + {expired: false}] | sort_by([.ts, .id]) | last) as $free
                 | ([.[] | select(.type == "resource-lock" and .ref == $ref)] | sort_by([.ts, .id]) | last) as $lock
                 | if $free == null then empty
                   elif $lock == null then $free
                   elif ([$free.ts, $free.id] > [$lock.ts, $lock.id]) then $free
                   else empty end' "${board_event_files[@]}" 2>/dev/null) || match=
            else
              match=$(jq -sc \
                --arg type "$wtype" \
                --arg ref "$wref" \
                --argjson now "$now" \
                '[.[] | select(.type == $type and .ref == $ref and (((.expires_at // 0) == 0) or ($now < (.expires_at // 0))))
                   | . + {expired: false}]
                 | sort_by([.ts, .id])
                 | last // empty' "${board_event_files[@]}" 2>/dev/null) || match=
            fi
            if [ -n "$match" ]; then
              printf '%s\n' "$match"
              return 0
            fi
          fi
        fi
      fi
    fi
    now=$(date +%s)
    if [ "$now" -ge "$deadline" ]; then
      die "wait-event: timed out waiting for $wtype event on ref '$wref' after ${timeout}s"
    fi
    sleep "$poll"
  done
}

case $cmd in
  done|escalate|milestone)
    [ $# -eq 3 ] && [ -n "$2" ] && [ -n "$3" ] || die "$usage"
    ;;
  working) [ $# -eq 1 ] || die "$usage" ;;
  post|events|peers|wait-event) ;;
  reply) [ $# -eq 3 ] && [ -n "$3" ] || die "$usage" ;;
  goal) [ $# -eq 2 ] && [ -n "$2" ] || die "$usage" ;;
  restore) [ $# -eq 1 ] || die "$usage" ;;
  board) { [ $# -eq 1 ] || { [ $# -eq 2 ] && [ -n "$2" ]; }; } || die "$usage" ;;
  *) die "$usage" ;;
esac

case $cmd in
  post) shift; cmd_post "$@"; exit 0 ;;
  events) shift; cmd_events "$@"; exit 0 ;;
  peers) shift; cmd_peers "$@"; exit 0 ;;
  wait-event) shift; cmd_wait_event "$@"; exit 0 ;;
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
  # Startup status only outranks the initial "working" state, not a lane's own report.
  jq -e --argjson meta "$metadata" '
    select(.goal_id == $meta.goal_id and .goal_mode == $meta.goal_mode and (.objective | type) == "string")
    | .goal_startup = ($meta.goal_startup // "unknown")
    | .goal_verification = (if .goal_mode == "managed" then "not_applicable"
        elif .goal_mode == "native" and .agent == "codex" and .goal_startup == "ready" then "verified"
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
        | {mode:"tui", name:(if .name == null or .name == "" then .pane_id else .name end | s), at:(.pane_id | s), lane_state:($t.lane_state | s), lane_note:($t.lane_note | s), lane_report:($t.lane_report | s), goal_startup:($t.goal_startup | s), agent_status:((.agent_status // "unknown") | s)}] end') || die "could not list agents"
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
        | {mode:"app", name:(if .name == null or .name == "" then .address else .name end | s), at:(.address | s), lane_state:($l.lane_state | s), lane_note:($l.lane_note | s), lane_report:($l.lane_report | s), goal_startup:($l.goal_startup | s), agent_status:($st.state | s), agent_msg:($st.msg | s), term_state:(.state | s)}]' <<<"$gets")
  fi
  unread="lane.sh: could not read $failed of $total lane terminals"

  if [ "$(jq 'length' <<<"$lanes_json")" -eq 0 ]; then
    [ "$failed" = 0 ] || [ "$failed" -lt "$total" ] || die "could not read $failed of $total lane terminals"
    echo "no lanes for $coordinator"
    print_board_events_footer "$coordinator"
    [ "$failed" = 0 ] || echo "$unread" >&2
    exit 0
  fi

  fmt='%-17s %-20s %-18s %-6s %s\n'
  # shellcheck disable=SC2059
  printf "$fmt" "STATUS" "LANE" "AT" "AGE" "NOTE"
  jq -r '
    def clean: gsub("[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]"; " ");
    def pad2(n): if n < 10 then "0\(n)" else "\(n)" end;
    def epoch_of($r):
      (($r // "") | split("/") | (last // "") | rtrimstr(".md")) as $base
      | ($base | split("-")[0] // "") as $e
      | (if ($e | test("^[0-9]+$")) then ($e | tonumber) else null end);
    map(
      (epoch_of(.lane_report)) as $epoch
      | (if .agent_status == "blocked" or .goal_startup == "blocked" or .goal_startup == "failed" then "needs-human"
         elif .lane_state == "escalated" then "needs-coordinator"
         elif .goal_startup == "pending" then "starting"
         elif (.mode == "app") and .lane_state != "done" and ((.term_state != "live") or (.agent_status == null)) then "exited"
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
      | (if (.lane_report | type) == "string" and (.lane_report | startswith("/")) and ($status | IN("done", "needs-coordinator", "working")) then ($n2 + "  " + (.lane_report | clean | if length > 120 then .[0:117] + "..." else . end)) else $n2 end) as $note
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
  print_board_events_footer "$coordinator"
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

if [ "$cmd" = "done" ] || [ "$cmd" = escalate ] || [ "$cmd" = milestone ] || [ "$cmd" = working ]; then
  restore_tui_lane_env 1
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

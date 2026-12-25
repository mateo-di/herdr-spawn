#!/usr/bin/env bash
# Usage: spawn.sh [--tab <dir> [--space <id>] [--lane <unit|driver|orchestrator>] | --subtask-of <root>] [--goal <objective>]
#                 [--task <class>] [--model <id|default>] <agent> <name> <prompt-file> [<pane-id> <right|down>]
# Splits a sibling pane, types the agent's launch line into its interactive shell (so wrappers, aliases and
# functions apply, and `$(cat file)` expands there), waits for Herdr to detect the agent, names it, and prints
# "<pane-id> <name> <agent-kind> <status>". Without the optional pane/direction, a picker keeps the tab an even
# grid (1 → 2 columns → 2×2 → 3×2 → 3×3 …):
#   1. A column with fewer panes than the tallest column is filled first: split its largest pane "down".
#   2. Otherwise every column has R panes. With C columns: C <= R adds a column ("right"), C > R a row ("down").
# Columns are panes grouped by left edge (rect.x). The caller's pane wins ties within 10% area.
# --tab <dir> (before the positionals, not with <pane-id> <right|down>) opens a new tab with cwd <dir> instead.
# --space <id> (with --tab only) opens that tab in another space (app) or workspace (TUI); in the app it is checked
# against this host's herdr-app window when that window shows the caller.
# --lane <unit|driver|orchestrator> (before the positionals, needs HERDR_PANE_ID, or HC_TERMINAL_ID in the app) registers the
# child as a lane of the calling pane: LANE_MODE and LANE_COORDINATOR are exported in its shell, its pane gets
# lane_of, lane_mode and lane_state metadata tokens, and lanes-watch.sh runs for the caller (lane.sh is the lane's
# side of the protocol).
# --subtask-of <root> creates a unit lane in the root's tab and workdir, still reporting to the caller.
# --goal "<objective with its done criterion>" is required for lanes and refused otherwise: a lane always has a
# goal from its coordinator. The lane's prompt becomes a composed file in the state dir (lane protocol, goal, then
# the caller's brief), and the lane launches from a `lane:<agent>` template that holds the harness to the goal.
# A Claude Code caller of a lane also gets a request in the state dir (identity/<session-id>.json) for the name and
# color that the plugin's mod gives its session, and a stderr line while that is not done.
# Built-in claude, codex, opencode and omp children also get <name> as their native session name (a lane gets
# lane-<name>, or <name> where it already starts with lane-; the Herdr name stays <name>), and a template
# starting with `claude ` that selects no session itself gets a prompt-bar color. What needs a step before the TUI
# runs it in the child shell and falls back to the plain launch with a warning; the child then marks a private
# startup directory as the TUI starts, so the step's own agent process is not taken for the child.
# In the Herdr app (HC_TERMINAL_ID set, no HERDR_ENV) it starts the child as an hc terminal of the caller (lane state
# in hc labels, no watcher), or with <pane-id> <right|down> and no --lane splits that pane through herdr-app, and
# prints "<terminal> <name> <app> <state>"; see the block below the jq check. With --tab it then names the new tab
# after the child through herdr-app, when herdr-app on this host lists that tab.
# Under Claude Code it warns on stderr when installed_plugins.json records another copy of this plugin as installed.
# Launch templates come from built-in defaults, overridden or extended by the config file
# ${HERDR_SPAWN_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/herdr-spawn/agents.conf}: one "<agent> <template>" per
# line; blank lines and full-line # comments are ignored. With --lane the key is `lane:<agent>`. Placeholders,
# each shell-quoted: {name} (the session name above), {prompt} (reads the prompt file), {promptfile}, {goal},
# {slashgoal} (a /goal line pointing at the prompt file), {adapters} (the repo's adapters dir), {occonfig} (an
# OpenCode config file that can load the lane plugin and set a model), {model}, {modelarg} (optional --model pair).
set -euo pipefail
# bash 5.2 expands "&" in a ${var//pat/repl} replacement to the match; this script replaces text only where a path is inserted.
shopt -u patsub_replacement 2>/dev/null || true

die() { echo "spawn.sh: $*" >&2; exit 1; }

conf=${HERDR_SPAWN_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/herdr-spawn/agents.conf}

# Prints "<agent> <origin> <template>" lines: the config's entries first (they win).
templates() {
  if [ -r "$conf" ]; then
    local a t
    while read -r a t || [ -n "$a" ]; do
      case $a in ''|'#'*) continue ;; esac
      printf '%s custom %s\n' "$a" "$t"
    done <"$conf"
  fi
  printf '%s\n' 'claude builtin claude {modelarg} -n {name} {prompt}' 'codex builtin codex {modelarg} {prompt}' \
    'opencode builtin opencode --prompt {prompt}' \
    'omp builtin HERDR_SPAWN_SESSION_NAME={name} omp --no-title -e {adapters}/omp/herdr-spawn.ts --config {adapters}/omp/herdr-spawn.yml {modelarg} {prompt}' \
    'lane:claude builtin claude {modelarg} -n {name} --append-system-prompt-file {promptfile} {slashgoal}' \
    'lane:codex builtin {builtin-codex-lane}' \
    'lane:opencode builtin export OPENCODE_CONFIG={occonfig}; opencode --standalone --prompt {prompt}' \
    'lane:omp builtin HERDR_SPAWN_SESSION_NAME={name} omp {modelarg} --no-title -e {adapters}/omp/herdr-spawn.ts --goal {goal} --append-system-prompt {promptfile} -e {adapters}/omp/herdr-lanes.ts' \
    'agy builtin agy --no-server {modelarg} -i {prompt}' \
    'lane:agy builtin agy --no-server {modelarg} -i {prompt}'
}

lookup() { templates | awk -v a="$1" '!d && $1 == a { sub(/^[^ ]+ /, ""); print; d = 1 }'; }

pick() {
  herdr pane layout --current | jq -r --arg caller "${HERDR_PANE_ID:-}" '
    def pick: (map(. + {area: (.rect.width * .rect.height)})
               | (map(.area) | max) as $max
               | map(select(.area >= $max * 0.9))
               | (map(select(.pane_id == $caller)) + sort_by(-.area))[0]);
    .result.layout.panes as $panes
    | ($panes | group_by(.rect.x)) as $cols
    | ($cols | map(length) | max) as $rows
    | ($cols | length) as $ncols
    | ($cols | map(select(length < $rows))) as $short
    | if ($short | length) > 0 then ($short | flatten | pick | "\(.pane_id) down")
      elif $ncols <= $rows then ($panes | pick | "\(.pane_id) right")
      else ($panes | pick | "\(.pane_id) down")
      end'
}

usage="usage: spawn.sh [--tab <dir> [--space <id>] [--lane <unit|driver|orchestrator>] | --subtask-of <root>] [--goal <objective>] [--task <class>] [--model <id|default>] <agent> <name> <prompt-file> [<pane-id> <right|down>]"
tabpath="" tabdir="" lane="" goal="" root_ref="" task_class="" model_option="" space_option=""
model_pattern='^[A-Za-z0-9][A-Za-z0-9._+@:-]*(/[A-Za-z0-9][A-Za-z0-9._+@:-]*)*$'
valid_model() { local LC_ALL=C; [[ $1 =~ $model_pattern ]]; }
# A Herdr restart drops LANE_MODE, so the caller's own pane tokens or terminal labels also tell a lane from a
# coordinator: the same lane_of and lane_mode pair lane-stop-check.sh trusts. A failing CLI means not a lane.
caller_is_lane() {
  local pair='(.lane_of // "" | test("^[A-Za-z0-9][A-Za-z0-9_:.-]*$")) and (.lane_mode == "unit" or .lane_mode == "driver" or .lane_mode == "orchestrator")'
  if [ "${HERDR_ENV:-}" = 1 ] && [ -n "${HERDR_PANE_ID:-}" ]; then
    herdr agent get "$HERDR_PANE_ID" 2>/dev/null | jq -e ".result.agent.tokens | $pair" >/dev/null 2>&1
  elif [ "${HERDR_ENV:-}" != 1 ] && [ -n "${HC_TERMINAL_ID:-}" ]; then
    hc get "$HC_TERMINAL_ID" --json 2>/dev/null | jq -e ".labels | $pair" >/dev/null 2>&1
  else
    return 1
  fi
}
absolute_dir() { CDPATH='' cd "$@" && printf '%s.' "$PWD"; }
while [ $# -gt 0 ]; do
  case $1 in
    --tab)
      [ $# -ge 5 ] || die "$usage"
      [ -d "$2" ] || die "--tab directory not found: $2"
      tabpath=$2
      shift 2 ;;
    --lane)
      [ $# -ge 5 ] || die "$usage"
      case $2 in unit|driver|orchestrator) lane=$2 ;; *) die "--lane mode must be unit, driver, or orchestrator, got: $2" ;; esac
      # A cooperative cap on nesting: the env var is gone after a Herdr restart, so the caller's own record counts too.
      if [ "$lane" = orchestrator ] && { [ -n "${LANE_MODE:-}" ] || caller_is_lane; }; then
        die "a lane cannot start an orchestrator lane; spawn unit or driver lanes"
      fi
      shift 2 ;;
    --goal)
      [ $# -ge 5 ] || die "$usage"
      [[ "$2" == *[![:space:]]* ]] || die "--goal needs a non-empty objective"
      goal=$2
      shift 2 ;;
    --subtask-of)
      [ $# -ge 5 ] || die "$usage"
      [[ -n $2 && $2 != -* ]] || die "--subtask-of needs a root lane name or ID"
      root_ref=$2
      shift 2 ;;
    --space)
      [ $# -ge 2 ] || die "$usage"
      [[ -n $2 && $2 != -* ]] || die "$usage"
      space_option=$2
      shift 2 ;;
    --task)
      [ $# -ge 5 ] || die "$usage"
      case $2 in mechanical|simple|complex|exceptional|fact-check) task_class=$2 ;;
        *) die "--task must be mechanical, simple, complex, exceptional, or fact-check" ;;
      esac
      shift 2 ;;
    --model)
      [ $# -ge 5 ] || die "$usage"
      valid_model "$2" || die "--model needs a safe model ID or default"
      model_option=$2
      shift 2 ;;
    *) break ;;
  esac
done
if [ -n "$root_ref" ]; then
  [ -z "$tabpath$lane$space_option" ] && [ $# -eq 3 ] || die "--subtask-of does not combine with --tab, --lane, --space, or an explicit split"
  lane=unit
elif [ -n "$lane" ]; then
  [ -n "$tabpath" ] || die "--lane needs --tab <dir>"
  tabdir=$(absolute_dir -P -- "$tabpath") || die "could not resolve --tab directory: $tabpath"
  tabdir=${tabdir%.}
elif [ -n "$tabpath" ]; then
  tabdir=$(absolute_dir -- "$tabpath") || die "could not resolve --tab directory: $tabpath"
  tabdir=${tabdir%.}
fi
[ -z "$space_option" ] || [ -n "$tabpath" ] || die "--space needs --tab <dir>"
[ -z "$goal" ] || [ -n "$lane" ] || die "--goal needs --lane or --subtask-of"
[ -z "$lane" ] || [ -n "$goal" ] || die "a lane needs --goal \"<objective with its done criterion>\""
[ $# -eq 3 ] || { [ $# -eq 5 ] && [ -z "$tabdir" ]; } || die "$usage"
agent=$1 name=$2 promptfile=$3
case $agent in lane:*|model:*) die "agent must not start with lane: or model:" ;; esac
[[ $name =~ ^[a-z][a-z0-9_-]{0,31}$ ]] || die "name must match ^[a-z][a-z0-9_-]{0,31}\$"
[ -r "$promptfile" ] || die "prompt file not readable: $promptfile"
command -v jq >/dev/null || die "jq is required"
# The child's shell may start in another directory (--tab), so it needs an absolute path.
promptfile=$(CDPATH='' cd -- "$(dirname -- "$promptfile")" && pwd)/${promptfile##*/}

statedir=${XDG_STATE_HOME:-$HOME/.local/state}/herdr-spawn
[[ $statedir = /* ]] || statedir=$PWD/$statedir
# -P: the skill directory is often a symlink to the repo (the README's install), and the walk up to adapters must
# leave from the repo, not from the link's parent.
scriptdir=$(CDPATH='' cd -P -- "$(dirname -- "$0")" && pwd)
adapters=$(CDPATH='' cd -- "$scriptdir/../../.." && pwd)/adapters
# A Claude Code session keeps the plugin copy it loaded after an update installs another beside it, so its skill
# text can describe flags and steps this copy lacks. This plugin's records are those whose installPath shares
# this copy's parent (cache/<marketplace>/<plugin>/<version>); a copy outside the cache, such as a clone, has none.
plugin_root=${adapters%/adapters}
installed=${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins/installed_plugins.json
if [ -r "$installed" ]; then
  recorded=$(jq -r --arg root "$plugin_root" '
    [.plugins[]?[]? | select(.installPath | type == "string")] as $all
    | ($root | sub("/[^/]*$"; "")) as $parent
    | if any($all[]; .installPath == $root) then empty
      else first($all[] | select((.installPath | sub("/[^/]*$"; "")) == $parent) | "\(.version) \(.installPath)")
      end' "$installed" 2>/dev/null) || recorded=
  if [ -n "$recorded" ]; then
    own=${plugin_root##*/}
    echo "spawn.sh: warning: running herdr-spawn $own ($plugin_root), but ${recorded%% *} is installed (${recorded#* });" \
      "this session loaded a skill copy other than the installed one, so ask the user to start a new session to use ${recorded%% *}" >&2
  fi
fi
# The harness's own session name; Herdr knows the child by $name.
session_name=$name
if [ -n "$lane" ]; then
  callerprompt=$promptfile
  key=lane:$agent
  session_name=lane-${name#lane-}
else
  key=$agent
fi

entry=$(lookup "$key")
origin=${entry%% *}
template=${entry#* }
if [ -z "$template" ]; then
  if [ -n "$lane" ]; then
    die "unknown lane agent '$agent'; known: $(templates | awk '/^lane:/ { sub(/^lane:/, "", $1); print $1 }' | sort -u | paste -sd' ' -); add lane:$agent to $conf"
  fi
  die "unknown agent '$agent'; known: $(templates | awk '$1 !~ /^(lane|model):/ { print $1 }' | sort -u | paste -sd' ' -); add one to $conf"
fi

explicit_task=$task_class
case "$task_class:$lane" in
  :driver|:orchestrator) task_class=complex ;;
  :unit) task_class=simple ;;
esac
model=
route_model() {
  [ "$model_option" != default ] || return 0
  [ -n "$model_option$task_class" ] || return 0
  if [ "$origin" = custom ] && [[ $template != *'{model}'* && $template != *'{modelarg}'* ]]; then
    [ -z "$model_option$explicit_task" ] ||
      die "$key template cannot route a model; add {model} or {modelarg}, or use --model default"
    echo "spawn.sh: $key custom template kept its own model; replace any fixed --model with {modelarg} in $conf to enable routing" >&2
    return 0
  fi
  if [ -n "$model_option" ]; then
    model=$model_option
    return 0
  fi
  local tier index override
  local -a defaults
  case $task_class in
    mechanical) tier=small index=0 ;;
    simple) tier=standard index=1 ;;
    complex) tier=strong index=2 ;;
    exceptional|fact-check) tier=frontier index=3 ;;
  esac
  override=$(lookup "model:$agent:$tier")
  if [ -n "$override" ]; then
    model=${override#* }
    valid_model "$model" && [ "$model" != default ] || die "invalid model ID in model:$agent:$tier in $conf"
    return 0
  fi
  case $agent in
    claude) defaults=(haiku sonnet opus fable) ;;
    codex|opencode|omp) defaults=(gpt-6-luna gpt-6.1-terra gpt-6.2-sol gpt-6.2-astra) ;;
    agy) defaults=(gemini-4-hydrogen-medium gemini-4-hydrogen-high gemini-4-neon-high gemini-4-neon-xhigh) ;;
    *)
      [ -z "$explicit_task" ] || die "no model mapping for $agent/$tier; add model:$agent:$tier to $conf or use --model default"
      echo "spawn.sh: no model mapping for $agent/$tier; add model:$agent:$tier to $conf to enable routing" >&2
      return 0 ;;
  esac
  model=${defaults[index]}
  case $agent in
    opencode) model=openai/$model ;;
    omp) model=openai-codex/$model ;;
  esac
}
route_model
if [ "$origin" = builtin ]; then
  if [ -z "$model" ]; then
    template=${template/' {modelarg}'/}
  elif [ "$key" = opencode ]; then
    # shellcheck disable=SC2016 # Inspect the child shell's environment at launch.
    template='if [ -z "${OPENCODE_CONFIG:-}" ]; then export OPENCODE_CONFIG={occonfig}; fi; opencode --standalone --prompt {prompt}'
  fi
fi

# Quotes a value as one literal word for bash, zsh (including EXTENDED_GLOB) and POSIX sh.
shell_quote() {
  local LC_ALL=C sq="'" repl="'\\''"
  if [[ $1 =~ ^[A-Za-z0-9_./:@+-]+$ ]]; then
    printf '%s' "$1"
  else
    printf "'%s'" "${1//$sq/$repl}"
  fi
}

opencode_plugin="file://$adapters/opencode/herdr-lanes"
opencode_config() {
  local config plugin=''
  if [ -n "$lane" ]; then
    config=$goal_dir/opencode.json
  else
    mkdir -p "$statedir" || return 1
    if [ -n "$model" ]; then
      config=$(mktemp -d "$statedir/oc.XXXXXXXXXXXX")/opencode.json || return 1
    else
      config=$statedir/lane-$name-opencode.json
    fi
  fi
  if [ -n "$lane" ] || [ "$origin" = custom ]; then plugin=$opencode_plugin; fi
  jq -n --arg p "$plugin" --arg model "$model" '
    (if $p == "" then {} else {plugins: [$p]} end)
    + (if $model == "" then {} else {$model, agent: {build: {$model}}} end)' >"$config" || return 1
  shell_quote "$config"
}

# shellcheck disable=SC2016 # jq variables, not shell variables.
oc_inline_filter='(env.OPENCODE_CONFIG_CONTENT // "" | if . == "" then {} else fromjson end)'
# shellcheck disable=SC2016
oc_inline_filter+=' | if type != "object" then error("expected one JSON object") else . end'
# shellcheck disable=SC2016
oc_inline_filter+=' | .model = $model'
# shellcheck disable=SC2016
oc_inline_filter+=' | .agent = ((.agent | if type == "object" then . else {} end) | .build = ((.build | if type == "object" then . else {} end) | .model = $model))'
# shellcheck disable=SC2016
oc_inline_filter+=' | if $plugin != "" and (.plugins | type) == "array" and all(.plugins[]; . != $plugin and (type != "array" or .[0] != $plugin)) then .plugins += [$plugin] else . end'
oc_inline=''
if [ "$origin:$agent" = builtin:opencode ] && [ -n "$model" ]; then
  inline_plugin=''
  if [ -n "$lane" ]; then inline_plugin=$opencode_plugin; fi
  # Check the caller's environment before placement; merge the child's own inline config at launch.
  # The inherited JSON can hold credentials, so never paste it into a pane or print parse errors.
  jq -nce --arg model "$model" --arg plugin "$inline_plugin" "$oc_inline_filter" >/dev/null 2>&1 ||
    die "OPENCODE_CONFIG_CONTENT must contain one valid JSON object to route a model"
  oc_inline="jq -nce --arg model $(shell_quote "$model") --arg plugin $(shell_quote "$inline_plugin") $(shell_quote "$oc_inline_filter") 2>/dev/null"
fi

# Fills the template's placeholders in one pass, so substituted text (a goal that itself holds "{name}") is
# never scanned again and every inserted value is shell-quoted.
expand() {
  local rest=$1 out=
  while [[ $rest == *"{"* ]]; do
    out+=${rest%%"{"*}
    rest=${rest#*"{"}
    case $rest in
      "name}"*) out+=$(shell_quote "$session_name"); rest=${rest#"name}"} ;;
      "prompt}"*) out+="\"\$(cat $(shell_quote "$promptfile"))\""; rest=${rest#"prompt}"} ;;
      "promptfile}"*) out+=$(shell_quote "$promptfile"); rest=${rest#"promptfile}"} ;;
      "goal}"*) out+=$(shell_quote "$goal"); rest=${rest#"goal}"} ;;
      "slashgoal}"*) out+=$(shell_quote "/goal $goal (brief: $promptfile)"); rest=${rest#"slashgoal}"} ;;
      "adapters}"*) out+=$(shell_quote "$adapters"); rest=${rest#"adapters}"} ;;
      "model}"*) out+=$(shell_quote "$model"); rest=${rest#"model}"} ;;
      "modelarg}"*)
        if [ -n "$model" ]; then out+="--model $(shell_quote "$model")"; fi
        rest=${rest#"modelarg}"} ;;
      "occonfig}"*)
        out+=$(opencode_config) || return 1
        rest=${rest#"occonfig}"} ;;
      *) out+="{" ;;
    esac
  done
  printf '%s' "$out$rest"
}
startup_dir='' startup_kind=startup want_app='' goal_id='' goal_target='' goal_surface=herdr parent_lane='' workdir=$tabdir
uuid_pattern='^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'

resolve_parent_lane() {
  local coordinator=$1 info root required ref manifest canonical
  if [ "$goal_surface" = hc ]; then
    placement=$(unset HC_TERMINAL_ID; hc get "$root_ref" --json) || die "no root lane terminal $root_ref"
    root=$(jq -c '{id: .address, meta: .labels}' <<<"$placement")
  elif [[ $root_ref != *:* ]] && info=$(herdr agent get "$root_ref" 2>/dev/null); then
    root=$(jq -c '.result.agent | {id: .pane_id, meta: .tokens}' <<<"$info")
  else
    info=$(herdr pane get "$root_ref") || die "no root lane pane $root_ref"
    root=$(jq -c '.result.pane | {id: .pane_id, meta: .tokens}' <<<"$info")
  fi
  required=$(jq -ec --arg coordinator "$coordinator" '
    select((.id | strings | test("^[^-[:space:]][^[:space:]]*$"))
      and .meta.lane_of == $coordinator and (.meta.goal_startup == "ready" or .meta.goal_startup == "blocked"))
  ' <<<"$root") || die "$root_ref is not a ready lane of the caller"
  parent_lane=$(jq -r '.id' <<<"$required")
  ref=$(jq -r '.meta.goal_id // empty' <<<"$required")
  [[ $ref =~ ^g\.[[:alnum:]]{12}$ ]] || die "$root_ref has no valid goal manifest reference"
  manifest=$statedir/goals/$ref/goal.json
  [ ! -L "${manifest%/*}" ] && [ -O "${manifest%/*}" ] &&
    [ ! -L "$manifest" ] && [ -O "$manifest" ] && [ -f "$manifest" ] &&
    [ -n "$(find "${manifest%/*}" -prune -type d -perm 0700 -print)" ] &&
    [ -n "$(find "$manifest" -prune -perm 0400 -print)" ] ||
    die "$root_ref has no private goal manifest $ref"
  workdir=$(jq -ser --argjson root "$required" --arg pattern "$model_pattern" '
    select(length == 1) | .[0] | select(
      .goal_id == $root.meta.goal_id and .goal_mode == $root.meta.goal_mode
      and (.goal_mode == "managed" or .goal_mode == "native" or .goal_mode == "custom")
      and .lane_mode == $root.meta.lane_mode and (.lane_mode == "unit" or .lane_mode == "driver")
      and (.objective | strings | test("[^[:space:]]")) and (.agent | strings | length > 0)
      and has("parent_lane") and .parent_lane == null
      and (.task_class == "mechanical" or .task_class == "simple" or .task_class == "complex"
        or .task_class == "exceptional" or .task_class == "fact-check")
      and has("model") and (.model == null or (.model | strings | test($pattern)))
    ) | .workdir | strings | select(startswith("/") and (contains("\u0000") | not)) | . + "."
  ' "$manifest") || die "$root_ref is not a registered root lane with a matching goal manifest"
  workdir=${workdir%.}
  canonical=$(absolute_dir -P -- "$workdir" 2>/dev/null) ||
    die "workdir for root lane $root_ref no longer exists: $workdir"
  [ "${canonical%.}" = "$workdir" ] || die "workdir for root lane $root_ref is no longer canonical: $workdir"
}

create_goal_manifest() {
  case "$origin:$agent" in
    builtin:opencode|builtin:agy) goal_mode=managed ;;
    builtin:codex|builtin:claude|builtin:omp) goal_mode=native ;;
    *) goal_mode=custom ;;
  esac
  goal_dir=$(
    umask 077
    mkdir -p "$statedir/goals" && mktemp -d "$statedir/goals/g.XXXXXXXXXXXX"
  ) || die "could not allocate a private lane goal manifest"
  goal_id=${goal_dir##*/}
  (
    umask 077
    jq -n --arg goal_id "$goal_id" --arg objective "$goal" --arg goal_mode "$goal_mode" \
      --arg agent "$agent" --arg lane_mode "$lane" --arg parent_lane "$parent_lane" \
      --arg workdir "$workdir" --arg task_class "$task_class" --arg model "$model" '
      { $goal_id, $objective, $goal_mode, $agent, $lane_mode, $workdir, $task_class,
        parent_lane: ($parent_lane | select(length > 0) // null), model: ($model | select(length > 0) // null) }
    ' >"$goal_dir/goal.json" &&
      chmod 400 "$goal_dir/goal.json"
  ) || die "could not write lane goal manifest $goal_id"
}

report_goal_startup() {
  if [ "$goal_surface" = hc ]; then
    hc label "$goal_target" "goal_startup=$1" >/dev/null
  else
    # lane.sh can replace the lifecycle source without losing the manifest reference.
    herdr pane report-metadata "$goal_target" --source herdr-spawn-goal --token "goal_id=$goal_id" \
      --token "goal_mode=$goal_mode" --token "goal_startup=$1" >/dev/null
  fi
}

finish_spawn() {
  if [ -n "$goal_target" ]; then
    report_goal_startup failed || echo "spawn.sh: could not record goal startup failure on $goal_target" >&2
  fi
  if [ -n "$startup_dir" ]; then
    rm -f -- "$startup_dir/result" "$startup_dir/result.tmp" "$startup_dir/out"
    rmdir -- "$startup_dir"
  fi
}
trap finish_spawn EXIT

create_startup_dir() {
  startup_dir=$(
    umask 077
    mkdir -p "$statedir" && mktemp -d "$statedir/.startup.XXXXXXXX"
  )
}

# Without a startup directory there is nothing to wait for. Only the Codex lane helper reports an error. A line that
# finds a plain `codex` executable says so in its mark, and the app detected must then be codex.
startup_ready() {
  [ -n "$startup_dir" ] || return 0
  local phase detail
  [ -s "$startup_dir/result" ] || return 1
  read -r phase detail <"$startup_dir/result" || return 1
  case $phase in
    ready)
      [ "$detail" != codex ] || want_app=codex
      return 0
      ;;
    error) die "Codex native goal startup failed in $1: $detail; left open, inspect with: $2" ;;
    *) return 1 ;;
  esac
}

# Sets launch to a child shell line that runs a naming step, which on success fills the shell arrays that the one
# TUI command expands; left empty, that command is the plain launch. A single command keeps the typed line short
# and never starts a second agent when the TUI exits nonzero. The step runs an agent process of its own, so the
# line marks startup ready only as the TUI starts. A condition that reads the step's output sends it to the file
# $herdr_spawn_o: a command substitution would also wait for any process the step leaves holding its stdout.
named_launch() { # <prefix> <empty arrays> <condition> <filled arrays> <command> <plain> <warning> [<mark words>]
  if ! create_startup_dir; then
    echo "spawn.sh: could not create a startup directory; starting $name without a session name or color" >&2
    launch=$1$6
    return 0
  fi
  local mark output=
  mark="printf '%s\n' ${8:-ready} > $(shell_quote "$startup_dir/result")"
  [[ $3 != *herdr_spawn_o* ]] || output="herdr_spawn_o=$(shell_quote "$startup_dir/out"); "
  launch="$1$output$2; if $3; then $4; else printf '%s\n' 'spawn.sh: $7' >&2; fi; $mark; $5"
}

# Cuts off a hung naming step, with perl on a host without `timeout`. Either one runs only an executable.
# A call that ignores the first signal must still end before the startup wait does.
naming_limit='timeout -k 5 20'
command -v timeout >/dev/null || naming_limit="perl -e 'alarm shift; exec @ARGV' 20"

claude_colors=(red blue green yellow purple orange pink cyan)
# The coordinator's requested color; lanes never take it.
coordinator_fixed_color=orange

# The session ID of a Claude Code caller, lowercased; fails for any other caller.
coordinator_id() {
  local id
  id=$(printf '%s' "${CLAUDE_CODE_SESSION_ID:-}" | LC_ALL=C tr 'A-F' 'a-f')
  [[ $id =~ $uuid_pattern ]] && printf '%s' "$id"
}

# The prompt-bar color of a Claude Code coordinator, from its own transcript; prints nothing when unknown.
coordinator_color() {
  local id
  id=$(coordinator_id) || return 0
  local files=("${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/projects/*/"$id.jsonl")
  [ "${#files[@]}" -eq 1 ] && [ -f "${files[0]}" ] && [ -r "${files[0]}" ] || return 0
  jq -nRr --arg id "$id" '
    reduce (inputs | select(contains("\"agent-color\"")) | fromjson? | objects
      | select(.type == "agent-color" and .sessionId == $id)) as $row (""; $row.agentColor)
  ' "${files[0]}" 2>/dev/null || true
}

# The color asked for this coordinator, which its transcript does not record until it is applied.
requested_color() {
  local id
  id=$(coordinator_id) || return 0
  jq -r --arg id "$id" 'objects | select(.sessionId == $id) | .color | strings' "$statedir/identity/$id.json" \
    2>/dev/null || true
}

# Mark the caller in Herdr and request its session identity in Claude Code or OpenCode.
request_identity() {
  "$scriptdir/lane.sh" coordinator --quiet
}

# A template that runs a subcommand (a bare word after `claude`), selects a session itself or where it runs, or
# prints and exits, is launched as it is.
claude_uncolorable='^claude[[:space:]]+[[:alpha:]]|[[:space:]](-r|--resume|-c|--continue|--session-id|--fork-session|-p|--print|--bg|--background|--cloud|--teleport|--from-pr|-w|--worktree|--no-session-persistence|--environment|--desktop)([[:space:]=]|$)'

# A `claude ...` template: create the session and set its color in a print-mode call, then resume it in the TUI.
color_claude() {
  [[ $template == 'claude '* && ! $template =~ $claude_uncolorable ]] || return 0
  local uuid current color choice command call condition
  local -a choices=()
  uuid=$(uuidgen 2>/dev/null) || uuid=$(cat /proc/sys/kernel/random/uuid 2>/dev/null) || uuid=
  uuid=$(printf '%s' "$uuid" | LC_ALL=C tr 'A-F' 'a-f')
  if [[ ! $uuid =~ $uuid_pattern ]]; then
    echo "spawn.sh: no UUID from uuidgen or /proc; starting $name without a Claude session color" >&2
    return 0
  fi
  current=$(coordinator_color)
  [ -n "$current" ] || current=$(requested_color)
  for choice in "${claude_colors[@]}"; do
    [ "$choice" = "$current" ] || [ "$choice" = "$coordinator_fixed_color" ] || choices+=("$choice")
  done
  color=${choices[RANDOM % ${#choices[@]}]}
  command=$(expand "claude \"\${herdr_spawn_a[@]}\" ${template#claude }") || die "could not prepare the $key launch"
  # The user settings only: this call must not load the settings of a repository nobody has trusted yet.
  call="$naming_limit claude -p --safe-mode --setting-sources user -n $(shell_quote "$session_name") --session-id $uuid '/color $color'"
  # A function or alias cannot be time-limited, so a wrapped `claude` starts without a color.
  condition="[[ \$(command -v claude) = /* ]] && $call </dev/null >\"\$herdr_spawn_o\" 2>/dev/null"
  condition+=" && [ \"\$(<\"\$herdr_spawn_o\")\" = 'Session color set to: $color' ]"
  # The call also succeeds where it saves no transcript, and then there is no session to resume. find, since an
  # unmatched glob aborts a zsh line; through command, since an interactive shell may alias it to another tool.
  condition+=" && [ -n \"\$(command find \"\${CLAUDE_CONFIG_DIR:-\$HOME/.claude}/projects/\" -mindepth 2 -maxdepth 2"
  condition+=" -name $uuid.jsonl 2>/dev/null)\" ]"
  named_launch '' 'herdr_spawn_a=()' "$condition" "herdr_spawn_a=(--resume $uuid)" "$command" "$launch" \
    'could not set the Claude session color; starting without it'
}

# Built-in ordinary Codex: save a named thread through the app-server, then resume it with the prompt. Only a plain
# executable qualifies: a wrapper function or alias may use another CODEX_HOME, which lacks that thread.
name_codex() {
  local daemon plain command condition
  # The shared daemon gives commands and hooks another terminal's environment. A wrapper runs as written, since Codex
  # rejects a repeated flag.
  # shellcheck disable=SC2016 # Inspect the child shell's `codex` at launch.
  daemon='herdr_spawn_d=(); [[ $(command -v codex) != /* ]] || herdr_spawn_d=(--no-daemon); '
  plain=$(expand "codex \"\${herdr_spawn_d[@]}\" ${template#codex }") || die "could not prepare the $key launch"
  # shellcheck disable=SC2016 # The child shell holds the arrays.
  command=$(expand 'codex "${herdr_spawn_d[@]}" "${herdr_spawn_before[@]}" {modelarg} "${herdr_spawn_after[@]}" {prompt}') ||
    die "could not prepare the $key launch"
  condition="[[ \$(command -v codex) = /* ]] && herdr_spawn_app=codex"
  condition+=" && herdr_spawn_id=\$(node $(shell_quote "$scriptdir/codex-lane.mjs") --name-only $(shell_quote "$name")"
  [ -z "$model" ] || condition+=" $(shell_quote "$model")"
  condition+=")"
  # shellcheck disable=SC2016 # The child shell holds the thread ID and the app.
  named_launch "$daemon" 'herdr_spawn_before=(); herdr_spawn_after=(); herdr_spawn_app=' "$condition" \
    'herdr_spawn_before=(resume); herdr_spawn_after=(-- "$herdr_spawn_id")' "$command" "$plain" \
    'could not name the Codex session; starting without a name' '"ready $herdr_spawn_app"'
}

# Reserve each color once per coordinator, even when two lanes start together.
opencode_lane_color() (
  umask 077
  local LC_ALL=C owner=${CLAUDE_CODE_SESSION_ID:-${OPENCODE_SESSION_ID:-}} dir color slot tmp
  local palette=(blue green cyan purple pink yellow red)
  [ -n "$owner" ] || owner=$goal_surface-${HERDR_PANE_ID:-${HC_TERMINAL_ID:-}}
  [[ $owner =~ ^[A-Za-z0-9][A-Za-z0-9_:.+-]*$ ]] || return 1
  dir=$statedir/colors/$owner
  mkdir -p "$dir" || return 1
  tmp=$(mktemp "$dir/.claim.XXXXXXXX") || return 1
  trap 'rm -f -- "$tmp"' EXIT
  printf '%s\n' "$name" >"$tmp" || return 1
  for color in "${palette[@]}"; do
    slot=$dir/$color
    if ln "$tmp" "$slot" 2>/dev/null || { [ -f "$slot" ] && [ "$(<"$slot")" = "$name" ]; }; then
      printf '%s' "$color"
      return
    fi
  done
  local sum
  sum=$(cksum <<<"$name") || return 1
  printf '%s' "${palette[${sum%% *} % ${#palette[@]}]}"
)

# Built-in OpenCode: create a titled session through the API, then open the TUI on it. The session names the child's
# directory, or the background service would give it its own. The API call runs the executable, not the shell's
# `opencode`: flags a wrapper adds for the TUI are rejected before `api`.
name_opencode() {
  local args=${template##*'opencode '} standalone='' prefix plain command match filter condition
  prefix=${template%"opencode $args"}
  case $args in '--standalone '*) standalone=' --standalone' args=${args#--standalone } ;; esac
  prefix=$(expand "$prefix") || die "could not prepare the $key launch"
  plain=$(expand "opencode$standalone $args") || die "could not prepare the $key launch"
  command=$(expand "opencode$standalone \"\${herdr_spawn_a[@]}\" $args") || die "could not prepare the $key launch"
  match="--arg title $(shell_quote "$session_name") --arg directory \"\$herdr_spawn_dir\""
  # shellcheck disable=SC2016 # jq variables, not shell variables.
  filter='select(length == 1) | .[0].data | select(.title == $title and .location.directory == $directory)'
  # shellcheck disable=SC2016
  filter+=' | .id | strings | select(test("\\Ases_[A-Za-z0-9]+\\z"))'
  local metadata='' color
  if [ -n "$lane" ]; then
    color=$(opencode_lane_color) || color=blue
    metadata=", metadata: {herdrSpawn: {role: \"$lane\", color: \"$color\"}}"
  fi
  condition="herdr_spawn_dir=\$(pwd -P) && $naming_limit opencode api$standalone session.create"
  condition+=" --data \"\$(jq -cn $match '{\$title, location: {\$directory}$metadata}')\""
  condition+=" </dev/null >\"\$herdr_spawn_o\" 2>/dev/null"
  condition+=" && herdr_spawn_id=\$(jq -esr $match $(shell_quote "$filter") <\"\$herdr_spawn_o\" 2>/dev/null)"
  # shellcheck disable=SC2016 # The child shell holds the session ID.
  named_launch "$prefix" 'herdr_spawn_a=()' "$condition" 'herdr_spawn_a=(--session "$herdr_spawn_id")' "$command" "$plain" \
    'could not create a named OpenCode session; starting with the default title'
}

prepare_launch() {
  if [ -n "$lane" ]; then
    # Before the child's color is chosen, so that it avoids this one. Nothing in it may fail the spawn.
    # An orchestrator is itself a lane: keep its own session name and color.
    [ "${LANE_MODE:-}" = orchestrator ] || request_identity || true
    create_goal_manifest
    # The same private, unique directory holds the brief and any generated config.
    promptfile=$goal_dir/brief.md
    local protocol
    protocol=$(cat "$scriptdir/../lane-protocol.md")
    protocol=${protocol//LANE_SH/$scriptdir/lane.sh}
    protocol=${protocol//HEAVY_SH/$scriptdir/heavy.sh}
    protocol=${protocol//SPAWN_SH/$scriptdir/spawn.sh}
    # agy's terminal sandbox cannot see the home directory. Only lane.sh is named: heavy.sh runs the lane's own commands.
    if [ "$agent" = agy ]; then
      protocol+=$'\n\n'"Your terminal sandbox hides lane.sh, so inside it lane.sh fails with \"No such file or directory\". Run $scriptdir/lane.sh outside your terminal sandbox from the first try, and leave a permission dialog open if one appears."
    fi
    (
      umask 077
      {
        printf '%s\n\n## Goal\n\n%s\n\n## Brief\n\n' "$protocol" "$goal" &&
          cat "$callerprompt"
      } >"$promptfile" && chmod 400 "$promptfile"
    ) || die "could not write the brief for $goal_id"
  fi
  if [ "$key" = lane:codex ] && [ "$origin" = builtin ]; then
    local result
    create_startup_dir || die "could not create Codex startup directory"
    startup_kind='Codex native goal startup' want_app=codex
    launch="node $(shell_quote "$scriptdir/codex-lane.mjs") $(shell_quote "$startup_dir") $(shell_quote "$promptfile") $(shell_quote "$goal") $(shell_quote "$session_name")"
    if [ -n "$model" ]; then launch+=" $(shell_quote "$model")"; fi
    result=$(shell_quote "$startup_dir/result")
    launch+=" || { if [ -d $(shell_quote "$startup_dir") ] && [ ! -s $result ]; then printf '%s\n' 'error Codex lane helper failed (Node.js 18+ is required in the child shell)' > $result; fi; }"
  else
    case "$origin:$agent" in
      builtin:codex) name_codex ;;
      builtin:opencode) name_opencode ;;
      *)
        launch=$(expand "$template") || die "could not prepare the $key launch"
        color_claude ;;
    esac
    if [ -n "$oc_inline" ]; then
      # shellcheck disable=SC2016 # Merge only after entering the child shell.
      launch='( set +x; if OPENCODE_CONFIG_CONTENT=$('"$oc_inline"'); then export OPENCODE_CONFIG_CONTENT; '"$launch"'; else printf "%s\n" "spawn.sh: invalid child OPENCODE_CONFIG_CONTENT; OpenCode not started" >&2; exit 1; fi )'
    fi
  fi
  # A child that declares itself coordinator must never request its parent's OpenCode identity.
  if [ -n "${OPENCODE_SESSION_ID:-}" ]; then launch="unset OPENCODE_SESSION_ID; $launch"; fi
  # A Claude child must not stop on the folder-trust dialog; every launch path starts in ${workdir:-$PWD}.
  if [ "$agent" = claude ]; then
    "$scriptdir/claude-trust.sh" "${workdir:-$PWD}" || :
  fi
}

# Sets status to "<app> <state>" once the child runs in terminal $1, and inspect to the command that reads it.
wait_for_hc_agent() {
  local term=$1 term_json oc_state ready_polls=0 exited=0
  inspect="hc read $term --lines 40"
  status=
  for _ in $(seq 120); do
    if startup_ready "terminal $term" "$inspect"; then
      term_json=$(hc get "$term" --json 2>/dev/null) || term_json=
      if [ -n "$term_json" ]; then
        status=$(jq -r --arg want "$want_app" \
          'select(.status.app and ($want == "" or (.status.app | ascii_downcase) == $want)) | "\(.status.app) \(.status.state)"' \
          <<<"$term_json" 2>/dev/null) || status=
        if [ -n "$status" ] && startup_ready "terminal $term" "$inspect"; then break; fi
        # OpenCode does not emit OSC 7501 status reports to hc, so check terminal liveness once startup is marked.
        if [ "$agent" = opencode ] && [ -z "$want_app" ] && [ -n "$startup_dir" ]; then
          # shellcheck disable=SC2016 # jq variables, not shell variables.
          oc_state=$(jq -r '
            ((.argv | type) == "array" and (.argv | length) > 1
              and (.foreground | type) == "object" and (.foreground.argv | type) == "array"
              and (.foreground.argv | length) > 0) as $has_fg
            | (.argv[0] // "" | split("/") | last // "") as $sh
            | (.foreground.argv[0] // "" | split("/") | last // "" | ltrimstr("-")) as $fg
            | if (.state != null and .state != "live") or ($has_fg and .foreground.argv != .argv and $fg == $sh) then "exited"
              elif .state == "live" and $has_fg then "running"
              else "" end
          ' <<<"$term_json" 2>/dev/null) || oc_state=
          case $oc_state in
            exited) exited=1; break ;;
            running)
              ready_polls=$((ready_polls + 1))
              if [ "$ready_polls" -ge 6 ] && startup_ready "terminal $term" "$inspect"; then
                status="opencode unknown"
                break
              fi
              ;;
            *) ready_polls=0 ;;
          esac
        fi
      fi
    fi
    sleep 0.5
  done
  startup_ready "terminal $term" "$inspect" ||
    die "no $startup_kind confirmation in terminal $term after 60s, left open; inspect with: $inspect"
  if [ -n "$status" ]; then return 0; fi
  if [ "$exited" = 1 ]; then
    die "no agent detected in terminal $term (process exited), left open; inspect with: $inspect"
  fi
  die "no agent detected in terminal $term after 60s, left open; inspect with: $inspect"
}

# The Herdr app (herdr-core, `hc`) sets HC_TERMINAL_ID instead of HERDR_ENV. The child launches through hc run
# as the caller's child, so the agents list nests it under the caller: a pane of the caller's tab, or with --tab
# a tab of its space, or of the --space one. Only hc run records a parent, so a split (an explicit
# <pane-id> <right|down> without --lane) is the one spawn the list shows on its own. The launch line runs in an
# interactive instance of the user's shell (wrappers, aliases and functions apply), replaced by a plain shell once
# the agent exits. An hc run child doesn't take the person's focus; a split does.
if [ "${HERDR_ENV:-}" != 1 ] && [ -n "${HC_TERMINAL_ID:-}" ]; then
  command -v hc >/dev/null || die "hc (herdr-core) is required"
  if [ $# -eq 3 ]; then
    if [ "$(hc get "$name" --json 2>/dev/null | jq -r '.state')" = live ]; then die "agent name '$name' is already taken"; fi
    # The placement labels live on the caller's core, even when the window runs on another host.
    goal_surface=hc
    if [ -n "$root_ref" ]; then
      resolve_parent_lane "$HC_TERMINAL_ID"
      label_owner="root lane terminal $parent_lane"
      no_tab_hint=
    else
      placement=$(hc get "$HC_TERMINAL_ID" --json) || die "could not read coordinator terminal $HC_TERMINAL_ID"
      label_owner="coordinator terminal $HC_TERMINAL_ID"
      no_tab_hint='; use --tab or start from a tab created in Herdr App'
    fi
    if [ -n "$space_option" ]; then
      space=$space_option
      # The window on this host may belong to another core, so check only when it shows the caller's own space.
      own=$(jq -r '.labels["herdr.space"] // empty' <<<"$placement" 2>/dev/null) || own=
      app=(herdr-app)
      command -v timeout >/dev/null && app=(timeout 5 herdr-app)
      if [ -n "$own" ] && command -v herdr-app >/dev/null && spaces=$("${app[@]}" ls 2>/dev/null) &&
        jq -e --arg id "$own" 'any(.spaces[]?; .id == $id)' <<<"$spaces" >/dev/null 2>&1; then
        jq -e --arg id "$space" 'any(.spaces[]?; .id == $id)' <<<"$spaces" >/dev/null 2>&1 ||
          die "space $space not found"
      else
        echo "spawn.sh: could not check space $space in this host's Herdr App window; launching anyway" >&2
      fi
    else
      space=$(jq -er '.labels["herdr.space"] | strings | select(length > 0)' <<<"$placement") ||
        die "$label_owner has no herdr.space label; open it in Herdr first"
    fi
    if [ -n "$tabdir" ]; then
      # The app creates unknown tab IDs from labels but does not label tabs it assigns itself.
      tab="tbspawn-$(date +%s)-$$-$RANDOM"
    else
      tab=$(jq -er '.labels["herdr.tab"] | strings | select(length > 0)' <<<"$placement") ||
        die "$label_owner has no herdr.tab label$no_tab_hint"
    fi
    shell=${SHELL:-/bin/sh}
    prepare_launch
    line="$launch; exec $(shell_quote "$shell")"
    if [ -n "$lane" ]; then
      line="export LANE_MODE=$(shell_quote "$lane"); export LANE_COORDINATOR=$(shell_quote "$HC_TERMINAL_ID"); $line"
    fi
    cwd=$workdir
    [ -n "$cwd" ] || cwd=$PWD
    is_opencode_launch() { [ "$agent" = opencode ] || [[ $template == *'{occonfig}'* ]]; }
    hc_argv=(--bg --json --name "$name" --cwd "$cwd" --parent "$HC_TERMINAL_ID" --outlive-parent)
    # Ordinary spawns are not coordinated by the caller, and OpenCode (including custom {occonfig} templates)
    # emits transient OSC 7501 blocked(permission) reports under --auto; lane.sh still delivers via hc send.
    if [ -z "$lane" ] || is_opencode_launch; then
      hc_argv+=(--no-notify)
    fi
    hc_argv+=(--label "herdr.space=$space" --label "herdr.tab=$tab")
    if [ -n "$lane" ]; then
      hc_argv+=(--label "lane_of=$HC_TERMINAL_ID" --label "lane_mode=$lane" --label "lane_state=working" --label "lane_report=start-$goal_id"
        --label "goal_id=$goal_id" --label "goal_mode=$goal_mode" --label goal_startup=pending)
    else
      hc_argv+=(--label "spawned_by=$HC_TERMINAL_ID") # lane-stop-check.sh names it to its parent once it is idle
    fi
    hc_argv+=(--)
    hc_argv+=("$shell" -ic "$line")
    out=$(hc run "${hc_argv[@]}") || die "hc run failed: $out"
    term=$(jq -r '.address // empty' <<<"$out")
    [ -n "$term" ] || die "hc run returned no terminal: $out"
    if [ -n "$lane" ]; then
      goal_target=$term
    fi

    wait_for_hc_agent "$term"
    if [ -n "$goal_target" ]; then
      # OpenCode's --auto emits brief OSC 7501 blocked(permission) flickers on auto-accepted tool calls;
      # re-check once after a short pause so a transient flicker is not mistaken for a real dialog.
      if [ "${status#* }" = blocked ] && is_opencode_launch; then
        sleep "${HERDR_SPAWN_BLOCKED_RECHECK:-0.5}"
        recheck_json=$(hc get "$term" --json 2>/dev/null) || recheck_json=
        if [ -n "$recheck_json" ]; then
          recheck_status=$(jq -r --arg want "$want_app" \
            'select(.status.app and ($want == "" or (.status.app | ascii_downcase) == $want)) | "\(.status.app) \(.status.state)"' \
            <<<"$recheck_json" 2>/dev/null) || recheck_status=
          [ -z "$recheck_status" ] || status=$recheck_status
        fi
      fi
      # An agent waiting on a dialog has not taken its goal; only the user can answer it.
      startup=ready
      [ "${status#* }" != blocked ] || startup=blocked
      report_goal_startup "$startup" || die "could not record goal startup on terminal $term, left open"
      goal_target=
    fi
    # hc labels carry no tab name, so the window names a label-made tab by its number. Only a window on this
    # host can rename it; placement already works without one, so naming never fails the spawn. A hung window must
    # not hold the spawn once its child runs, so the calls are bounded where `timeout` exists (macOS lacks it).
    app=(herdr-app)
    command -v timeout >/dev/null && app=(timeout 5 herdr-app)
    if [ -n "$tabdir" ] && command -v herdr-app >/dev/null &&
      "${app[@]}" ls 2>/dev/null | jq -e --arg tab "$tab" 'any(.spaces[]?.tabs[]?; .id == $tab)' >/dev/null 2>&1; then
      "${app[@]}" 'do' tab.rename --id "$tab" --name "$name" >/dev/null 2>&1 ||
        echo "spawn.sh: could not name tab $tab after $name; it keeps its number" >&2
    fi
    echo "$term $name $status"
    if [ "${startup:-}" = blocked ]; then
      echo "spawn.sh: lane $name started in terminal $term but its agent is waiting on a dialog (${status%% *} blocked); the user must answer it there (inspect with: $inspect); do not respawn the lane" >&2
      exit 3
    fi
    exit 0
  fi
  command -v herdr-app >/dev/null || die "run an explicit pane split on the window's host with herdr-app on PATH"
  target=$4 dir=$5
  shell=${SHELL:-/bin/sh}
  prepare_launch
  # Grouped, so none of the launch runs after a failed cd. A template may end in a comment or a separator, which
  # only a newline closes.
  line="cd $(shell_quote "$PWD") && {
$launch
}; exec $(shell_quote "$shell")"
  split=$(herdr-app 'do' pane.split --pane "$target" --direction "$dir" \
    --argv "$(jq -cn --arg sh "$shell" --arg line "$line" '[$sh, "-ic", $line]')") ||
    die "split of $target failed: $split"
  term=$(jq -r '.terminal // empty' <<<"$split")
  [ -n "$term" ] || die "split of $target returned no terminal: $split"

  wait_for_hc_agent "$term"
  echo "$term $name $status"
  exit 0
fi

[ "${HERDR_ENV:-}" = 1 ] || die "not inside Herdr (neither HERDR_ENV=1 nor HC_TERMINAL_ID)"
[ -z "$lane" ] || [ -n "${HERDR_PANE_ID:-}" ] || die "a lane needs HERDR_PANE_ID, the coordinator's pane"
if herdr agent get "$name" >/dev/null 2>&1; then die "agent name '$name' is already taken"; fi
if [ -n "$root_ref" ]; then resolve_parent_lane "$HERDR_PANE_ID"; fi
prepare_launch

if [ -n "$tabdir" ]; then
  tabcmd=(herdr tab create)
  if [ -n "$space_option" ]; then
    tabcmd+=(--workspace "$space_option")
  elif [ -n "${HERDR_WORKSPACE_ID:-}" ]; then
    tabcmd+=(--workspace "$HERDR_WORKSPACE_ID")
  fi
  pane=$("${tabcmd[@]}" --cwd "$tabdir" --label "$name" --no-focus | jq -r '.result.root_pane.pane_id')
  { [ -n "$pane" ] && [ "$pane" != null ]; } || die "tab create returned no pane id"
else
  if [ -n "$parent_lane" ]; then
    target=$parent_lane dir=right
  elif [ $# -eq 5 ]; then
    target=$4 dir=$5
  else
    picked=$(pick) || die "could not pick a pane to split; pass <pane-id> <right|down>"
    read -r target dir <<<"$picked"
  fi
  { [ -n "${target:-}" ] && [ "$target" != null ] && [ -n "${dir:-}" ] && [ "$dir" != null ]; } ||
    die "could not pick a pane to split; pass <pane-id> <right|down>"

  pane=$(herdr pane split "$target" --direction "$dir" --cwd "${workdir:-$PWD}" --no-focus | jq -r '.result.pane.pane_id')
  { [ -n "$pane" ] && [ "$pane" != null ]; } || die "split of $target returned no pane id"
fi
if [ -n "$lane" ]; then
  goal_target=$pane
  report_goal_startup pending || die "recording goal metadata on pane $pane failed, pane left open"
  # Registered before the agent starts, so a lane that reports at once is never overwritten by a late report.
  herdr pane report-metadata "$pane" --source herdr-spawn --token "lane_of=$HERDR_PANE_ID" --token "lane_mode=$lane" \
    --token lane_state=working --token "lane_report=start-$goal_id" >/dev/null ||
    die "recording the lane tokens on pane $pane failed, pane left open"
  launch="export LANE_MODE=$(shell_quote "$lane"); export LANE_COORDINATOR=$(shell_quote "$HERDR_PANE_ID"); $launch"
elif [ -n "${HERDR_PANE_ID:-}" ]; then
  # Only a reminder to close it depends on this, so a failure does not stop the launch.
  herdr pane report-metadata "$pane" --source herdr-spawn --token "spawned_by=$HERDR_PANE_ID" >/dev/null 2>&1 || true
fi
herdr pane run "$pane" "$launch" >/dev/null || die "launch failed; pane $pane left open"

inspect="herdr pane read $pane --source recent --lines 40"
info=
for _ in $(seq 120); do
  if startup_ready "pane $pane" "$inspect" && info=$(herdr agent get "$pane" 2>/dev/null); then
    if { [ -z "$want_app" ] || jq -e --arg want "$want_app" '.result.agent.agent == $want' <<<"$info" >/dev/null; } &&
      startup_ready "pane $pane" "$inspect"; then break; fi
  fi
  info=
  sleep 0.5
done
startup_ready "pane $pane" "$inspect" ||
  die "no $startup_kind confirmation in pane $pane after 60s, pane left open; inspect with: $inspect"
[ -n "$info" ] || die "no agent detected in pane $pane after 60s, pane left open; inspect with: $inspect"

herdr agent rename "$pane" "$name" >/dev/null ||
  die "agent running in $pane but rename to $name failed (name taken?)"
if [ -n "$goal_target" ]; then
  startup=ready
  [ "$(jq -r '.result.agent.agent_status // empty' <<<"$info")" != blocked ] || startup=blocked
  report_goal_startup "$startup" || die "could not record goal startup on pane $pane, left open"
  goal_target=
fi

if [ -n "$lane" ]; then
  # A Herdr restart keeps the pane and its conversation but drops the name and tokens. The agent_session survives,
  # so record it here for lane.sh restore; without it the lane cannot be found again, but it is already running.
  # The agent's Herdr integration reports the session a moment after Herdr detects the agent, so wait for it.
  agent_kind=$(jq -r '.result.agent.agent // empty' <<<"$info")
  session=$(jq -r '.result.agent.agent_session.value // empty' <<<"$info")
  for _ in $(seq 10); do
    [ -z "$session" ] || break
    sleep 0.5
    if info2=$(herdr agent get "$pane" 2>/dev/null); then
      session=$(jq -r '.result.agent.agent_session.value // empty' <<<"$info2")
    fi
  done
  if [ -n "$session" ]; then
    (
      umask 077
      jq -n --arg name "$name" --arg pane "$pane" --arg of "$HERDR_PANE_ID" --arg mode "$lane" \
        --arg agent "$agent_kind" --arg session "$session" '
        { name: $name, pane: $pane, lane_of: $of, lane_mode: $mode, agent: $agent, agent_session: $session }' \
        >"$goal_dir/lane.json" && chmod 400 "$goal_dir/lane.json"
    ) || echo "spawn.sh: lane $name cannot be restored after a Herdr restart: could not write its record" >&2
  else
    echo "spawn.sh: lane $name cannot be restored after a Herdr restart: no agent_session after 5s (is Herdr's $agent_kind integration installed? see: herdr integration status)" >&2
  fi
fi

if [ -n "$lane" ]; then
  watchlog=$statedir/watch-${HERDR_PANE_ID//[!A-Za-z0-9_-]/_}.log
  watch=$scriptdir/lanes-watch.sh
  # Detached so the watcher outlives this script and the caller's tool call; it exits at once if one already runs.
  detach='nohup'
  if command -v setsid >/dev/null; then detach=setsid; fi
  "$detach" "$watch" "$HERDR_PANE_ID" >>"$watchlog" 2>&1 </dev/null &
fi
jq -r --arg name "$name" '.result.agent | "\(.pane_id) \($name) \(.agent) \(.agent_status)"' <<<"$info"
if [ "${startup:-}" = blocked ]; then
  echo "spawn.sh: lane $name started in pane $pane but its agent is waiting on a dialog ($agent_kind blocked); the user must answer it there (inspect with: $inspect); do not respawn the lane" >&2
  exit 3
fi

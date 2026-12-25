# herdr-spawn

A skill that lets a coding agent spawn another agent session (`claude`, `codex`, `opencode`, `omp`, `agy` or any CLI you name) in a sibling [Herdr](https://herdr.dev) pane with an initial prompt, keep the tab an even grid, and coordinate with the child afterwards. The caller can be Claude Code, Codex, OpenCode, oh-my-pi or Antigravity (`agy`). It ships as a Claude Code plugin and as a plain skill folder.

An Opus coordinator in the Herdr app runs two tickets as driver lanes, each in its own tab and worktree. Each lane hands the code to a Sonnet worker and reports done to the coordinator, which checks the work:

![An Opus coordinator spawns two Opus lanes in the Herdr app; each lane runs a Sonnet worker and reports done](docs/demo.gif)

## Requirements

- Herdr 0.9.1 or newer, with the caller running inside a Herdr pane; or the Herdr app, with `hc` (herdr-core) on the caller's `PATH`. To split an explicit pane by ID in the app (without `--lane`), run the command on the window's host with `herdr-app` on `PATH`. The same `herdr-app` lets `--tab` name the new app tab after the child; without it the tab keeps its number.
- `jq`
- A bash- or zsh-compatible shell in the pane (the launch line uses `$(cat …)`)
- For built-in Codex lanes: Codex CLI 0.171.0 (native goal startup verified on this version) and Node.js 18+ on the child shell's `PATH`. Ordinary Codex launches use the same Node.js to name the session and start unnamed without it
- A Codex CLI that accepts `--no-daemon`: built-in Codex lanes pass it, and so do ordinary launches when the shell's `codex` is a plain executable (lanes verified on 0.171.0, ordinary launches on 0.172.0)
- Optional, for a Claude child's color: `uuidgen` or `/proc/sys/kernel/random/uuid` on the caller's host
- Optional, for a Claude child's color and a titled OpenCode session: `claude` or `opencode` as an executable on the child shell's `PATH`, and `timeout`, or `perl` when the caller's host has no `timeout`
- Optional, for a Claude coordinator's own name and color: Claude Code 2.1.326 or newer with mods on, and this plugin installed at 3.2.0 or newer
- Optional, for the OpenCode V2 title prefix and role indicator: OpenCode V2 (plugin setup under [Install](#install))
- Recommended: the built-in Herdr skill, which covers prompting, waiting, reading and dialogs: `npx skills add herdrdev/herdr --skill herdr -g`

## Install

Claude Code:

```bash
claude plugin marketplace add mateo-di/herdr-spawn
claude plugin install herdr-spawn@herdr-spawn
```

A Claude Code session started before a plugin update keeps the skill it loaded until it is restarted, so restart open sessions after updating. `spawn.sh` warns on stderr when it runs from a copy other than the one `installed_plugins.json` records, but only versions that contain that check can warn, so the restart is still needed.

Codex, OpenCode, oh-my-pi and Antigravity (`agy`) read the skill from a clone. One clone serves all four: clone once, then run the other commands of each harness you use.

Codex:

```bash
git clone https://github.com/mateo-di/herdr-spawn
mkdir -p ~/.codex/skills
ln -s "$PWD/herdr-spawn/skills/herdr-spawn" ~/.codex/skills/herdr-spawn
```

In the Herdr app, a Codex caller in the `workspace-write` sandbox needs `network_access = true` under `[sandbox_workspace_write]` for `hc` (without it: `cannot open core lock: Read-only file system`). `spawn.sh` also writes under `~/.local/state/herdr-spawn`, which that sandbox mounts read-only, so a lane spawn fails there unless `spawn.sh` runs outside the sandbox.

OpenCode:

```bash
git clone https://github.com/mateo-di/herdr-spawn
mkdir -p ~/.config/opencode/skills
ln -s "$PWD/herdr-spawn/skills/herdr-spawn" ~/.config/opencode/skills/herdr-spawn
```

For the optional OpenCode V2 indicator (a role badge and coordinator title prefix), OpenCode lanes load it automatically from `adapters/opencode/herdr-lanes` through its `tui.tsx`. A coordinator that does not need the server plugin can add `adapters/opencode/herdr-identity`'s absolute directory to `plugins` in `cli.json` for the indicator alone; list `adapters/opencode/herdr-lanes` in `opencode.json` and start with `opencode --standalone` for the indicator, stop checks, `session.compacted` rule re-injection (coordinators and orchestrators), and the `question` dialog guard together. Ordinary OpenCode launches are unchanged.

oh-my-pi:

```bash
git clone https://github.com/mateo-di/herdr-spawn
mkdir -p ~/.omp/agent/skills
ln -s "$PWD/herdr-spawn/skills/herdr-spawn" ~/.omp/agent/skills/herdr-spawn
```

Antigravity (`agy`):

```bash
git clone https://github.com/mateo-di/herdr-spawn
mkdir -p ~/.gemini/config/plugins ~/.gemini/config/skills
ln -s "$PWD/herdr-spawn/adapters/agy" ~/.gemini/config/plugins/herdr-spawn
ln -s "$PWD/herdr-spawn/skills/herdr-spawn" ~/.gemini/config/skills/herdr-spawn
```

The `adapters/agy` plugin holds both lanes and coordinators (stop checks, rules after compaction, and the `ask_question` dialog guard) without a per-lane template entry.

## Usage

Ask in natural language:

- "Spawn a codex session next to me to review this branch."
- "Open an opencode pane and have it write the migration tests."
- "Hand this investigation to a new claude session." (writes a handoff doc first)
- "Start three parallel workers, one per package." (writes a lanes doc first)
- "Run these two tickets as driver lanes." (one tab and worktree per ticket; visible subtasks share their ticket's tab)

## Session names and colors

Besides the Herdr name, a child gets its harness's own session name: `<name>` for an ordinary launch, and `lane-<name>` for a lane or subtask (a name that already starts with `lane-` stays as it is). The Herdr name stays `<name>`, so `lane.sh reply`, `lane.sh board` and `--subtask-of` take it without the added prefix. A failure to name or color never fails the spawn: when herdr-spawn detects it, it warns, and the child starts with its plain launch (a built-in Codex lane continues unnamed instead). The warning is one line; other messages can appear beside it, such as those of the Codex helper and app-server.

| Agent | How it is named | If that fails |
|---|---|---|
| Claude Code | `-n {name}`; a color also needs the print-mode step below | Starts without a color |
| Codex | The thread's name, saved through the app-server before the TUI resumes that thread. Ordinary launches do this only when the shell's `codex` is a plain executable, because an alias or function may use another `CODEX_HOME`. An ordinary launch starts that thread read-only, so naming never trusts the folder, and the resumed TUI handles trust and your sandbox as usual | An ordinary launch starts unnamed; a lane keeps its goal checks and continues unnamed, waiting at most 5 seconds for the name and, after a failed naming, at most 5 more for the app-server to exit |
| OpenCode | A titled session created with `opencode api session.create` (`--standalone` when the TUI uses it) in the child's physical working directory, opened with `--session` when the response has that title and directory. A lane saves its role and a color in `metadata.herdrSpawn` with the session: the first seven lane names per coordinator get distinct `blue`, `green`, `cyan`, `purple`, `pink`, `yellow`, `red`, stable by name while reserved; ordinary launches send no metadata. The API call runs the executable, so a shell wrapper's flags apply to the TUI only. A wrapper that switches OpenCode's data directory therefore gets an untitled new session, with no warning | Starts with the default title |
| oh-my-pi | The bundled `adapters/omp/herdr-spawn.ts` extension. Ordinary launches also turn auto-resume off for that launch, so an earlier session is not reopened | Starts unnamed |

Only Claude children get a prompt-bar color and `/color`; herdr-spawn sets neither for Codex, OpenCode or oh-my-pi. `spawn.sh` creates a session ID, sets `/color` on it with `claude -p --safe-mode --setting-sources user` in the child shell, and the TUI resumes that session with `--resume`. This needs the shell's `claude` to be a plain executable: a function or alias cannot be time-limited, so it starts without a color. A session whose transcript is not saved (as with `CLAUDE_CODE_SKIP_PROMPT_HISTORY=1`) starts without a color too, since there is nothing to resume: the child shell looks for it under `${CLAUDE_CONFIG_DIR:-~/.claude}/projects/` first. The color is random, never orange, and differs from the coordinator's when that is known: the coordinator is Claude Code (`CLAUDE_CODE_SESSION_ID`) and its transcript records one or, failing that, a coordinator request (below) holds one.

The optional OpenCode V2 indicator is separate from the prompt bar: it shows a role badge (`·` unit, `↳` driver/orchestrator) in the lane color saved with the session, and, from a coordinator identity request, prefixes the native title once with `coord-<repo> · ` (keeping the current title) and shows an orange `◈ coord-<repo>` above the composer. It does not set a prompt-bar color or run `/color`; Herdr names and role glyphs are unchanged.

A colored Claude child (including a custom `claude ` template that gets a color) and a named Codex child open their session by resuming it, so `SessionStart` hooks that match only `startup` do not run in them, and hooks that match `resume` do. Context a `startup` hook would add is therefore missing from the child's first request. A colored Claude child's history also begins with the `/color` command and its output. A Claude or ordinary Codex child that starts with its plain launch is a new session. A built-in Codex lane is different: it resumes its saved thread whether or not it was named.

The color call and the OpenCode API call are cut off after 20 seconds by `timeout`, which kills a call still running 5 seconds later, or by a `perl` alarm when the caller's host has no `timeout`; where the chosen one cannot run, the child starts with its plain launch. Each call writes to a file in the private startup directory, so a process it leaves running does not keep the launch waiting. The `perl` alarm signals only the process it started: a launcher's hung child can be left running, and a process that ignores the signal is not cut off.

A custom template of any agent gets a color too when it starts with `claude `, the next word does not start with a letter (as in the subcommands `claude agents` or `claude mcp`) and none of its words is `-r`, `--resume`, `-c`, `--continue`, `--session-id`, `--fork-session`, `-p`, `--print`, `--bg`, `--background`, `--cloud`, `--teleport`, `--from-pr`, `-w`, `--worktree`, `--no-session-persistence`, `--environment` or `--desktop` (also as `--flag=value`). Other custom templates run as written, and naming is up to them.

### The coordinator

A session can be declared a coordinator before its first lane, or automatically on its first lane (`--lane` or `--subtask-of`; ordinary spawns declare nothing):

- In Claude Code with the plugin and mods on: type `/coordinator` (runs when idle with no LLM turn).
- From the session itself (when asked in natural language) or in Codex, OpenCode, oh-my-pi and Antigravity (`agy`): run `scripts/lane.sh coordinator`.

Declaring a coordinator marks its Herdr terminal (`hc label <terminal> lane_role=coordinator`) or pane (`herdr pane report-metadata <pane> --source herdr-spawn-role --token lane_role=coordinator`), so other sessions and tools can read the marker, and prints a short form of the coordinator rules derived directly from `skills/herdr-spawn/SKILL.md` and `skills/herdr-spawn/lanes.md` (`lane.sh coordinator --rules`). In Claude Code, `/coordinator` injects those rules into the session's context immediately, and a `SessionStart` (`compact|resume`) hook (`hooks/coordinator-context.sh`) re-injects them after compaction or resume (and refreshes `lane_role=coordinator` on resume) for any declared coordinator session. Antigravity's `adapters/agy` plugin (`SessionStart`/`PreInvocation` via `coordinator-context.sh`) and OpenCode's `adapters/opencode/herdr-lanes` (`session.compacted`/`context`) re-inject them after compaction for declared coordinators and orchestrator lanes. These hooks also give an orchestrator lane (`LANE_MODE=orchestrator`) the rules plus a short orchestrator reminder, without declaring it a coordinator, renaming it or recoloring it.

In Claude Code, declaration also requests the session name `coord-<repo>`, after the main repository of the caller's directory (the directory's own name outside git), and a color: the one its transcript records if `/color` takes it, otherwise orange. Lane children avoid orange and the coordinator's color as described above. In OpenCode inside Herdr, with a valid `OPENCODE_SESSION_ID` (`ses_[A-Za-z0-9]+`) and no Claude session ID or `LANE_MODE`, declaration writes the identity request `{sessionId, name: "coord-<repo>", color: "orange", done: false}` for the optional TUI indicator. Other harnesses get the Herdr marker and rules only; only Claude Code has native `/rename` and `/color` applied for it.

Only the session itself can apply its name and color, so the plugin's mod (`hooks/coordinator-identity.mjs`) does it once the session is idle — right after `/coordinator`, or when the current turn ends — running `/rename` and `/color` only for what the session does not have yet; a title Claude Code generates on its own does not count as a name. A request made during a turn is applied after the turn ends (after an interrupted turn, Esc, it was observed still pending), and an unsent draft is left alone.

The `/coordinator` command and automatic name/color need Claude Code 2.1.326 or newer with mods on and this plugin installed; the plain skill folder has no mod. Claude Code 2.1.200 was tested to ignore the mod and still load the plugin's hooks (including `hooks/coordinator-context.sh`). On 2.1.332, installing or updating the plugin (`claude plugin install` or `update`, and the `/plugin` screen) asked for no approval specific to the mod, only the generic plugin trust warning. A session that is already running gets the mod after the plugin is updated and the session reloads its plugins or restarts.

The request is `herdr-spawn/identity/<session-id>.json` in the state directory (`${XDG_STATE_HOME:-~/.local/state}`), a private file that `lane.sh coordinator` (called directly, by `/coordinator`, or by `spawn.sh`, including a first lane) writes once per session; the Claude mod or the OpenCode TUI plugin marks it `done`. For a Claude Code coordinator, until then each declaration or lane spawn prints the requested name and color on stderr; the coordinator cannot tell from inside whether the mod will run, so it tells you once: if the session's name and color have not changed when the turn ends, you can type `/rename <name>` and `/color <color>`, whichever it lacks. A request that cannot be written or read warns in one line; in Claude Code the coordinator tells you that you can type `/rename` and `/color` to set the session's name and color, and it never fails a lane spawn. An OpenCode coordinator's request is read by the optional TUI plugin, which prefixes the native title once and then marks it `done`; it does not set a prompt-bar color.

## Lanes

A root lane gets a worktree and a new tab of its own:

```bash
spawn.sh --tab /path/to/worktree --lane driver --goal 'Land the migration with verified tests' claude migration root.md
spawn.sh --subtask-of migration --goal 'Add migration test cases' --task simple codex migration-tests tests.md
spawn.sh --subtask-of migration --goal 'Check claims against upstream docs' --task fact-check opencode migration-check check.md
spawn.sh --tab /path/to/worktree --lane orchestrator --goal 'Deliver the migration end to end' claude migration-orch orch.md
```

`--lane` requires `--tab`; it opens a new tab labelled with the lane name without taking focus. `unit` executes one unit, reviewed by the caller; `driver` owns the overall result and integrates it. `orchestrator` coordinates its own unit/driver lanes for one deliverable and reports one integrated, verified result to the main session (it escalates only what needs the human); a lane cannot start an orchestrator, so layers are at most main → orchestrator → workers. A subtask is a `unit` in a separate pane in the root's tab, in the root's original workdir. The original coordinator starts and receives reports from all panes; the root is a placement target, not a new reporting parent. `--subtask-of` accepts a ready, registered root lane's name, pane ID, or hc terminal ID and cannot be combined with `--tab`, `--lane`, `--space`, or an explicit split. `--space <id>` (with `--tab` only) opens that tab in another space (app) or workspace (TUI); in the app it is checked against this host's herdr-app window when that window shows the caller. Nested subtasks are rejected, and `--subtask-of` roots stay `unit` or `driver`.

Upgrading from 1.x: pass `--tab <worktree>` to existing root lane commands. Older lanes keep running, but only roots started with 2.x can host `--subtask-of` panes.

Classify each pane independently. Run work in parallel only when scopes do not overlap and neither task needs the other's result. Serialize writers to shared files or state, and start dependent panes only when their inputs are ready. Do not assign a visible subtask to an invisible background agent as well.

In the Herdr app, `hc` gives a root lane a new tab ID in the coordinator's space, or the one `--space` names. For subtasks it uses the root's `herdr.space` and `herdr.tab` labels, but still uses the original coordinator as `hc --parent`. No GUI command is needed to place the child, even when the window is on another machine. `spawn.sh` then names the new tab after the child with `herdr-app` when `herdr-app` on the same host shows that tab; otherwise the tab keeps its number. `lane.sh done|escalate|milestone` sends the notice straight to the coordinator with `hc send` (tagged `<hc from="tN name">`); if the coordinator is busy (`working` in mid-turn, or `blocked` with a dialog open), it keeps the new labels, queues the notice in the state dir, and a detached deliverer (`scripts/lanes-deliver.sh`) drops stale notices and sends the rest as one message, joined with ` | ` and tagged with the first notice's lane, once the coordinator is idle or done. `hc` itself notes non-OpenCode lanes that are blocked, error or exit (ordinary spawns and OpenCode/`{occonfig}` launches pass `--no-notify`, while `lane.sh` and the stop hook still deliver via `hc send`), a lane that stops without reporting gets a stopped notice from the stop hook, and the stalled notice is TUI-only. With two or more live lanes, `lane.sh done` also waits `HERDR_SPAWN_DONE_COALESCE_SEC` seconds of quiet (default `3`, `0` disables) so near-simultaneous `done` bursts coalesce into one `hc send`; single-lane runs, `escalate` and `milestone` send immediately when idle. In the app, `hc ls` and `hc get <lane>` show lanes and their `lane_*` labels.

herdr-spawn only writes these labels; the role glyphs in Herdr App tab titles come from the [agent-names mod](https://github.com/mdiloreto/herdr-agent-names), which herdr-glass ships. Per terminal, `·` marks a unit lane (`lane_mode=unit`), `↳` a driver lane (`lane_mode=driver`, or any other terminal with `lane_of` or a parent) and `◈` a coordinator (a terminal that is not itself a lane, and that other terminals name in `lane_of` or as their `hc --parent`, or whose session title says coordinator). A tab takes the highest of its panes' roles (`◈`, then `↳`, then `·`), followed by a short Title Case summary that writes PR numbers as `PR#123` and ticket IDs in capitals, such as `SC-123`. Without the mod, a lane's tab keeps the name `spawn.sh` gave it, or its number.

Both `--lane` and `--subtask-of` require a non-blank `--goal`. `spawn.sh` exports `LANE_MODE` and `LANE_COORDINATOR` and writes the lane protocol, goal, and caller's brief to `brief.md` in that launch's private `herdr-spawn/goals/<goal_id>/` state directory. Any generated OpenCode lane config lives there too, so reusing a lane name cannot overwrite either file.

The built-in Codex lane starts a new saved thread from the child shell, sets and reads back an active native goal through the Codex app-server, then resumes **that thread** in the pane. The objective is your `--goal` with an instruction to read the absolute path of the composed brief. Codex starts a native goal turn on resume; no positional `/goal` prompt is sent. If goals are disabled in Codex, the goal cannot be verified, or the TUI does not begin pursuing it, startup reports an error and leaves the pane open for inspection. This does not change the coordinator's goal. To set a goal in its own thread, a Codex coordinator can use `create_goal` when explicitly directed by the user, or the user can enter `/goal` in that TUI.

Inspect a lane's original objective and current status with `scripts/lane.sh goal <lane-name|pane-or-terminal>`. It prints JSON and does not send messages or change the lane. Spawn saves the exact `--goal` text in a private, write-once manifest under `herdr-spawn/goals/` in the state directory. Each launch gets a new `goal_id`, even if a lane name is reused; pane tokens and hc labels contain no objective text. Older lanes without a manifest still support the original commands, but `goal` reports that no manifest is available.

```json
{
  "goal_id": "g.AbCdEf012345",
  "objective": "Run the migration tests.\nDone when the results are recorded.",
  "goal_mode": "managed",
  "agent": "opencode",
  "lane_mode": "unit",
  "parent_lane": null,
  "workdir": "/path/to/worktree",
  "task_class": "simple",
  "model": "openai/gpt-6.1-terra",
  "goal_startup": "ready",
  "goal_verification": "not_applicable",
  "goal_status": "active"
}
```

Built-in OpenCode and Antigravity (`agy`) are `managed`; built-in Codex, Claude, and oh-my-pi are `native`; any overridden template is `custom`. `goal_status` follows lane state (`active`, `escalated`, `done`) and can also show `pending`, `failed`, or `blocked` during startup, before the lane explicitly reports. `blocked` means the lane's agent came up waiting on a dialog (such as a folder-trust prompt) that the user must answer in its terminal or pane; `spawn.sh` then prints its usual line, leaves the lane open and exits 3. Built-in Codex verifies native goal startup before `spawn.sh` succeeds. For a Claude lane (built-in or custom `lane:claude`), `lane.sh goal` verifies at read time that the lane's own transcript under `${CLAUDE_CONFIG_DIR:-~/.claude}/projects/` recorded the `goal_status` sentinel for its brief, reporting `verified` when it did and `unverified` otherwise. For oh-my-pi and other custom templates, `goal_verification` is `unverified`: `active` describes the lane lifecycle, not proof that the harness accepted a native goal.

A lane declares its state with `scripts/lane.sh`, which sets a `lane_state` pane token (`--lane` starts it at `working`):

- In the lane: `lane.sh done "<one-line summary>" <report file>` when finished (the full report goes in the file), `lane.sh escalate "<one-line summary>" <question file>` to ask its coordinator (the full question, options and recommendation go in the file), `lane.sh working` to resume by itself, and, rarely, `lane.sh milestone "<one-line summary>" <report file>` for an important step reached: it keeps the lane `working` and the coordinator gets one notice naming the stored copy. `lane.sh` talks to herdr and copies the report file into a private per-user directory under /tmp (mode 600) before setting any state, so a lane whose sandbox cannot write /tmp (Codex read-only) cannot report done; the coordinator's notice names the stored copy, and `done`, `escalate` and `milestone` set the notice text as a `lane_note` token and the watcher announces it.
- In the coordinator: `lane.sh reply <lane> "<answer>"` sends the answer to the lane and sets it back to `working`; after a Herdr server restart, `lane.sh restore` puts back the names and tokens `spawn.sh` recorded for each TUI lane (a lane that calls `lane.sh` first restores itself).
- In the coordinator: `lane.sh close [--force] <lane>...` ends a finished lane's terminal or pane, and first those of the sessions it started itself. It also closes an ordinary session `spawn.sh` started, once it is idle after a turn. It refuses a child that is not yours, has not finished, or is still working or blocked; `--force` skips only the last two checks, for its children too. Before closing, it appends one JSON line to `${XDG_STATE_HOME:-~/.local/state}/herdr-spawn/closed.jsonl` with its address, name, agent, session, cwd and report path. `done` alone closes nothing: the coordinator may still send corrections. The worktree and branch stay as they are. To reopen the conversation, resume that session in that cwd with the agent's own command (for example `claude --resume <session>`); it comes back as an ordinary session, not a lane.
- Every report file starts with a 6-line header (`Status:`, `Done:`, `Verified:`, `Artifacts:`, `Next:`, `Needs:`), which `lane.sh board --detail` and `--json` read. Reports without it still work: the board falls back to the lane's note.
- `lane.sh board [--detail] [--tree] [--json] [<coordinator>]` prints a read-only status table (STATUS, LANE, AT, AGE, NOTE) of every lane of a coordinator, most urgent first, deriving each lane's status from its declared state and live agent status. An orchestrator's note carries a rollup of its own lanes (`[orch: ...]`), and a compact `board: <N> event(s) (...)` footer appears when the shared peer board has events, including expired ones on a child orchestrator's board. `--detail` prints STATUS, LANE, MODE, GOAL, DONE, NEXT and AGE from each lane's goal and report header, `--tree` indents an orchestrator's lanes below it (also with `--detail`), and `--json` prints one JSON object.
- Peer board (lane-to-lane without waking the coordinator): `lane.sh post <type> --ref <ref> [--to <lane>] [--ttl <s>] "<summary>" [<detail file>]` (`artifact-ready`, `dep-changed`, `resource-lock`, `resource-free`, and bounded 1-hop `fact-query` / `fact-reply`), `lane.sh events [--lane <name>] [--type <type>] [--unread] [--coordinator <id>]`, `lane.sh peers [--coordinator <id>]`, and `lane.sh wait-event --type <type> --ref <ref> [--from <lane>] [--timeout <s>]`. Events, payloads (`<= 256 KiB`, mode `0600`) and resource symlink leases live under `/tmp/herdr-spawn-board-<uid>/<coord-key>/` (`HERDR_SPAWN_BOARD_DIR`, mode `0700`). Guardrails cap each lane at `HERDR_SPAWN_PEER_BUDGET` posts (default 5; `resource-free` exempt) and deduplicate identical `(from, to, type, ref, sha256)` posts within `HERDR_SPAWN_PEER_DEDUP_SEC` seconds (default 120). `fact-query --to <lane> --ref <ref>` and its `fact-reply` are capped at 1 query + 1 reply per `(from, to, ref)` with a 5m TTL; an unanswered query escalates once to the coordinator. Targeted `dep-changed --to <lane>` and `fact-query --to <lane>` notices deliver wrapped in `[peer-data ...]` only when the live sibling is `idle` or `done` (via `lanes-deliver.sh --peer` in the app or `lanes-watch.sh` in the TUI), coalescing with ` | `, dropping superseded entries, and escalating once to the coordinator only on TTL expiry or target exit.

Lanes run heavy checks (builds, type checks, full test suites) through `scripts/heavy.sh <command>`, as the lane protocol tells them. It caps how many run at once across the machine: `HERDR_SPAWN_HEAVY_SLOTS` (default 2) is the same for every lane, and a lane that finds all slots taken waits its turn. Slots live under `/tmp/herdr-spawn-heavy-<uid>`, because a sandboxed Codex lane can write `/tmp`. A slot whose owner stopped refreshing it for two to three minutes is taken over, and if the directory cannot be used the check runs anyway with a warning. A `heavy.sh` call inside a heavy check runs at once, because its caller already holds a slot.

`--lane` also starts one `lanes-watch.sh` per coordinator pane (`lane.sh reply` starts it too if needed). It posts the queued notices into the coordinator as a prompt while the coordinator is idle, and adds `[lane <name>] stopped` (the lane is still `working` but its agent has been idle for `HERDR_SPAWN_STOP_GRACE` seconds, default 60, so it went quiet without reporting), `stalled` (working for `HERDR_SPAWN_STALL_MINUTES`, default 30, without finishing a turn; once per stretch), `blocked` (also a Herdr notification at once), `exited` (none for a lane closed with `lane.sh close`), and `lost` (the lane's pane still runs its agent but its name and tokens are gone, as after a Herdr restart; run `lane.sh restore`). The live status table:

```bash
herdr agent list | jq '.result.agents[] | select(.tokens.lane_of == env.HERDR_PANE_ID) | {name, agent, agent_status, lane_mode: .tokens.lane_mode, cwd}'
```

### Roles

The skill gives the coordinator its role: keep every lane moving to `done`, answer escalations from what the user already decided, pick the simplest reversible option when nothing does, and go to the user only for decisions that are irreversible, high-impact or never settled. The lane protocol gives each lane its role: work to the goal, report done or escalate, never stop silently, never ask the user directly.

Stop hooks enforce both roles. Each one calls `scripts/lane-stop-check.sh`, which blocks a lane's stop while it is still `working` and a coordinator's while a lane waits on its answer (an orchestrator's also while one of its lanes is blocked on a dialog it has not escalated). In Claude Code a working lane may stop while its own background work runs (a shell, a subagent, or a teammate that has not gone idle), since that work's report wakes it. After three blocks in a row it lets the stop through. When no lane is waiting on an answer, it also reminds a coordinator or orchestrator to close its own done lanes and idle spawned sessions, once per report and again after `HERDR_SPAWN_CLOSE_REMIND_MINUTES` minutes (default 60, `0` disables it). In Herdr only, and silent otherwise:

| Harness | Hook | Lanes | Coordinators |
|---|---|---|---|
| Claude Code | `hooks/hooks.json` (PreToolUse AskUserQuestion via `hooks/coordinator-ask.sh`, Stop, plus PostToolUse and TeammateIdle to track busy teammates) | with the plugin | with the plugin |
| Codex | `hooks/lane-stop.sh` | add it as a Stop hook in `~/.codex/hooks.json` | same entry |
| OpenCode | `adapters/opencode/herdr-lanes` (stop checks, compaction rule re-injection, `question` dialog guard) | loaded by the lane template | add the directory's absolute path to `plugins` in your config |
| oh-my-pi | `adapters/omp/herdr-lanes.ts` | loaded by the lane template | start it with `omp -e <path>` (it finds the check by its own path, so don't copy it) |
| Antigravity (`agy`) | `adapters/agy` plugin (`Stop` via `lane-stop.sh`, `PreToolUse:ask_question` via `coordinator-ask.sh`, `SessionStart`/`PreInvocation` compaction-aware rule injection via `coordinator-context.sh`) | with the plugin | with the plugin |

In Claude Code, `hooks/coordinator-ask.sh` denies AskUserQuestion while one of the coordinator's lanes is working or escalated, because an open dialog blocks every lane notice; the coordinator asks in plain text instead. It also denies an orchestrator lane (`LANE_MODE=orchestrator`) immediately, telling it to use `lane.sh escalate` instead of asking the human directly. Antigravity's `coordinator-ask.sh` and OpenCode's `herdr-lanes` apply the same guards (`ask_question` / `question`).

The Codex entry in `~/.codex/hooks.json`, with the path of your clone (merge it with any hooks already there):

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "/absolute/path/to/herdr-spawn/hooks/lane-stop.sh", "timeout": 30 }
        ]
      }
    ]
  }
}
```

Codex asks you to review a new hook at its next start, and the hook does not run until you trust it. A lane started before that fails goal startup on the review prompt.

Start a Codex coordinator with `codex --no-daemon`, and an OpenCode coordinator with `opencode --standalone` in addition to the `plugins` entry. Without these flags both attach to a shared server, which another terminal may have started. Codex commands and hooks then see that terminal instead of yours, so your lanes report to it; the OpenCode plugin sees it, so your coordinator is not held (both observed in the Herdr app).

## Coordination

Lanes and subtasks coordinate only through `lane.sh`. For ordinary children, a Claude Code caller with a `claude` child talks to it through SendMessage in both directions. For a `claude` child, `spawn.sh` first marks the start folder's repository as trusted in Claude Code, so later sessions there apply that repo's project MCP servers and allow rules without a prompt. Every other pair uses Herdr (`herdr agent prompt`, `wait`, `read`), as described by the built-in `herdr` skill, or in the Herdr app herdr-core (`hc send`, `wait`, `read`). A child that shows an approval or startup dialog waits for the user to answer it in its pane.

## Configuration

`spawn.sh` launches each agent from a template, with these built-in defaults:

| Agent | Template |
|---|---|
| `claude` | `claude -n {name} {prompt}`, with `--resume <id>` of the colored session |
| `codex` | `codex {prompt}`, or `codex resume` of the named thread with `{prompt}`; adds `--no-daemon` when the shell's `codex` is a plain executable |
| `opencode` | `opencode --prompt {prompt}`, with `--session <id>` of the titled session |
| `omp` | `HERDR_SPAWN_SESSION_NAME={name} omp --no-title -e {adapters}/omp/herdr-spawn.ts --config {adapters}/omp/herdr-spawn.yml {prompt}` |
| `agy` | `agy --no-server {modelarg} -i {prompt}` |

For root lanes and subtasks, the `lane:<agent>` template is used instead:

| Lane agent | Template |
|---|---|
| `lane:claude` | `claude -n {name} --append-system-prompt-file {promptfile} {slashgoal}`, with `--resume <id>` of the colored session |
| `lane:codex` | Built-in native goal adapter; resumes the saved thread with `--no-daemon` and `shell_environment_policy.inherit=all` so commands run with the child's `HERDR_*` or `HC_*` variables and `LANE_*` variables |
| `lane:opencode` | `export OPENCODE_CONFIG={occonfig}; opencode --standalone --prompt {prompt}`, with `--session <id>` of the titled session |
| `lane:omp` | `HERDR_SPAWN_SESSION_NAME={name} omp --no-title -e {adapters}/omp/herdr-spawn.ts --goal {goal} --append-system-prompt {promptfile} -e {adapters}/omp/herdr-lanes.ts` |
| `lane:agy` | `agy --no-server {modelarg} -i {prompt}` (`goal_mode=managed`) |

Override a default or add an agent in `${XDG_CONFIG_HOME:-~/.config}/herdr-spawn/agents.conf` (or the file named by `HERDR_SPAWN_CONFIG`). One entry per line, `<agent> <template>`; blank lines and full-line `#` comments are ignored. `{name}` becomes the child's name (in a `lane:` entry its session name, `lane-<name>` as [above](#session-names-and-colors), so use it only to name the session) and `{prompt}` becomes `"$(cat <prompt-file>)"`. Lane entries use the key `lane:<agent>` and also take `{promptfile}` (its absolute path), `{goal}`, `{slashgoal}` (`/goal <goal> (brief: <promptfile>)`), `{adapters}` (the repo's `adapters/` directory) and `{occonfig}` (an OpenCode config file that loads the lane plugin, written only when the template uses it); each is shell-quoted.

```
# a wrapper script
claude  my-claude-wrapper -n {name} {prompt}
# a shell alias or function works too: the pane's interactive shell resolves it
codex   my-codex-alias {prompt}
# a new agent
gemini  gemini -i {prompt}
```

The line is typed into the pane's interactive shell with `herdr pane run`, which is why wrappers, aliases and functions apply (`herdr agent start` runs the bare executable instead). In the Herdr app the new pane runs it with `$SHELL -ic`, for the same reason. The built-in Codex lane adapter uses the `codex` executable on that shell's `PATH` for both steps. To use a shell alias, function, or custom launch flow instead, set a `lane:codex` entry; that fully replaces the adapter and is responsible for naming and native goal setup. An ordinary launch through an alias or function needs no entry: it starts as `codex {prompt}`, plus a routed model, unnamed and without the `--no-daemon` that `spawn.sh` adds, so the alias or function should pass it. A custom `codex` entry runs as written, so it or the wrapper it names should pass `--no-daemon`, only once because Codex rejects a repeated flag. A `codex` script on `PATH` that already passes it needs the entry `codex codex {modelarg} {prompt}`. Codex treats a positional `/goal …` argument as ordinary text.

### Model routing

`--task <class>` selects a tier per launch. Root drivers and orchestrators default to `complex`; root units and subtasks default to `simple`. Ordinary launches without either routing flag keep their existing model. An explicit `--model <id>` wins over the task class; `--model default` opts out of routing and leaves model choice to the harness or custom launcher.

| Class | Use | Tier | Claude Code | Codex | Antigravity (`agy`) |
|---|---|---|---|---|---|
| `mechanical` | Unambiguous, repeatable work | `small` | `haiku` | `gpt-6-luna` | `gemini-4-hydrogen-medium` |
| `simple` | Bounded work with clear tests | `standard` | `sonnet` | `gpt-6.1-terra` | `gemini-4-hydrogen-high` |
| `complex` | Cross-cutting work or integration | `strong` | `opus` | `gpt-6.2-sol` | `gemini-4-neon-high` |
| `exceptional` | Especially difficult or high-stakes judgment | `frontier` | `fable` | `gpt-6.2-astra` | `gemini-4-neon-xhigh` |
| `fact-check` | Independently verify claims and sources | `frontier` | `fable` | `gpt-6.2-astra` | `gemini-4-neon-xhigh` |

OpenCode uses the Codex IDs with `openai/` prepended; oh-my-pi uses `openai-codex/`; Antigravity (`agy`) uses the Gemini IDs above, overridable with `model:agy:<tier>` in `agents.conf`. Herdr Spawn passes the selected model to the harness; it does not verify account access or pick a fallback. Built-in routed OpenCode launches use a private server and merge the selected model into the child shell's `OPENCODE_CONFIG_CONTENT` (and `{occonfig}`), setting both `.model` and `.agent.build.model` while preserving other keys so the TUI never falls back to a global or recent model; malformed inline JSON aborts the launch.

Override a tier in `agents.conf` with `model:<agent>:<tier> <id>`. Claude aliases depend on the host: on Anthropic, `sonnet` and `opus` resolve to Sonnet 5.5 and Opus 5.5; other hosts may resolve to older versions. Pin a supported ID if the version matters:

```text
model:claude:standard claude-sonnet-5-5
model:claude:strong claude-opus-5-5
model:custom:frontier vendor/model-id
lane:custom my-custom-wrapper {modelarg} --goal {goal} {prompt}
```

Custom templates receive a shell-quoted `{model}` value or an optional `{modelarg}` (`--model <id>`, or no arguments when routing is off). An explicit task or model requires a template that accepts it and, for task routing, a tier mapping. An older wrapper that hard-codes `--model` or picks it itself from `LANE_MODE` keeps its behavior for an implicit class and emits a warning. To migrate, remove the override and use the built-in template, or replace the wrapper's whole fixed or conditional `--model …` pair with `{modelarg}`. If a tool takes a different flag, use its flag with `{model}`.

## Testing lanes

Run `node --test tests/*.test.mjs` and `bash tests/spawn-hc.sh` for startup, placement, model routing, session naming, coordinator identity, and goal lifecycle checks; they use fake agent CLIs, a fake mod host for the coordinator mod and a fake `pi` for the oh-my-pi naming extension, whose tests are skipped where Node cannot import TypeScript. `spawn-hc.sh` needs `perl` and also runs launch lines under zsh when it is installed. With the Codex CLI 0.171.0 executable and util-linux `script` on `PATH`, set `TEST_REAL_CODEX=1` to also test the real app-server and TUI against a loopback model endpoint and verify that disabling goals prevents lane startup. Put the Codex executable ahead of any version-manager shim; the tests use an isolated home and synthetic credentials.

## License

MIT, see [LICENSE](LICENSE).

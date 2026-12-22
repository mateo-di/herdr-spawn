# Coordinator Identity & Behavior Design

## Problem

Today a session becomes a coordinator only when `spawn.sh --lane` writes `$XDG_STATE_HOME/herdr-spawn/identity/<session-id>.json`. There is no way to declare a coordinator before its first lane, no Herdr marker other sessions or tools can read, and coordinator rules live only in `SKILL.md`, which is unloaded until invoked and lost on compaction.

## Design choices

### 1. Declaration

- **Options**: (a) `lane.sh coordinator` CLI only; (b) a plugin skill `/herdr-spawn:coordinator` (costs an LLM turn); (c) `lane.sh coordinator` as the shared primitive plus a `/coordinator` slash command registered by `hooks/coordinator-identity.mjs` via `$.command.register` (verified in Claude Code mods API; `/coordinator` is not a built-in command).
- **Choice**: **(c)**. Typing `/coordinator` in Claude Code runs when idle with no LLM turn, invokes `lane.sh coordinator` via `$.process.run` with `$.process.hookEnv()`, injects rules into command `context`, and triggers identity right away. When the user asks in natural language (or without mods, or in another harness), the session runs `lane.sh coordinator`. `spawn.sh --lane` and `--subtask-of` call `lane.sh coordinator --quiet` so one path owns declaration.

### 2. Marker

- **Options**: (a) state file only (invisible to `hc`/`herdr` queries from other sessions); (b) `role=coordinator` label (risks colliding with user/external labels); (c) `lane_role=coordinator` on the Herdr terminal (`hc label`) or pane (`herdr pane report-metadata --source herdr-spawn-role --token lane_role=coordinator`).
- **Choice**: **(c)**. Matches the `lane_*` namespace (`lane_of`, `lane_mode`, `lane_state`). A dedicated TUI metadata source (`herdr-spawn-role`) avoids overwriting `--source herdr-spawn` or `--source herdr-spawn-goal`. Other sessions and tools can read `lane_role=coordinator` directly from Herdr.

### 3. Identity right away

- **Options**: (a) have the command call `/rename` and `/color` inline inside `command.run` (refused by Claude Code: `$.command.run` rejects inside a hook); (b) keep `identity/<session-id>.json` and schedule `whenIdle($, turn)` from `command.run` just as `session.start` and `turn.complete` already do.
- **Choice**: **(b)**. Reuses the existing mod path and preserves all of its invariants: check the transcript first, set only what the session lacks, ask at most once per command per session, never run inside an active turn, skip `-p` runs with no surfaces, and fall back to the stderr notice when mods are off.

### 4. Behavior (short rules, derived from SKILL.md and lanes.md, surviving compaction/resume)

- **Options for rule source**: (a) a separate rules file (drifts from `SKILL.md`); (b) HTML markers in `SKILL.md`; (c) extract bullet lines (`^- `) under `## Coordinating lanes` in `lanes.md` plus the quiet-by-default and plain-text-question bullets under `## Several children` in `SKILL.md` via `lane.sh coordinator --rules`.
- **Choice for source**: **(c)**. The "Coordinating lanes" bullets now live in `lanes.md` under `## Coordinating lanes` because `SKILL.md` must stay under the 20,000 characters Claude Code reloads after compaction. This keeps both files as clean Markdown with one source of truth; prose notes are skipped and every rule bullet (~600 tokens) stays in sync.
- **Options for injection & persistence**: (a) `prompt.section` with `breakPromptCache: true` (busts prompt cache, requires mods); (b) `UserPromptSubmit` on every turn (repeats rules every turn); (c) initial rules from `/coordinator` `context` (verified `CommandRunResult.context`) or `lane.sh coordinator` stdout, plus a `SessionStart` (`compact|resume`) hook `hooks/coordinator-context.sh` in `hooks/hooks.json` emitting `hookSpecificOutput.additionalContext` (verified in Claude Code Hooks reference) when `identity/<session-id>.json` matches `session_id`.
- **Choice for injection**: **(c)**. Zero prompt-cache bust, zero per-turn overhead, works after compaction and resume even without mods, ignores `/clear` and `/fork` (new `session_id`), and refreshes `lane_role=coordinator` on `resume`.

## Harness capabilities

| Harness | Declaration | Herdr marker | Name & color | Rules & compaction |
|---|---|---|---|---|
| **Claude Code** | `/coordinator` mod command (2.1.326+ with mods) or `lane.sh coordinator` | `hc label` / `herdr pane report-metadata` | Mod runs `/rename coord-<repo>` + `/color orange` right away; stderr fallback otherwise | Command `context` / stdout + `SessionStart` (`compact\|resume`) hook |
| **OpenCode** | `lane.sh coordinator` | Same (works as-is) | No prompt-bar color; `adapters/opencode/herdr-identity` / `herdr-lanes` TUI plugin prefixes the title once with `coord-<repo> · ` and shows an orange `◈ coord-<repo>` badge | `adapters/opencode/herdr-lanes` `session.compacted` + `context` hook re-injects rules (coordinators and orchestrators) and a `question` dialog guard blocks asks while lanes are active or for orchestrator lanes |
| **Codex** | `lane.sh coordinator` (needs sandbox access to `hc`/`herdr` and state dir) | Same (works as-is) | No color; running thread cannot self-rename from shell (`/rename` is manual) | Stdout on declaration; user-configured `~/.codex/hooks.json` `SessionStart` possible if keyed by pane |
| **oh-my-pi** | `lane.sh coordinator` | Same (works as-is) | No color; extension (`pi.setSessionName`) could rename on a command/event (not implemented) | Stdout on declaration; extension hook on compaction possible |
| **Antigravity (`agy`)** | `lane.sh coordinator` | `hc label` / `herdr pane report-metadata` (`lane_role=coordinator`) | No prompt-bar color (not implemented) | `adapters/agy` plugin: `SessionStart`/`PreInvocation` with compaction detection re-injects rules; `PreToolUse:ask_question` dialog guard; `Stop` hook |

## Tradeoffs & reversibility

All choices are local to the plugin and reversible: no edits to `~/.claude`, installed plugins, or `agents.conf`. Using `identity/<session-id>.json` as the coordinator declaration record keeps the schema unchanged and scopes compaction/resume re-injection strictly to the declared Claude session.

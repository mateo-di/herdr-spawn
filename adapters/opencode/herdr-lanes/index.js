// OpenCode plugin: holds a herdr-spawn lane or coordinator to its role. OpenCode has no goal or blocking stop
// hook, so after each finished run of a root session it asks lane-stop-check.sh, the check every harness shares,
// and prompts the session with its reason when it may not stop yet. The check caps itself at three prompts in a
// row. Subagent sessions are skipped: the role belongs to the session in the pane. spawn.sh's OpenCode lane
// template loads this directory through OPENCODE_CONFIG; list it under `plugins` in your own config to cover
// coordinators too.
//
// For coordinators and orchestrator lanes it also re-injects the coordinator rules after compaction through the
// context hook, and blocks user-question tools while a coordinator has active lanes (leaving asked-<pane> for
// lane-stop-check.sh) or while an orchestrator lane tries to ask the human directly.
import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scripts = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../skills/herdr-spawn/scripts");
const check = path.join(scripts, "lane-stop-check.sh");
const laneSh = path.join(scripts, "lane.sh");
const lanesOf = path.join(scripts, "lanes-of.sh");

const QUESTION_TOOLS = new Set(["question", "ask_user_question", "askuserquestion"]);
const LANE_MODES = new Set(["unit", "driver", "orchestrator"]);
const ACTIVE_STATES = new Set(["working", "escalated"]);
const ORCHESTRATOR_HEADER = `You are an orchestrator lane (LANE_MODE=orchestrator). You coordinate your own unit/driver lanes and report to your parent coordinator — NOT directly to the human.
- Never answer a child lane's approval dialog yourself (no hc keys/send or pane input): escalate it to your coordinator.
- Escalate to your coordinator only what needs the human, bundled in one decision table with recommendations.
- Report done once to your coordinator with an integrated, verified result and a compact sub-lane activity summary table.

`;

function stateDir() {
  const base = process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state");
  return path.join(base, "herdr-spawn");
}

function run(file, args = [], { timeout = 10_000, env } = {}) {
  return new Promise((resolve) =>
    execFile(file, args, { timeout, env }, (error, stdout) => resolve({ ok: !error, stdout: stdout ?? "" })),
  );
}

async function runJson(file, args, options) {
  const { stdout } = await run(file, args, options);
  try {
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

function herdrLocation() {
  if (process.env.HERDR_ENV === "1" && process.env.HERDR_PANE_ID) {
    return { mode: "tui", pane: process.env.HERDR_PANE_ID };
  }
  if (process.env.HERDR_ENV !== "1" && process.env.HC_TERMINAL_ID) {
    return { mode: "app", pane: process.env.HC_TERMINAL_ID };
  }
  return null;
}

async function herdrAgentTokens(location) {
  if (location.mode === "tui") {
    const data = await runJson("herdr", ["agent", "get", location.pane]);
    return data?.result?.agent?.tokens ?? null;
  }
  const env = { ...process.env };
  delete env.HC_TERMINAL_ID;
  const data = await runJson("hc", ["get", location.pane, "--json"], { env });
  return data?.labels ?? null;
}

async function herdrCoordinatorMarker(location) {
  if (location.mode === "tui") {
    const data = await runJson("herdr", ["pane", "get", location.pane]);
    return data?.result?.pane?.tokens?.lane_role === "coordinator";
  }
  const env = { ...process.env };
  delete env.HC_TERMINAL_ID;
  const data = await runJson("hc", ["get", location.pane, "--json"], { env });
  return data?.labels?.lane_role === "coordinator";
}

async function hasOrchestratorGoal() {
  let entries;
  try {
    entries = await readdir(path.join(stateDir(), "goals"));
  } catch {
    return false;
  }
  for (const entry of entries) {
    try {
      const raw = await readFile(path.join(stateDir(), "goals", entry, "goal.json"), "utf8");
      const manifest = JSON.parse(raw);
      if (manifest?.lane_mode === "orchestrator") return true;
    } catch {
      // Ignore unreadable or malformed manifests.
    }
  }
  return false;
}

async function isDeclaredCoordinator(sessionID) {
  if (typeof sessionID !== "string" || !/^ses_[A-Za-z0-9]+$/.test(sessionID)) return false;
  try {
    const raw = await readFile(path.join(stateDir(), "identity", `${sessionID}.json`), "utf8");
    const identity = JSON.parse(raw);
    return identity?.sessionId === sessionID;
  } catch {
    return false;
  }
}

function isOrchestratorTokens(tokens) {
  if (!tokens || typeof tokens !== "object") return false;
  if (tokens.lane_mode !== "orchestrator") return false;
  return typeof tokens.lane_of === "string" && /^[A-Za-z0-9][A-Za-z0-9_:.-]*$/.test(tokens.lane_of);
}

// "orchestrator", "coordinator" or null. An orchestrator is recognized by LANE_MODE or, without LANE_MODE,
// by its Herdr tokens. Without an orchestrator goal manifest an ordinary session pays no Herdr call for that.
async function resolveRole(sessionID) {
  if (process.env.LANE_MODE === "orchestrator") return "orchestrator";
  if (process.env.LANE_MODE) return null;
  const location = herdrLocation();
  if (location && (await hasOrchestratorGoal())) {
    const tokens = await herdrAgentTokens(location);
    if (isOrchestratorTokens(tokens)) return "orchestrator";
  }
  if (await isDeclaredCoordinator(sessionID)) return "coordinator";
  if (location && (await herdrCoordinatorMarker(location))) return "coordinator";
  return null;
}

async function coordinatorRules() {
  const { ok, stdout } = await run(laneSh, ["coordinator", "--rules"], { timeout: 10_000 });
  return ok ? stdout.trim() : "";
}

async function activeLanes(location) {
  const { stdout } = await run(lanesOf, [location.mode, location.pane], { timeout: 10_000 });
  const found = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const labels = entry?.l;
    if (!labels || typeof labels !== "object") continue;
    if (!LANE_MODES.has(labels.lane_mode) || !ACTIVE_STATES.has(labels.lane_state)) continue;
    found.push(typeof entry.shown === "string" && entry.shown ? entry.shown : "a lane");
  }
  return found;
}

async function writeAskedMarker(pane) {
  try {
    const dir = stateDir();
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, `asked-${pane.replace(/[^A-Za-z0-9_-]/g, "_")}`), "");
  } catch {
    // The stop check only uses the marker as a hint; never fail the guard on it.
  }
}

function reason() {
  return run(check).then(({ ok, stdout }) => (ok ? stdout.trim() : ""));
}

export default {
  id: "herdr-lanes",
  async setup(ctx) {
    const controller = new AbortController();
    const children = new Set();
    const pendingRules = new Set();

    if (typeof ctx.session?.hook === "function") {
      await ctx.session.hook("context", async (event) => {
        const sessionID = event?.sessionID;
        if (!pendingRules.has(sessionID) || children.has(sessionID) || !Array.isArray(event.system)) return;
        pendingRules.delete(sessionID);
        const role = await resolveRole(sessionID);
        if (!role) return;
        const rules = await coordinatorRules();
        if (!rules) return;
        const text = role === "orchestrator" ? ORCHESTRATOR_HEADER + rules : rules;
        event.system.push({ type: "text", text });
      });
    }

    if (typeof ctx.tool?.hook === "function") {
      await ctx.tool.hook("execute.before", async (event) => {
        const tool = typeof event?.tool === "string" ? event.tool.toLowerCase() : "";
        if (!QUESTION_TOOLS.has(tool)) return;
        if (event?.sessionID && children.has(event.sessionID)) return;
        const location = herdrLocation();
        if (!location) return;
        if (process.env.LANE_MODE === "orchestrator") {
          throw new Error(
            "You are an orchestrator lane. Never ask the human directly; escalate open questions to your coordinator with lane.sh escalate.",
          );
        }
        const lanes = await activeLanes(location);
        if (!lanes.length) return;
        const summary = lanes.slice(0, 5).join(", ") + (lanes.length > 5 ? ` and ${lanes.length - 5} more` : "");
        await writeAskedMarker(location.pane);
        throw new Error(
          `Lanes still active: ${summary}. A question dialog here blocks their notices until it is answered. Ask the human in plain text in your reply instead, then end your turn; the answer arrives as the next message.`,
        );
      });
    }

    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          const data = event?.data ?? {};
          const sessionID = data.sessionID;
          if (event?.type === "session.created" && data.parentID) children.add(sessionID);
          if (event?.type === "session.compacted") {
            if (typeof sessionID === "string" && sessionID && !children.has(sessionID)) pendingRules.add(sessionID);
            continue;
          }
          if (event?.type !== "session.execution.succeeded" || children.has(sessionID)) continue;
          const text = await reason();
          if (!text) continue;
          try {
            await ctx.session.prompt({ sessionID, text });
          } catch (error) {
            console.error("[herdr-lanes] prompt failed", error);
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) console.error("[herdr-lanes] event subscription failed", error);
      }
    })();

    return () => controller.abort();
  },
};

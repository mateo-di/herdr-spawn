import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const bash = execFileSync('sh', ['-c', 'command -v bash'], { encoding: 'utf8' }).trim();
const pluginDir = fileURLToPath(new URL('../adapters/agy/', import.meta.url));
const pluginJson = fileURLToPath(new URL('../adapters/agy/plugin.json', import.meta.url));
const hooksJson = fileURLToPath(new URL('../adapters/agy/hooks.json', import.meta.url));
const laneStop = fileURLToPath(new URL('../adapters/agy/hooks/lane-stop.sh', import.meta.url));
const coordinatorAsk = fileURLToPath(new URL('../adapters/agy/hooks/coordinator-ask.sh', import.meta.url));
const coordinatorContext = fileURLToPath(new URL('../adapters/agy/hooks/coordinator-context.sh', import.meta.url));

const conversationId = '11111111-2222-4333-8444-abcdefabcdef';
const ids = {
  sessionStart: { hookEventName: 'SessionStart', conversationId },
  preInvocation: (num, steps, id = conversationId) => ({
    hookEventName: 'PreInvocation', conversationId: id, invocationNum: num, initialNumSteps: steps,
  }),
};

// A fake herdr/hc pair that serves fixture data and records every call with the HC_TERMINAL_ID it saw.
const cli = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const base = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const db = JSON.parse(fs.readFileSync(process.env.AGY_MOCK, 'utf8'));
fs.appendFileSync(process.env.AGY_LOG, JSON.stringify({ base, args, term: process.env.HC_TERMINAL_ID ?? null }) + '\\n');
const out = x => console.log(JSON.stringify(x));
if (base === 'herdr') {
  if (args[0] === 'pane' && args[1] === 'get') {
    if ((db.failPaneGet || []).includes(args[2])) process.exit(1);
    out({ result: { pane: { tokens: (db.paneTokens || {})[args[2]] || {} } } });
  } else if (args[0] === 'agent' && args[1] === 'get') {
    if ((db.failAgentGet || []).includes(args[2])) process.exit(1);
    out({ result: { agent: { tokens: (db.agentTokens || {})[args[2]] || {} } } });
  } else if (args[0] === 'agent' && args[1] === 'list') {
    if (db.failAgentList) process.exit(1);
    out({ result: { agents: db.agents || [] } });
  } else process.exit(1);
} else if (base === 'hc') {
  if (args[0] === 'ls') {
    if (db.failLs) process.exit(1);
    out({ terminals: (db.terminals || []).map(t => ({ address: t.address, parent: t.parent })) });
  } else if (args[0] === 'get') {
    if ((db.failGet || []).includes(args[1])) process.exit(1);
    if ((db.garbageGet || []).includes(args[1])) { process.stdout.write('{"name":'); process.exit(0); }
    const t = (db.terminals || []).find(t => t.address === args[1]);
    if (!t) process.exit(1);
    out({ name: t.name, address: t.address, labels: t.labels || {} });
  } else process.exit(1);
} else process.exit(1);
`;

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'herdr-agy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  const log = join(root, 'cli.log');
  const db = join(root, 'db.json');
  await mkdir(bin);
  await writeFile(log, '');
  await writeFile(db, JSON.stringify({}));
  await writeFile(join(bin, 'herdr'), cli, { mode: 0o700 });
  await symlink(join(bin, 'herdr'), join(bin, 'hc'));
  const stateRoot = join(root, 'state');
  const stateDir = join(stateRoot, 'herdr-spawn');
  const env = {
    ...process.env, PATH: `${bin}:${process.env.PATH}`, AGY_MOCK: db, AGY_LOG: log,
    XDG_STATE_HOME: stateRoot, HOME: root,
  };
  for (const key of ['LANE_MODE', 'LANE_PENDING', 'LANE_COORDINATOR', 'HERDR_ENV', 'HERDR_PANE_ID', 'HC_TERMINAL_ID']) {
    delete env[key];
  }
  const run = (hook, extra = {}, input = {}) => new Promise(resolve => {
    const child = execFile(bash, [hook], { cwd: root, env: { ...env, ...extra }, timeout: 10_000 },
      (error, stdout, stderr) => resolve({ stdout, stderr, code: error ? error.code : 0, error }));
    child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  });
  const runJson = async (hook, extra, input) => {
    const result = await run(hook, extra, input);
    assert.equal(result.code, 0, result.error?.message || result.stderr);
    const lines = result.stdout.trim().split('\n');
    assert.equal(lines.length, 1, result.stdout);
    return JSON.parse(lines[0]);
  };
  return {
    root, bin, log, stateRoot, stateDir, env, run, runJson,
    setDb: value => writeFile(db, JSON.stringify(value)),
    calls: async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line)),
    clearCalls: () => writeFile(log, ''),
    marker: pane => join(stateDir, `asked-${pane.replace(/[^A-Za-z0-9_-]/g, '_')}`),
    ctxFile: id => join(stateDir, `agy-ctx-${id}.json`),
  };
}

const tui = (pane = 'coord') => ({ HERDR_ENV: '1', HERDR_PANE_ID: pane, HC_TERMINAL_ID: '' });
const app = (term = 'coord') => ({ HERDR_ENV: '0', HERDR_PANE_ID: '', HC_TERMINAL_ID: term });
const outside = { HERDR_ENV: '', HERDR_PANE_ID: '', HC_TERMINAL_ID: '' };

const coordinator = (name, state, extra = {}) => ({
  name,
  tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: state, ...extra },
});

function assertOrchestratorRules(ctx) {
  assert.match(ctx, /^You are an orchestrator lane \(LANE_MODE=orchestrator\)\. /);
  assert.match(ctx, /- Never answer a child lane's approval dialog yourself \(no hc keys\/send or pane input\): escalate it to your coordinator\./);
  assert.match(ctx, /- Escalate to your coordinator only what needs the human, bundled in one decision table with recommendations\./);
  assert.match(ctx, /- Report done once to your coordinator with an integrated, verified result and a compact sub-lane activity summary table\./);
  assert.match(ctx, /You are a herdr-spawn coordinator/);
  assert.match(ctx, /lane\.sh board/);
}

function injectedContext(output) {
  assert.deepEqual(Object.keys(output), ['injectSteps']);
  assert.equal(output.injectSteps.length, 1);
  const step = output.injectSteps[0];
  assert.deepEqual(Object.keys(step), ['systemMessage']);
  assert.deepEqual(Object.keys(step.systemMessage), ['systemMessage']);
  return step.systemMessage.systemMessage;
}

function assertDeny(output, reason) {
  assert.deepEqual(Object.keys(output), ['decision', 'reason']);
  assert.equal(output.decision, 'deny');
  if (reason !== undefined) assert.equal(output.reason, reason);
  return output.reason;
}

// ---------------------------------------------------------------------------
// Manifest & hooks.json schema
// ---------------------------------------------------------------------------

test('plugin.json matches the Herdr Spawn Antigravity manifest', async () => {
  const manifest = JSON.parse(await readFile(pluginJson, 'utf8'));
  assert.deepEqual(manifest, {
    name: 'herdr-spawn',
    displayName: 'Herdr Spawn',
    version: '1.0.0',
    description: 'Herdr pane/tab lane spawning, stop-hook enforcement, coordinator question-dialog guard, and coordinator/orchestrator rule injection for Antigravity.',
    author: { name: 'mateo-di', url: 'https://github.com/mateo-di' },
    repository: 'https://github.com/mateo-di/herdr-spawn',
  });
});

test('hooks.json matches Antigravity flat and grouped event schemas and points at executable hooks', async () => {
  const hooks = JSON.parse(await readFile(hooksJson, 'utf8'));
  assert.deepEqual(Object.keys(hooks), ['herdr-spawn']);
  const config = hooks['herdr-spawn'];
  assert.deepEqual(Object.keys(config).sort(), ['PreInvocation', 'PreToolUse', 'SessionStart', 'Stop']);

  const expected = {
    SessionStart: 'bash "${PLUGIN_ROOT:-.}/hooks/coordinator-context.sh"',
    PreInvocation: 'bash "${PLUGIN_ROOT:-.}/hooks/coordinator-context.sh"',
  };
  for (const [event, command] of Object.entries(expected)) {
    assert.equal(config[event].length, 1);
    assert.deepEqual(config[event][0], { type: 'command', command, timeout: 10 });
  }
  assert.equal(config.Stop.length, 1);
  assert.deepEqual(config.Stop[0], {
    type: 'command',
    command: 'bash "${PLUGIN_ROOT:-.}/hooks/lane-stop.sh"',
    timeout: 10,
  });

  assert.equal(config.PreToolUse.length, 1);
  assert.deepEqual(Object.keys(config.PreToolUse[0]).sort(), ['hooks', 'matcher']);
  assert.equal(config.PreToolUse[0].matcher, 'ask_question');
  assert.equal(config.PreToolUse[0].hooks.length, 1);
  assert.deepEqual(config.PreToolUse[0].hooks[0], {
    type: 'command',
    command: 'bash "${PLUGIN_ROOT:-.}/hooks/coordinator-ask.sh"',
    timeout: 10,
  });

  for (const script of ['hooks/coordinator-context.sh', 'hooks/coordinator-ask.sh', 'hooks/lane-stop.sh']) {
    await access(join(pluginDir, script), constants.X_OK);
  }
});

// ---------------------------------------------------------------------------
// lane-stop.sh (Stop)
// ---------------------------------------------------------------------------

test('lane-stop continues a working TUI lane with strict Stop JSON', async t => {
  const f = await fixture(t);
  await f.setDb({ agentTokens: { 'w1:p1': { lane_state: 'working', lane_report: 'r1' } } });
  const out = await f.runJson(laneStop, { ...tui('w1:p1'), LANE_MODE: 'unit' },
    { fullyIdle: true, terminationReason: 'NO_TOOL_CALL' });
  assert.deepEqual(Object.keys(out), ['decision', 'reason']);
  assert.equal(out.decision, 'continue');
  assert.match(out.reason, /^You are a lane and have not reported yet\./);
  assert.match(out.reason, /Run lane\.sh outside your terminal sandbox/);
});

test('lane-stop lets a working lane stop while background work is pending (fullyIdle false)', async t => {
  const f = await fixture(t);
  await f.setDb({ agentTokens: { 'w1:p1': { lane_state: 'working', lane_report: 'r1' } } });
  const env = { ...tui('w1:p1'), LANE_MODE: 'unit' };
  const pending = await f.runJson(laneStop, env, { fullyIdle: false, terminationReason: 'NO_TOOL_CALL' });
  assert.deepEqual(pending, {});
  const idle = await f.runJson(laneStop, env, { fullyIdle: true, terminationReason: 'NO_TOOL_CALL' });
  assert.equal(idle.decision, 'continue');
});

test('lane-stop never traps USER_CANCELED', async t => {
  const f = await fixture(t);
  await f.setDb({ agentTokens: { 'w1:p1': { lane_state: 'working', lane_report: 'r1' } } });
  const out = await f.runJson(laneStop, { ...tui('w1:p1'), LANE_MODE: 'unit' },
    { fullyIdle: true, terminationReason: 'USER_CANCELED' });
  assert.deepEqual(out, {});
});

test('lane-stop blocks a coordinator while an escalated TUI lane waits on its answer', async t => {
  const f = await fixture(t);
  await f.setDb({
    agentTokens: { coord: {} },
    agents: [{ name: 'esc', tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'escalated', lane_report: 'r2' } }],
  });
  const out = await f.runJson(laneStop, tui('coord'), { fullyIdle: true, terminationReason: 'NO_TOOL_CALL' });
  assert.deepEqual(Object.keys(out), ['decision', 'reason']);
  assert.equal(out.decision, 'continue');
  assert.match(out.reason, /^Lanes waiting on your answer: esc\./);
});

test('lane-stop blocks an App coordinator while a child lane is escalated', async t => {
  const f = await fixture(t);
  await f.setDb({
    terminals: [
      { address: 'coord', name: 'coord' },
      { address: 'w1:p2', parent: 'coord', name: 'esc', labels: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'escalated', lane_report: 'r1' } },
    ],
  });
  const out = await f.runJson(laneStop, app('coord'), { fullyIdle: true, terminationReason: 'NO_TOOL_CALL' });
  assert.equal(out.decision, 'continue');
  assert.match(out.reason, /^Lanes waiting on your answer: esc\./);
});

test('lane-stop lets a clean coordinator stop with {}', async t => {
  const f = await fixture(t);
  await f.setDb({ agentTokens: { coord: {} }, agents: [] });
  const out = await f.runJson(laneStop, tui('coord'), { fullyIdle: true, terminationReason: 'NO_TOOL_CALL' });
  assert.deepEqual(out, {});
});

test('lane-stop outputs {} when jq is missing', async t => {
  const f = await fixture(t);
  await f.setDb({ agentTokens: { 'w1:p1': { lane_state: 'working' } } });
  const result = await f.run(laneStop, { ...tui('w1:p1'), LANE_MODE: 'unit', PATH: '/nonexistent' },
    { fullyIdle: true, terminationReason: 'NO_TOOL_CALL' });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim()), {});
});

// ---------------------------------------------------------------------------
// coordinator-ask.sh (PreToolUse ask_question)
// ---------------------------------------------------------------------------

const askInput = { hookEventName: 'PreToolUse', toolCall: { name: 'ask_question', args: {} } };

test('coordinator-ask denies a TUI coordinator with a working lane and leaves asked-<pane>', async t => {
  const f = await fixture(t);
  await f.setDb({ agents: [coordinator('w1', 'working')] });
  const out = await f.runJson(coordinatorAsk, tui('coord'), askInput);
  assertDeny(out, 'Lanes still active: w1. A question dialog here blocks their notices until it is answered. Ask the human in plain text in your reply instead, then end your turn; the answer arrives as the next message.');
  await access(f.marker('coord'));
  assert.equal(await readFile(f.marker('coord'), 'utf8'), '');
});

test('coordinator-ask names escalated, driver and orchestrator lanes but ignores done, foreign and unknown lanes', async t => {
  const f = await fixture(t);
  await f.setDb({ agents: [
    { name: 'esc', tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'escalated' } },
    { name: 'drv', tokens: { lane_of: 'coord', lane_mode: 'driver', lane_state: 'working' } },
    { name: 'orch', tokens: { lane_of: 'coord', lane_mode: 'orchestrator', lane_state: 'working' } },
    { name: 'done', tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'done' } },
    { name: 'foreign', tokens: { lane_of: 'other', lane_mode: 'unit', lane_state: 'working' } },
    { name: 'no-mode', tokens: { lane_of: 'coord', lane_state: 'working' } },
    { name: 'unknown-mode', tokens: { lane_of: 'coord', lane_mode: 'other', lane_state: 'working' } },
  ] });
  const out = await f.runJson(coordinatorAsk, tui('coord'), askInput);
  assertDeny(out);
  assert.ok(out.reason.startsWith('Lanes still active: esc, drv, orch. '), out.reason);
  assert.doesNotMatch(out.reason, /done|foreign|no-mode|unknown-mode/);
});

test('coordinator-ask lists at most five lanes and counts the rest', async t => {
  const f = await fixture(t);
  await f.setDb({ agents: ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7'].map(name => coordinator(name, 'working')) });
  const out = await f.runJson(coordinatorAsk, tui('coord'), askInput);
  assertDeny(out);
  assert.ok(out.reason.startsWith('Lanes still active: l1, l2, l3, l4, l5 and 2 more. '), out.reason);
  assert.doesNotMatch(out.reason, /l6|l7/);
});

test('coordinator-ask denies an App coordinator with an active child lane and unsets HC_TERMINAL_ID', async t => {
  const f = await fixture(t);
  await f.setDb({ terminals: [
    { address: 'coord', name: 'coord' },
    { address: 'w1:p2', parent: 'coord', name: 'app-working', labels: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'working' } },
    { address: 'w1:p3', parent: 'coord', name: 'app-done', labels: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'done' } },
    { address: 'w2:p1', parent: 'other', name: 'foreign', labels: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'working' } },
  ] });
  const out = await f.runJson(coordinatorAsk, app('coord'), askInput);
  assertDeny(out);
  assert.ok(out.reason.startsWith('Lanes still active: app-working. '), out.reason);
  assert.doesNotMatch(out.reason, /app-done|foreign/);
  await access(f.marker('coord'));
  const calls = await f.calls();
  assert.ok(calls.length >= 3);
  for (const call of calls) {
    assert.equal(call.base, 'hc');
    assert.equal(call.term, null, JSON.stringify(call));
  }
  assert.deepEqual(calls.map(c => c.args), [
    ['ls', '--json'],
    ['get', 'w1:p2', '--json'],
    ['get', 'w1:p3', '--json'],
  ]);
});

test('coordinator-ask stays silent (no marker) when no lanes are active', async t => {
  const f = await fixture(t);
  await f.setDb({ agents: [
    coordinator('done', 'done'),
    { name: 'foreign', tokens: { lane_of: 'other', lane_mode: 'unit', lane_state: 'working' } },
    { name: 'no-mode', tokens: { lane_of: 'coord', lane_state: 'working' } },
  ] });
  const out = await f.runJson(coordinatorAsk, tui('coord'), askInput);
  assert.deepEqual(out, {});
  await assert.rejects(access(f.marker('coord')), { code: 'ENOENT' });
});

test('coordinator-ask stays silent outside Herdr, even for an orchestrator', async t => {
  const f = await fixture(t);
  await f.setDb({ agents: [coordinator('w1', 'working')] });
  for (const extra of [outside, { ...outside, LANE_MODE: 'orchestrator' }]) {
    const out = await f.runJson(coordinatorAsk, extra, askInput);
    assert.deepEqual(out, {});
  }
  assert.deepEqual(await f.calls(), []);
  await assert.rejects(access(f.marker('coord')), { code: 'ENOENT' });
  await assert.rejects(access(f.marker('orch')), { code: 'ENOENT' });
});

test('coordinator-ask always denies an orchestrator lane with the escalate message and no marker', async t => {
  const f = await fixture(t);
  await f.setDb({ agents: [coordinator('w1', 'working')] });
  const message = 'You are an orchestrator lane. Never ask the human directly; escalate open questions to your coordinator with lane.sh escalate.';
  for (const [where, pane] of [[tui('orch'), 'orch'], [app('orch'), 'orch']]) {
    const out = await f.runJson(coordinatorAsk, { ...where, LANE_MODE: 'orchestrator' }, askInput);
    assertDeny(out, message);
    await assert.rejects(access(f.marker(pane)), { code: 'ENOENT' });
  }
  assert.deepEqual(await f.calls(), []);
});

// ---------------------------------------------------------------------------
// coordinator-context.sh (SessionStart & PreInvocation)
// ---------------------------------------------------------------------------

const tuiCoordinatorDb = () => ({ paneTokens: { coord: { lane_role: 'coordinator' } } });
const appCoordinatorDb = () => ({ terminals: [{ address: 't5', name: 'coord', labels: { lane_role: 'coordinator' } }] });

function assertCoordinatorRules(ctx) {
  assert.match(ctx, /^You are a herdr-spawn coordinator/);
  assert.match(ctx, /lane\.sh board/);
  assert.doesNotMatch(ctx, /You are an orchestrator lane/);
}

test('SessionStart injects coordinator rules for a TUI coordinator and records private state', async t => {
  const f = await fixture(t);
  await f.setDb(tuiCoordinatorDb());
  const out = await f.runJson(coordinatorContext, tui('coord'), ids.sessionStart);
  assertCoordinatorRules(injectedContext(out));
  const file = f.ctxFile(conversationId);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { role: 'coordinator', steps: 0 });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(f.stateDir)).mode & 0o777, 0o700);
  const calls = await f.calls();
  assert.deepEqual(calls.map(c => [c.base, c.args]), [['herdr', ['pane', 'get', 'coord']]]);
});

test('SessionStart injects coordinator rules for an App coordinator and unsets HC_TERMINAL_ID on hc get', async t => {
  const f = await fixture(t);
  await f.setDb(appCoordinatorDb());
  const out = await f.runJson(coordinatorContext, app('t5'), ids.sessionStart);
  assertCoordinatorRules(injectedContext(out));
  const calls = await f.calls();
  assert.deepEqual(calls, [{ base: 'hc', args: ['get', 't5', '--json'], term: null }]);
});

test('PreInvocation with invocationNum > 0 exits fast with {} and zero Herdr calls', async t => {
  const f = await fixture(t);
  await f.setDb(tuiCoordinatorDb());
  for (const num of [1, 2, 10, '3']) {
    const out = await f.runJson(coordinatorContext, tui('coord'), ids.preInvocation(num, 5));
    assert.deepEqual(out, {});
  }
  assert.deepEqual(await f.calls(), []);
  await assert.rejects(access(f.ctxFile(conversationId)), { code: 'ENOENT' });
});

test('PreInvocation invocationNum 0 injects once when a session becomes coordinator mid-conversation', async t => {
  const f = await fixture(t);
  await f.setDb(tuiCoordinatorDb());
  const env = tui('coord');
  const first = await f.runJson(coordinatorContext, env, ids.preInvocation(0, 10));
  assertCoordinatorRules(injectedContext(first));
  assert.deepEqual(JSON.parse(await readFile(f.ctxFile(conversationId), 'utf8')), { role: 'coordinator', steps: 10 });

  const next = await f.runJson(coordinatorContext, env, ids.preInvocation(0, 14));
  assert.deepEqual(next, {});
  assert.deepEqual(JSON.parse(await readFile(f.ctxFile(conversationId), 'utf8')), { role: 'coordinator', steps: 14 });
});

test('PreInvocation re-injects after compaction when initialNumSteps drops', async t => {
  const f = await fixture(t);
  await f.setDb(tuiCoordinatorDb());
  const env = tui('coord');
  await f.runJson(coordinatorContext, env, ids.sessionStart);
  assert.deepEqual(await f.runJson(coordinatorContext, env, ids.preInvocation(0, 4)), {});
  assert.deepEqual(JSON.parse(await readFile(f.ctxFile(conversationId), 'utf8')), { role: 'coordinator', steps: 4 });

  const compacted = await f.runJson(coordinatorContext, env, ids.preInvocation(0, 1));
  assertCoordinatorRules(injectedContext(compacted));
  assert.deepEqual(JSON.parse(await readFile(f.ctxFile(conversationId), 'utf8')), { role: 'coordinator', steps: 1 });

  assert.deepEqual(await f.runJson(coordinatorContext, env, ids.preInvocation(0, 9)), {});
  assert.deepEqual(JSON.parse(await readFile(f.ctxFile(conversationId), 'utf8')), { role: 'coordinator', steps: 9 });
});

test('PreInvocation re-injects when the stored role changes', async t => {
  const f = await fixture(t);
  await mkdir(f.stateDir, { recursive: true });
  await writeFile(f.ctxFile(conversationId), JSON.stringify({ role: 'coordinator', steps: 5 }));
  const out = await f.runJson(coordinatorContext, { LANE_MODE: 'orchestrator', ...outside }, ids.preInvocation(0, 10));
  assertOrchestratorRules(injectedContext(out));
  assert.deepEqual(JSON.parse(await readFile(f.ctxFile(conversationId), 'utf8')), { role: 'orchestrator', steps: 10 });
  assert.deepEqual(await f.calls(), []);
});

test('LANE_MODE=orchestrator injects header plus rules without Herdr calls or identity files', async t => {
  const f = await fixture(t);
  for (const input of [ids.sessionStart, ids.preInvocation(0, 0, 'orch-pre')]) {
    const out = await f.runJson(coordinatorContext, { LANE_MODE: 'orchestrator', ...outside }, input);
    assertOrchestratorRules(injectedContext(out));
  }
  assert.deepEqual(await f.calls(), []);
  await assert.rejects(access(join(f.stateDir, 'identity')), { code: 'ENOENT' });
  assert.deepEqual(JSON.parse(await readFile(f.ctxFile(conversationId), 'utf8')), { role: 'orchestrator', steps: 0 });
  assert.deepEqual(JSON.parse(await readFile(f.ctxFile('orch-pre'), 'utf8')), { role: 'orchestrator', steps: 0 });
});

test('without LANE_MODE an orchestrator is recognized by Herdr tokens or labels only when a goal manifest exists', async t => {
  const f = await fixture(t);
  const goalDir = join(f.stateDir, 'goals', 'g.abcdefghijkl');
  await mkdir(goalDir, { recursive: true });
  await writeFile(join(goalDir, 'goal.json'), JSON.stringify({ lane_mode: 'orchestrator' }));

  const tokens = { lane_mode: 'orchestrator', lane_of: 'parent' };
  await f.setDb({
    agentTokens: { 'w1:p5': tokens },
    paneTokens: { 'w1:p5': {} },
    terminals: [{ address: 't5', name: 'orch', labels: tokens }],
  });
  const tuiOut = await f.runJson(coordinatorContext, tui('w1:p5'), ids.sessionStart);
  assertOrchestratorRules(injectedContext(tuiOut));
  const appOut = await f.runJson(coordinatorContext, app('t5'), ids.preInvocation(0, 0, 'other-conv'));
  assertOrchestratorRules(injectedContext(appOut));
  const calls = await f.calls();
  assert.deepEqual(calls.map(c => [c.base, c.args]), [
    ['herdr', ['agent', 'get', 'w1:p5']],
    ['hc', ['get', 't5', '--json']],
  ]);
  assert.equal(calls[1].term, null);
});

test('without a goal manifest the orchestrator token is not read, and invalid records fall through', async t => {
  const f = await fixture(t);
  await f.setDb({
    agentTokens: { 'w1:p5': { lane_mode: 'orchestrator', lane_of: 'parent' } },
    paneTokens: { 'w1:p5': {} },
  });
  assert.deepEqual(await f.runJson(coordinatorContext, tui('w1:p5'), ids.sessionStart), {});
  assert.deepEqual((await f.calls()).map(c => c.args), [['pane', 'get', 'w1:p5']]);

  await f.clearCalls();
  const goalDir = join(f.stateDir, 'goals', 'g.abcdefghijkl');
  await mkdir(goalDir, { recursive: true });
  await writeFile(join(goalDir, 'goal.json'), JSON.stringify({ lane_mode: 'orchestrator' }));
  const badRecords = [
    { lane_mode: 'orchestrator', lane_of: '-' },
    { lane_mode: 'orchestrator', lane_of: '' },
    { lane_mode: 'orchestrator', lane_of: 'parent\n' },
    { lane_mode: 'orchestrator', lane_of: 'parent\nextra' },
    { lane_mode: 'orchestrator\n', lane_of: 'parent' },
    { lane_mode: 'unit', lane_of: 'parent' },
  ];
  for (const [index, bad] of badRecords.entries()) {
    await f.setDb({
      agentTokens: { 'w1:p5': bad },
      paneTokens: { 'w1:p5': (bad.lane_of === 'parent' && bad.lane_mode === 'unit' ? { lane_role: 'coordinator' } : {}) },
    });
    const out = await f.runJson(coordinatorContext, tui('w1:p5'), ids.preInvocation(0, 0, `conv-bad-${index}`));
    if (bad.lane_mode === 'unit') {
      assertCoordinatorRules(injectedContext(out));
    } else {
      assert.deepEqual(out, {});
    }
  }
});

test('non-coordinator sessions and sessions outside Herdr stay silent with {}', async t => {
  const f = await fixture(t);
  await f.setDb({
    paneTokens: { coord: { lane_role: 'unit' } },
    terminals: [{ address: 't5', name: 'c', labels: { lane_role: 'unit' } }],
  });
  for (const env of [tui('coord'), app('t5'), outside]) {
    assert.deepEqual(await f.runJson(coordinatorContext, env, ids.sessionStart), {});
  }
  await f.clearCalls();
  assert.deepEqual(await f.runJson(coordinatorContext, outside, ids.preInvocation(0, 3)), {});
  assert.deepEqual(await f.calls(), []);
  for (const mode of ['unit', 'driver']) {
    const out = await f.runJson(coordinatorContext, { LANE_MODE: mode, ...tui('coord') }, ids.sessionStart);
    assert.deepEqual(out, {});
  }
  await assert.rejects(access(f.ctxFile(conversationId)), { code: 'ENOENT' });
});

test('coordinator-context rejects missing or unsafe conversationId values', async t => {
  const f = await fixture(t);
  await f.setDb(tuiCoordinatorDb());
  const bad = [
    undefined,
    '',
    '../escape',
    'a/b',
    'a..b',
    '.hidden..',
    'has space',
    'x'.repeat(129),
    'semi;colon',
  ];
  for (const id of bad) {
    const input = { ...ids.sessionStart, conversationId: id };
    if (id === undefined) delete input.conversationId;
    assert.deepEqual(await f.runJson(coordinatorContext, tui('coord'), input), {});
  }
  assert.deepEqual(await f.calls(), []);
  await assert.rejects(access(f.stateDir), { code: 'ENOENT' });
});

test('coordinator-context only accepts canonical nonnegative safe-integer step counts', async t => {
  const f = await fixture(t);
  const file = f.ctxFile(conversationId);
  await mkdir(f.stateDir, { recursive: true });
  await f.setDb(tuiCoordinatorDb());
  const badValues = ['08', '090', ' 8', '8 ', '', '1e3', '9007199254740992', '9999999999999999', -1, 1e25, 3.5, null];
  for (const value of badValues) {
    await writeFile(file, JSON.stringify({ role: 'coordinator', steps: 10 }));
    const input = { ...ids.preInvocation(0, 10), initialNumSteps: value };
    assert.deepEqual(await f.runJson(coordinatorContext, tui('coord'), input), {}, JSON.stringify(value));
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { role: 'coordinator', steps: 10 }, JSON.stringify(value));
  }
  // A canonical numeric string that is smaller than the stored count is a compaction.
  await writeFile(file, JSON.stringify({ role: 'coordinator', steps: 10 }));
  const compacted = await f.runJson(coordinatorContext, tui('coord'), { ...ids.preInvocation(0, 10), initialNumSteps: '3' });
  assertCoordinatorRules(injectedContext(compacted));
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { role: 'coordinator', steps: 3 });
});

test('hooks invoked through a symlinked plugin directory resolve shared scripts physically', async t => {
  const f = await fixture(t);
  const plugins = join(f.root, 'a', 'b', 'c', 'plugins');
  await mkdir(plugins, { recursive: true });
  const linkedPlugin = join(plugins, 'herdr-spawn');
  await symlink(pluginDir, linkedPlugin);
  await assert.rejects(access(join(f.root, 'a', 'b', 'c', 'skills')), { code: 'ENOENT' });
  const linkedHook = name => join(linkedPlugin, 'hooks', name);

  await f.setDb({
    paneTokens: { coord: { lane_role: 'coordinator' } },
    agentTokens: { 'w1:p1': { lane_state: 'working', lane_report: 'r1' } },
    agents: [{ name: 'w1', tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'working' } }],
  });

  const contextOut = await f.runJson(linkedHook('coordinator-context.sh'), tui('coord'), ids.sessionStart);
  assertCoordinatorRules(injectedContext(contextOut));

  const askOut = await f.runJson(linkedHook('coordinator-ask.sh'), tui('coord'), askInput);
  assertDeny(askOut);
  assert.ok(askOut.reason.startsWith('Lanes still active: w1. '), askOut.reason);
  await access(f.marker('coord'));

  const stopOut = await f.runJson(linkedHook('lane-stop.sh'), { ...tui('w1:p1'), LANE_MODE: 'unit' },
    { fullyIdle: true, terminationReason: 'NO_TOOL_CALL' });
  assert.equal(stopOut.decision, 'continue');
  assert.match(stopOut.reason, /^You are a lane and have not reported yet\./);
});

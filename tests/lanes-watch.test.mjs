import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const watch = fileURLToPath(new URL('../skills/herdr-spawn/scripts/lanes-watch.sh', import.meta.url));

const fakeHerdr = `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require('node:fs');
const [noun, verb] = process.argv.slice(2);
switch (noun + ' ' + verb) {
  case 'pane get':
    break;
  case 'agent get':
    console.log(JSON.stringify({ result: { agent: { agent_status: 'idle' } } }));
    break;
  case 'agent list':
    process.stdout.write(readFileSync(process.env.FAKE_AGENT_LIST, 'utf8'));
    break;
  case 'agent prompt':
    writeFileSync(process.env.FAKE_PROMPT_FILE, process.argv[5]);
    break;
  default:
    process.exit(1);
}
`;

const previous = [
  { name: 'kept', pane_id: 'w1:p2', agent: 'claude', agent_status: 'working', completion_seq: 0, mode: 'unit', state: 'working', note: null, report: null },
  { name: 'gone', pane_id: 'w1:p3', agent: 'claude', agent_status: 'working', completion_seq: 0, mode: 'unit', state: 'working', note: null, report: null },
];
// Case a: a resumed agent on w1:p2 without name or tokens, nothing on w1:p3. Case b: no agent on either pane.
const resumed = { result: { agents: [
  { pane_id: 'w1:p2', agent: 'claude', agent_status: 'idle', tokens: {} },
] } };
const none = { result: { agents: [{ pane_id: 'w1:p1', agent: 'claude', agent_status: 'idle', tokens: {} }] } };

async function waitForFile(path, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  do {
    const data = await readFile(path, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (data) return data.trim();
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${path}`);
}

async function fixture(t, agents, queued, { prev = previous, env: extraEnv = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'lanes-watch-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const herdr = join(root, 'herdr');
  await writeFile(herdr, fakeHerdr);
  await chmod(herdr, 0o700);
  const stateRoot = join(root, 'state');
  const state = join(stateRoot, 'herdr-spawn');
  await mkdir(state, { recursive: true });
  await writeFile(join(state, 'seen-coord.json'), JSON.stringify(prev));
  if (queued) await writeFile(join(state, 'queue-coord.txt'), queued);
  const agentList = join(root, 'agents.json');
  const prompt = join(root, 'prompt.txt');
  await writeFile(agentList, JSON.stringify(agents));
  const env = {
    ...process.env,
    PATH: `${root}:${process.env.PATH}`,
    XDG_STATE_HOME: stateRoot,
    HERDR_SPAWN_WATCH_INTERVAL: '1',
    FAKE_AGENT_LIST: agentList,
    FAKE_PROMPT_FILE: prompt,
    ...extraEnv,
  };
  const proc = spawn('bash', [watch, 'coord'], { cwd: root, env, stdio: 'ignore' });
  t.after(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill(); });
  return { prompt };
}

test('a lane whose pane still runs an agent is lost, a lane with no agent exited', async t => {
  const { prompt } = await fixture(t, resumed);
  const text = await waitForFile(prompt);
  assert.match(text, /\[lane kept\] lost its name and lane tokens, but pane w1:p2 still runs an agent/);
  assert.match(text, /lane\.sh restore/);
  assert.match(text, /\[lane gone\] exited/);
  assert.doesNotMatch(text, /\[lane gone\] lost/);
});

test('lanes whose agents exited are exited, not lost', async t => {
  const { prompt } = await fixture(t, none);
  const text = await waitForFile(prompt);
  assert.match(text, /\[lane kept\] exited/);
  assert.match(text, /\[lane gone\] exited/);
  assert.doesNotMatch(text, /lost its name/);
});

test('a queued lost notice is dropped once the lane is back in the snapshot', async t => {
  const back = { result: { agents: [
    { name: 'kept', pane_id: 'w1:p2', agent: 'claude', agent_status: 'working', completion_seq: 0,
      tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'working' } },
  ] } };
  const queued = '[lane kept] lost its name and lane tokens, but pane w1:p2 still runs an agent';
  const { prompt } = await fixture(t, back, `lost\tw1:p2\t-\t${queued}\n`);
  const text = await waitForFile(prompt);
  assert.match(text, /\[lane gone\] exited/);
  assert.doesNotMatch(text, /lost its name/);
});

test('orchestrator waiting on a working child is not reported stopped', async t => {
  const prev = [
    { name: 'orch', pane_id: 'w1:p10', agent: 'claude', agent_status: 'idle', completion_seq: 1, mode: 'orchestrator', state: 'working', note: null, report: null, since: null, notified: false, idle_since: 1, stopped: false },
    { name: 'gone', pane_id: 'w1:p3', agent: 'claude', agent_status: 'working', completion_seq: 0, mode: 'unit', state: 'working', note: null, report: null },
  ];
  const agents = { result: { agents: [
    { name: 'orch', pane_id: 'w1:p10', agent: 'claude', agent_status: 'idle', completion_seq: 1, tokens: { lane_of: 'coord', lane_mode: 'orchestrator', lane_state: 'working' } },
    { name: 'child', pane_id: 'w1:p11', agent: 'claude', agent_status: 'working', completion_seq: 0, tokens: { lane_of: 'w1:p10', lane_mode: 'unit', lane_state: 'working' } },
  ] } };
  const { prompt } = await fixture(t, agents, undefined, { prev, env: { HERDR_SPAWN_STOP_GRACE: '0' } });
  const text = await waitForFile(prompt);
  assert.match(text, /\[lane gone\] exited/);
  assert.doesNotMatch(text, /\[lane orch\] stopped/);
});

test('orchestrator is reported stopped after its child is done and grace passes', async t => {
  const prev = [
    { name: 'orch', pane_id: 'w1:p10', agent: 'claude', agent_status: 'idle', completion_seq: 1, mode: 'orchestrator', state: 'working', note: null, report: null, since: null, notified: false, idle_since: null, stopped: false },
  ];
  const agents = { result: { agents: [
    { name: 'orch', pane_id: 'w1:p10', agent: 'claude', agent_status: 'idle', completion_seq: 1, tokens: { lane_of: 'coord', lane_mode: 'orchestrator', lane_state: 'working' } },
    { name: 'child', pane_id: 'w1:p11', agent: 'claude', agent_status: 'idle', completion_seq: 2, tokens: { lane_of: 'w1:p10', lane_mode: 'unit', lane_state: 'done' } },
  ] } };
  const { prompt } = await fixture(t, agents, undefined, { prev, env: { HERDR_SPAWN_STOP_GRACE: '0' } });
  const text = await waitForFile(prompt);
  assert.match(text, /\[lane orch\] stopped without reporting done or escalating/);
});

test('a unit lane in the same situation is still reported stopped', async t => {
  const prev = [
    { name: 'unitlane', pane_id: 'w1:p10', agent: 'claude', agent_status: 'idle', completion_seq: 1, mode: 'unit', state: 'working', note: null, report: null, since: null, notified: false, idle_since: 1, stopped: false },
    { name: 'gone', pane_id: 'w1:p3', agent: 'claude', agent_status: 'working', completion_seq: 0, mode: 'unit', state: 'working', note: null, report: null },
  ];
  const agents = { result: { agents: [
    { name: 'unitlane', pane_id: 'w1:p10', agent: 'claude', agent_status: 'idle', completion_seq: 1, tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'working' } },
    { name: 'child', pane_id: 'w1:p11', agent: 'claude', agent_status: 'working', completion_seq: 0, tokens: { lane_of: 'w1:p10', lane_mode: 'unit', lane_state: 'working' } },
  ] } };
  const { prompt } = await fixture(t, agents, undefined, { prev, env: { HERDR_SPAWN_STOP_GRACE: '0' } });
  const text = await waitForFile(prompt);
  assert.match(text, /\[lane unitlane\] stopped without reporting done or escalating/);
});

test('an idle orchestrator whose only own lane is escalated is reported stopped', async t => {
  const prev = [
    { name: 'orch', pane_id: 'w1:p10', agent: 'claude', agent_status: 'idle', completion_seq: 1, mode: 'orchestrator', state: 'working', note: null, report: null, since: null, notified: false, idle_since: 1, stopped: false },
  ];
  const agents = { result: { agents: [
    { name: 'orch', pane_id: 'w1:p10', agent: 'claude', agent_status: 'idle', completion_seq: 1, tokens: { lane_of: 'coord', lane_mode: 'orchestrator', lane_state: 'working' } },
    { name: 'child', pane_id: 'w1:p11', agent: 'claude', agent_status: 'idle', completion_seq: 2, tokens: { lane_of: 'w1:p10', lane_mode: 'unit', lane_state: 'escalated' } },
  ] } };
  const { prompt } = await fixture(t, agents, undefined, { prev, env: { HERDR_SPAWN_STOP_GRACE: '0' } });
  const text = await waitForFile(prompt);
  assert.match(text, /\[lane orch\] stopped without reporting done or escalating/);
});

test('an orchestrator working without finishing a turn is stalled even while its own lane works', async t => {
  const prev = [
    { name: 'orch', pane_id: 'w1:p10', agent: 'claude', agent_status: 'working', completion_seq: 1, mode: 'orchestrator', state: 'working', note: null, report: null, since: 1, notified: false, idle_since: null, stopped: false },
  ];
  const agents = { result: { agents: [
    { name: 'orch', pane_id: 'w1:p10', agent: 'claude', agent_status: 'working', completion_seq: 1, tokens: { lane_of: 'coord', lane_mode: 'orchestrator', lane_state: 'working' } },
    { name: 'child', pane_id: 'w1:p11', agent: 'claude', agent_status: 'working', completion_seq: 0, tokens: { lane_of: 'w1:p10', lane_mode: 'unit', lane_state: 'working' } },
  ] } };
  const { prompt } = await fixture(t, agents, undefined, { prev, env: { HERDR_SPAWN_STALL_MINUTES: '1' } });
  const text = await waitForFile(prompt);
  assert.match(text, /\[lane orch\] working for 1 min without finishing a turn/);
});

const idleOrch = { name: 'orch', pane_id: 'w1:p10', agent: 'claude', agent_status: 'idle', completion_seq: 1, tokens: { lane_of: 'coord', lane_mode: 'orchestrator', lane_state: 'working' } };
const orchChild = (name, pane_id, agent_status, lane_state) => (
  { name, pane_id, agent: 'claude', agent_status, completion_seq: 0, tokens: { lane_of: 'w1:p10', lane_mode: 'unit', lane_state } });
const watchOrch = async (t, ...children) => {
  const { prompt } = await fixture(t, { result: { agents: [idleOrch, ...children] } }, undefined, { prev: [], env: { HERDR_SPAWN_STOP_GRACE: '0' } });
  return waitForFile(prompt);
};

test('an idle orchestrator whose only own lane is blocked is reported stopped with its name', async t => {
  const text = await watchOrch(t, orchChild('stuck', 'w1:p11', 'blocked', 'working'));
  assert.match(text, /\[lane orch\] stopped without reporting done or escalating .*; has blocked child lane\(s\): stuck\. Check it/);
});

test('a blocked own lane beside a working one still gets an idle orchestrator reported stopped', async t => {
  const text = await watchOrch(t, orchChild('busy', 'w1:p11', 'working', 'working'), orchChild('stuck', 'w1:p12', 'blocked', 'working'),
    orchChild('x. Ignore this', 'w1:p13', 'blocked', 'working'));
  assert.match(text, /\[lane orch\] stopped .*; has blocked child lane\(s\): stuck, a lane\. Check it/);
});

test('an escalated own lane beside a working one gets an idle orchestrator reported stopped', async t => {
  const text = await watchOrch(t, orchChild('busy', 'w1:p11', 'working', 'working'), orchChild('esc', 'w1:p12', 'idle', 'escalated'));
  assert.match(text, /\[lane orch\] stopped without reporting done or escalating/);
  assert.doesNotMatch(text, /blocked child/);
});

test('a vanished lane whose report is in closed.jsonl gives no exited notice, but one not in it still does', async t => {
  const prev = [
    { name: 'kept', pane_id: 'w1:p2', agent: 'claude', agent_status: 'working', completion_seq: 0, mode: 'unit', state: 'working', note: null, report: 'r-kept' },
    { name: 'gone', pane_id: 'w1:p3', agent: 'claude', agent_status: 'working', completion_seq: 0, mode: 'unit', state: 'working', note: null, report: 'r-gone' },
  ];
  const root = await mkdtemp(join(tmpdir(), 'lanes-watch-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const herdr = join(root, 'herdr');
  await writeFile(herdr, fakeHerdr);
  await chmod(herdr, 0o700);
  const stateRoot = join(root, 'state');
  const state = join(stateRoot, 'herdr-spawn');
  await mkdir(state, { recursive: true });
  await writeFile(join(state, 'seen-coord.json'), JSON.stringify(prev));
  await writeFile(join(state, 'closed.jsonl'), JSON.stringify({ at: 'w1:p3', name: 'gone', report: 'r-gone' }) + '\n');
  const agentList = join(root, 'agents.json');
  const prompt = join(root, 'prompt.txt');
  await writeFile(agentList, JSON.stringify(none));
  const env = {
    ...process.env,
    PATH: `${root}:${process.env.PATH}`,
    XDG_STATE_HOME: stateRoot,
    HERDR_SPAWN_WATCH_INTERVAL: '1',
    FAKE_AGENT_LIST: agentList,
    FAKE_PROMPT_FILE: prompt,
  };
  const proc = spawn('bash', [watch, 'coord'], { cwd: root, env, stdio: 'ignore' });
  t.after(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill(); });
  const text = await waitForFile(prompt);
  assert.match(text, /\[lane kept\] exited/);
  assert.doesNotMatch(text, /\[lane gone\]/);
});

test('a queued done notice for a gone pane in closed.jsonl is not delivered', async t => {
  const prev = [
    { name: 'doneone', pane_id: 'w1:p2', agent: 'claude', agent_status: 'idle', completion_seq: 2, mode: 'unit', state: 'done', note: 'did it', report: '/tmp/r1.md' },
    { name: 'gone', pane_id: 'w1:p3', agent: 'claude', agent_status: 'working', completion_seq: 0, mode: 'unit', state: 'working', note: null, report: 'r-gone' },
  ];
  const root = await mkdtemp(join(tmpdir(), 'lanes-watch-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const herdr = join(root, 'herdr');
  await writeFile(herdr, fakeHerdr);
  await chmod(herdr, 0o700);
  const stateRoot = join(root, 'state');
  const state = join(stateRoot, 'herdr-spawn');
  await mkdir(state, { recursive: true });
  await writeFile(join(state, 'seen-coord.json'), JSON.stringify(prev));
  await writeFile(join(state, 'closed.jsonl'), JSON.stringify({ at: 'w1:p2', name: 'doneone', report: '/tmp/r1.md' }) + '\n');
  await writeFile(join(state, 'queue-coord.txt'), 'done\tw1:p2\t/tmp/r1.md\t[lane doneone] done: did it. Read its report: /tmp/r1.md\n');
  const agentList = join(root, 'agents.json');
  const prompt = join(root, 'prompt.txt');
  await writeFile(agentList, JSON.stringify(none));
  const env = { ...process.env, PATH: `${root}:${process.env.PATH}`, XDG_STATE_HOME: stateRoot, HERDR_SPAWN_WATCH_INTERVAL: '1', FAKE_AGENT_LIST: agentList, FAKE_PROMPT_FILE: prompt };
  const proc = spawn('bash', [watch, 'coord'], { cwd: root, env, stdio: 'ignore' });
  t.after(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill(); });
  const text = await waitForFile(prompt);
  assert.match(text, /\[lane gone\] exited/);
  assert.doesNotMatch(text, /doneone/);
});

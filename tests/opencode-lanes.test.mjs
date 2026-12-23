import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const { default: plugin } = await import('../adapters/opencode/herdr-lanes/index.js');

const fakeCli = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const base = path.basename(process.argv[1]);
const args = process.argv.slice(2);
fs.appendFileSync(process.env.LANES_LOG, JSON.stringify({
  base, args, term: process.env.HC_TERMINAL_ID ?? null,
}) + '\\n');
let db = {};
try { db = JSON.parse(fs.readFileSync(process.env.LANES_DB, 'utf8')); } catch {}
const out = x => console.log(JSON.stringify(x));
if (base === 'herdr') {
  if (args[0] === 'agent' && args[1] === 'get') {
    const tokens = (db.agentTokens || {})[args[2]];
    if (!tokens) process.exit(1);
    out({ result: { agent: { tokens } } });
  } else if (args[0] === 'agent' && args[1] === 'list') {
    out({ result: { agents: db.agents || [] } });
  } else if (args[0] === 'pane' && args[1] === 'get') {
    const tokens = (db.paneTokens || {})[args[2]];
    if (!tokens) process.exit(1);
    out({ result: { pane: { tokens } } });
  } else {
    process.exit(1);
  }
} else if (base === 'hc') {
  if (args[0] === 'ls' && args[1] === '--json') {
    out({ terminals: db.terminals || [] });
  } else if (args[0] === 'get' && args[2] === '--json') {
    const terminal = (db.terminals || []).find(t => t.address === args[1]);
    const labels = (db.labels || {})[args[1]] ?? terminal?.labels;
    if (!labels) process.exit(1);
    out({ name: terminal?.name ?? args[1], labels });
  } else {
    process.exit(1);
  }
} else {
  process.exit(1);
}
`;

function createEventBus() {
  const queue = [];
  let waiter;
  let closed = false;
  return {
    push(event) {
      if (closed) return;
      if (waiter) {
        const resolve = waiter;
        waiter = undefined;
        resolve({ value: event, done: false });
      } else {
        queue.push(event);
      }
    },
    async *subscribe({ signal } = {}) {
      const onAbort = () => {
        closed = true;
        if (waiter) {
          const resolve = waiter;
          waiter = undefined;
          resolve({ value: undefined, done: true });
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        while (!closed && !signal?.aborted) {
          if (queue.length) {
            yield queue.shift();
            continue;
          }
          const next = await new Promise((resolve) => { waiter = resolve; });
          if (next.done) return;
          yield next.value;
        }
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    },
  };
}

const envKeys = ['HERDR_ENV', 'HERDR_PANE_ID', 'HC_TERMINAL_ID', 'LANE_MODE'];
const flush = async () => {
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
};

async function waitFor(check, timeout = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for condition');
}

async function fixture(t, { minimal = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'herdr-opencode-lanes-'));
  const savedEnv = { ...process.env };
  t.after(async () => {
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    await rm(root, { recursive: true, force: true });
  });

  const bin = join(root, 'bin');
  const log = join(root, 'calls.log');
  const dbPath = join(root, 'db.json');
  const state = join(root, 'state');
  await mkdir(bin, { recursive: true });
  await writeFile(log, '');
  await writeFile(dbPath, '{}');
  const cliPath = join(root, 'cli');
  await writeFile(cliPath, fakeCli, { mode: 0o700 });
  await symlink(cliPath, join(bin, 'herdr'));
  await symlink(cliPath, join(bin, 'hc'));

  process.env.PATH = `${bin}:${savedEnv.PATH ?? ''}`;
  process.env.XDG_STATE_HOME = state;
  process.env.LANES_LOG = log;
  process.env.LANES_DB = dbPath;
  for (const key of envKeys) delete process.env[key];

  const setEnv = (vars = {}) => {
    for (const key of envKeys) {
      if (vars[key] === undefined) delete process.env[key];
      else process.env[key] = vars[key];
    }
  };
  setEnv({});

  const bus = createEventBus();
  const prompts = [];
  const hooks = { context: null, executeBefore: null };
  const ctx = {
    event: { subscribe: options => bus.subscribe(options) },
    session: {
      prompt: async (arg) => { prompts.push(arg); },
      ...(minimal ? {} : {
        hook: async (name, fn) => {
          if (name !== 'context') throw new Error(`unexpected session hook: ${name}`);
          hooks.context = fn;
        },
      }),
    },
    ...(minimal ? {} : {
      tool: {
        hook: async (name, fn) => {
          if (name !== 'execute.before') throw new Error(`unexpected tool hook: ${name}`);
          hooks.executeBefore = fn;
        },
      },
    }),
  };
  const cleanup = await plugin.setup(ctx);
  t.after(() => cleanup());

  return {
    root,
    state,
    hooks,
    prompts,
    setEnv,
    emit: event => bus.push(event),
    setDb: db => writeFile(dbPath, JSON.stringify(db)),
    calls: async () => {
      const text = await readFile(log, 'utf8');
      return text.split('\n').filter(Boolean).map(line => JSON.parse(line));
    },
    writeIdentity: async (sessionID, content = { sessionId: sessionID }) => {
      await mkdir(join(state, 'herdr-spawn', 'identity'), { recursive: true });
      await writeFile(
        join(state, 'herdr-spawn', 'identity', `${sessionID}.json`),
        JSON.stringify(content),
      );
    },
  };
}

test('session.execution.succeeded prompts a blocked root session and skips child sessions', async t => {
  const f = await fixture(t);
  f.setEnv({ HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p2', LANE_MODE: 'unit' });
  await f.setDb({
    agentTokens: { 'w1:p2': { lane_of: 'coord', lane_mode: 'unit', lane_state: 'working' } },
  });

  f.emit({ type: 'session.created', data: { sessionID: 'ses_child', parentID: 'ses_root' } });
  f.emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_child' } });
  f.emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_root' } });

  await waitFor(() => f.prompts.length === 1);
  assert.equal(f.prompts[0].sessionID, 'ses_root');
  assert.match(f.prompts[0].text, /You are a lane and have not reported yet/);
  assert.match(f.prompts[0].text, /lane\.sh done/);
  await flush();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(f.prompts.length, 1);

  await f.setDb({
    agentTokens: { 'w1:p2': { lane_of: 'coord', lane_mode: 'unit', lane_state: 'done' } },
  });
  f.emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_root' } });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(f.prompts.length, 1);
});

test('compaction re-injects coordinator rules once for a declared coordinator', async t => {
  const f = await fixture(t);
  const sessionID = 'ses_Coord123ABC';
  await f.writeIdentity(sessionID);
  f.setEnv({});

  f.emit({ type: 'session.compacted', data: { sessionID } });
  await flush();
  const first = { sessionID, system: [] };
  await f.hooks.context(first);
  assert.equal(first.system.length, 1);
  assert.equal(first.system[0].type, 'text');
  assert.match(first.system[0].text, /herdr-spawn coordinator/);
  assert.match(first.system[0].text, /lane\.sh board/);
  assert.doesNotMatch(first.system[0].text, /You are an orchestrator lane/);

  const second = { sessionID, system: [] };
  await f.hooks.context(second);
  assert.equal(second.system.length, 0);

  f.emit({ type: 'session.compacted', data: { sessionID } });
  await flush();
  const third = { sessionID, system: [] };
  await f.hooks.context(third);
  assert.equal(third.system.length, 1);
  assert.equal(third.system[0].text, first.system[0].text);
  assert.deepEqual(await f.calls(), []);
});

test('compaction stays silent for undeclared sessions, unit lanes and child sessions', async t => {
  const f = await fixture(t);
  const sessionID = 'ses_NotDeclared123';
  f.setEnv({});
  for (const id of [sessionID, '../evil']) {
    f.emit({ type: 'session.compacted', data: { sessionID: id } });
    await flush();
    const event = { sessionID: id, system: [] };
    await f.hooks.context(event);
    assert.equal(event.system.length, 0);
  }

  f.setEnv({ LANE_MODE: 'unit' });
  const laneID = 'ses_UnitLane123';
  f.emit({ type: 'session.compacted', data: { sessionID: laneID } });
  await flush();
  const laneEvent = { sessionID: laneID, system: [] };
  await f.hooks.context(laneEvent);
  assert.equal(laneEvent.system.length, 0);

  f.setEnv({});
  f.emit({ type: 'session.created', data: { sessionID: 'ses_Child123', parentID: 'ses_Coord123ABC' } });
  f.emit({ type: 'session.compacted', data: { sessionID: 'ses_Child123' } });
  await flush();
  const childEvent = { sessionID: 'ses_Child123', system: [] };
  await f.hooks.context(childEvent);
  assert.equal(childEvent.system.length, 0);
  assert.deepEqual(await f.calls(), []);
});

test('compaction recognizes a Herdr coordinator marker in TUI and App', async t => {
  const f = await fixture(t);

  f.setEnv({ HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p0' });
  await f.setDb({ paneTokens: { 'w1:p0': { lane_role: 'coordinator' } } });
  f.emit({ type: 'session.compacted', data: { sessionID: 'ses_TuiCoord' } });
  await flush();
  const tuiEvent = { sessionID: 'ses_TuiCoord', system: [] };
  await f.hooks.context(tuiEvent);
  assert.equal(tuiEvent.system.length, 1);
  assert.match(tuiEvent.system[0].text, /herdr-spawn coordinator/);
  assert.deepEqual((await f.calls()).map(call => [call.base, call.args]), [
    ['herdr', ['pane', 'get', 'w1:p0']],
  ]);

  await writeFile(join(f.root, 'calls.log'), '');
  f.setEnv({ HERDR_ENV: '0', HC_TERMINAL_ID: 't4' });
  await f.setDb({ labels: { t4: { lane_role: 'coordinator' } } });
  f.emit({ type: 'session.compacted', data: { sessionID: 'ses_AppCoord' } });
  await flush();
  const appEvent = { sessionID: 'ses_AppCoord', system: [] };
  await f.hooks.context(appEvent);
  assert.equal(appEvent.system.length, 1);
  assert.match(appEvent.system[0].text, /herdr-spawn coordinator/);
  const calls = await f.calls();
  assert.deepEqual(calls.map(call => [call.base, call.args]), [['hc', ['get', 't4', '--json']]]);
  assert.equal(calls[0].term, null);
});

test('compaction injects orchestrator header and rules for LANE_MODE=orchestrator', async t => {
  const f = await fixture(t);
  f.setEnv({ LANE_MODE: 'orchestrator' });
  const sessionID = 'ses_Orch123';
  f.emit({ type: 'session.compacted', data: { sessionID } });
  await flush();
  const event = { sessionID, system: [] };
  await f.hooks.context(event);
  assert.equal(event.system.length, 1);
  const text = event.system[0].text;
  assert.ok(text.startsWith('You are an orchestrator lane (LANE_MODE=orchestrator).'), text.slice(0, 80));
  assert.match(text, /You coordinate your own unit\/driver lanes/);
  assert.match(text, /Never answer a child lane's approval dialog yourself/);
  assert.match(text, /bundled in one decision table/);
  assert.match(text, /Report done once to your coordinator/);
  assert.match(text, /herdr-spawn coordinator/);

  const again = { sessionID, system: [] };
  await f.hooks.context(again);
  assert.equal(again.system.length, 0);
});

test('Herdr orchestrator detection is gated on an orchestrator goal manifest', async t => {
  const f = await fixture(t);
  f.setEnv({ HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p2' });
  await f.setDb({
    agentTokens: { 'w1:p2': { lane_of: 'coord', lane_mode: 'orchestrator' } },
  });

  f.emit({ type: 'session.compacted', data: { sessionID: 'ses_HerdrOrch' } });
  await flush();
  const withoutManifest = { sessionID: 'ses_HerdrOrch', system: [] };
  await f.hooks.context(withoutManifest);
  assert.equal(withoutManifest.system.length, 0);
  const firstCalls = await f.calls();
  assert.ok(!firstCalls.some(call => call.base === 'herdr' && call.args[0] === 'agent' && call.args[1] === 'get'));

  await writeFile(join(f.root, 'calls.log'), '');
  await mkdir(join(f.state, 'herdr-spawn', 'goals', 'g.abcdefghijkl'), { recursive: true });
  await writeFile(
    join(f.state, 'herdr-spawn', 'goals', 'g.abcdefghijkl', 'goal.json'),
    JSON.stringify({ lane_mode: 'orchestrator' }),
  );
  f.emit({ type: 'session.compacted', data: { sessionID: 'ses_HerdrOrch' } });
  await flush();
  const withManifest = { sessionID: 'ses_HerdrOrch', system: [] };
  await f.hooks.context(withManifest);
  assert.equal(withManifest.system.length, 1);
  assert.match(withManifest.system[0].text, /^You are an orchestrator lane/);
  assert.deepEqual((await f.calls()).map(call => [call.base, call.args]), [
    ['herdr', ['agent', 'get', 'w1:p2']],
  ]);
});

test('execute.before blocks question tools for a coordinator with active TUI lanes', async t => {
  const f = await fixture(t);
  f.setEnv({ HERDR_ENV: '1', HERDR_PANE_ID: 'coord' });
  await f.setDb({
    agents: [
      { name: 'w1', tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'working' } },
      { name: 'w2', tokens: { lane_of: 'coord', lane_mode: 'driver', lane_state: 'escalated' } },
      { name: 'done-lane', tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'done' } },
      { name: 'foreign', tokens: { lane_of: 'other', lane_mode: 'unit', lane_state: 'working' } },
    ],
  });

  for (const tool of ['question', 'ask_user_question', 'AskUserQuestion']) {
    await assert.rejects(
      () => f.hooks.executeBefore({ tool, sessionID: 'ses_root' }),
      error => {
        assert.match(
          error.message,
          /^Lanes still active: w1, w2\. A question dialog here blocks their notices until it is answered\. Ask the human in plain text in your reply instead, then end your turn; the answer arrives as the next message\.$/,
        );
        assert.doesNotMatch(error.message, /done-lane|foreign/);
        return true;
      },
    );
  }
  await access(join(f.state, 'herdr-spawn', 'asked-coord'));
});

test('execute.before names at most five active lanes and counts the rest', async t => {
  const f = await fixture(t);
  f.setEnv({ HERDR_ENV: '1', HERDR_PANE_ID: 'coord' });
  const names = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7'];
  await f.setDb({
    agents: names.map(name => ({
      name,
      tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'working' },
    })),
  });

  await assert.rejects(
    () => f.hooks.executeBefore({ tool: 'question', sessionID: 'ses_root' }),
    error => {
      assert.ok(error.message.startsWith('Lanes still active: l1, l2, l3, l4, l5 and 2 more. '), error.message);
      assert.doesNotMatch(error.message, /l6|l7/);
      return true;
    },
  );
});

test('execute.before blocks question tools for a coordinator with active App lanes', async t => {
  const f = await fixture(t);
  f.setEnv({ HERDR_ENV: '0', HC_TERMINAL_ID: 'coord' });
  await f.setDb({
    terminals: [
      { address: 'coord', name: 'coord' },
      {
        address: 'w1:p2', parent: 'coord', name: 'app-working',
        labels: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'working' },
      },
      {
        address: 'w1:p3', parent: 'coord', name: 'app-done',
        labels: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'done' },
      },
      {
        address: 'w2:p1', parent: 'other-coord', name: 'foreign-lane',
        labels: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'working' },
      },
    ],
  });

  await assert.rejects(
    () => f.hooks.executeBefore({ tool: 'question', sessionID: 'ses_root' }),
    /Lanes still active: app-working\. A question dialog here blocks their notices until it is answered\./,
  );
  await access(join(f.state, 'herdr-spawn', 'asked-coord'));
  const calls = await f.calls();
  assert.ok(calls.length > 0);
  for (const call of calls) assert.equal(call.term, null);
});

test('execute.before allows question tools without active lanes, outside Herdr, for children and unrelated tools', async t => {
  const f = await fixture(t);
  const marker = join(f.state, 'herdr-spawn', 'asked-coord');
  await f.setDb({
    agents: [{ name: 'w1', tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'working' } }],
  });

  // Outside Herdr the guard allows the question.
  f.setEnv({});
  await f.hooks.executeBefore({ tool: 'question', sessionID: 'ses_root' });
  await assert.rejects(access(marker), { code: 'ENOENT' });

  // Inside Herdr with only done or foreign lanes it allows the question.
  f.setEnv({ HERDR_ENV: '1', HERDR_PANE_ID: 'coord' });
  await f.setDb({
    agents: [
      { name: 'done-lane', tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'done' } },
      { name: 'foreign', tokens: { lane_of: 'other', lane_mode: 'unit', lane_state: 'working' } },
      { name: 'no-mode', tokens: { lane_of: 'coord', lane_state: 'working' } },
    ],
  });
  await f.hooks.executeBefore({ tool: 'question', sessionID: 'ses_root' });
  await assert.rejects(access(marker), { code: 'ENOENT' });

  // Active lanes: a child subagent session and unrelated tools still pass.
  await f.setDb({
    agents: [{ name: 'w1', tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'working' } }],
  });
  f.emit({ type: 'session.created', data: { sessionID: 'ses_kid', parentID: 'ses_root' } });
  await flush();
  await f.hooks.executeBefore({ tool: 'question', sessionID: 'ses_kid' });
  await assert.rejects(access(marker), { code: 'ENOENT' });
  for (const tool of ['bash', 'edit', 'read']) {
    await f.hooks.executeBefore({ tool, sessionID: 'ses_root' });
  }
  await assert.rejects(access(marker), { code: 'ENOENT' });
});

test('execute.before blocks questions for an orchestrator lane without writing an asked marker', async t => {
  const f = await fixture(t);
  f.setEnv({ HERDR_ENV: '1', HERDR_PANE_ID: 'orch', LANE_MODE: 'orchestrator' });
  await assert.rejects(
    () => f.hooks.executeBefore({ tool: 'question', sessionID: 'ses_orch' }),
    error => {
      assert.equal(
        error.message,
        'You are an orchestrator lane. Never ask the human directly; escalate open questions to your coordinator with lane.sh escalate.',
      );
      return true;
    },
  );
  await assert.rejects(access(join(f.state, 'herdr-spawn', 'asked-orch')), { code: 'ENOENT' });

  f.setEnv({ HERDR_ENV: '0', HC_TERMINAL_ID: 'orch-term', LANE_MODE: 'orchestrator' });
  await assert.rejects(
    () => f.hooks.executeBefore({ tool: 'AskUserQuestion', sessionID: 'ses_orch' }),
    /You are an orchestrator lane\./,
  );
  await assert.rejects(access(join(f.state, 'herdr-spawn', 'asked-orch-term')), { code: 'ENOENT' });
});

test('setup tolerates a minimal ctx without optional OpenCode V2 hooks', async t => {
  const f = await fixture(t, { minimal: true });
  assert.equal(plugin.id, 'herdr-lanes');
  assert.equal(f.hooks.context, null);
  assert.equal(f.hooks.executeBefore, null);
  f.setEnv({ HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p2', LANE_MODE: 'unit' });
  await f.setDb({
    agentTokens: { 'w1:p2': { lane_of: 'coord', lane_mode: 'unit', lane_state: 'working' } },
  });
  f.emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_root' } });
  await waitFor(() => f.prompts.length === 1);
  assert.equal(f.prompts[0].sessionID, 'ses_root');
});

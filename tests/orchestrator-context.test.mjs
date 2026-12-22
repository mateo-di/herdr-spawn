import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const hook = fileURLToPath(new URL('../hooks/coordinator-context.sh', import.meta.url));
const id = '11111111-2222-4333-8444-abcdefabcdef';

const fakeCli = `#!/usr/bin/env node
const fs = require('node:fs');
const base = require('node:path').basename(process.argv[1]);
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CLI_LOG, JSON.stringify({ base, args, term: process.env.HC_TERMINAL_ID ?? null }) + '\\n');
const record = JSON.parse(process.env.CLI_RECORD || 'null');
if (!record) process.exit(1);
if (base === 'hc' && args[0] === 'get') console.log(JSON.stringify({ labels: record }));
if (base === 'herdr' && args[0] === 'agent' && args[1] === 'get') console.log(JSON.stringify({ result: { agent: { tokens: record } } }));
`;

const app = { HC_TERMINAL_ID: 't5' };
const tui = { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p5' };
const record = (lane_mode, lane_of = 'coord') => ({ CLI_RECORD: JSON.stringify({ lane_mode, lane_of }) });

async function setup(t, { manifest = 'orchestrator' } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'herdr-orch-context-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  const log = join(root, 'cli.log');
  const state = join(root, 'state', 'herdr-spawn');
  const goal = join(state, 'goals', 'g.abcdefghijkl');
  await Promise.all([bin, goal].map(dir => mkdir(dir, { recursive: true })));
  await writeFile(log, '');
  await writeFile(join(root, 'cli'), fakeCli, { mode: 0o700 });
  await symlink(join(root, 'cli'), join(bin, 'hc'));
  await symlink(join(root, 'cli'), join(bin, 'herdr'));
  await writeFile(join(goal, 'goal.json'), JSON.stringify({ lane_mode: manifest }, null, 2));
  const env = {
    ...process.env, PATH: `${bin}:${process.env.PATH}`, CLI_LOG: log, XDG_STATE_HOME: join(root, 'state'),
    HERDR_ENV: '', HERDR_PANE_ID: '', HC_TERMINAL_ID: '',
  };
  delete env.LANE_MODE;
  // Resolves to the injected context, or '' when the hook stayed silent.
  const run = (extra, input) => new Promise((resolve, reject) => {
    const child = execFile('bash', [hook], { cwd: root, env: { ...env, ...extra }, timeout: 10_000 },
      (error, stdout) => {
        if (error) return reject(error);
        if (!stdout) return resolve('');
        const out = JSON.parse(stdout).hookSpecificOutput;
        assert.equal(out.hookEventName, 'SessionStart');
        resolve(out.additionalContext);
      });
    child.stdin.end(JSON.stringify(input));
  });
  const calls = async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  const noIdentity = () => assert.rejects(stat(join(state, 'identity')), { code: 'ENOENT' });
  return { state, run, calls, noIdentity };
}

function assertOrchestratorRules(ctx) {
  assert.match(ctx, /^You are an orchestrator lane \(LANE_MODE=orchestrator\)/);
  assert.match(ctx, /Never answer a child lane's approval dialog yourself/);
  assert.match(ctx, /bundled in one decision table/);
  assert.match(ctx, /Report done once to your coordinator/);
  assert.match(ctx, /herdr-spawn coordinator/);
  assert.match(ctx, /lane\.sh board/);
}

test('an orchestrator lane gets its rules back on compact and resume without labels or an identity file', async t => {
  const f = await setup(t);
  for (const where of [app, tui]) {
    for (const source of ['compact', 'resume']) {
      assertOrchestratorRules(await f.run({ ...where, LANE_MODE: 'orchestrator' }, { session_id: id, source }));
    }
  }
  assertOrchestratorRules(await f.run({ ...app, LANE_MODE: 'orchestrator' }, { source: 'compact' }));
  assert.deepEqual(await f.calls(), []);
  await f.noIdentity();
});

test('an orchestrator lane gets no rules on startup or clear', async t => {
  const f = await setup(t);
  for (const source of ['startup', 'clear', undefined]) {
    assert.equal(await f.run({ ...app, LANE_MODE: 'orchestrator' }, { session_id: id, source }), '');
  }
});

test('without LANE_MODE an orchestrator is recognized by its pane tokens or terminal labels', async t => {
  const f = await setup(t);
  const input = { session_id: id, source: 'resume' };
  assertOrchestratorRules(await f.run({ ...tui, ...record('orchestrator') }, input));
  assertOrchestratorRules(await f.run({ ...app, ...record('orchestrator') }, input));
  assert.deepEqual(await f.calls(), [
    { base: 'herdr', args: ['agent', 'get', 'w1:p5'], term: '' },
    { base: 'hc', args: ['get', 't5', '--json'], term: null },
  ]);
  await f.noIdentity();
});

test('without LANE_MODE other lanes, incomplete records and failing CLIs stay silent', async t => {
  const f = await setup(t);
  const input = { session_id: id, source: 'compact' };
  for (const where of [app, tui]) {
    for (const rec of [record('unit'), record('driver'), record('orchestrator', ''), record('orchestrator', '-'), {}]) {
      assert.equal(await f.run({ ...where, ...rec }, input), '');
    }
  }
  assert.equal(await f.run(record('orchestrator'), input), '');
});

test('unit and driver lanes stay silent without a Herdr read', async t => {
  const f = await setup(t);
  for (const LANE_MODE of ['unit', 'driver']) {
    assert.equal(await f.run({ ...app, ...record('orchestrator'), LANE_MODE }, { session_id: id, source: 'compact' }), '');
  }
  assert.deepEqual(await f.calls(), []);
});

test('a session with no orchestrator goal manifest costs no Herdr read', async t => {
  const f = await setup(t, { manifest: 'unit' });
  assert.equal(await f.run({ ...app, ...record('orchestrator') }, { session_id: id, source: 'compact' }), '');
  assert.deepEqual(await f.calls(), []);
});

test('a declared coordinator keeps the plain rules and its label refresh on resume', async t => {
  const f = await setup(t);
  await mkdir(join(f.state, 'identity'));
  await writeFile(join(f.state, 'identity', `${id}.json`), JSON.stringify({ sessionId: id }));
  const ctx = await f.run(app, { session_id: id, source: 'resume' });
  assert.match(ctx, /lane\.sh board/);
  assert.doesNotMatch(ctx, /You are an orchestrator lane/);
  assert.deepEqual((await f.calls()).map(call => call.args), [['label', 't5', 'lane_role=coordinator']]);
});

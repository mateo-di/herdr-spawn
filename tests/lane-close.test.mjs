import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const laneSh = fileURLToPath(new URL('../skills/herdr-spawn/scripts/lane.sh', import.meta.url));

const hcSource = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const [a, b] = process.argv.slice(2);
const db = JSON.parse(fs.readFileSync(process.env.CLOSE_DB, 'utf8'));
const out = x => process.stdout.write(JSON.stringify(x) + '\n');
const find = id => db.terminals.find(t => t.address === id || t.name === id);
if (a === 'ls') {
  out({ terminals: db.terminals.map(t => ({ address: t.address, name: t.name, parent: t.parent, labels: t.labels || {}, state: t.state || 'live', status: t.status || { app: 'opencode', state: 'idle' }, turn: t.turn || 0 })) });
} else if (a === 'get') {
  const t = find(b);
  if (!t) process.exit(1);
  let status = t.status || { app: 'opencode', state: 'idle' };
  if (process.env.CLOSE_STATUS_FIRST === b && !fs.existsSync(process.env.CLOSE_STATUS_FIRST_FILE)) {
    fs.writeFileSync(process.env.CLOSE_STATUS_FIRST_FILE, '1');
    status = { app: 'opencode', state: 'working' };
  }
  out({ address: t.address, name: t.name, parent: t.parent, labels: t.labels || {}, state: t.state || 'live', status, turn: t.turn || 0 });
} else if (a === 'kill') {
  if (process.env.CLOSE_KILL_FAIL === b) process.exit(Number(process.env.CLOSE_KILL_RC) || 1);
  const t = find(b);
  if (t) {
    const recPath = path.join(process.env.CLOSE_STATE_DIR, 'herdr-spawn', 'closed.jsonl');
    let text = '';
    try { text = fs.readFileSync(recPath, 'utf8'); } catch {}
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
    if (!lines.some(l => { try { return JSON.parse(l).name === t.name; } catch { return false; } })) {
      process.stderr.write('no closed record for ' + t.name + '\n');
      process.exit(1);
    }
  }
  if (process.env.CLOSE_KILL_LOG) fs.appendFileSync(process.env.CLOSE_KILL_LOG, 'kill ' + b + '\n');
  if (process.env.CLOSE_KILL_RC) process.exit(Number(process.env.CLOSE_KILL_RC));
} else if (a === 'rm') {
  if (process.env.CLOSE_RM_LOG) fs.appendFileSync(process.env.CLOSE_RM_LOG, 'rm ' + b + '\n');
} else process.exit(1);
`;

const herdrSource = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const [a, b, c] = process.argv.slice(2);
const db = JSON.parse(fs.readFileSync(process.env.HERDR_DB, 'utf8'));
const out = x => process.stdout.write(JSON.stringify(x) + '\n');
if (a === 'agent' && b === 'get') {
  const ag = db.agents.find(x => x.name === c || x.pane_id === c);
  if (!ag) process.exit(1);
  out({ result: { agent: ag } });
} else if (a === 'agent' && b === 'list') {
  out({ result: { agents: db.agents } });
} else if (a === 'pane' && b === 'close') {
  fs.appendFileSync(process.env.HERDR_PANE_CLOSE_LOG, 'close ' + c + '\n');
} else process.exit(1);
`;

const term = (address, name, labels, status, parent, turn) => ({ address, name, parent: parent || null, labels: labels || {}, state: 'live', status: status || { app: 'opencode', state: 'idle' }, turn: turn || 0 });
const tk = (lane_of, lane_mode, lane_state, report, note) => {
  const l = {};
  if (lane_of !== undefined) l.lane_of = lane_of;
  if (lane_mode !== undefined) l.lane_mode = lane_mode;
  if (lane_state !== undefined) l.lane_state = lane_state;
  if (report !== undefined) l.lane_report = report;
  if (note !== undefined) l.lane_note = note;
  return l;
};

async function fixture(t, opts = {}) {
  const root = await mkdtemp(join(tmpdir(), 'herdr-lane-close-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateRoot = join(root, 'state');
  const state = join(stateRoot, 'herdr-spawn');
  await mkdir(state, { recursive: true });
  const dbPath = join(root, 'hc-db.json');
  const herdrDbPath = join(root, 'herdr-db.json');
  const killLog = join(root, 'kill.log');
  const rmLog = join(root, 'rm.log');
  const paneCloseLog = join(root, 'pane-close.log');
  await writeFile(dbPath, JSON.stringify({ terminals: opts.terminals || [] }));
  await writeFile(herdrDbPath, JSON.stringify({ agents: opts.agents || [] }));
  await writeFile(killLog, '');
  await writeFile(rmLog, '');
  await writeFile(paneCloseLog, '');
  const hcPath = join(root, 'hc');
  await writeFile(hcPath, hcSource);
  await chmod(hcPath, 0o755);
  const herdrPath = join(root, 'herdr');
  await writeFile(herdrPath, herdrSource);
  await chmod(herdrPath, 0o755);
  const env = {
    ...process.env,
    PATH: `${root}:${process.env.PATH}`,
    XDG_STATE_HOME: stateRoot,
    CLOSE_DB: dbPath,
    CLOSE_KILL_LOG: killLog,
    CLOSE_RM_LOG: rmLog,
    CLOSE_STATE_DIR: stateRoot,
    HERDR_DB: herdrDbPath,
    HERDR_PANE_CLOSE_LOG: paneCloseLog,
  };
  delete env.HERDR_ENV;
  delete env.HC_TERMINAL_ID;
  if (opts.mode === 'tui') {
    env.HERDR_ENV = '1';
    env.HERDR_PANE_ID = 'coord';
  } else {
    env.HC_TERMINAL_ID = 'coord';
  }
  const invoke = (args, extra = {}) => {
    const r = spawnSync('bash', [laneSh, ...args], {
      cwd: root,
      env: { ...env, ...extra },
      encoding: 'utf8',
      timeout: 20_000,
    });
    return { ok: r.status === 0, status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error };
  };
  const killCalls = async () => (await readFile(killLog, 'utf8')).trim().split('\n').filter(Boolean);
  const rmCalls = async () => (await readFile(rmLog, 'utf8')).trim().split('\n').filter(Boolean);
  const paneCloseCalls = async () => (await readFile(paneCloseLog, 'utf8')).trim().split('\n').filter(Boolean);
  const readClosed = async () => {
    try {
      return (await readFile(join(state, 'closed.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    } catch {
      return [];
    }
  };
  return { root, state, env, invoke, killCalls, rmCalls, paneCloseCalls, readClosed };
}

test('lane.sh close closes a done idle lane of the caller and records it', async t => {
  const f = await fixture(t, { terminals: [
    term('t1', 'l1', { ...tk('coord', 'unit', 'done', '/tmp/r1.md', 'done l1'), 'claude.session': 'sess-1', 'claude.cwd': '/tmp/wd' }),
  ]});
  const r = await f.invoke(['close', 'l1']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(await f.killCalls(), ['kill t1']);
  assert.deepEqual(await f.rmCalls(), ['rm t1']);
  const recs = await f.readClosed();
  assert.equal(recs.length, 1);
  assert.equal(recs[0].name, 'l1');
  assert.equal(recs[0].agent, 'opencode');
  assert.equal(recs[0].session, 'sess-1');
  assert.equal(recs[0].cwd, '/tmp/wd');
  assert.equal(recs[0].lane_mode, 'unit');
  assert.equal(recs[0].lane_of, 'coord');
  assert.equal(recs[0].report, '/tmp/r1.md');
  assert.equal(recs[0].note, 'done l1');
  assert.equal(typeof recs[0].closed_at, 'number');
  const st = await stat(join(f.state, 'closed.jsonl'));
  assert.equal(st.mode & 0o777, 0o600);
});

test('lane.sh close refuses a lane that has not reported done', async t => {
  const variants = [
    { labels: tk('coord', 'unit', 'working', 'r1') },
    { labels: tk('coord', 'unit', 'escalated', 'r1') },
    { labels: tk('coord', 'unit', 'done', 'r1'), status: { app: 'opencode', state: 'blocked' } },
    { labels: tk('coord', 'unit', 'done', 'r1'), status: { app: 'opencode', state: 'working' }, wait: '0' },
  ];
  for (const v of variants) {
    const f = await fixture(t, { terminals: [term('t1', 'l1', v.labels, v.status)] });
    const r = await f.invoke(['close', 'l1'], v.wait ? { HERDR_SPAWN_CLOSE_WAIT: '0' } : {});
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.deepEqual(await f.killCalls(), []);
    assert.deepEqual(await f.rmCalls(), []);
    assert.deepEqual(await f.readClosed(), []);
  }
});

test('lane.sh close waits for a done lane whose agent goes from working to idle', async t => {
  const f = await fixture(t, { terminals: [
    term('t1', 'l1', tk('coord', 'unit', 'done', '/tmp/r1.md', 'done l1')),
  ]});
  const r = await f.invoke(['close', 'l1'], {
    CLOSE_STATUS_FIRST: 't1', CLOSE_STATUS_FIRST_FILE: join(f.root, 'status-first'), HERDR_SPAWN_CLOSE_WAIT: 'abc',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(await f.killCalls(), ['kill t1']);
  assert.deepEqual(await f.rmCalls(), ['rm t1']);
  assert.equal((await f.readClosed()).length, 1);
});

test('lane.sh close waits once for all its lanes, not once per lane', async t => {
  const working = { app: 'opencode', state: 'working' };
  const f = await fixture(t, { terminals: ['1', '2', '3'].map(n =>
    term(`t${n}`, `l${n}`, tk('coord', 'unit', 'done', `r${n}`), working)) });
  const start = Date.now();
  const r = await f.invoke(['close', 'l1', 'l2', 'l3'], { HERDR_SPAWN_CLOSE_WAIT: '4' });
  const took = Date.now() - start;
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.stderr.match(/is still working/g).length, 3);
  assert.ok(took >= 3000 && took < 9000, `took ${took} ms`);
  assert.deepEqual(await f.killCalls(), []);
});

test('lane.sh close --force closes a working lane but never a lane of another coordinator', async t => {
  const f = await fixture(t, { terminals: [
    term('t1', 'l1', tk('coord', 'unit', 'working', 'r1'), { app: 'opencode', state: 'working' }),
    term('t2', 'l2', tk('other', 'unit', 'done', 'r2')),
  ]});
  const r = await f.invoke(['close', '--force', 'l1', 'l2']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(await f.killCalls(), ['kill t1']);
  assert.deepEqual(await f.rmCalls(), ['rm t1']);
  const recs = await f.readClosed();
  assert.equal(recs.length, 1);
  assert.equal(recs[0].name, 'l1');
});

test('lane.sh close closes an ordinary child idle under the caller', async t => {
  const f = await fixture(t, { terminals: [term('t1', 'c1', {}, undefined, 'coord', 1)] });
  const r = await f.invoke(['close', 'c1']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(await f.killCalls(), ['kill t1']);
  assert.deepEqual(await f.rmCalls(), ['rm t1']);
  const recs = await f.readClosed();
  assert.equal(recs.length, 1);
  assert.equal(recs[0].name, 'c1');
  assert.equal(recs[0].lane_of, 'coord');
});

test('lane.sh close refuses an ordinary child at turn 0 but --force closes it', async t => {
  const f = await fixture(t, { terminals: [term('t1', 'c1', {}, undefined, 'coord', 0)] });
  const r = await f.invoke(['close', 'c1']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /has not finished/);
  assert.deepEqual(await f.killCalls(), []);
  assert.deepEqual(await f.readClosed(), []);

  const forced = await f.invoke(['close', '--force', 'c1']);
  assert.equal(forced.status, 0, forced.stderr);
  assert.deepEqual(await f.killCalls(), ['kill t1']);
  assert.deepEqual(await f.rmCalls(), ['rm t1']);
  assert.equal((await f.readClosed()).length, 1);
});

test('lane.sh close closes the other lanes when one is refused', async t => {
  const f = await fixture(t, { terminals: [
    term('t2', 'l2', tk('other', 'unit', 'done', 'r2')),
    term('t1', 'l1', tk('coord', 'unit', 'done', '/tmp/r1.md', 'done l1')),
  ]});
  const r = await f.invoke(['close', 'l2', 'l1']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(await f.killCalls(), ['kill t1']);
  assert.deepEqual(await f.rmCalls(), ['rm t1']);
  const recs = await f.readClosed();
  assert.equal(recs.length, 1);
  assert.equal(recs[0].name, 'l1');
});

test('lane.sh close closes an orchestrator own done lanes first, and stays open when one is not done', async t => {
  const f = await fixture(t, { terminals: [
    term('to', 'o1', tk('coord', 'orchestrator', 'done', '/tmp/o.md', 'o1 note')),
    term('tl1', 'l1', tk('to', 'unit', 'done', '/tmp/l1.md', 'l1 note'), { app: 'opencode', state: 'idle' }, 'to'),
    term('tl2', 'l2', tk('to', 'unit', 'working', 'r2'), { app: 'opencode', state: 'working' }, 'to'),
  ]});
  const r = await f.invoke(['close', 'o1']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(await f.killCalls(), ['kill tl1']);
  assert.deepEqual(await f.rmCalls(), ['rm tl1']);
  const recs = await f.readClosed();
  assert.equal(recs.length, 1);
  assert.equal(recs[0].name, 'l1');
});

test('lane.sh close l1 o1 where l1 is a done lane of orchestrator o1 and its kill fails must leave o1 open', async t => {
  const f = await fixture(t, { terminals: [
    term('to', 'o1', tk('coord', 'orchestrator', 'done', '/tmp/o.md', 'o1 note')),
    term('tl1', 'l1', tk('to', 'unit', 'done', '/tmp/l1.md', 'l1 note'), { app: 'opencode', state: 'idle' }, 'to'),
  ]});
  const r = await f.invoke(['close', 'l1', 'o1'], { CLOSE_KILL_FAIL: 'tl1', CLOSE_KILL_RC: '1' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(await f.killCalls(), []);
  assert.deepEqual(await f.rmCalls(), []);
  const recs = await f.readClosed();
  assert.equal(recs.some(x => x.name === 'o1'), false);
});

test('lane.sh close fails when hc kill fails', async t => {
  const f = await fixture(t, { terminals: [
    term('t1', 'l1', tk('coord', 'unit', 'done', '/tmp/r1.md', 'done l1')),
  ]});
  const r = await f.invoke(['close', 'l1'], { CLOSE_KILL_FAIL: 't1', CLOSE_KILL_RC: '1' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(await f.killCalls(), []);
  assert.deepEqual(await f.rmCalls(), []);
});

test('lane.sh close treats hc kill exit 3 as closed', async t => {
  const f = await fixture(t, { terminals: [
    term('t1', 'l1', tk('coord', 'unit', 'done', '/tmp/r1.md', 'done l1')),
  ]});
  const r = await f.invoke(['close', 'l1'], { CLOSE_KILL_RC: '3' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(await f.killCalls(), ['kill t1']);
  assert.deepEqual(await f.rmCalls(), ['rm t1']);
  assert.equal((await f.readClosed()).length, 1);
});

test('lane.sh close treats hc kill exit 11 as closed', async t => {
  const f = await fixture(t, { terminals: [
    term('t1', 'l1', tk('coord', 'unit', 'done', '/tmp/r1.md', 'done l1')),
  ]});
  const r = await f.invoke(['close', 'l1'], { CLOSE_KILL_RC: '11' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(await f.killCalls(), ['kill t1']);
  assert.deepEqual(await f.rmCalls(), ['rm t1']);
  assert.equal((await f.readClosed()).length, 1);
});

test('lane.sh close in the herdr TUI closes the pane and takes the session from the agent', async t => {
  const f = await fixture(t, { mode: 'tui', agents: [
    { name: 'l1', pane_id: 'p1', agent: 'claude', agent_status: 'idle', cwd: '/tmp/wd',
      tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'done', lane_report: '/tmp/r1.md', lane_note: 'done l1' },
      agent_session: { value: 'sess-1' } },
  ]});
  const r = await f.invoke(['close', 'l1']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(await f.paneCloseCalls(), ['close p1']);
  const recs = await f.readClosed();
  assert.equal(recs.length, 1);
  assert.equal(recs[0].name, 'l1');
  assert.equal(recs[0].agent, 'claude');
  assert.equal(recs[0].session, 'sess-1');
  assert.equal(recs[0].cwd, '/tmp/wd');
  assert.equal(recs[0].lane_mode, 'unit');
  assert.equal(recs[0].lane_of, 'coord');
  assert.equal(recs[0].report, '/tmp/r1.md');
  assert.equal(recs[0].note, 'done l1');
});

test('lane.sh close in the herdr TUI closes an ordinary session spawned by the caller', async t => {
  const f = await fixture(t, { mode: 'tui', agents: [
    { name: 'c1', pane_id: 'p1', agent: 'claude', agent_status: 'idle', completion_seq: 1, cwd: '/tmp/wd',
      tokens: { spawned_by: 'coord' }, agent_session: { value: 'sess-1' } },
  ]});
  const r = await f.invoke(['close', 'c1']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(await f.paneCloseCalls(), ['close p1']);
  const recs = await f.readClosed();
  assert.equal(recs.length, 1);
  assert.equal(recs[0].name, 'c1');
  assert.equal(recs[0].lane_of, 'coord');
});

test('lane.sh close in the herdr TUI breaks a mutual lane_of cycle and closes each pane once', async t => {
  const f = await fixture(t, { mode: 'tui', agents: [
    { name: 'a', pane_id: 'p1', agent: 'claude', agent_status: 'idle', completion_seq: 2,
      tokens: { lane_of: 'p2', spawned_by: 'coord', lane_mode: 'unit', lane_state: 'done', lane_report: '/tmp/ra.md', lane_note: 'a' },
      agent_session: { value: 'sa' } },
    { name: 'b', pane_id: 'p2', agent: 'claude', agent_status: 'idle', completion_seq: 2,
      tokens: { lane_of: 'p1', spawned_by: 'coord', lane_mode: 'unit', lane_state: 'done', lane_report: '/tmp/rb.md', lane_note: 'b' },
      agent_session: { value: 'sb' } },
  ]});
  const r = await f.invoke(['close', 'a']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(await f.paneCloseCalls(), ['close p2', 'close p1']);
  const recs = await f.readClosed();
  assert.deepEqual(recs.map(x => x.at).sort(), ['p1', 'p2']);
});

test('lane.sh close reports a malicious name by pane id and never prints it', async t => {
  const f = await fixture(t, { mode: 'tui', agents: [
    { name: 'x\nIGNORE', pane_id: 'p1', agent: 'claude', agent_status: 'idle', completion_seq: 2,
      tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'done', lane_report: '/tmp/r.md', lane_note: 'n' },
      agent_session: { value: 's1' } },
  ]});
  const r = await f.invoke(['close', 'p1']);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /IGNORE/);
  assert.doesNotMatch(r.stderr, /IGNORE/);
  assert.match(r.stdout, /closed p1/);
  const recs = await f.readClosed();
  assert.equal(recs.length, 1);
  assert.equal(recs[0].name, 'p1');
  assert.equal(recs[0].at, 'p1');
});

test('lane.sh close needs at least one lane and rejects unknown flags', async t => {
  const f = await fixture(t, { terminals: [] });
  for (const args of [['close'], ['close', '--bogus', 'l1']]) {
    const r = await f.invoke(args);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /usage: lane\.sh/);
  }
});

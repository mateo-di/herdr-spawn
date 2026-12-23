import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const scripts = fileURLToPath(new URL('../skills/herdr-spawn/scripts/', import.meta.url));

const cli = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const base = path.basename(process.argv[1]);
const calls = process.env.CALLS_FILE;
const record = () => { if (calls) fs.appendFileSync(calls, base + ' ' + args.join(' ') + '\\n'); };
if (base === 'hc' && process.env.READS_FILE) fs.appendFileSync(process.env.READS_FILE, args.join(' ') + '\\n');
const failLs = process.env.FAIL_LS === '1';
const lsRaw = process.env.LS_RAW;
const getMode = (process.env.GET_MODE || '').split(',').reduce((m, kv) => { const [k, v] = kv.split('='); if (k) m[k] = v; return m; }, {});

if (base === 'herdr') {
  if (args[0] === 'agent' && args[1] === 'list') {
    const db = JSON.parse(fs.readFileSync(process.env.TUI_DB, 'utf8'));
    if (process.env.TUI_RAW) { process.stdout.write(process.env.TUI_RAW); process.exit(0); }
    process.stdout.write(JSON.stringify({ result: { agents: Object.values(db) } }));
    process.exit(0);
  }
  record();
  process.exit(0);
}

if (base === 'hc') {
  const db = JSON.parse(fs.readFileSync(process.env.APP_DB, 'utf8'));
  const terms = db.terminals || {};
  const list = Object.values(terms);
  if (args[0] === 'ls' && args[1] === '--json') {
    if (failLs) process.exit(1);
    if (lsRaw) { process.stdout.write(lsRaw); process.exit(0); }
    process.stdout.write(JSON.stringify({ terminals: list.map(t => ({ address: t.address, parent: t.parent })) }));
    process.exit(0);
  }
  if (args[0] === 'get') {
    const key = args[1];
    const t = list.find(x => x.address === key || x.name === key);
    if (!t) process.exit(1);
    if (getMode[t.address] === 'fail') process.exit(1);
    if (getMode[t.address] === 'oops') { process.stdout.write('oops'); process.exit(0); }
    process.stdout.write(JSON.stringify({ address: t.address, name: t.name, labels: t.labels || {}, status: t.status, state: t.state }));
    process.exit(0);
  }
  record();
  process.exit(0);
}
process.exit(1);
`;

async function makeStubs(root) {
  const file = join(root, 'cli');
  await writeFile(file, cli, { mode: 0o700 });
  await chmod(file, 0o700);
  for (const name of ['herdr', 'hc']) await symlink('cli', join(root, name));
}

function ageOf(stdout, laneName) {
  const line = stdout.trim().split('\n').find(l => l.includes(laneName));
  assert.ok(line, `no row for ${laneName}`);
  return line.trim().split(/\s+/)[3];
}

test('board TUI statuses, sort, filtering, age formats', async t => {
  const root = await mkdtemp(join(tmpdir(), 'herdr-board-tui-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await makeStubs(root);
  const calls = join(root, 'calls');
  await writeFile(calls, '');
  const now = Math.floor(Date.now() / 1000);
  const longPath = '/tmp/herdr-spawn-reports-1000/1795731537-389430-26162.md';
  const db = {
    needsHumanBlocked: { pane_id: 'pNHB', name: 'needsHumanBlocked', agent: 'claude', agent_status: 'blocked',
      tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'working', lane_note: 'b', lane_report: `${now - 1}-1-2`, goal_startup: 'ready' } },
    needsHumanFailed: { pane_id: 'pNHF', name: 'needsHumanFailed', agent: 'claude', agent_status: 'idle',
      tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'working', lane_note: 'f', lane_report: `${now - 2}-3-4`, goal_startup: 'failed' } },
    needsCoord: { pane_id: 'pNC', name: 'needsCoord', agent: 'claude', agent_status: 'idle',
      tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'escalated', lane_note: 'q', lane_report: `${now - 3}-5-6`, goal_startup: 'ready' } },
    stoppedLane: { pane_id: 'pStop', name: 'stoppedLane', agent: 'claude', agent_status: 'idle',
      tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'working', lane_note: 'quiet', lane_report: `${now - 4}-7-8`, goal_startup: 'ready' } },
    startingLane: { pane_id: 'pStart', name: 'startingLane', agent: 'claude', agent_status: 'working',
      tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'working', lane_note: 's', lane_report: 'start-g.abc', goal_startup: 'pending' } },
    waitingOrch: { pane_id: 'pOrch', name: 'waitingOrch', agent: 'claude', agent_status: 'idle',
      tokens: { lane_of: 'coord', lane_mode: 'orchestrator', lane_state: 'working', lane_note: 'waiting', lane_report: `${now - 8}-1-2`, goal_startup: 'ready' } },
    orchChild: { pane_id: 'pOrchC', name: 'orchChild', agent: 'claude', agent_status: 'working',
      tokens: { lane_of: 'pOrch', lane_mode: 'unit', lane_state: 'working', lane_note: 'child', lane_report: `${now}-1-3`, goal_startup: 'ready' } },
    workingLane: { pane_id: 'pWork', name: 'workingLane', agent: 'claude', agent_status: 'working',
      tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'working', lane_note: 'w', lane_report: `${now - 5}-9-10`, goal_startup: 'ready' } },
    doneLane: { pane_id: 'pDone', name: 'doneLane', agent: 'claude', agent_status: 'idle',
      tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'done', lane_note: 'd', lane_report: `${now - 6}-11-12`, goal_startup: 'ready' } },
    sec: { pane_id: 'pSec', name: 'secLane', agent: 'claude', agent_status: 'idle',
      tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'done', lane_note: 'sec', lane_report: `${now - 45}-1-2`, goal_startup: 'ready' } },
    min: { pane_id: 'pMin', name: 'minLane', agent: 'claude', agent_status: 'idle',
      tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'done', lane_note: 'min', lane_report: `${now - 720}-3-4`, goal_startup: 'ready' } },
    hr: { pane_id: 'pHr', name: 'hrLane', agent: 'claude', agent_status: 'idle',
      tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'done', lane_note: 'hr', lane_report: `${now - 11100}-5-6`, goal_startup: 'ready' } },
    day: { pane_id: 'pDay', name: 'dayLane', agent: 'claude', agent_status: 'idle',
      tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'done', lane_note: 'day', lane_report: `${now - 187200}-7-8`, goal_startup: 'ready' } },
    oldWork: { pane_id: 'pOld', name: 'oldWork', agent: 'claude', agent_status: 'working',
      tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'working', lane_note: 'old', lane_report: `${now - 100}-9-10`, goal_startup: 'ready' } },
    newWork: { pane_id: 'pNew', name: 'newWork', agent: 'claude', agent_status: 'working',
      tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'working', lane_note: 'new', lane_report: `${now - 10}-11-12`, goal_startup: 'ready' } },
    longDone: { pane_id: 'pLongD', name: 'longDone', agent: 'claude', agent_status: 'idle',
      tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'done', lane_note: 'finished', lane_report: longPath, goal_startup: 'ready' } },
    longEsc: { pane_id: 'pLongE', name: 'longEsc', agent: 'claude', agent_status: 'idle',
      tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'escalated', lane_note: 'question', lane_report: longPath, goal_startup: 'ready' } },
    emptyDone: { pane_id: 'pEmpty', name: 'emptyDone', agent: 'claude', agent_status: 'idle',
      tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'done', lane_note: '', lane_report: longPath, goal_startup: 'ready' } },
    other: { pane_id: 'pOther', agent: 'claude', agent_status: 'idle',
      tokens: { lane_of: 'other', lane_mode: 'unit', lane_state: 'working', lane_note: 'other', lane_report: `${now}-13-14`, goal_startup: 'ready' } },
  };
  const dbFile = join(root, 'db.json');
  await writeFile(dbFile, JSON.stringify(db));
  const env = {
    ...process.env, PATH: `${root}:${process.env.PATH}`,
    TUI_DB: dbFile, CALLS_FILE: calls,
    HERDR_ENV: '1', HERDR_PANE_ID: 'coord',
  };
  const { stdout } = await run('bash', [join(scripts, 'lane.sh'), 'board'], { cwd: root, env, timeout: 10000 });
  assert.doesNotMatch(stdout, /other/);
  // exact LANE name order: working group old before new
  const lanes = stdout.trim().split('\n').slice(1).map(l => l.trim().split(/\s+/)[1]);
  const expected = ['needsHumanFailed', 'needsHumanBlocked', 'longEsc', 'needsCoord', 'stoppedLane', 'startingLane', 'waitingOrch', 'oldWork', 'newWork', 'workingLane', 'longDone', 'emptyDone', 'dayLane', 'hrLane', 'minLane', 'secLane', 'doneLane'];
  assert.deepEqual(lanes, expected);
  // empty note done row ends with path and status done
  const emptyLine = stdout.split('\n').find(l => l.includes('emptyDone'));
  assert.ok(emptyLine, 'emptyDone row present');
  const fields = emptyLine.trim().split(/\s+/);
  assert.equal(fields[0], 'done');
  assert.ok(emptyLine.endsWith(longPath), 'emptyDone row should end with report path');
  // exact ages
  assert.match(ageOf(stdout, 'secLane'), /^[0-9]+s$/);
  assert.equal(ageOf(stdout, 'minLane'), '12m');
  assert.equal(ageOf(stdout, 'hrLane'), '3h05m');
  assert.equal(ageOf(stdout, 'dayLane'), '2d04h');
  assert.equal(ageOf(stdout, 'startingLane'), '-');
  // long path in full
  assert.match(stdout, new RegExp(longPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const longDoneLine = stdout.split('\n').find(l => l.includes('longDone'));
  assert.ok(longDoneLine.endsWith(longPath), 'done row should end with report path');
  const longEscLine = stdout.split('\n').find(l => l.includes('longEsc'));
  assert.ok(longEscLine.endsWith(longPath), 'escalated row should end with report path');
  const c = await readFile(calls, 'utf8');
  assert.doesNotMatch(c, /report-metadata|label|send|prompt/);
});

test('board app statuses, terminal name arg, no lanes, age formats, read-only', async t => {
  const root = await mkdtemp(join(tmpdir(), 'herdr-board-app-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await makeStubs(root);
  const calls = join(root, 'calls');
  await writeFile(calls, '');
  const now = Math.floor(Date.now() / 1000);
  const coord = 'tCoord';
  const longPath = '/tmp/herdr-spawn-reports-1000/1795731537-389430-26162.md';
  const db = {
    terminals: {
      [coord]: { address: coord, parent: null, name: 'coord', labels: {}, status: { state: 'idle' }, state: 'live' },
      t1: { address: 't1', parent: coord, name: 'appHuman', labels: { lane_of: coord, lane_mode: 'unit', lane_state: 'working', lane_note: 'n', lane_report: `${now - 45}-1-2`, goal_startup: 'blocked' }, status: { state: 'blocked', msg: 'need input' }, state: 'live' },
      t2: { address: 't2', parent: coord, name: 'appCoord', labels: { lane_of: coord, lane_mode: 'unit', lane_state: 'escalated', lane_note: 'q', lane_report: longPath, goal_startup: 'ready' }, status: { state: 'idle' }, state: 'live' },
      t3: { address: 't3', parent: coord, name: 'appExited', labels: { lane_of: coord, lane_mode: 'unit', lane_state: 'working', lane_note: 'x', lane_report: `${now - 20}-5-6`, goal_startup: 'ready' }, status: null, state: 'live' },
      t4: { address: 't4', parent: coord, name: 'appStopped', labels: { lane_of: coord, lane_mode: 'unit', lane_state: 'working', lane_note: 'quiet', lane_report: `${now - 120}-7-8`, goal_startup: 'ready' }, status: { state: 'idle', msg: 'still here' }, state: 'live' },
      t5: { address: 't5', parent: coord, name: 'appStarting', labels: { lane_of: coord, lane_mode: 'unit', lane_state: 'working', lane_note: 's', lane_report: 'start-g.x', goal_startup: 'pending' }, status: null, state: 'live' },
      tOrch: { address: 'tOrch', parent: coord, name: 'appWaiting', labels: { lane_of: coord, lane_mode: 'orchestrator', lane_state: 'working', lane_note: 'orch', lane_report: `${now - 15}-1-2`, goal_startup: 'ready' }, status: { state: 'idle' }, state: 'live' },
      tOrchChild: { address: 'tOrchC', parent: 'tOrch', name: 'orchChild', labels: { lane_of: 'tOrch', lane_mode: 'unit', lane_state: 'working', lane_note: 'child', lane_report: `${now}-1-3`, goal_startup: 'ready' }, status: { state: 'working' }, state: 'live' },
      t6: { address: 't6', parent: coord, name: 'appWorking', labels: { lane_of: coord, lane_mode: 'unit', lane_state: 'working', lane_note: 'w', lane_report: `${now - 30}-9-10`, goal_startup: 'ready' }, status: { state: 'working', msg: 'live msg' }, state: 'live' },
      t7: { address: 't7', parent: coord, name: 'appDone', labels: { lane_of: coord, lane_mode: 'unit', lane_state: 'done', lane_note: 'done note', lane_report: `/tmp/r/${now - 3600}-11-12.md`, goal_startup: 'ready' }, status: { state: 'done' }, state: 'live' },
      t8: { address: 't8', parent: 'other', name: 'otherLane', labels: { lane_of: 'other', lane_mode: 'unit', lane_state: 'working', lane_note: 'o', lane_report: `${now}-13-14`, goal_startup: 'ready' }, status: { state: 'working' }, state: 'live' },
      tOld: { address: 'tOld', parent: coord, name: 'oldApp', labels: { lane_of: coord, lane_mode: 'unit', lane_state: 'working', lane_note: 'old', lane_report: `${now - 100}-21-22`, goal_startup: 'ready' }, status: { state: 'working' }, state: 'live' },
      tNew: { address: 'tNew', parent: coord, name: 'newApp', labels: { lane_of: coord, lane_mode: 'unit', lane_state: 'working', lane_note: 'new', lane_report: `${now - 10}-23-24`, goal_startup: 'ready' }, status: { state: 'working' }, state: 'live' },
      tLongD: { address: 'tLongD', parent: coord, name: 'longDoneApp', labels: { lane_of: coord, lane_mode: 'unit', lane_state: 'done', lane_note: 'ld', lane_report: longPath, goal_startup: 'ready' }, status: { state: 'done' }, state: 'live' },
      tGone: { address: 'tGone', parent: coord, name: 'doneGone', labels: { lane_of: coord, lane_mode: 'unit', lane_state: 'done', lane_note: 'g', lane_report: `/tmp/r/${now - 7200}-25-26.md`, goal_startup: 'ready' }, status: null, state: 'live' },
    }
  };
  const dbFile = join(root, 'db.json');
  await writeFile(dbFile, JSON.stringify(db));
  const envBase = {
    ...process.env, PATH: `${root}:${process.env.PATH}`,
    APP_DB: dbFile, CALLS_FILE: calls,
    HERDR_ENV: '', HC_TERMINAL_ID: coord,
    HC_SOCKET: 'mock-socket', HC_SESSION: 'mock-session',
  };

  const r2 = await run('bash', [join(scripts, 'lane.sh'), 'board', coord], { cwd: root, env: envBase, timeout: 10000 });
  const out = r2.stdout;
  for (const s of ['needs-human', 'needs-coordinator', 'exited', 'stopped', 'starting', 'working', 'done']) {
    assert.match(out, new RegExp(s));
  }
  // exact LANE name order: working group old before new
  const lanes = out.trim().split('\n').slice(1).map(l => l.trim().split(/\s+/)[1]);
  const expectedApp = ['appHuman', 'appCoord', 'appExited', 'appStopped', 'appStarting', 'appWaiting', 'oldApp', 'appWorking', 'newApp', 'longDoneApp', 'doneGone', 'appDone'];
  assert.deepEqual(lanes, expectedApp);
  // a lane that declared done and whose agent then quit stays done
  assert.match(out.split('\n').find(l => l.includes('doneGone')), /^done\s/);
  // live msg overrides
  assert.match(out, /still here/);
  assert.match(out, /live msg/);
  assert.match(out, /need input/);
  // long path in full
  assert.match(out, new RegExp(longPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const longLine = out.split('\n').find(l => l.includes('longDoneApp'));
  assert.ok(longLine.endsWith(longPath), 'done row should end with report path');
  // escalated row long path (appCoord uses longPath)
  const escLine = out.split('\n').find(l => l.includes('appCoord'));
  assert.ok(escLine.endsWith(longPath), 'escalated row should end with report path');
  assert.doesNotMatch(out, /otherLane/);

  const emptyDb = { terminals: { [coord]: { address: coord, parent: null, name: 'coord', labels: {}, status: { state: 'idle' }, state: 'live' } } };
  const emptyFile = join(root, 'empty.json');
  await writeFile(emptyFile, JSON.stringify(emptyDb));
  const r3 = await run('bash', [join(scripts, 'lane.sh'), 'board'], { cwd: root, env: { ...envBase, APP_DB: emptyFile }, timeout: 10000 });
  assert.match(r3.stdout, new RegExp(`no lanes for ${coord}`));

  // terminal name argument resolves
  const namedDb = JSON.parse(JSON.stringify(db));
  namedDb.terminals.coordAlias = { address: coord, parent: null, name: 'coordAlias', labels: {}, status: { state: 'idle' }, state: 'live' };
  const namedFile = join(root, 'named.json');
  await writeFile(namedFile, JSON.stringify(namedDb));
  const r4 = await run('bash', [join(scripts, 'lane.sh'), 'board', 'coordAlias'], { cwd: root, env: { ...envBase, APP_DB: namedFile }, timeout: 10000 });
  assert.match(r4.stdout, /appHuman/);

  // hc ls failing
  await assert.rejects(
    run('bash', [join(scripts, 'lane.sh'), 'board', coord], { cwd: root, env: { ...envBase, FAIL_LS: '1' }, timeout: 10000 }),
    /could not list terminals/);

  const c = await readFile(calls, 'utf8');
  assert.doesNotMatch(c, /label|send|report-metadata/);

  const r5 = await run('bash', [join(scripts, 'lane.sh'), 'board'], { cwd: root, env: envBase, timeout: 10000 });
  assert.match(r5.stdout, /appHuman/);
});

for (const mode of ['TUI', 'app']) {
  test(`board ${mode} drops a startup dialog once it was answered`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'herdr-board-startup-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await makeStubs(root);
    const report = `/tmp/r/${Math.floor(Date.now() / 1000)}-1-2.md`;
    // [name, goal_startup, lane_state, agent status, expected board status]
    const lanes = [
      ['openDialog', 'blocked', 'working', 'blocked', 'needs-human'],
      ['unknownAgent', 'blocked', 'working', null, 'needs-human'],
      ['nowWorking', 'blocked', 'working', 'working', 'working'],
      ['nowStopped', 'blocked', 'working', 'idle', 'stopped'],
      ['nowEscalated', 'blocked', 'escalated', 'idle', 'needs-coordinator'],
      ['nowDone', 'blocked', 'done', 'idle', 'done'],
      ['doneAndGone', 'blocked', 'done', null, 'done'],
      ['doneNewDialog', 'blocked', 'done', 'blocked', 'needs-human'],
      ['failedStart', 'failed', 'working', 'idle', 'needs-human'],
      ['failedThenDone', 'failed', 'done', 'idle', 'done'],
    ];
    const meta = ([, goal_startup, lane_state]) => ({ lane_of: 'coord', lane_mode: 'unit', lane_state, lane_note: 'n', lane_report: report, goal_startup });
    const db = mode === 'TUI'
      ? Object.fromEntries(lanes.map(l => [l[0], { pane_id: `p${l[0]}`, name: l[0], agent_status: l[3], tokens: meta(l) }]))
      : { terminals: Object.fromEntries(lanes.map(l => [l[0], { address: `t${l[0]}`, parent: 'coord', name: l[0], labels: meta(l), status: l[3] && { state: l[3] }, state: 'live' }])) };
    const dbFile = join(root, 'db.json');
    await writeFile(dbFile, JSON.stringify(db));
    const env = { ...process.env, PATH: `${root}:${process.env.PATH}`, TUI_DB: dbFile, APP_DB: dbFile,
      ...(mode === 'TUI' ? { HERDR_ENV: '1', HERDR_PANE_ID: 'coord' } : { HERDR_ENV: '', HC_TERMINAL_ID: 'coord', HC_SOCKET: 'mock-socket', HC_SESSION: 'mock-session' }) };
    const { stdout } = await run('bash', [join(scripts, 'lane.sh'), 'board', '--json'], { cwd: root, env, timeout: 10000 });
    const shown = Object.fromEntries(JSON.parse(stdout).lanes.map(l => [l.name, l.status]));
    assert.deepEqual(shown, Object.fromEntries(lanes.map(l => [l[0], l[4]])));
  });
}

test('board TUI with explicit pane shows that coordinator lanes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'herdr-board-tui-pane-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await makeStubs(root);
  const calls = join(root, 'calls');
  await writeFile(calls, '');
  const now = Math.floor(Date.now() / 1000);
  const db = {
    a: { pane_id: 'pA', name: 'laneA', agent: 'claude', agent_status: 'working',
      tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'working', lane_note: 'x', lane_report: `${now}-1-2`, goal_startup: 'ready' } },
    b: { pane_id: 'pB', name: 'laneB', agent: 'claude', agent_status: 'idle',
      tokens: { lane_of: 'othercoord', lane_mode: 'unit', lane_state: 'working', lane_note: 'y', lane_report: `${now}-3-4`, goal_startup: 'ready' } },
  };
  const dbFile = join(root, 'db.json');
  await writeFile(dbFile, JSON.stringify(db));
  const env = {
    ...process.env, PATH: `${root}:${process.env.PATH}`,
    TUI_DB: dbFile, CALLS_FILE: calls,
    HERDR_ENV: '1', HERDR_PANE_ID: 'someoneelse',
  };
  const { stdout } = await run('bash', [join(scripts, 'lane.sh'), 'board', 'coord'], { cwd: root, env, timeout: 10000 });
  assert.match(stdout, /laneA/);
  assert.doesNotMatch(stdout, /laneB/);
});

test('board usage and missing id', async t => {
  const root = await mkdtemp(join(tmpdir(), 'herdr-board-usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await makeStubs(root);
  const env = { ...process.env, PATH: `${root}:${process.env.PATH}`, HERDR_ENV: '1' };
  await assert.rejects(run('bash', [join(scripts, 'lane.sh'), 'board'], { cwd: root, env, timeout: 10000 }), /usage/);
});
const evil = 'a\u001b[31mb\u001b]0;x\u0007c\u009bd\u001fe\u007ff';
// eslint-disable-next-line no-control-regex
const bad = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

test('board strips control characters and caps the report path', async t => {
  const root = await mkdtemp(join(tmpdir(), 'herdr-board-ctl-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await makeStubs(root);
  const now = Math.floor(Date.now() / 1000);
  const longReport = `/tmp/${'x'.repeat(200)}/${now}-1-2.md`;
  const evilReport = `/tmp/r/${evil}/${now}-1-2.md`;
  const tuiDb = {
    a: { pane_id: 'pA', name: `n${evil}`, agent_status: 'idle', tokens: { lane_of: 'coord', lane_state: 'done', lane_note: evil, lane_report: evilReport, goal_startup: 'ready' } },
    b: { pane_id: 'pB', name: 'longrep', agent_status: 'idle', tokens: { lane_of: 'coord', lane_state: 'done', lane_note: 'n', lane_report: longReport, goal_startup: 'ready' } },
    c: { pane_id: 'pC', name: 'numeric', agent_status: 'idle', tokens: { lane_of: 'coord', lane_state: 'done', lane_note: 5, lane_report: 7, goal_startup: 'ready' } },
  };
  const tuiFile = join(root, 'tui.json');
  await writeFile(tuiFile, JSON.stringify(tuiDb));
  const tui = await run('bash', [join(scripts, 'lane.sh'), 'board'], { cwd: root, timeout: 10000,
    env: { ...process.env, PATH: `${root}:${process.env.PATH}`, TUI_DB: tuiFile, HERDR_ENV: '1', HERDR_PANE_ID: 'coord' } });
  assert.doesNotMatch(tui.stdout, bad);
  const rows = tui.stdout.trim().split('\n').slice(1);
  assert.equal(rows.length, 3);
  for (const r of rows) assert.match(r, /^done\s+\S+/);
  assert.ok(rows.some(r => /^done\s+n/.test(r) && r.includes('pA')));
  const lr = rows.find(r => r.includes('longrep'));
  const tail = lr.slice(lr.indexOf('/tmp/'));
  assert.equal(tail.length, 120);
  assert.ok(tail.endsWith('...'));
  assert.ok(rows.some(r => r.includes('numeric')));

  const appDb = { terminals: {
    coord: { address: 'coord', parent: null, name: 'coord', labels: {}, status: { state: 'idle' }, state: 'live' },
    t1: { address: 't1', parent: 'coord', name: `n${evil}`, labels: { lane_of: 'coord', lane_state: 'working', lane_note: evil, lane_report: evilReport }, status: { state: 'working', msg: evil }, state: 'live' },
    t2: { address: 't2', parent: 'coord', name: 'longrep', labels: { lane_of: 'coord', lane_state: 'done', lane_note: 'n', lane_report: longReport }, status: { state: 'done' }, state: 'live' },
    t3: { address: 't3', parent: 'coord', name: 'numeric', labels: { lane_of: 'coord', lane_state: 'done', lane_note: 5, lane_report: 7 }, status: { state: 'done' }, state: 'live' },
    t4: { address: 't4', parent: 'coord', name: `d${evil}`, labels: { lane_of: 'coord', lane_state: 'done', lane_note: evil, lane_report: evilReport }, status: { state: 'done' }, state: 'live' },
  } };
  const appFile = join(root, 'app.json');
  await writeFile(appFile, JSON.stringify(appDb));
  const app = await run('bash', [join(scripts, 'lane.sh'), 'board', 'coord'], { cwd: root, timeout: 10000,
    env: { ...process.env, PATH: `${root}:${process.env.PATH}`, APP_DB: appFile, HERDR_ENV: '', HC_TERMINAL_ID: 'coord' } });
  assert.doesNotMatch(app.stdout, bad);
  const arows = app.stdout.trim().split('\n').slice(1);
  assert.equal(arows.length, 4);
  assert.ok(arows.some(r => /^working\s+n/.test(r) && r.includes('t1')));
  assert.ok(arows.some(r => /^done\s+d/.test(r) && r.includes('t4')));
  const alr = arows.find(r => r.includes('longrep'));
  assert.equal(alr.slice(alr.indexOf('/tmp/')).length, 120);
  assert.ok(arows.some(r => /^done\s+numeric/.test(r)));
});

test('board app reports unreadable terminals and list failures', async t => {
  const root = await mkdtemp(join(tmpdir(), 'herdr-board-fail-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await makeStubs(root);
  const mk = (a, labels) => ({ address: a, parent: 'coord', name: a, labels: { lane_of: 'coord', lane_state: 'done', lane_note: 'n', ...labels }, status: { state: 'done' }, state: 'live' });
  const db = { terminals: { coord: { address: 'coord', parent: null, name: 'coord', labels: {}, status: { state: 'idle' }, state: 'live' }, t1: mk('t1'), t2: mk('t2'), t3: mk('t3'), t4: mk('t4') } };
  const dbFile = join(root, 'db.json');
  await writeFile(dbFile, JSON.stringify(db));
  const env = { ...process.env, PATH: `${root}:${process.env.PATH}`, APP_DB: dbFile, HERDR_ENV: '', HC_TERMINAL_ID: 'coord' };
  const board = (extra) => run('bash', [join(scripts, 'lane.sh'), 'board', 'coord'], { cwd: root, timeout: 10000, env: { ...env, ...extra } });

  const part = await board({ GET_MODE: 't1=fail,t2=oops' });
  assert.match(part.stderr, /could not read 2 of 4 lane terminals/);
  assert.match(part.stdout, /t3/);
  assert.match(part.stdout, /t4/);
  assert.doesNotMatch(part.stdout, /t1|t2/);

  await assert.rejects(board({ GET_MODE: 't1=fail,t2=oops,t3=fail,t4=oops' }), e => {
    assert.match(e.stderr, /could not read 4 of 4 lane terminals/);
    assert.doesNotMatch(e.stdout + e.stderr, /no lanes for/);
    return true;
  });

  await assert.rejects(board({ LS_RAW: '{}' }), /could not list terminals/);
});

test('board TUI fails when agent list has no agents array', async t => {
  const root = await mkdtemp(join(tmpdir(), 'herdr-board-tuifail-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await makeStubs(root);
  const env = { ...process.env, PATH: `${root}:${process.env.PATH}`, TUI_DB: join(root, 'none'), TUI_RAW: '{"error":"x"}', HERDR_ENV: '1', HERDR_PANE_ID: 'coord' };
  await assert.rejects(run('bash', [join(scripts, 'lane.sh'), 'board'], { cwd: root, env, timeout: 10000 }), /could not list agents/);
});

test('board treats empty listings as failures and survives nameless lanes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'herdr-board-empty-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await makeStubs(root);
  const base = { ...process.env, PATH: `${root}:${process.env.PATH}` };
  const tuiEnv = { ...base, TUI_DB: join(root, 'none'), HERDR_ENV: '1', HERDR_PANE_ID: 'coord' };
  const appFile = join(root, 'app.json');
  await writeFile(appFile, JSON.stringify({ terminals: { coord: { address: 'coord', parent: null, name: 'coord', labels: {}, status: { state: 'idle' }, state: 'live' } } }));
  const appEnv = { ...base, APP_DB: appFile, HERDR_ENV: '', HC_TERMINAL_ID: 'coord' };
  const board = (env, ...a) => run('bash', [join(scripts, 'lane.sh'), 'board', ...a], { cwd: root, env, timeout: 10000 });

  await assert.rejects(board({ ...tuiEnv, TUI_RAW: ' \n' }), /could not list agents/);
  await assert.rejects(board({ ...appEnv, LS_RAW: ' \n' }, 'coord'), /could not list terminals/);

  const dbFile = join(root, 'tui.json');
  await writeFile(dbFile, JSON.stringify({
    a: { pane_id: 'pA', name: 'normal', agent_status: 'idle', tokens: { lane_of: 'coord', lane_state: 'done', lane_note: 'x\u202ey\u200bz\u00adw\u{e0041}v', goal_startup: 'ready' } },
    b: { agent_status: 'idle', tokens: { lane_of: 'coord', lane_state: 'done', lane_note: 'nameless', goal_startup: 'ready' } },
  }));
  const r = await board({ ...tuiEnv, TUI_DB: dbFile });
  assert.equal(r.stdout.trim().split('\n').length, 3);
  assert.match(r.stdout, /normal/);
  assert.match(r.stdout, /nameless/);
  assert.doesNotMatch(r.stdout, /[\u202e\u200b\u00ad\u{e0041}]/u);
  assert.match(r.stdout, /x y z w v/);
});

test('board shows a working lane with its last milestone note and report path', async t => {
  const root = await mkdtemp(join(tmpdir(), 'herdr-board-milestone-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await makeStubs(root);
  const now = Math.floor(Date.now() / 1000);
  const copy = `/tmp/herdr-spawn-reports-1000/${now - 30}-1-2.md`;
  const db = {
    ms: { pane_id: 'pMs', name: 'msLane', agent: 'claude', agent_status: 'working',
      tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'working', lane_note: 'schema migrated', lane_report: copy, goal_startup: 'ready' } },
    plain: { pane_id: 'pPlain', name: 'plainLane', agent: 'claude', agent_status: 'working',
      tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: 'working', lane_note: 'busy', lane_report: `${now - 5}-3-4`, goal_startup: 'ready' } },
  };
  const dbFile = join(root, 'db.json');
  await writeFile(dbFile, JSON.stringify(db));
  const env = { ...process.env, PATH: `${root}:${process.env.PATH}`, TUI_DB: dbFile, HERDR_ENV: '1', HERDR_PANE_ID: 'coord' };
  const { stdout } = await run('bash', [join(scripts, 'lane.sh'), 'board'], { cwd: root, env, timeout: 10000 });
  const ms = stdout.split('\n').find(l => l.includes('msLane'));
  assert.match(ms, /^working\s/);
  assert.ok(ms.includes(`schema migrated  ${copy}`), ms);
  const plain = stdout.split('\n').find(l => l.includes('plainLane'));
  assert.ok(!plain.includes('/'), plain);
});

async function tuiBoard(t, db) {
  const root = await mkdtemp(join(tmpdir(), 'herdr-board-orch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await makeStubs(root);
  const dbFile = join(root, 'db.json');
  await writeFile(dbFile, JSON.stringify(db));
  const env = { ...process.env, PATH: `${root}:${process.env.PATH}`, TUI_DB: dbFile, HERDR_ENV: '1', HERDR_PANE_ID: 'coord' };
  return (await run('bash', [join(scripts, 'lane.sh'), 'board'], { cwd: root, env, timeout: 10000 })).stdout;
}

const idleOrch = { pane_id: 'pOrch', name: 'orch', agent: 'claude', agent_status: 'idle',
  tokens: { lane_of: 'coord', lane_mode: 'orchestrator', lane_state: 'working', lane_note: 'o', lane_report: '1-1-1', goal_startup: 'ready' } };

test('board TUI shows an idle orchestrator whose only own lane is escalated as stopped', async t => {
  const stdout = await tuiBoard(t, {
    orch: idleOrch,
    child: { pane_id: 'pChild', name: 'child', agent: 'claude', agent_status: 'idle',
      tokens: { lane_of: 'pOrch', lane_mode: 'unit', lane_state: 'escalated', lane_note: 'q', lane_report: '1-1-2', goal_startup: 'ready' } },
  });
  const row = stdout.split('\n').find(l => l.includes(' orch '));
  assert.match(row, /^stopped /);
});

test('board TUI survives a non-object element in the agent list', async t => {
  const stdout = await tuiBoard(t, {
    junk: 'garbage',
    orch: idleOrch,
    child: { pane_id: 'pChild', name: 'child', agent: 'claude', agent_status: 'working',
      tokens: { lane_of: 'pOrch', lane_mode: 'unit', lane_state: 'working', lane_note: 'c', lane_report: '1-1-2', goal_startup: 'ready' } },
  });
  assert.match(stdout.split('\n').find(l => l.includes(' orch ')), /^waiting /);
});

const reportText = `- **Status:** done
**Done**: shipped the \u001b[31mparser
VERIFIED: npm test, 12 pass
Artifacts: feat/x
Next: verify and merge (coordinator)
Needs: none

Done: a later line that must not win
`;

// The same lanes on both surfaces: an orchestrator with own lanes, a lane with a structured report and a goal, and a
// lane with a plain report.
async function richBoard(t, surface, { orchChildren = ['working', 'done', 'blocked'], extra = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'herdr-board-rich-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await makeStubs(root);
  const now = Math.floor(Date.now() / 1000);
  const goalId = 'g.abcDEF123456';
  const state = join(root, 'state');
  await mkdir(join(state, 'herdr-spawn', 'goals', goalId), { recursive: true });
  await writeFile(join(state, 'herdr-spawn', 'goals', goalId, 'goal.json'),
    JSON.stringify({ goal_id: goalId, objective: 'Ship the \u001b[1mparser for every report header that a lane can write\nsecond line', agent: 'codex', goal_mode: 'native' }));
  const report = join(root, `${now - 60}-1-1.md`);
  const legacy = join(root, `${now - 50}-1-1.md`);
  const linked = join(root, `${now - 40}-1-1.md`);
  await writeFile(report, reportText);
  await writeFile(legacy, '# Report\n\nAll good.\n');
  await symlink(report, linked);

  const childStates = {
    working: ['working', 'working'], blocked: ['working', 'blocked'], done: ['done', 'idle'],
    escalated: ['escalated', 'idle'], stopped: ['working', 'idle'],
  };
  const lanes = [
    { at: 'xOrch', name: 'orch', of: 'coord', mode: 'orchestrator', state: 'working', agent: 'idle', note: 'split in lanes', report: `${now - 90}-1-1` },
    ...orchChildren.map((s, i) => ({ at: `xKid${i}`, name: `kid-${s}`, of: 'xOrch', mode: 'unit', state: childStates[s][0], agent: childStates[s][1], note: `note ${s}`, report: `${now - 10 - i}-1-1` })),
    { at: 'xRep', name: 'reported', of: 'coord', mode: 'unit', state: 'done', agent: 'idle', note: 'raw note', report, goal: goalId },
    { at: 'xLeg', name: 'legacy', of: 'coord', mode: 'driver', state: 'done', agent: 'idle', note: 'legacy note', report: legacy, goal: 'g.missing00000' },
    { at: 'xLnk', name: 'linked', of: 'coord', mode: 'unit', state: 'done', agent: 'idle', note: 'linked note', report: linked },
    ...extra,
  ];
  const dbFile = join(root, 'db.json');
  const calls = join(root, 'reads');
  const env = { ...process.env, PATH: `${root}:${process.env.PATH}`, XDG_STATE_HOME: state, HERDR_SPAWN_BOARD_DIR: join(root, 'board'), READS_FILE: calls };
  const meta = l => ({ lane_of: l.of, lane_mode: l.mode, lane_state: l.state, lane_note: l.note, lane_report: l.report, goal_startup: 'ready', ...(l.goal ? { goal_id: l.goal } : {}) });
  if (surface === 'tui') {
    await writeFile(dbFile, JSON.stringify(Object.fromEntries(lanes.map(l => [l.at, { pane_id: l.at, name: l.name, agent: 'codex', agent_status: l.agent, tokens: meta(l) }]))));
    Object.assign(env, { TUI_DB: dbFile, HERDR_ENV: '1', HERDR_PANE_ID: 'coord' });
  } else {
    const terminals = { coord: { address: 'coord', parent: null, name: 'coord', labels: {}, status: { state: 'idle' }, state: 'live' } };
    for (const l of lanes) terminals[l.at] = { address: l.at, parent: l.of, name: l.name, labels: meta(l), status: { state: l.agent }, state: 'live' };
    await writeFile(dbFile, JSON.stringify({ terminals }));
    Object.assign(env, { APP_DB: dbFile, HERDR_ENV: '', HC_TERMINAL_ID: 'coord' });
  }
  const board = (args = [], more = {}) => run('bash', [join(scripts, 'lane.sh'), 'board', ...args], { cwd: root, env: { ...env, ...more }, timeout: 60000 });
  return { root, now, goalId, report, legacy, calls, board };
}

const rowOf = (stdout, name) => {
  const row = stdout.split('\n').find(l => l.includes(name));
  assert.ok(row, `no row for ${name} in:\n${stdout}`);
  return row;
};

for (const surface of ['tui', 'app']) {
  test(`board ${surface}: a blocked own lane keeps an idle orchestrator from waiting, and the note rolls its lanes up`, async t => {
    const { board } = await richBoard(t, surface);
    const { stdout } = await board();
    assert.deepEqual(stdout.split('\n')[0].trim().split(/\s+/), ['STATUS', 'LANE', 'AT', 'AGE', 'NOTE']);
    assert.match(rowOf(stdout, 'orch '), /^stopped .*split in lanes {2}\[orch: 1\/3 done, 1 working, 1 needs-human!\]$/);
    assert.doesNotMatch(stdout, /kid-/);
  });

  test(`board ${surface}: an orchestrator waits only while an own lane works and none needs an answer`, async t => {
    const cases = [
      [['working', 'done', 'working'], 'waiting', '1/3 done, 2 working'],
      [['working', 'escalated'], 'stopped', '0/2 done, 1 working, 1 needs-coordinator!'],
      [['stopped'], 'stopped', '0/1 done, 1 stopped!'],
      [['done', 'done'], 'stopped', '2/2 done'],
    ];
    for (const [orchChildren, status, label] of cases) {
      const { stdout } = await (await richBoard(t, surface, { orchChildren })).board();
      const row = rowOf(stdout, 'orch ');
      assert.ok(row.startsWith(`${status} `), row);
      assert.ok(row.endsWith(`[orch: ${label}]`), row);
    }
    const { stdout } = await (await richBoard(t, surface, { orchChildren: [] })).board();
    assert.match(rowOf(stdout, 'orch '), /^stopped .*split in lanes$/);
  });

  test(`board ${surface} --detail shows goals, structured reports, rollups and next steps`, async t => {
    const { board } = await richBoard(t, surface);
    const { stdout } = await board(['--detail']);
    const [head, ...rows] = stdout.trimEnd().split('\n');
    assert.deepEqual(head.split(/\s+/), ['STATUS', 'LANE', 'MODE', 'GOAL', 'DONE', 'NEXT', 'AGE']);
    assert.equal(rows.length, 4);
    const cell = (row, col, next) => row.slice(head.indexOf(col), next ? head.indexOf(next) : undefined).trim();
    const reported = rowOf(stdout, 'reported');
    assert.equal(cell(reported, 'GOAL', 'DONE'), 'Ship the  [1mparser for every report ...');
    assert.equal(cell(reported, 'DONE', 'NEXT'), 'shipped the  [31mparser');
    assert.equal(cell(reported, 'NEXT', 'AGE'), 'verify and merge (coordinator)');
    assert.match(cell(reported, 'AGE'), /^1m$/);
    const legacy = rowOf(stdout, 'legacy');
    assert.equal(cell(legacy, 'MODE', 'GOAL'), 'driver');
    assert.equal(cell(legacy, 'GOAL', 'DONE'), '-');
    assert.equal(cell(legacy, 'DONE', 'NEXT'), 'legacy note');
    assert.equal(cell(legacy, 'NEXT', 'AGE'), 'coordinator: verify & integ...');
    const orch = rowOf(stdout, 'orch ');
    assert.equal(cell(orch, 'MODE', 'GOAL'), 'orch');
    assert.equal(cell(orch, 'DONE', 'NEXT'), '1/3 done, 1 working, 1 needs-human!; ...');
    assert.equal(cell(orch, 'NEXT', 'AGE'), '1 needs-human!; coordinator...');
    assert.doesNotMatch(stdout, bad);
  });

  test(`board ${surface} --tree lists own lanes by urgency under their orchestrator`, async t => {
    const { board } = await richBoard(t, surface);
    for (const args of [['--tree'], ['--tree', '--detail'], ['--detail', 'coord', '--tree']]) {
      const lines = (await board(args)).stdout.trimEnd().split('\n').slice(1);
      const at = lines.findIndex(l => l.startsWith('stopped') && l.includes(' orch '));
      assert.match(lines[at + 1], /^needs-human +├─ kid-blocked /);
      assert.match(lines[at + 2], /^working +├─ kid-working /);
      assert.match(lines[at + 3], /^done +└─ kid-done /);
      assert.equal(lines.length, 7);
    }
  });

  test(`board ${surface} --json prints one object with nested lanes`, async t => {
    const { board, report, legacy, goalId } = await richBoard(t, surface);
    const { stdout } = await board(['--json', '--detail']);
    const out = JSON.parse(stdout);
    assert.deepEqual(Object.keys(out), ['coordinator', 'lanes', 'peer_board']);
    assert.equal(out.coordinator, 'coord');
    assert.equal(out.peer_board, null);
    const by = Object.fromEntries(out.lanes.map(l => [l.name, l]));
    assert.deepEqual(Object.keys(by.reported).sort(), ['age', 'age_sec', 'at', 'children', 'goal_id', 'goal_objective', 'goal_unverified', 'lane_mode', 'name', 'next_step', 'note', 'report_header', 'report_path', 'rollup', 'status']);
    assert.deepEqual(by.reported.report_header, { status: 'done', done: 'shipped the  [31mparser', verified: 'npm test, 12 pass', artifacts: 'feat/x', next: 'verify and merge (coordinator)', needs: 'none' });
    assert.equal(by.reported.report_path, report);
    assert.equal(by.reported.goal_id, goalId);
    assert.equal(by.reported.goal_objective, 'Ship the  [1mparser for every report header that a lane can write');
    assert.equal(by.reported.goal_unverified, false);
    assert.equal(by.reported.note, 'raw note');
    assert.ok(by.reported.age_sec >= 60 && by.reported.age === '1m');
    assert.equal(by.reported.rollup, null);
    assert.deepEqual(by.reported.children, []);
    assert.equal(by.legacy.report_header, null);
    assert.equal(by.legacy.report_path, legacy);
    assert.equal(by.legacy.goal_objective, null);
    assert.equal(by.legacy.next_step, 'coordinator: verify & integrate');
    assert.equal(by.linked.report_header, null, 'a symlinked report is not read');
    assert.deepEqual(by.orch.rollup, { total: 3, done: 1, working: 1, starting: 0, needs_human: 1, needs_coordinator: 0, exited: 0, stopped: 0 });
    assert.equal(by.orch.next_step, 'coordinator: nudge');
    assert.equal(by.orch.report_path, null);
    assert.deepEqual(by.orch.children.map(c => [c.name, c.status, c.next_step]), [
      ['kid-blocked', 'needs-human', 'human: answer dialog'], ['kid-working', 'working', 'lane: working'], ['kid-done', 'done', 'coordinator: verify & integrate']]);

    const none = await board(['nobody', '--json'], surface === 'app' ? { HC_TERMINAL_ID: 'xRep' } : {}).catch(e => e);
    if (surface === 'tui') assert.equal(none.stdout, '{"coordinator":"nobody","lanes":[],"peer_board":null}\n');
    else assert.match(none.stderr, /no terminal nobody/);
    const empty = await board(['--json', 'xRep']);
    assert.equal(empty.stdout, '{"coordinator":"xRep","lanes":[],"peer_board":null}\n');
  });

  test(`board ${surface}: a report's needs and next steps apply only in the state that declared them`, async t => {
    const now = Math.floor(Date.now() / 1000);
    const dir = await mkdtemp(join(tmpdir(), 'herdr-board-needs-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, `${now}-1-1.md`);
    await writeFile(file, 'Status: escalated\nNext: wait\nNeeds: pick A or B\n');
    const lane = (at, state, agent) => ({ at, name: at, of: 'coord', mode: 'unit', state, agent, note: 'n', report: file });
    const { board } = await richBoard(t, surface, { extra: [lane('xAsk', 'escalated', 'idle'), lane('xMile', 'working', 'working'), lane('xIdle', 'working', 'idle'), lane('xBlock', 'working', 'blocked')] });
    const next = Object.fromEntries(JSON.parse((await board(['--json'])).stdout).lanes.map(l => [l.name, l.next_step]));
    assert.equal(next.xAsk, 'coordinator: pick A or B');
    assert.equal(next.xMile, 'wait');
    assert.equal(next.xIdle, 'coordinator: nudge');
    assert.equal(next.xBlock, 'human: answer dialog');
  });
}

test('board rejects unknown flags, empty and extra coordinators', async t => {
  const { board } = await richBoard(t, 'tui');
  for (const args of [['--bogus'], ['-d'], ['a', 'b'], [''], ['--json', 'a', '--tree', 'b']]) {
    await assert.rejects(board(args), /board \[--detail\] \[--tree\] \[--json\] \[<coordinator>\]/);
  }
});

test('board app lists terminals once and reads every lane once', async t => {
  const { board, calls } = await richBoard(t, 'app');
  await board();
  const reads = (await readFile(calls, 'utf8')).trim().split('\n');
  assert.equal(reads.filter(r => r.startsWith('ls')).length, 1);
  assert.deepEqual(reads.filter(r => r.startsWith('get')).sort(), ['xKid0', 'xKid1', 'xKid2', 'xLeg', 'xLnk', 'xOrch', 'xRep'].map(a => `get ${a} --json`));
});

test('board app warns about an unreadable lane under an orchestrator without failing', async t => {
  const { board } = await richBoard(t, 'app');
  const r = await board([], { GET_MODE: 'xKid2=fail' });
  assert.match(r.stderr, /could not read 1 of 3 lane terminals under orchestrators/);
  assert.match(rowOf(r.stdout, 'orch '), /\[orch: 1\/2 done, 1 working\]$/);
});

test('board keeps the report path last after an orchestrator rollup', async t => {
  const path = '/tmp/herdr-spawn-reports-1000/1795731537-389430-26162.md';
  const { board } = await richBoard(t, 'tui', { extra: [
    { at: 'xOd', name: 'orchDone', of: 'coord', mode: 'orchestrator', state: 'done', agent: 'idle', note: 'integrated', report: path },
    { at: 'xOdKid', name: 'odKid', of: 'xOd', mode: 'unit', state: 'done', agent: 'idle', note: 'k', report: '1-1-1' },
  ] });
  const row = rowOf((await board()).stdout, 'orchDone');
  assert.ok(row.endsWith(`integrated  [orch: 1/1 done]  ${path}`), row);
});

test('board footer names an orchestrator whose own peer board has expired events', async t => {
  const { root, board, now } = await richBoard(t, 'tui');
  const mkBoard = async (coord, id, expires) => {
    for (const d of ['board', `board/${coord}`, `board/${coord}/events`]) await mkdir(join(root, d), { recursive: true, mode: 0o700 });
    await writeFile(join(root, 'board', coord, 'events', `${id}.json`), JSON.stringify({
      id, ts: 1, from: 'a', from_addr: 'pA', to: 'b', to_addr: 'pB', type: 'dep-changed', ref: 'r', summary: 's', file: null, sha256: 'x', expires_at: expires,
    }), { mode: 0o600 });
  };
  await mkBoard('coord', '1-1-1', now + 9999);
  await mkBoard('xOrch', '2-1-1', now + 9999);
  const calm = await board();
  assert.match(calm.stdout, /^board: 1 event \(1 dep-changed, 0 expired\)$/m);
  assert.doesNotMatch(calm.stdout, /^orch /m);
  await mkBoard('xOrch', '3-1-1', now - 5);
  assert.match((await board(['--detail'])).stdout, /\nboard: 1 event .*\norch orch board: 2 events \(2 dep-changed, 1 expired\)\n$/);
  const json = JSON.parse((await board(['--json'])).stdout);
  assert.equal(json.peer_board, 'board: 1 event (1 dep-changed, 0 expired)');
});

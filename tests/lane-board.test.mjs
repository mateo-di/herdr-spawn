import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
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

import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const laneSh = fileURLToPath(new URL('../skills/herdr-spawn/scripts/lane.sh', import.meta.url));

const stubCli = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const base = path.basename(process.argv[1]);
const calls = process.env.CALLS_FILE;
if (calls) fs.appendFileSync(calls, base + ' ' + args.join(' ') + '\\n');

if (base === 'herdr') {
  const db = JSON.parse(fs.readFileSync(process.env.TUI_DB, 'utf8'));
  const list = Object.values(db);
  if (args[0] === 'agent' && args[1] === 'list') {
    process.stdout.write(JSON.stringify({ result: { agents: list } }));
    process.exit(0);
  }
  if (args[0] === 'agent' && args[1] === 'get') {
    const key = args[2];
    const a = list.find(x => x.pane_id === key || x.name === key);
    if (!a) process.exit(1);
    process.stdout.write(JSON.stringify({ result: { agent: a } }));
    process.exit(0);
  }
  process.exit(0);
}

if (base === 'hc') {
  const db = JSON.parse(fs.readFileSync(process.env.APP_DB, 'utf8'));
  const list = Object.values(db.terminals || {});
  if (args[0] === 'ls' && args[1] === '--json') {
    process.stdout.write(JSON.stringify({ terminals: list.map(t => ({ address: t.address, parent: t.parent })) }));
    process.exit(0);
  }
  if (args[0] === 'get') {
    const key = args[1];
    const t = list.find(x => x.address === key || x.name === key);
    if (!t) process.exit(1);
    process.stdout.write(JSON.stringify({
      address: t.address,
      name: t.name,
      labels: t.labels || {},
      status: t.status || { state: 'working' },
      state: t.state || 'live',
    }));
    process.exit(0);
  }
  process.exit(0);
}
process.exit(1);
`;

async function makeFixture(t, prefix = 'herdr-board-events-') {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binDir = join(root, 'bin');
  await mkdir(binDir, { mode: 0o700 });
  const cliPath = join(binDir, 'cli');
  await writeFile(cliPath, stubCli, { mode: 0o700 });
  await chmod(cliPath, 0o700);
  await symlink('cli', join(binDir, 'herdr'));
  await symlink('cli', join(binDir, 'hc'));

  const calls = join(root, 'calls.log');
  await writeFile(calls, '');
  const now = Math.floor(Date.now() / 1000);

  const tuiDb = join(root, 'tui-db.json');
  await writeFile(tuiDb, JSON.stringify({
    laneA: {
      pane_id: 'pA',
      name: 'lane-a',
      agent: 'claude',
      agent_status: 'working',
      tokens: { lane_of: 'pCoord', lane_mode: 'unit', lane_state: 'working', lane_note: 'a', lane_report: `${now - 10}-1-1`, goal_startup: 'ready' },
    },
    laneB: {
      pane_id: 'pB',
      name: 'lane-b',
      agent: 'codex',
      agent_status: 'working',
      tokens: { lane_of: 'pCoord', lane_mode: 'unit', lane_state: 'working', lane_note: 'b', lane_report: `${now - 5}-2-2`, goal_startup: 'ready' },
    },
    other: {
      pane_id: 'pOther',
      name: 'lane-other',
      agent: 'claude',
      agent_status: 'working',
      tokens: { lane_of: 'pCoord2', lane_mode: 'unit', lane_state: 'working', lane_note: 'o', lane_report: `${now - 5}-3-3`, goal_startup: 'ready' },
    },
  }));

  const appDb = join(root, 'app-db.json');
  await writeFile(appDb, JSON.stringify({
    terminals: {
      tCoord: { address: 'tCoord', parent: null, name: 'coord', labels: {}, status: { state: 'idle' }, state: 'live' },
      tA: {
        address: 'tA',
        parent: 'tCoord',
        name: 'lane-a',
        labels: { lane_of: 'tCoord', lane_mode: 'unit', lane_state: 'working', lane_note: 'a', lane_report: `${now - 10}-1-1`, goal_startup: 'ready' },
        status: { state: 'working' },
        state: 'live',
      },
      tB: {
        address: 'tB',
        parent: 'tCoord',
        name: 'lane-b',
        labels: { lane_of: 'tCoord', lane_mode: 'unit', lane_state: 'working', lane_note: 'b', lane_report: `${now - 5}-2-2`, goal_startup: 'ready' },
        status: { state: 'working' },
        state: 'live',
      },
      tOther: {
        address: 'tOther',
        parent: 'tCoord2',
        name: 'lane-other',
        labels: { lane_of: 'tCoord2', lane_mode: 'unit', lane_state: 'working', lane_note: 'o', lane_report: `${now - 5}-3-3`, goal_startup: 'ready' },
        status: { state: 'working' },
        state: 'live',
      },
    },
  }));

  const boardDir = join(root, 'board');
  const baseEnv = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH}`,
    CALLS_FILE: calls,
    TUI_DB: tuiDb,
    APP_DB: appDb,
    HERDR_SPAWN_BOARD_DIR: boardDir,
  };
  delete baseEnv.HERDR_ENV;
  delete baseEnv.HERDR_PANE_ID;
  delete baseEnv.HC_TERMINAL_ID;
  delete baseEnv.LANE_COORDINATOR;
  delete baseEnv.LANE_MODE;
  delete baseEnv.HERDR_SPAWN_DEDUP_WINDOW;
  delete baseEnv.HERDR_SPAWN_PEER_BUDGET;

  const tuiLaneA = { ...baseEnv, HERDR_ENV: '1', HERDR_PANE_ID: 'pA', LANE_COORDINATOR: 'pCoord', LANE_MODE: 'unit' };
  const tuiLaneB = { ...baseEnv, HERDR_ENV: '1', HERDR_PANE_ID: 'pB', LANE_COORDINATOR: 'pCoord', LANE_MODE: 'unit' };
  const tuiCoord = { ...baseEnv, HERDR_ENV: '1', HERDR_PANE_ID: 'pCoord' };

  const appLaneA = { ...baseEnv, HERDR_ENV: '', HC_TERMINAL_ID: 'tA', LANE_COORDINATOR: 'tCoord', LANE_MODE: 'unit' };
  const appLaneB = { ...baseEnv, HERDR_ENV: '', HC_TERMINAL_ID: 'tB', LANE_COORDINATOR: 'tCoord', LANE_MODE: 'unit' };
  const appCoord = { ...baseEnv, HERDR_ENV: '', HC_TERMINAL_ID: 'tCoord' };

  const runLane = (env, ...args) => run('bash', [laneSh, ...args], { cwd: root, env, timeout: 10000 });
  const writePayload = async (name, content) => {
    const p = join(root, name);
    await writeFile(p, content);
    return p;
  };

  return {
    root,
    boardDir,
    calls,
    tuiLaneA,
    tuiLaneB,
    tuiCoord,
    appLaneA,
    appLaneB,
    appCoord,
    runLane,
    writePayload,
  };
}

test('schema validation rejects invalid types, refs, summaries, payloads, --to, and --ttl', async t => {
  const f = await makeFixture(t);
  const okFile = await f.writePayload('ok.md', 'schema details\n');
  const emptyFile = await f.writePayload('empty.md', '');
  const hugeFile = await f.writePayload('huge.md', Buffer.alloc(262145, 'a'));
  const maxFile = await f.writePayload('max.md', Buffer.alloc(262144, 'b'));

  // Unknown type
  await assert.rejects(
    f.runLane(f.tuiLaneA, 'post', 'chat', '--ref', 'api.ts', 'hello', okFile),
    /invalid event type/,
  );

  // Missing / empty / too-long / traversal / control-char --ref
  await assert.rejects(
    f.runLane(f.tuiLaneA, 'post', 'artifact-ready', 'summary', okFile),
    /--ref is required/,
  );
  await assert.rejects(
    f.runLane(f.tuiLaneA, 'post', 'artifact-ready', '--ref', '', 'summary', okFile),
    /--ref is required/,
  );
  await assert.rejects(
    f.runLane(f.tuiLaneA, 'post', 'artifact-ready', '--ref', 'r'.repeat(129), 'summary', okFile),
    /at most 128/,
  );
  await assert.rejects(
    f.runLane(f.tuiLaneA, 'post', 'artifact-ready', '--ref', '../etc/passwd', 'summary', okFile),
    /\.\. path segments/,
  );
  await assert.rejects(
    f.runLane(f.tuiLaneA, 'post', 'artifact-ready', '--ref', 'a/b/..', 'summary', okFile),
    /\.\. path segments/,
  );
  await assert.rejects(
    f.runLane(f.tuiLaneA, 'post', 'artifact-ready', '--ref', 'line1\nline2', 'summary', okFile),
    /printable ASCII/,
  );

  // Summary > 79 chars or empty after stripping control chars
  await assert.rejects(
    f.runLane(f.tuiLaneA, 'post', 'artifact-ready', '--ref', 'api.ts', 'x'.repeat(80), okFile),
    /at most 79/,
  );
  await assert.rejects(
    f.runLane(f.tuiLaneA, 'post', 'artifact-ready', '--ref', 'api.ts', '\x07\x1b\n\t', okFile),
    /non-empty/,
  );

  // Empty, missing, and >256 KiB payload
  await assert.rejects(
    f.runLane(f.tuiLaneA, 'post', 'artifact-ready', '--ref', 'api.ts', 'ok', emptyFile),
    /empty/,
  );
  await assert.rejects(
    f.runLane(f.tuiLaneA, 'post', 'artifact-ready', '--ref', 'api.ts', 'ok', join(f.root, 'missing.md')),
    /not a readable regular file/,
  );
  await assert.rejects(
    f.runLane(f.tuiLaneA, 'post', 'artifact-ready', '--ref', 'api.ts', 'ok', hugeFile),
    /larger than 262144/,
  );

  // Invalid --to (broadcast *, uppercase, spaces)
  for (const badTo of ['*', 'LaneB', 'lane b', '../lane', 'a'.repeat(33)]) {
    await assert.rejects(
      f.runLane(f.tuiLaneA, 'post', 'dep-changed', '--ref', 'api.ts', '--to', badTo, 'changed', okFile),
      /--to must match/,
    );
  }

  // Invalid --ttl
  await assert.rejects(
    f.runLane(f.tuiLaneA, 'post', 'dep-changed', '--ref', 'api.ts', '--ttl', '-5', 'changed', okFile),
    /--ttl must be/,
  );
  await assert.rejects(
    f.runLane(f.tuiLaneA, 'post', 'dep-changed', '--ref', 'api.ts', '--ttl', 'abc', 'changed', okFile),
    /--ttl must be/,
  );

  // Valid max-size payload + control-char stripping in summary + default TTLs
  await f.runLane(f.tuiLaneA, 'post', 'artifact-ready', '--ref', 'max-ref', 'ready\x1b\tok', maxFile);
  await f.runLane(f.tuiLaneA, 'post', 'dep-changed', '--ref', 'api.ts', '--to', 'lane-b', 'v2 contract', okFile);
  const { stdout } = await f.runLane(f.tuiCoord, 'events');
  const rows = stdout.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(rows.length, 2);
  const art = rows.find(r => r.type === 'artifact-ready');
  const dep = rows.find(r => r.type === 'dep-changed');
  assert.equal(art.summary, 'readyok');
  assert.equal(art.to, null);
  assert.equal(art.expires_at, 0);
  assert.equal(art.expired, false);
  assert.match(art.sha256, /^[0-9a-f]{64}$/);
  assert.equal(dep.to, 'lane-b');
  assert.equal(dep.expires_at, dep.ts + 900);
  assert.equal(dep.expired, false);
});

test('/tmp board directory hardening rejects symlinks, permissive modes, and relative paths; enforces 0700/0600', async t => {
  const f = await makeFixture(t);
  const payload = await f.writePayload('p.md', 'hello\n');

  // Relative path rejected
  await assert.rejects(
    f.runLane({ ...f.tuiLaneA, HERDR_SPAWN_BOARD_DIR: 'relative/board' }, 'post', 'artifact-ready', '--ref', 'r1', 'ok', payload),
    /must be an absolute path/,
  );

  // Symlink board dir rejected
  const realTarget = join(f.root, 'real-target');
  await mkdir(realTarget, { mode: 0o700 });
  const symBoard = join(f.root, 'sym-board');
  await symlink(realTarget, symBoard);
  await assert.rejects(
    f.runLane({ ...f.tuiLaneA, HERDR_SPAWN_BOARD_DIR: symBoard }, 'post', 'artifact-ready', '--ref', 'r1', 'ok', payload),
    /not private/,
  );
  await assert.rejects(
    f.runLane({ ...f.tuiCoord, HERDR_SPAWN_BOARD_DIR: symBoard }, 'events'),
    /not private/,
  );

  // Mode 0755 board dir rejected
  const openBoard = join(f.root, 'open-board');
  await mkdir(openBoard, { mode: 0o755 });
  await chmod(openBoard, 0o755);
  await assert.rejects(
    f.runLane({ ...f.tuiLaneA, HERDR_SPAWN_BOARD_DIR: openBoard }, 'post', 'artifact-ready', '--ref', 'r1', 'ok', payload),
    /not private/,
  );

  // Clean creation sets 0700 on dirs and 0600 on payload & event JSON
  await f.runLane(f.tuiLaneA, 'post', 'artifact-ready', '--ref', 'r1', 'ok', payload);
  const coordDir = join(f.boardDir, 'pCoord');
  for (const d of [f.boardDir, coordDir, join(coordDir, 'events'), join(coordDir, 'payloads'), join(coordDir, 'locks')]) {
    const st = await lstat(d);
    assert.ok(st.isDirectory(), `${d} should be a directory`);
    assert.equal(st.mode & 0o777, 0o700, `${d} must be 0700`);
  }
  const evFiles = (await readdir(join(coordDir, 'events'))).filter(n => n.endsWith('.json'));
  const plFiles = (await readdir(join(coordDir, 'payloads'))).filter(n => n.endsWith('.md'));
  assert.equal(evFiles.length, 1);
  assert.equal(plFiles.length, 1);
  assert.equal((await stat(join(coordDir, 'events', evFiles[0]))).mode & 0o777, 0o600);
  assert.equal((await stat(join(coordDir, 'payloads', plFiles[0]))).mode & 0o777, 0o600);
});

test('120s deduplication rejects identical key+sha256 without writing files, allows changed payload', async t => {
  const f = await makeFixture(t);
  const p1 = await f.writePayload('p1.md', 'version 1\n');
  const p2 = await f.writePayload('p2.md', 'version 2\n');

  await f.runLane(f.tuiLaneA, 'post', 'artifact-ready', '--ref', 'schema.sql', 'v1 ready', p1);

  // Exact duplicate within 120s fails without creating a second event or payload
  await assert.rejects(
    f.runLane(f.tuiLaneA, 'post', 'artifact-ready', '--ref', 'schema.sql', 'v1 ready again', p1),
    /duplicate/,
  );
  const coordDir = join(f.boardDir, 'pCoord');
  assert.equal((await readdir(join(coordDir, 'events'))).length, 1);
  assert.equal((await readdir(join(coordDir, 'payloads'))).length, 1);

  // Different payload (different sha256) succeeds
  await f.runLane(f.tuiLaneA, 'post', 'artifact-ready', '--ref', 'schema.sql', 'v2 ready', p2);
  assert.equal((await readdir(join(coordDir, 'events'))).length, 2);
  assert.equal((await readdir(join(coordDir, 'payloads'))).length, 2);
});

test('lifetime peer budget defaults to 5, instructs lane.sh escalate, and honors HERDR_SPAWN_PEER_BUDGET', async t => {
  const f = await makeFixture(t);

  for (let i = 1; i <= 5; i++) {
    const p = await f.writePayload(`b${i}.md`, `payload ${i}\n`);
    await f.runLane(f.tuiLaneA, 'post', 'artifact-ready', '--ref', `ref-${i}`, `event ${i}`, p);
  }
  const p6 = await f.writePayload('b6.md', 'payload 6\n');
  await assert.rejects(
    f.runLane(f.tuiLaneA, 'post', 'artifact-ready', '--ref', 'ref-6', 'event 6', p6),
    /budget reached.*lane\.sh escalate/,
  );
  // Still 5 events for lane-a
  const coordDir = join(f.boardDir, 'pCoord');
  assert.equal((await readdir(join(coordDir, 'events'))).length, 5);

  // Sibling lane-b has its own budget, configurable via HERDR_SPAWN_PEER_BUDGET
  const customEnv = { ...f.tuiLaneB, HERDR_SPAWN_PEER_BUDGET: '2' };
  await f.runLane(customEnv, 'post', 'artifact-ready', '--ref', 'b-1', 'b1', await f.writePayload('lb1.md', '1\n'));
  await f.runLane(customEnv, 'post', 'artifact-ready', '--ref', 'b-2', 'b2', await f.writePayload('lb2.md', '2\n'));
  await assert.rejects(
    f.runLane(customEnv, 'post', 'artifact-ready', '--ref', 'b-3', 'b3', await f.writePayload('lb3.md', '3\n')),
    /budget reached \(2\/2 for lane-b\).*lane\.sh escalate/,
  );
});

test('resource-lock and resource-free: claim, contention, owner refresh, non-owner free rejected, expired takeover', async t => {
  const f = await makeFixture(t);
  const envA = { ...f.tuiLaneA, HERDR_SPAWN_PEER_BUDGET: '20' };
  const envB = { ...f.tuiLaneB, HERDR_SPAWN_PEER_BUDGET: '20' };
  const p = (n) => f.writePayload(`lock-${n}.md`, `lock payload ${n}\n`);

  // Claim lock (default TTL 180s)
  await f.runLane(envA, 'post', 'resource-lock', '--ref', 'test-db', 'claim test-db', await p(1));
  const lockPath = join(f.boardDir, 'pCoord', 'locks', 'test-db');
  const firstTarget = await readlink(lockPath);
  assert.match(firstTarget, /^lane-a:[0-9]+$/);
  const firstExp = Number(firstTarget.split(':')[1]);

  // Contention by lane-b fails
  await assert.rejects(
    f.runLane(envB, 'post', 'resource-lock', '--ref', 'test-db', 'steal db', await p(2)),
    /locked by lane-a/,
  );

  // Non-owner cannot free active lock
  await assert.rejects(
    f.runLane(envB, 'post', 'resource-free', '--ref', 'test-db', 'force free', await p(3)),
    /locked by lane-a/,
  );
  assert.equal(await readlink(lockPath), firstTarget);

  // Owner refresh succeeds and updates expiry atomically
  await f.runLane(envA, 'post', 'resource-lock', '--ref', 'test-db', '--ttl', '600', 'extend lease', await p(4));
  const refreshedTarget = await readlink(lockPath);
  const refreshedExp = Number(refreshedTarget.split(':')[1]);
  assert.ok(refreshedTarget.startsWith('lane-a:'));
  assert.ok(refreshedExp > firstExp, `expected ${refreshedExp} > ${firstExp}`);

  // Owner frees lock, then lane-b claims it
  await f.runLane(envA, 'post', 'resource-free', '--ref', 'test-db', 'release db', await p(5));
  await assert.rejects(lstat(lockPath));
  await f.runLane(envB, 'post', 'resource-lock', '--ref', 'test-db', '--ttl', '1', 'short lease', await p(6));
  assert.match(await readlink(lockPath), /^lane-b:[0-9]+$/);

  // Wait for 1s lease to expire, then lane-a takes over
  await new Promise(r => setTimeout(r, 1100));
  await f.runLane(envA, 'post', 'resource-lock', '--ref', 'test-db', 'takeover expired', await p(7));
  assert.match(await readlink(lockPath), /^lane-a:[0-9]+$/);

  // Ref with slash/colon is sanitized safely inside locks/ without subdirectories
  await f.runLane(envA, 'post', 'resource-lock', '--ref', 'staging/slot:1', 'claim slot', await p(8));
  const lockEntries = await readdir(join(f.boardDir, 'pCoord', 'locks'));
  assert.ok(lockEntries.some(e => e.startsWith('k_staging_slot_1_')), lockEntries.join(', '));
});

test('events filtering, peers listing, wait-event (existing, async, timeout), and board footer on TUI and App', async t => {
  const f = await makeFixture(t);
  const p = (n) => f.writePayload(`ev-${n}.md`, `content ${n}\n`);

  // Empty board -> "no events" and NO footer on lane.sh board (TUI & App)
  assert.equal((await f.runLane(f.tuiCoord, 'events')).stdout.trim(), 'no events');
  assert.equal((await f.runLane(f.appCoord, 'events')).stdout.trim(), 'no events');
  const tuiBoardEmpty = (await f.runLane(f.tuiCoord, 'board')).stdout;
  assert.doesNotMatch(tuiBoardEmpty, /^board:/m);
  const appBoardEmpty = (await f.runLane(f.appCoord, 'board')).stdout;
  assert.doesNotMatch(appBoardEmpty, /^board:/m);

  // Peers excludes self inside a lane, lists all in coordinator (TUI & App)
  assert.equal((await f.runLane(f.tuiLaneA, 'peers')).stdout.trim(), 'lane-b');
  assert.equal((await f.runLane(f.tuiLaneB, 'peers')).stdout.trim(), 'lane-a');
  assert.deepEqual((await f.runLane(f.tuiCoord, 'peers')).stdout.trim().split('\n').sort(), ['lane-a', 'lane-b']);

  assert.equal((await f.runLane(f.appLaneA, 'peers')).stdout.trim(), 'lane-b');
  assert.equal((await f.runLane(f.appLaneB, 'peers')).stdout.trim(), 'lane-a');
  assert.deepEqual((await f.runLane(f.appCoord, 'peers')).stdout.trim().split('\n').sort(), ['lane-a', 'lane-b']);

  // Post events on TUI (including one with 1s TTL that expires, and one with TUI token restore without LANE_COORDINATOR)
  const tuiLaneARestored = { ...f.tuiLaneA };
  delete tuiLaneARestored.LANE_COORDINATOR;
  await f.runLane(tuiLaneARestored, 'post', 'artifact-ready', '--ref', 'types.d.ts', 'types built', await p(1));
  await f.runLane(f.tuiLaneA, 'post', 'dep-changed', '--ref', 'api.ts', '--to', 'lane-b', '--ttl', '1', 'short dep', await p(2));
  await f.runLane(f.tuiLaneB, 'post', 'dep-changed', '--ref', 'db.ts', 'long dep', await p(3));
  await new Promise(r => setTimeout(r, 1100));

  // events filters by --lane and --type and annotates expired
  const allTui = (await f.runLane(f.tuiCoord, 'events')).stdout.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(allTui.length, 3);
  assert.equal(allTui.find(e => e.ref === 'api.ts').expired, true);
  assert.equal(allTui.find(e => e.ref === 'db.ts').expired, false);
  assert.equal(allTui.find(e => e.ref === 'types.d.ts').expired, false);

  const byLaneB = (await f.runLane(f.tuiCoord, 'events', '--lane', 'lane-b')).stdout.trim().split('\n').map(l => JSON.parse(l));
  // Matches api.ts (to == lane-b) and db.ts (from == lane-b), excludes types.d.ts
  assert.deepEqual(byLaneB.map(e => e.ref).sort(), ['api.ts', 'db.ts']);

  const byType = (await f.runLane(f.tuiLaneB, 'events', '--type', 'artifact-ready')).stdout.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(byType.length, 1);
  assert.equal(byType[0].ref, 'types.d.ts');

  // board footer shows counts on TUI: 3 events (2 dep-changed, 1 expired)
  const tuiBoard = (await f.runLane(f.tuiCoord, 'board')).stdout;
  assert.match(tuiBoard, /\nboard: 3 events \(2 dep-changed, 1 expired\)\n$/);

  // wait-event: existing non-expired match returns immediately
  const wExisting = await f.runLane(f.tuiLaneB, 'wait-event', '--type', 'artifact-ready', '--ref', 'types.d.ts', '--timeout', '2', '--poll', '0.1');
  assert.equal(JSON.parse(wExisting.stdout.trim()).ref, 'types.d.ts');

  // wait-event: expired event does NOT satisfy wait -> times out
  await assert.rejects(
    f.runLane(f.tuiLaneB, 'wait-event', '--type', 'dep-changed', '--ref', 'api.ts', '--timeout', '0', '--poll', '0.1'),
    /timed out/,
  );

  // wait-event: async arrival on App surface (also verifies App post + board footer)
  const asyncPayload = await p(4);
  const waiter = new Promise((resolve, reject) => {
    const child = spawn('bash', [
      laneSh, 'wait-event', '--type', 'artifact-ready', '--ref', 'dist/app.js', '--timeout', '5', '--poll', '0.1',
    ], { cwd: f.root, env: f.appLaneB });
    let out = '';
    let err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('exit', code => (code === 0 ? resolve(out) : reject(new Error(`exit ${code}: ${err}`))));
  });
  await new Promise(r => setTimeout(r, 250));
  await f.runLane(f.appLaneA, 'post', 'artifact-ready', '--ref', 'dist/app.js', 'app bundle ready', asyncPayload);
  const arrived = JSON.parse((await waiter).trim());
  assert.equal(arrived.from, 'lane-a');
  assert.equal(arrived.ref, 'dist/app.js');
  assert.equal(arrived.expired, false);

  // App board footer
  const appBoard = (await f.runLane(f.appCoord, 'board')).stdout;
  assert.match(appBoard, /\nboard: 1 events \(0 dep-changed, 0 expired\)\n$/);

  // Zero coordinator wakes across the entire test: never hc send, never herdr agent prompt, never mutating labels/tokens
  const callsLog = await readFile(f.calls, 'utf8');
  assert.doesNotMatch(callsLog, /^hc send\b/m);
  assert.doesNotMatch(callsLog, /^herdr agent prompt\b/m);
  assert.doesNotMatch(callsLog, /^hc label\b/m);
  assert.doesNotMatch(callsLog, /^herdr pane report-metadata\b/m);
});

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const laneScript = fileURLToPath(new URL('../skills/herdr-spawn/scripts/lane.sh', import.meta.url));

const fakeHc = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.FAKE_HC_ROOT;
const statusDir = path.join(root, 'status');
const labelsDir = path.join(root, 'labels');
const sendsFile = path.join(root, 'sends.log');
fs.mkdirSync(statusDir, { recursive: true });
fs.mkdirSync(labelsDir, { recursive: true });

function statusOf(t) {
  try { return fs.readFileSync(path.join(statusDir, t), 'utf8').trim(); } catch { return 'idle'; }
}
function labelsOf(t) {
  try { return JSON.parse(fs.readFileSync(path.join(labelsDir, t), 'utf8')); } catch { return {}; }
}
function setLabels(t, kvs) {
  const cur = labelsOf(t);
  for (const kv of kvs) {
    const i = kv.indexOf('=');
    if (i < 0) continue;
    cur[kv.slice(0, i)] = kv.slice(i + 1);
  }
  fs.writeFileSync(path.join(labelsDir, t), JSON.stringify(cur));
}

const args = process.argv.slice(2);
if (args[0] === 'get' && args[2] === '--json') {
  const t = args[1];
  fs.appendFileSync(path.join(root, 'gets.log'), JSON.stringify({ target: t, caller: process.env.HC_TERMINAL_ID || '' }) + '\\n');
  if (t === 'badcoord') {
    process.stdout.write('not json');
    process.exit(0);
  }
  if (t === 'faillane' && !fs.existsSync(path.join(root, 'faillane-ok'))) {
    process.exit(5);
  }
  if (process.env.FAKE_HC_GONE_GET === t) process.exit(3);
  console.log(JSON.stringify({ address: t, name: t, state: 'live', status: { state: statusOf(t) }, labels: labelsOf(t) }));
  process.exit(0);
}
if (args[0] === 'label') {
  setLabels(args[1], args.slice(2));
  process.exit(0);
}
if (args[0] === 'ls' && args[1] === '--json') {
  const names = new Set();
  for (const dir of [labelsDir, statusDir]) {
    let entries = [];
    try { entries = fs.readdirSync(dir); } catch {}
    for (const name of entries) names.add(name);
  }
  const terminals = [...names].filter(name => name !== 'coord' && name !== 'badcoord').map(name => {
    const labels = labelsOf(name);
    return { address: name, name, parent: labels.lane_of || 'coord', state: 'live' };
  });
  console.log(JSON.stringify({ terminals }));
  process.exit(0);
}
if (args[0] === 'send') {
  const idx = args.indexOf('--');
  const t = args[1];
  const text = args.slice(idx + 1).join(' ');
  if (statusOf(t) === 'blocked') {
    process.stderr.write(JSON.stringify({ error: { hint: 'typing would answer its dialog', kind: 'blocked', message: t + ' is blocked (question)' } }) + '\\n');
    process.exit(9);
  }
  if (statusOf(t) === 'refuse') {
    process.exit(1);
  }
  // Fails the next send with the exit code in the file, whatever the status said.
  const failFile = path.join(root, 'fail-next-send');
  if (fs.existsSync(failFile)) {
    const code = Number(fs.readFileSync(failFile, 'utf8'));
    fs.rmSync(failFile);
    process.exit(code);
  }
  fs.appendFileSync(sendsFile, JSON.stringify({ target: t, sender: process.env.HC_TERMINAL_ID || '', text }) + '\\n');
  process.exit(0);
}
process.exit(0);
`;

// Stops only this test's deliverer, found through its lock.
function stopDeliverer(stateRoot) {
  try {
    process.kill(Number(readFileSync(join(stateRoot, 'herdr-spawn', 'deliver-coord.lock', 'pid'), 'utf8')), 'SIGTERM');
  } catch {}
}

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'hd-'));
  t.after(() => stopDeliverer(join(root, 'xdg')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hcPath = join(root, 'hc');
  await writeFile(hcPath, fakeHc);
  await chmod(hcPath, 0o700);
  const stateRoot = join(root, 'xdg');
  await mkdir(stateRoot, { recursive: true });
  const reportDir = await mkdtemp(join(tmpdir(), 'r'));
  await chmod(reportDir, 0o700);
  t.after(() => rm(reportDir, { recursive: true, force: true }));
  const reportFile = join(root, 'report.md');
  await writeFile(reportFile, 'hello report\\n');
  const statusDir = join(root, 'status');
  await mkdir(statusDir, { recursive: true });
  await mkdir(join(root, 'labels'), { recursive: true });
  const env = {
    ...process.env,
    PATH: `${root}:${process.env.PATH}`,
    HC_TERMINAL_ID: 'lane',
    LANE_COORDINATOR: 'coord',
    LANE_MODE: 'unit',
    XDG_STATE_HOME: stateRoot,
    HERDR_SPAWN_REPORT_DIR: reportDir,
    FAKE_HC_ROOT: root,
    HERDR_SPAWN_WATCH_INTERVAL: '1',
    HERDR_SPAWN_DONE_COALESCE_SEC: '0',
  };
  delete env.HERDR_ENV;
  return { root, hcPath, stateRoot, reportDir, reportFile, statusDir, env };
}

test('coordinator blocked queues notice and delivers when unblocked', async t => {
  const { root, hcPath, stateRoot, reportFile, statusDir, env } = await setup(t);
  await writeFile(join(statusDir, 'coord'), 'blocked');

  const res = spawnSync('bash', [laneScript, 'done', 'note text', reportFile], { env, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr + res.stdout);

  const laneInfo = JSON.parse(spawnSync(hcPath, ['get', 'lane', '--json'], { env, encoding: 'utf8' }).stdout);
  assert.equal(laneInfo.labels.lane_state, 'done');
  const copyPath = laneInfo.labels.lane_report;

  const sendsPath = join(root, 'sends.log');
  assert.ok(!existsSync(sendsPath), 'a send was accepted while blocked');

  const queuePath = join(stateRoot, 'herdr-spawn', 'app-queue-coord.txt');
  const qLines = readFileSync(queuePath, 'utf8').trim().split('\\n');
  assert.equal(qLines.length, 1);
  assert.equal(statSync(queuePath).mode & 0o077, 0, 'queue file readable by group or others');

  await writeFile(join(statusDir, 'coord'), 'idle');

  let sends = '';
  for (let i = 0; i < 100 && !sends; i++) {
    if (existsSync(sendsPath)) sends = readFileSync(sendsPath, 'utf8');
    if (!sends) await delay(100);
  }
  const parsed = sends.trim().split('\\n').map(JSON.parse);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].target, 'coord');
  assert.equal(parsed[0].sender, 'lane');
  assert.match(parsed[0].text, /\[lane lane\] done: note text\. Read its report: /);
  assert.ok(parsed[0].text.includes(copyPath));

  for (let i = 0; i < 50; i++) {
    if (!existsSync(queuePath)) break;
    await delay(100);
  }
  assert.ok(!existsSync(queuePath), 'queue file not removed');

  const lockPath = join(stateRoot, 'herdr-spawn', 'deliver-coord.lock');
  let lockGone = false;
  for (let i = 0; i < 50; i++) {
    if (!existsSync(lockPath)) { lockGone = true; break; }
    await delay(100);
  }
  assert.ok(lockGone, 'deliverer did not exit');

});

test('escalation answered while blocked is dropped', async t => {
  const { root, hcPath, stateRoot, reportFile, statusDir, env } = await setup(t);
  await writeFile(join(statusDir, 'coord'), 'blocked');

  const res = spawnSync('bash', [laneScript, 'escalate', 'help needed', reportFile], { env, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr + res.stdout);

  const laneInfoBefore = JSON.parse(spawnSync(hcPath, ['get', 'lane', '--json'], { env, encoding: 'utf8' }).stdout);
  const reportPath = laneInfoBefore.labels.lane_report;

  // Answered as lane.sh reply does: state back to working.
  spawnSync(hcPath, ['label', 'lane', 'lane_state=working'], { env, encoding: 'utf8' });

  await writeFile(join(statusDir, 'coord'), 'idle');

  await delay(2500);

  const sendsPath = join(root, 'sends.log');
  if (existsSync(sendsPath)) {
    const content = readFileSync(sendsPath, 'utf8').trim();
    assert.equal(content, '', 'a send arrived for a stale escalation');
  }

  const queuePath = join(stateRoot, 'herdr-spawn', 'app-queue-coord.txt');
  assert.ok(!existsSync(queuePath), 'queue file not removed');

  const lockPath = join(stateRoot, 'herdr-spawn', 'deliver-coord.lock');
  let lockGone = false;
  for (let i = 0; i < 50; i++) {
    if (!existsSync(lockPath)) { lockGone = true; break; }
    await delay(100);
  }
  assert.ok(lockGone, 'deliverer did not exit');

});

test('coordinator not blocked sends directly', async t => {
  const { root, hcPath, stateRoot, reportFile, statusDir, env } = await setup(t);
  await writeFile(join(statusDir, 'coord'), 'idle');

  const res = spawnSync('bash', [laneScript, 'done', 'note text', reportFile], { env, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  assert.match(res.stdout, /stored the report at/);

  const sendsPath = join(root, 'sends.log');
  const sends = readFileSync(sendsPath, 'utf8').trim().split('\\n').map(JSON.parse);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].sender, 'lane');

  const queuePath = join(stateRoot, 'herdr-spawn', 'app-queue-coord.txt');
  assert.ok(!existsSync(queuePath), 'queue file was created');

});

const delivererScript = fileURLToPath(new URL('../skills/herdr-spawn/scripts/lanes-deliver.sh', import.meta.url));

function startDeliverer(env, coord) {
  return spawn('bash', [delivererScript, coord], { env, stdio: 'ignore' });
}

test('a refused send restores the labels and dies without queueing', async t => {
  const { root, hcPath, stateRoot, reportFile, statusDir, env } = await setup(t);
  await writeFile(join(statusDir, 'coord'), 'refuse');

  const res = spawnSync('bash', [laneScript, 'done', 'note text', reportFile], { env, encoding: 'utf8' });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /did not take the notice/);
  assert.ok(!existsSync(join(stateRoot, 'herdr-spawn', 'app-queue-coord.txt')), 'the queue was created for a refused send');

  const laneInfo = JSON.parse(spawnSync(hcPath, ['get', 'lane', '--json'], { env, encoding: 'utf8' }).stdout);
  assert.equal(laneInfo.labels.lane_state, 'working');
});

test('a stale sending file is delivered once the coordinator is idle', async t => {
  const { root, stateRoot, reportDir, statusDir, env } = await setup(t);
  t.after(() => stopDeliverer(stateRoot));
  await writeFile(join(statusDir, 'coord'), 'idle');
  const state = join(stateRoot, 'herdr-spawn');
  await mkdir(state, { recursive: true });
  const report = join(reportDir, 'r.md');
  const queuePath = join(state, 'app-queue-coord.txt');
  const orphan = `${queuePath}.sending.99999`;
  await writeFile(orphan, `done\tlane\t${report}\t[lane lane] done: queued note. Read its report: ${report}\n`);

  const deliverer = startDeliverer(env, 'coord');
  let sent = '';
  for (let i = 0; i < 100 && !sent; i++) {
    if (existsSync(join(root, 'sends.log'))) sent = readFileSync(join(root, 'sends.log'), 'utf8');
    if (!sent) await delay(100);
  }
  const parsed = sent.trim().split('\n').map(JSON.parse);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].target, 'coord');

  for (let i = 0; i < 50; i++) {
    if (!existsSync(orphan)) break;
    await delay(100);
  }
  assert.ok(!existsSync(orphan), 'the stale sending file was not removed');

  for (let i = 0; i < 50; i++) {
    if (!existsSync(join(state, 'deliver-coord.lock'))) break;
    await delay(100);
  }
  assert.ok(!existsSync(join(state, 'deliver-coord.lock')), 'deliverer did not exit');

  deliverer.kill();
});

test('a queued done notice is dropped when the lane is in closed.jsonl and hc get exits 3', async t => {
  const { root, stateRoot, reportDir, statusDir, env } = await setup(t);
  t.after(() => stopDeliverer(stateRoot));
  await writeFile(join(statusDir, 'coord'), 'idle');
  const state = join(stateRoot, 'herdr-spawn');
  await mkdir(state, { recursive: true });
  const report = join(reportDir, 'r.md');
  await writeFile(join(state, 'closed.jsonl'), JSON.stringify({ at: 'lane', report }) + '\n');
  await writeFile(join(state, 'app-queue-coord.txt'),
    `done\tlane\t${report}\t[lane lane] done: note. Read its report: ${report}\n`);
  startDeliverer({ ...env, FAKE_HC_GONE_GET: 'lane' }, 'coord');
  await until(() => !existsSync(join(state, 'app-queue-coord.txt')), 'queue not drained');
  await until(() => !existsSync(join(state, 'deliver-coord.lock')), 'deliverer did not exit');
  assert.deepEqual(readSends(root), []);
  const log = readFileSync(join(state, 'deliver-coord.log'), 'utf8');
  assert.match(log, /dropped done on closed lane lane/);
});

test('a queued done notice is delivered when the lane is in closed.jsonl but still live', async t => {
  const { root, stateRoot, reportDir, statusDir, env } = await setup(t);
  t.after(() => stopDeliverer(stateRoot));
  await writeFile(join(statusDir, 'coord'), 'idle');
  const state = join(stateRoot, 'herdr-spawn');
  await mkdir(state, { recursive: true });
  const report = join(reportDir, 'r.md');
  await writeFile(join(state, 'closed.jsonl'), JSON.stringify({ at: 'lane', report }) + '\n');
  await writeFile(join(state, 'app-queue-coord.txt'),
    `done\tlane\t${report}\t[lane lane] done: note. Read its report: ${report}\n`);
  startDeliverer(env, 'coord');
  await until(() => readSends(root).length === 1, 'not delivered');
  await until(() => !existsSync(join(state, 'app-queue-coord.txt')), 'queue not drained');
  assert.match(readSends(root)[0].text, /\[lane lane\] done: note\./);
});

test('a queued done notice is delivered when closed.jsonl record at is another lane', async t => {
  const { root, stateRoot, reportDir, statusDir, env } = await setup(t);
  t.after(() => stopDeliverer(stateRoot));
  await writeFile(join(statusDir, 'coord'), 'idle');
  const state = join(stateRoot, 'herdr-spawn');
  await mkdir(state, { recursive: true });
  const report = join(reportDir, 'r.md');
  await writeFile(join(state, 'closed.jsonl'), JSON.stringify({ at: 'other', report }) + '\n');
  await writeFile(join(state, 'app-queue-coord.txt'),
    `done\tlane\t${report}\t[lane lane] done: note. Read its report: ${report}\n`);
  startDeliverer({ ...env, FAKE_HC_GONE_GET: 'lane' }, 'coord');
  await until(() => readSends(root).length === 1, 'not delivered');
  await until(() => !existsSync(join(state, 'app-queue-coord.txt')), 'queue not drained');
  assert.match(readSends(root)[0].text, /\[lane lane\] done: note\./);
});

test('a garbled hc get reply keeps the queue', async t => {
  const { root, stateRoot, reportDir, env } = await setup(t);
  t.after(() => stopDeliverer(stateRoot));
  const state = join(stateRoot, 'herdr-spawn');
  await mkdir(state, { recursive: true });
  const queuePath = join(state, 'app-queue-badcoord.txt');
  const report = join(reportDir, 'r.md');
  await writeFile(queuePath, `done\tlane\t${report}\t[lane lane] done: garbled. Read its report: ${report}\n`);

  const deliverer = startDeliverer(env, 'badcoord');
  await delay(2000);
  deliverer.kill();

  assert.ok(existsSync(queuePath), 'a garbled reply deleted the queue');
  assert.ok(!existsSync(join(root, 'sends.log')), 'nothing was sent on a garbled reply');
});

test('an escalation whose lane lookup fails stays queued', async t => {
  const { root, stateRoot, reportDir, env } = await setup(t);
  t.after(() => stopDeliverer(stateRoot));
  const state = join(stateRoot, 'herdr-spawn');
  await mkdir(state, { recursive: true });
  const queuePath = join(state, 'app-queue-coord.txt');
  const report = join(reportDir, 'r.md');
  await writeFile(queuePath, `escalation\tfaillane\t${report}\t[lane faillane] escalation: help needed. Read the full question: ${report}; answer with:`);

  const deliverer = startDeliverer(env, 'coord');
  const logPath = join(state, 'deliver-coord.log');
  // Only after a failed lookup, and between rounds: during one the line is in the in-flight file.
  await until(() => existsSync(logPath) && readFileSync(logPath, 'utf8').includes('hc get faillane failed (5)') &&
    existsSync(queuePath), 'the escalation line was not kept on a retryable lane lookup failure');
  deliverer.kill();

  assert.ok(!existsSync(join(root, 'sends.log')), 'no send happened');
});

test('a failing send keeps the notice queued and logs the refusal', async t => {
  const { root, stateRoot, reportDir, statusDir, env } = await setup(t);
  t.after(() => stopDeliverer(stateRoot));
  const state = join(stateRoot, 'herdr-spawn');
  await mkdir(state, { recursive: true });
  const report = join(reportDir, 'r.md');
  const queuePath = join(state, 'app-queue-coord.txt');
  await writeFile(join(statusDir, 'coord'), 'refuse');
  await writeFile(queuePath, `done\tlane\t${report}\t[lane lane] done: failing. Read its report: ${report}\n`);

  const deliverer = startDeliverer(env, 'coord');
  let logText = '';
  for (let i = 0; i < 50 && !logText; i++) {
    if (existsSync(join(state, 'deliver-coord.log'))) logText = readFileSync(join(state, 'deliver-coord.log'), 'utf8');
    if (!logText) await delay(100);
  }
  assert.ok(logText.includes('send to coord failed (1)'), logText);
  assert.ok(existsSync(queuePath), 'the failing send did not keep the line queued');
  assert.ok(!existsSync(join(root, 'sends.log')), 'no send was accepted');
});

test('an app milestone is sent and the lane stays working', async t => {
  const { root, hcPath, reportFile, statusDir, env } = await setup(t);
  await writeFile(join(statusDir, 'coord'), 'idle');

  const res = spawnSync('bash', [laneScript, 'milestone', 'half done', reportFile], { env, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const labels = JSON.parse(spawnSync(hcPath, ['get', 'lane', '--json'], { env, encoding: 'utf8' }).stdout).labels;
  assert.equal(labels.lane_state, 'working');
  assert.equal(labels.lane_note, 'half done');
  assert.match(res.stdout, new RegExp(`stored the report at ${labels.lane_report}`));
  const sends = readFileSync(join(root, 'sends.log'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].text, `[lane lane] milestone: half done. Read its report: ${labels.lane_report}`);
});

test('an app milestone is queued while the coordinator is blocked, then delivered', async t => {
  const { root, hcPath, stateRoot, reportFile, statusDir, env } = await setup(t);
  await writeFile(join(statusDir, 'coord'), 'blocked');

  const res = spawnSync('bash', [laneScript, 'milestone', 'half done', reportFile], { env, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const labels = JSON.parse(spawnSync(hcPath, ['get', 'lane', '--json'], { env, encoding: 'utf8' }).stdout).labels;
  assert.equal(labels.lane_state, 'working');
  const queued = readFileSync(join(stateRoot, 'herdr-spawn', 'app-queue-coord.txt'), 'utf8').trim().split('\t');
  assert.deepEqual(queued.slice(0, 3), ['milestone', 'lane', labels.lane_report]);

  await writeFile(join(statusDir, 'coord'), 'idle');
  const sendsPath = join(root, 'sends.log');
  for (let i = 0; i < 100 && !existsSync(sendsPath); i++) await delay(100);
  const sends = readFileSync(sendsPath, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(sends.length, 1);
  assert.match(sends[0].text, /\[lane lane\] milestone: half done\. Read its report: /);
});

test('a queued app milestone is dropped once the lane declared again', async t => {
  const { root, hcPath, stateRoot, reportFile, statusDir, env } = await setup(t);
  await writeFile(join(statusDir, 'coord'), 'blocked');

  const res = spawnSync('bash', [laneScript, 'milestone', 'half done', reportFile], { env, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  spawnSync(hcPath, ['label', 'lane', 'lane_state=done', 'lane_report=/tmp/reports/later.md'], { env, encoding: 'utf8' });
  await writeFile(join(statusDir, 'coord'), 'idle');

  const queuePath = join(stateRoot, 'herdr-spawn', 'app-queue-coord.txt');
  for (let i = 0; i < 100 && existsSync(queuePath); i++) await delay(100);
  assert.ok(!existsSync(queuePath), 'queue file not removed');
  assert.ok(!existsSync(join(root, 'sends.log')), 'a superseded milestone was sent');
});

const readSends = root => {
  const file = join(root, 'sends.log');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
};

async function until(check, message) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await delay(100);
  }
  assert.fail(message);
}

// The queue is empty and the deliverer has exited, so no later send can follow.
const drained = stateRoot => until(() =>
  !existsSync(join(stateRoot, 'herdr-spawn', 'app-queue-coord.txt')) &&
  !existsSync(join(stateRoot, 'herdr-spawn', 'deliver-coord.lock')), 'the deliverer did not drain the queue and exit');

function declare(env, lane, cmd, note, reportFile) {
  const res = spawnSync('bash', [laneScript, cmd, note, reportFile], { env: { ...env, HC_TERMINAL_ID: lane }, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  return res;
}

function declareWorking(env, lane) {
  const res = spawnSync('bash', [laneScript, 'working'], { env: { ...env, HC_TERMINAL_ID: lane }, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr + res.stdout);
}

for (const [cmd, word] of [['done', 'done'], ['milestone', 'milestone'], ['escalate', 'escalation']]) {
  test(`a ${cmd} notice waits while the coordinator is working, then goes out from its lane`, async t => {
    const { root, stateRoot, reportFile, statusDir, env } = await setup(t);
    await writeFile(join(statusDir, 'coord'), 'working');

    const res = declare(env, 'lane-a', cmd, 'note a', reportFile);
    assert.match(res.stdout, /coord is busy, so the notice is queued/);
    await delay(2500);
    assert.deepEqual(readSends(root), [], 'a working coordinator was interrupted');

    await writeFile(join(statusDir, 'coord'), 'idle');
    await drained(stateRoot);
    const sends = readSends(root);
    assert.equal(sends.length, 1);
    assert.equal(sends[0].target, 'coord');
    assert.equal(sends[0].sender, 'lane-a');
    assert.ok(sends[0].text.startsWith(`[lane lane-a] ${word}: note a. `), sends[0].text);

    const gets = readFileSync(join(root, 'gets.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(gets.filter(g => g.target === 'coord' && g.caller !== ''), [], 'a coordinator lookup named its caller');
  });
}

for (const busy of ['working', 'blocked']) {
  test(`notices of several lanes queued behind a ${busy} coordinator go out as one send`, async t => {
    const { root, stateRoot, reportFile, statusDir, env } = await setup(t);
    await writeFile(join(statusDir, 'coord'), busy);
    declare(env, 'lane-a', 'done', 'note a', reportFile);
    declare(env, 'lane-b', 'escalate', 'note b', reportFile);
    declare(env, 'lane-c', 'milestone', 'note c', reportFile);
    await writeFile(join(statusDir, 'coord'), 'idle');

    await drained(stateRoot);
    const sends = readSends(root);
    assert.equal(sends.length, 1);
    assert.equal(sends[0].sender, 'lane-a');
    const parts = sends[0].text.split(' | ');
    assert.equal(parts.length, 3);
    assert.match(parts[0], /^\[lane lane-a\] done: note a\. /);
    assert.match(parts[1], /^\[lane lane-b\] escalation: note b\. /);
    assert.match(parts[2], /^\[lane lane-c\] milestone: note c\. /);
  });

  test(`stale notices leave the batch queued behind a ${busy} coordinator`, async t => {
    const { root, hcPath, stateRoot, reportFile, statusDir, env } = await setup(t);
    await writeFile(join(statusDir, 'coord'), busy);
    declare(env, 'lane-a', 'milestone', 'old a', reportFile);
    declare(env, 'lane-b', 'escalate', 'answered b', reportFile);
    declare(env, 'lane-a', 'done', 'new a', reportFile);
    declare(env, 'lane-c', 'done', 'note c', reportFile);
    spawnSync(hcPath, ['label', 'lane-b', 'lane_state=working'], { env });
    await writeFile(join(statusDir, 'coord'), 'idle');

    await drained(stateRoot);
    const sends = readSends(root);
    assert.equal(sends.length, 1);
    const parts = sends[0].text.split(' | ');
    assert.equal(parts.length, 2);
    assert.match(parts[0], /^\[lane lane-a\] done: new a\. /);
    assert.match(parts[1], /^\[lane lane-c\] done: note c\. /);
  });
}

for (const code of [1, 9]) {
  test(`a batch whose send exits ${code} stays queued whole and goes out on the retry`, async t => {
    const { root, stateRoot, reportFile, statusDir, env } = await setup(t);
    await writeFile(join(statusDir, 'coord'), 'working');
    declare(env, 'lane-a', 'done', 'note a', reportFile);
    declare(env, 'lane-b', 'done', 'note b', reportFile);
    await writeFile(join(root, 'fail-next-send'), String(code));
    await writeFile(join(statusDir, 'coord'), 'idle');

    await drained(stateRoot);
    const log = readFileSync(join(stateRoot, 'herdr-spawn', 'deliver-coord.log'), 'utf8');
    assert.ok(log.includes(`send to coord failed (${code})`), log);
    const sends = readSends(root);
    assert.equal(sends.length, 1);
    assert.match(sends[0].text, /^\[lane lane-a\] done: note a\. .* \| \[lane lane-b\] done: note b\. /);
  });
}

test('a failed lane lookup holds back only its own notice', async t => {
  const { root, stateRoot, reportFile, statusDir, env } = await setup(t);
  await writeFile(join(statusDir, 'coord'), 'working');
  declare(env, 'faillane', 'escalate', 'note f', reportFile);
  declare(env, 'lane-b', 'done', 'note b', reportFile);
  await writeFile(join(statusDir, 'coord'), 'idle');

  await until(() => readSends(root).length > 0, 'the valid notice did not go out');
  await writeFile(join(root, 'faillane-ok'), '');
  await drained(stateRoot);
  const sends = readSends(root);
  assert.equal(sends.length, 2);
  assert.match(sends[0].text, /^\[lane lane-b\] done: note b\. /);
  assert.ok(!sends[0].text.includes(' | '));
  assert.match(sends[1].text, /^\[lane faillane\] escalation: note f\. /);
});

test('a notice queued twice by recovery is sent once', async t => {
  const { root, stateRoot, reportDir, env } = await setup(t);
  const state = join(stateRoot, 'herdr-spawn');
  await mkdir(state, { recursive: true });
  const report = join(reportDir, 'r.md');
  const line = `done\tlane\t${report}\t[lane lane] done: once. Read its report: ${report}\n`;
  await writeFile(join(state, 'app-queue-coord.txt'), line);
  await writeFile(join(state, 'app-queue-coord.txt.sending.99999'), line);

  startDeliverer(env, 'coord');
  await until(() => readSends(root).length > 0, 'nothing was sent');
  await drained(stateRoot);
  assert.deepEqual(readSends(root).map(s => s.text), [`[lane lane] done: once. Read its report: ${report}`]);
});

test('a notice for an idle coordinator joins the notices that already wait', async t => {
  const { root, stateRoot, reportDir, reportFile, statusDir, env } = await setup(t);
  await writeFile(join(statusDir, 'coord'), 'idle');
  const state = join(stateRoot, 'herdr-spawn');
  await mkdir(state, { recursive: true });
  const report = join(reportDir, 'r.md');
  await writeFile(join(state, 'app-queue-coord.txt'), `done\tlane-a\t${report}\t[lane lane-a] done: first. Read its report: ${report}\n`);

  declare(env, 'lane-b', 'done', 'second', reportFile);
  await until(() => readSends(root).length > 0, 'nothing was sent');
  await drained(stateRoot);
  const sends = readSends(root);
  assert.equal(sends.length, 1);
  assert.match(sends[0].text, /^\[lane lane-a\] done: first\. .* \| \[lane lane-b\] done: second\. /);
});

test('parallel done notices from an idle coordinator coalesce into one send', async t => {
  const { root, stateRoot, reportFile, statusDir, env } = await setup(t);
  const e = { ...env, HERDR_SPAWN_DONE_COALESCE_SEC: '2' };
  await writeFile(join(statusDir, 'coord'), 'idle');
  declareWorking(e, 'lane-a');
  declareWorking(e, 'lane-b');

  declare(e, 'lane-a', 'done', 'first one', reportFile);
  assert.deepEqual(readSends(root), [], 'the first done notice was not queued for debounce');
  assert.ok(existsSync(join(stateRoot, 'herdr-spawn', 'app-queue-coord.txt')), 'the done notice did not enter the queue');
  await delay(500);
  assert.deepEqual(readSends(root), [], 'the first done notice went out before the coalesce window');
  declare(e, 'lane-b', 'done', 'second one', reportFile);

  await drained(stateRoot);
  const sends = readSends(root);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].sender, 'lane-a');
  const parts = sends[0].text.split(' | ');
  assert.equal(parts.length, 2);
  assert.match(parts[0], /^\[lane lane-a\] done: first one\. /);
  assert.match(parts[1], /^\[lane lane-b\] done: second one\. /);
});

test('a single-lane done sends immediately even with debounce enabled', async t => {
  const { root, stateRoot, reportFile, statusDir, env } = await setup(t);
  const e = { ...env, HERDR_SPAWN_DONE_COALESCE_SEC: '3' };
  await writeFile(join(statusDir, 'coord'), 'idle');

  declare(e, 'lane-a', 'done', 'solo', reportFile);
  const sends = readSends(root);
  assert.equal(sends.length, 1);
  assert.match(sends[0].text, /^\[lane lane-a\] done: solo\. /);
  assert.ok(!existsSync(join(stateRoot, 'herdr-spawn', 'app-queue-coord.txt')), 'a single-lane done was queued');
});

test('escalate bypasses done debounce with parallel lanes', async t => {
  const { root, stateRoot, reportFile, statusDir, env } = await setup(t);
  const e = { ...env, HERDR_SPAWN_DONE_COALESCE_SEC: '3' };
  await writeFile(join(statusDir, 'coord'), 'idle');
  declareWorking(e, 'lane-a');
  declareWorking(e, 'lane-b');

  declare(e, 'lane-a', 'escalate', 'need answer', reportFile);
  const sends = readSends(root);
  assert.equal(sends.length, 1);
  assert.match(sends[0].text, /^\[lane lane-a\] escalation: need answer\. /);
  assert.ok(!existsSync(join(stateRoot, 'herdr-spawn', 'app-queue-coord.txt')), 'an escalation was queued for debounce');
});

test('an escalation drains a debouncing done notice immediately', async t => {
  const { root, stateRoot, reportFile, statusDir, env } = await setup(t);
  const e = { ...env, HERDR_SPAWN_DONE_COALESCE_SEC: '10' };
  await writeFile(join(statusDir, 'coord'), 'idle');
  declareWorking(e, 'lane-a');
  declareWorking(e, 'lane-b');

  declare(e, 'lane-a', 'done', 'finished', reportFile);
  await delay(300);
  assert.deepEqual(readSends(root), [], 'the done notice was sent during debounce');

  const started = Date.now();
  declare(e, 'lane-b', 'escalate', 'blocked on question', reportFile);
  await until(() => readSends(root).length > 0, 'the escalation did not drain the queue');
  const elapsed = Date.now() - started;
  await drained(stateRoot);
  const sends = readSends(root);
  assert.equal(sends.length, 1);
  assert.ok(elapsed < 5000, `the escalation waited ${elapsed}ms on the done debounce`);
  const parts = sends[0].text.split(' | ');
  assert.equal(parts.length, 2);
  assert.match(parts[0], /^\[lane lane-a\] done: finished\. /);
  assert.match(parts[1], /^\[lane lane-b\] escalation: blocked on question\. /);
});

test('coalesce 0 disables done debounce for parallel lanes', async t => {
  const { root, stateRoot, reportFile, statusDir, env } = await setup(t);
  const e = { ...env, HERDR_SPAWN_DONE_COALESCE_SEC: '0' };
  await writeFile(join(statusDir, 'coord'), 'idle');
  declareWorking(e, 'lane-a');
  declareWorking(e, 'lane-b');

  declare(e, 'lane-a', 'done', 'immediate', reportFile);
  const sends = readSends(root);
  assert.equal(sends.length, 1);
  assert.match(sends[0].text, /^\[lane lane-a\] done: immediate\. /);
  assert.ok(!existsSync(join(stateRoot, 'herdr-spawn', 'app-queue-coord.txt')), 'coalesce 0 still queued the done notice');
});

test('an invalid coalesce value falls back to no debounce', async t => {
  const { root, stateRoot, reportFile, statusDir, env } = await setup(t);
  const e = { ...env, HERDR_SPAWN_DONE_COALESCE_SEC: 'bogus' };
  await writeFile(join(statusDir, 'coord'), 'idle');
  declareWorking(e, 'lane-a');
  declareWorking(e, 'lane-b');

  declare(e, 'lane-a', 'done', 'invalid env', reportFile);
  const sends = readSends(root);
  assert.equal(sends.length, 1);
  assert.match(sends[0].text, /^\[lane lane-a\] done: invalid env\. /);
  assert.ok(!existsSync(join(stateRoot, 'herdr-spawn', 'app-queue-coord.txt')), 'an invalid coalesce value queued the done notice');
});

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const watcher = fileURLToPath(new URL('../skills/herdr-spawn/scripts/lanes-watch.sh', import.meta.url));

// A herdr that serves a fixed lane list and an idle coordinator, and records the prompt it is given.
const herdr = `#!/usr/bin/env node
const fs = require('node:fs');
const [a, b] = process.argv.slice(2);
switch (a + ' ' + b) {
  case 'pane get': break;
  case 'agent get': console.log(JSON.stringify({ result: { agent: { agent_status: 'idle' } } })); break;
  case 'agent list': process.stdout.write(fs.readFileSync(process.env.WATCH_LANES, 'utf8')); break;
  case 'agent prompt': fs.writeFileSync(process.env.WATCH_PROMPT, process.argv[5]); break;
}
`;

const lane = (name, state, report) => ({
  name, pane_id: name, agent: 'claude', agent_status: 'idle', completion_seq: 1,
  tokens: { lane_of: 'coord', lane_mode: 'unit', lane_state: state, lane_note: `${name} note`, lane_report: report },
});

test('the watcher notice names the stored copy, or reads the pane for an older lane.sh', async t => {
  const root = await mkdtemp(join(tmpdir(), 'herdr-lane-report-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prompt = join(root, 'prompt');
  await writeFile(join(root, 'herdr'), herdr);
  await chmod(join(root, 'herdr'), 0o700);
  await writeFile(join(root, 'lanes'), JSON.stringify({ result: { agents: [
    lane('newdone', 'done', '/tmp/reports/1.md'),
    lane('newask', 'escalated', '/tmp/reports/2.md'),
    lane('olddone', 'done', '1700000000-1-2'),
    lane('oldask', 'escalated', '1700000000-3-4'),
  ] } }));
  const child = spawn('bash', [watcher, 'coord'], {
    stdio: 'ignore',
    env: {
      ...process.env, PATH: `${root}:${process.env.PATH}`, XDG_STATE_HOME: join(root, 'state'),
      HERDR_SPAWN_WATCH_INTERVAL: '1', WATCH_LANES: join(root, 'lanes'), WATCH_PROMPT: prompt,
    },
  });
  t.after(() => child.kill());
  let text;
  for (let i = 0; i < 100 && text === undefined; i++) {
    text = await readFile(prompt, 'utf8').catch(() => undefined);
    if (text === undefined) await new Promise(r => setTimeout(r, 100));
  }
  assert.ok(text, 'the watcher posted no prompt');
  assert.match(text, /\[lane newdone\] done: newdone note\. Read its report: \/tmp\/reports\/1\.md/);
  assert.match(text, /\[lane newask\] escalation: newask note\. Read the full question: \/tmp\/reports\/2\.md; answer with:/);
  assert.match(text, /\[lane olddone\] done: olddone note\. Read its report: herdr agent read olddone /);
  assert.match(text, /\[lane oldask\] escalation: oldask note\. Read the full question: herdr agent read oldask /);
});

const laneSh = fileURLToPath(new URL('../skills/herdr-spawn/scripts/lane.sh', import.meta.url));

// A herdr that logs each report-metadata call's tokens.
const tokenHerdr = `#!/usr/bin/env node
const fs = require('node:fs');
const a = process.argv.slice(2);
if (a[0] === 'pane' && a[1] === 'report-metadata') fs.appendFileSync(process.env.TOKENS_LOG, JSON.stringify(a.slice(2)) + '\\n');
`;

test('lane.sh milestone keeps the lane working with the stored copy and note, and needs a report file', async t => {
  const root = await mkdtemp(join(tmpdir(), 'herdr-lane-milestone-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'herdr'), tokenHerdr);
  await chmod(join(root, 'herdr'), 0o700);
  const reports = join(root, 'reports');
  await writeFile(join(root, 'r.md'), 'halfway\n');
  const env = {
    ...process.env, PATH: `${root}:${process.env.PATH}`, XDG_STATE_HOME: join(root, 'state'),
    HERDR_SPAWN_REPORT_DIR: reports, TOKENS_LOG: join(root, 'tokens.log'),
    HERDR_PANE_ID: 'p1', LANE_COORDINATOR: 'coord', LANE_MODE: 'unit',
  };
  delete env.HERDR_ENV;
  delete env.HC_TERMINAL_ID;
  const ok = spawnSync('bash', [laneSh, 'milestone', 'schema migrated', join(root, 'r.md')], { env, encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  const copy = /stored the report at (\S+)/.exec(ok.stdout)?.[1];
  assert.ok(copy?.startsWith(`${reports}/`), ok.stdout);
  assert.equal(await readFile(copy, 'utf8'), 'halfway\n');
  const tokens = JSON.parse((await readFile(env.TOKENS_LOG, 'utf8')).trim());
  assert.ok(tokens.includes('lane_state=working'), tokens.join(' '));
  assert.ok(tokens.includes(`lane_report=${copy}`), tokens.join(' '));
  assert.ok(tokens.includes('lane_note=schema migrated'), tokens.join(' '));

  const missing = spawnSync('bash', [laneSh, 'milestone', 'x'], { env, encoding: 'utf8' });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /usage: lane\.sh/);
});

test('the watcher announces a milestone once and stays silent for plain stamps', async t => {
  const root = await mkdtemp(join(tmpdir(), 'herdr-lane-milestone-watch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prompt = join(root, 'prompt');
  await writeFile(join(root, 'herdr'), herdr);
  await chmod(join(root, 'herdr'), 0o700);
  const state = join(root, 'state', 'herdr-spawn');
  await mkdir(state, { recursive: true });
  const working = (name, report) => ({ ...lane(name, 'working', report), agent_status: 'working' });
  const prevSnap = n => ({ name: n, pane_id: n, agent: 'claude', agent_status: 'working', completion_seq: 1, mode: 'unit', state: 'working', note: null, report: '1700000000-1-1' });
  await writeFile(join(state, 'seen-coord.json'), JSON.stringify(['ms', 'plain', 'reply'].map(prevSnap)));
  await writeFile(join(root, 'lanes'), JSON.stringify({ result: { agents: [
    working('ms', '/tmp/reports/3.md'),
    working('plain', '1700000000-9-9'),
    working('reply', '1700000000-8-8'),
  ] } }));
  const child = spawn('bash', [watcher, 'coord'], {
    stdio: 'ignore',
    env: {
      ...process.env, PATH: `${root}:${process.env.PATH}`, XDG_STATE_HOME: join(root, 'state'),
      HERDR_SPAWN_WATCH_INTERVAL: '1', WATCH_LANES: join(root, 'lanes'), WATCH_PROMPT: prompt,
    },
  });
  t.after(() => child.kill());
  let text;
  for (let i = 0; i < 100 && text === undefined; i++) {
    text = await readFile(prompt, 'utf8').catch(() => undefined);
    if (text === undefined) await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(text, '[lane ms] milestone: ms note. Read its report: /tmp/reports/3.md');
});

test('a queued milestone superseded by a later done is dropped while the done is delivered', async t => {
  const root = await mkdtemp(join(tmpdir(), 'herdr-lane-milestone-stale-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prompt = join(root, 'prompt');
  await writeFile(join(root, 'herdr'), herdr);
  await chmod(join(root, 'herdr'), 0o700);
  const state = join(root, 'state', 'herdr-spawn');
  await mkdir(state, { recursive: true });
  await writeFile(join(state, 'queue-coord.txt'),
    'milestone\tl1\t/tmp/reports/a.md\t[lane l1] milestone: half. Read its report: /tmp/reports/a.md\n');
  await writeFile(join(root, 'lanes'), JSON.stringify({ result: { agents: [lane('l1', 'done', '/tmp/reports/b.md')] } }));
  const child = spawn('bash', [watcher, 'coord'], {
    stdio: 'ignore',
    env: {
      ...process.env, PATH: `${root}:${process.env.PATH}`, XDG_STATE_HOME: join(root, 'state'),
      HERDR_SPAWN_WATCH_INTERVAL: '1', WATCH_LANES: join(root, 'lanes'), WATCH_PROMPT: prompt,
    },
  });
  t.after(() => child.kill());
  let text;
  for (let i = 0; i < 100 && text === undefined; i++) {
    text = await readFile(prompt, 'utf8').catch(() => undefined);
    if (text === undefined) await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(text, `[lane l1] done: l1 note. Read its report: /tmp/reports/b.md. Once verified and integrated, close it: ${laneSh} close l1`);
});

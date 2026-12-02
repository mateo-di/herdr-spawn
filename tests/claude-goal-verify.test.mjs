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

const encodeProjectDir = dir => dir.replace(/[^A-Za-z0-9-]/g, '-');

const sentinelRow = (condition, extra = {}) => JSON.stringify({
  parentUuid: 'parent-1',
  isSidechain: false,
  type: 'attachment',
  uuid: 'row-1',
  timestamp: '2026-12-02T12:00:00.000Z',
  attachment: {
    type: 'goal_status',
    met: false,
    sentinel: true,
    condition,
    ...extra.attachment,
  },
  sessionId: extra.sessionId || 'sess-1',
  ...extra.top,
});

const mockCli = `#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { basename } = require('node:path');
const args = process.argv.slice(2);
const [a, b, c] = args;
const file = process.env.MOCK_DB;
const db = JSON.parse(fs.readFileSync(file, 'utf8'));
const save = () => fs.writeFileSync(file, JSON.stringify(db));
const out = x => console.log(JSON.stringify(x));
const flag = k => args.includes(k) ? args[args.indexOf(k) + 1] : undefined;
const values = k => args.flatMap((x, i) => x === k ? [args[i + 1]] : []);
const kv = x => [x.slice(0, x.indexOf('=')), x.slice(x.indexOf('=') + 1)];
const find = key => Object.values(db).find(row => row.id === key || row.name === key);
const markReady = line => {
  if (process.env.MOCK_SKIP_MARK === '1') return;
  const [, result] = line.match(/ready > (\\S+\\/result);/) ?? [];
  if (result) fs.writeFileSync(result, 'ready\\n');
};
const create = (label) => {
  const seq = Object.keys(db).length + 1;
  const id = (basename(process.argv[1]) === 'hc' ? 't' : 'tab' + seq + ':p') + seq;
  db[id] = {
    id, label, cwd: flag('--cwd'), sources: {}, labels: {},
    session: process.env.MOCK_SESSION || null,
    hc_state: process.env.MOCK_HC_STATE || 'live',
    hc_title: process.env.MOCK_HC_TITLE ?? '',
    hc_status: process.env.MOCK_HC_STATUS === 'null'
      ? null
      : (process.env.MOCK_HC_STATUS ? JSON.parse(process.env.MOCK_HC_STATUS) : { app: 'claude-code', state: 'working' }),
    hc_fg_mode: process.env.MOCK_HC_FG || 'launch',
    created_ms: process.env.MOCK_CREATED_MS ? Number(process.env.MOCK_CREATED_MS) : Date.now(),
  };
  return db[id];
};
const pane = row => {
  const agent = {
    pane_id: row.id, name: row.name ?? null,
    tokens: Object.assign({}, ...Object.values(row.sources)),
    agent: row.agent ?? 'claude', agent_status: row.agent_status ?? 'working',
  };
  if (row.session) agent.agent_session = { value: row.session };
  return agent;
};
const no = () => process.exit(1);

switch (basename(process.argv[1])) {
  case 'herdr-app':
    if (process.env.MOCK_UI_LOG) fs.appendFileSync(process.env.MOCK_UI_LOG, args.join(' ') + '\\n');
    if (a === 'ls') {
      const tabs = Object.values(db).map(r => r.labels?.['herdr.tab']).filter(Boolean).map(id => ({ id }));
      out({ spaces: [{ id: 's1', tabs }] });
      break;
    }
    if (a === 'do' && b === 'tab.rename') {
      out({ ok: true });
      break;
    }
    assert.fail('unexpected herdr-app call: ' + args.join(' '));
  case 'hc':
    switch (a) {
      case 'ls': {
        const terminals = Object.values(db).map(r => ({ address: r.id, parent: r.parent || null }));
        out({ terminals });
        break;
      }
      case 'get': {
        if (b === 'parent') {
          out({ address: 'parent', labels: { 'herdr.space': 's1', 'herdr.tab': 'tab1' } });
          break;
        }
        const row = find(b) ?? no();
        const argv = row.argv || ['/usr/bin/zsh', '-ic', row.line || ''];
        let foreground = null;
        if (row.hc_fg_mode === 'launch') foreground = { argv, name: 'zsh', pid: 100 };
        else if (row.hc_fg_mode === 'opencode') foreground = { argv: ['opencode', '--standalone'], name: 'opencode', pid: 101 };
        else if (row.hc_fg_mode === 'plain_shell') foreground = { argv: [argv[0]], name: 'zsh', pid: 100 };
        else if (row.hc_fg_mode === 'login_shell') foreground = { argv: ['-' + basename(argv[0])], name: basename(argv[0]), pid: 100 };
        else if (row.hc_fg_mode === 'none') foreground = null;
        const labels = { ...row.labels };
        if (row.session) labels['claude.session'] = row.session;
        if (row.claude_cwd) labels['claude.cwd'] = row.claude_cwd;
        out({
          address: row.id, name: row.name, labels, state: row.hc_state,
          status: row.hc_status, title: row.hc_title, argv, foreground,
          created_ms: row.created_ms,
        });
        break;
      }
      case 'run': {
        const row = create(flag('--name'));
        row.name = row.label;
        row.parent = flag('--parent');
        const sep = args.indexOf('--');
        row.argv = sep >= 0 ? args.slice(sep + 1) : ['/usr/bin/zsh', '-ic', args.at(-1)];
        row.line = row.argv.at(-1);
        markReady(row.line);
        row.labels = Object.fromEntries(values('--label').map(kv));
        save();
        out({ address: row.id });
        break;
      }
      case 'label': {
        const row = find(b) ?? no();
        for (const [key, value] of args.slice(2).map(kv)) {
          if (value) row.labels[key] = value;
          else delete row.labels[key];
        }
        save();
        break;
      }
      default: assert.fail('unexpected hc call: ' + args.join(' '));
    }
    break;
  case 'herdr':
    switch (a + ' ' + b) {
      case 'agent list':
        out({ result: { agents: Object.values(db).map(pane) } });
        break;
      case 'agent get':
        out({ result: { agent: pane(find(c) ?? no()) } });
        break;
      case 'pane get':
        out({ result: { pane: pane(find(c) ?? no()) } });
        break;
      case 'tab create': {
        const row = create(flag('--label'));
        save();
        out({ result: { root_pane: { pane_id: row.id } } });
        break;
      }
      case 'pane report-metadata':
        (find(c) ?? no()).sources[flag('--source')] = Object.fromEntries(values('--token').map(kv));
        save();
        break;
      case 'pane run':
        db[c].line = args[3];
        markReady(args[3]);
        save();
        break;
      case 'agent rename':
        (find(c) ?? no()).name = args[3];
        save();
        break;
      default: assert.fail('unexpected herdr call: ' + args.join(' '));
    }
    break;
}
`;

async function makeFixture(t, surface) {
  const root = await mkdtemp(join(tmpdir(), `herdr-cgv-${surface}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  const db = join(root, 'db.json');
  const brief = join(root, 'brief.md');
  const conf = join(root, 'agents.conf');
  const state = join(root, 'state');
  const claudeDir = join(root, 'claude');
  const workdir = join(root, 'worktree.a');
  const uiLog = join(root, 'ui.log');
  await mkdir(state);
  await mkdir(claudeDir);
  await mkdir(workdir);
  await writeFile(db, '{}');
  await writeFile(brief, 'Test brief');
  await writeFile(conf, '');
  await writeFile(uiLog, '');
  await writeFile(join(root, 'cli'), mockCli, { mode: 0o700 });
  await chmod(join(root, 'cli'), 0o700);
  for (const name of ['herdr-app', 'herdr', 'hc']) await symlink('cli', join(root, name));
  await writeFile(join(root, 'setsid'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });

  const env = {
    ...process.env,
    PATH: `${root}:${process.env.PATH}`,
    MOCK_DB: db,
    MOCK_UI_LOG: uiLog,
    HERDR_ENV: surface === 'herdr' ? '1' : '',
    HERDR_PANE_ID: 'parent',
    HC_TERMINAL_ID: 'parent',
    HERDR_SPAWN_CONFIG: conf,
    XDG_STATE_HOME: state,
    SHELL: '/bin/bash',
    OPENCODE_CONFIG_CONTENT: '',
    HOME: root,
    CLAUDE_CONFIG_DIR: claudeDir,
    CLAUDE_CODE_SESSION_ID: '',
  };

  const invoke = (script, args, extra = {}) =>
    run('bash', [join(scripts, script), ...args], { cwd: root, env: { ...env, ...extra }, timeout: 15_000 });
  const spawnLane = (agent, name, objective, extra = {}, dir = workdir) =>
    invoke('spawn.sh', ['--tab', dir, '--lane', 'unit', '--goal', objective, agent, name, brief], extra);
  const goalOf = async (target, extra = {}) =>
    JSON.parse((await invoke('lane.sh', ['goal', target], extra)).stdout);
  const rows = async () => JSON.parse(await readFile(db, 'utf8'));
  const briefOf = goalId => join(state, 'herdr-spawn', 'goals', goalId, 'brief.md');
  const writeTranscript = async (dirName, sessionId, lines) => {
    const dir = join(claudeDir, 'projects', dirName);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${sessionId}.jsonl`), lines.join('\n') + '\n');
  };

  return { root, db, brief, conf, state, claudeDir, workdir, uiLog, env, invoke, spawnLane, goalOf, rows, briefOf, writeTranscript };
}

for (const surface of ['herdr', 'hc']) {
  test(`Claude goal verification (${surface}): built-in and custom templates`, async t => {
    const f = await makeFixture(t, surface);
    const projectDir = encodeProjectDir(f.workdir);
    const obj = 'Verify Claude goal (#30440)\nDone when tests pass';

    // Built-in lane:claude (goal_mode: native) starts unverified with no transcript.
    await f.spawnLane('claude', 'builtin-cc', obj);
    const before = await f.goalOf('builtin-cc');
    assert.equal(before.goal_mode, 'native');
    assert.equal(before.goal_verification, 'unverified');

    // A transcript of ANOTHER lane in the same workdir with the same objective but a different brief path never counts.
    const otherBrief = join(f.state, 'herdr-spawn', 'goals', 'g.OTHER0000001', 'brief.md');
    await f.writeTranscript(projectDir, 'other-lane-session', [
      JSON.stringify({ type: 'custom-title', customTitle: 'other-lane' }),
      sentinelRow(`${obj} (brief: ${otherBrief})`, { sessionId: 'other-lane-session' }),
    ]);
    assert.equal((await f.goalOf('builtin-cc')).goal_verification, 'unverified');

    // A transcript for THIS lane with a plain user row (no sentinel), non-sentinel goal_status,
    // or sidechain sentinel still reports unverified.
    const myBrief = f.briefOf(before.goal_id);
    await f.writeTranscript(projectDir, 'my-builtin-session', [
      JSON.stringify({ type: 'user', message: { role: 'user', content: `/goal ${obj} (brief: ${myBrief})` } }),
      sentinelRow(`${obj} (brief: ${myBrief})`, { attachment: { sentinel: false } }),
      sentinelRow(`${obj} (brief: ${myBrief})`, { top: { isSidechain: true } }),
    ]);
    assert.equal((await f.goalOf('builtin-cc')).goal_verification, 'unverified');

    // Adding the real sentinel row matching THIS lane's objective and brief verifies it.
    await f.writeTranscript(projectDir, 'my-builtin-session', [
      JSON.stringify({ type: 'custom-title', customTitle: 'lane-builtin-cc' }),
      '{"truncated json line with "goal_status"',
      sentinelRow(`${obj} (brief: ${myBrief})`, { sessionId: 'my-builtin-session' }),
    ]);
    assert.equal((await f.goalOf('builtin-cc')).goal_verification, 'verified');

    // Custom lane:claude template (goal_mode: custom) also verifies from its own transcript.
    await writeFile(f.conf, 'lane:claude my-claude {modelarg} -n {name} --append-system-prompt-file {promptfile} {slashgoal}\n');
    const customObj = '  Ship custom template check  \n';
    await f.spawnLane('claude', 'custom-cc', customObj);
    const customBefore = await f.goalOf('custom-cc');
    assert.equal(customBefore.goal_mode, 'custom');
    assert.equal(customBefore.goal_verification, 'unverified');

    // Even when Claude trims leading/trailing whitespace or appends extra text after the brief path, it still verifies.
    const customBrief = f.briefOf(customBefore.goal_id);
    await f.writeTranscript(projectDir, 'my-custom-session', [
      sentinelRow(`${customObj.trim()} (brief: ${customBrief}) -- trailing metadata`, { sessionId: 'my-custom-session' }),
    ]);
    assert.equal((await f.goalOf('custom-cc')).goal_verification, 'verified');

    // A transcript found via session ID (e.g. hashed project dir name) verifies too.
    const hashedObj = 'Hashed dir objective';
    await f.spawnLane('claude', 'hashed-cc', hashedObj, { MOCK_SESSION: '11111111-2222-4333-8444-555555555555' });
    const hashedBefore = await f.goalOf('hashed-cc');
    assert.equal(hashedBefore.goal_verification, 'unverified');
    await f.writeTranscript('-hashed-project-dir-abc123', '11111111-2222-4333-8444-555555555555', [
      sentinelRow(`${hashedObj} (brief: ${f.briefOf(hashedBefore.goal_id)})`, {
        sessionId: '11111111-2222-4333-8444-555555555555',
      }),
    ]);
    assert.equal((await f.goalOf('hashed-cc')).goal_verification, 'verified');

    // In Herdr app mode, a transcript under claude.cwd (different from workdir) also verifies.
    if (surface === 'hc') {
      const otherCwd = join(f.root, 'other-claude.cwd');
      await mkdir(otherCwd);
      await f.spawnLane('claude', 'cwd-cc', 'Different claude.cwd objective');
      const allRows = await f.rows();
      const cwdRow = Object.values(allRows).find(r => r.name === 'cwd-cc');
      cwdRow.claude_cwd = otherCwd;
      await writeFile(f.db, JSON.stringify(allRows));
      const cwdBefore = await f.goalOf('cwd-cc');
      assert.equal(cwdBefore.goal_verification, 'unverified');
      const boardBefore = (await f.invoke('lane.sh', ['board'])).stdout.split('\n').find(l => l.includes('cwd-cc'));
      assert.match(boardBefore, /\(goal unverified\)/);
      await f.writeTranscript(encodeProjectDir(otherCwd), 'other-cwd-session', [
        sentinelRow(`Different claude.cwd objective (brief: ${f.briefOf(cwdBefore.goal_id)})`, {
          sessionId: 'other-cwd-session',
        }),
      ]);
      assert.equal((await f.goalOf('cwd-cc')).goal_verification, 'verified');
      const boardAfter = (await f.invoke('lane.sh', ['board'])).stdout.split('\n').find(l => l.includes('cwd-cc'));
      assert.doesNotMatch(boardAfter, /\(goal unverified\)/);
    }

    // Non-Claude lanes keep existing verification semantics.
    await f.spawnLane('omp', 'omp-lane', 'OMP objective');
    assert.equal((await f.goalOf('omp-lane')).goal_verification, 'unverified');
  });
}

test('OpenCode lane in Herdr app succeeds when running without hc OSC 7501 status and fails when never started', async t => {
  const f = await makeFixture(t, 'hc');

  // 1. Running OpenCode lane: hc status is null, title is "OC | lane-oc-live", foreground is launch shell.
  const live = await f.spawnLane('opencode', 'oc-live', 'Run OpenCode live', {
    MOCK_HC_STATUS: 'null',
    MOCK_HC_STATE: 'live',
    MOCK_HC_TITLE: 'OC | lane-oc-live',
    MOCK_HC_FG: 'launch',
  });
  const liveTerm = live.stdout.trim().split(' ')[0];
  assert.equal(live.stdout.trim(), `${liveTerm} oc-live opencode unknown`);
  assert.equal((await f.rows())[liveTerm].labels.goal_startup, 'ready');
  const liveGoal = await f.goalOf('oc-live');
  assert.equal(liveGoal.goal_startup, 'ready');
  assert.equal(liveGoal.goal_status, 'active');
  assert.equal(liveGoal.goal_verification, 'not_applicable');
  // Tab rename ran because spawn did not fail during wait_for_hc_agent.
  assert.match(await readFile(f.uiLog, 'utf8'), /do tab\.rename --id tbspawn-\S+ --name oc-live/);

  // 2. Running OpenCode lane with direct opencode foreground and empty title also succeeds after settle window.
  const noTitle = await f.spawnLane('opencode', 'oc-notitle', 'Run OpenCode without title', {
    MOCK_HC_STATUS: 'null',
    MOCK_HC_STATE: 'live',
    MOCK_HC_TITLE: '',
    MOCK_HC_FG: 'opencode',
  });
  const noTitleTerm = noTitle.stdout.trim().split(' ')[0];
  assert.equal(noTitle.stdout.trim(), `${noTitleTerm} oc-notitle opencode unknown`);
  assert.equal((await f.rows())[noTitleTerm].labels.goal_startup, 'ready');

  // 3. OpenCode that crashes / exits back to plain replacement shell right after writing ready MUST fail.
  await assert.rejects(
    f.spawnLane('opencode', 'oc-crashed', 'Crash immediately', {
      MOCK_HC_STATUS: 'null',
      MOCK_HC_STATE: 'live',
      MOCK_HC_TITLE: '',
      MOCK_HC_FG: 'plain_shell',
    }),
    /no agent detected in terminal/
  );
  const crashed = Object.values(await f.rows()).find(r => r.name === 'oc-crashed');
  assert.equal(crashed.labels.goal_startup, 'failed');
  assert.equal((await f.goalOf('oc-crashed')).goal_status, 'failed');

  // 3b. OpenCode that exits back to a login shell (e.g. argv: ["-zsh"]) MUST also fail as exited.
  await assert.rejects(
    f.spawnLane('opencode', 'oc-login-exit', 'Exit to login shell', {
      SHELL: '/usr/bin/zsh',
      MOCK_HC_STATUS: 'null',
      MOCK_HC_STATE: 'live',
      MOCK_HC_TITLE: '',
      MOCK_HC_FG: 'login_shell',
    }),
    /no agent detected in terminal \S+ \(process exited\)/
  );
  const loginExit = Object.values(await f.rows()).find(r => r.name === 'oc-login-exit');
  assert.equal(loginExit.labels.goal_startup, 'failed');
  assert.equal((await f.goalOf('oc-login-exit')).goal_status, 'failed');

  // 4. OpenCode terminal that exits completely (state: finished) MUST fail.
  await assert.rejects(
    f.spawnLane('opencode', 'oc-finished', 'Exit immediately', {
      MOCK_HC_STATUS: 'null',
      MOCK_HC_STATE: 'finished',
      MOCK_HC_TITLE: '',
      MOCK_HC_FG: 'none',
    }),
    /no agent detected in terminal/
  );
  const finished = Object.values(await f.rows()).find(r => r.name === 'oc-finished');
  assert.equal(finished.labels.goal_startup, 'failed');

  // 5. OpenCode whose startup mark is never written (e.g. bad child config) MUST fail.
  const noSleep = join(f.root, 'no-sleep');
  await mkdir(noSleep);
  await writeFile(join(noSleep, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  await assert.rejects(
    f.spawnLane('opencode', 'oc-nomark', 'Never marked ready', {
      PATH: `${noSleep}:${f.env.PATH}`,
      MOCK_SKIP_MARK: '1',
      MOCK_HC_STATUS: 'null',
      MOCK_HC_STATE: 'live',
      MOCK_HC_TITLE: '',
      MOCK_HC_FG: 'plain_shell',
    }),
    /no startup confirmation in terminal/
  );
  const nomark = Object.values(await f.rows()).find(r => r.name === 'oc-nomark');
  assert.equal(nomark.labels.goal_startup, 'failed');
});

test('lane.sh board reports live OpenCode app lanes as working with age, and exited ones as exited', async t => {
  const f = await makeFixture(t, 'hc');
  const now = Math.floor(Date.now() / 1000);
  const threeMinAgo = (now - 180) * 1000;

  // Populate app terminals directly in mock db to test all OpenCode board states.
  const db = {
    tLiveTitle: {
      id: 'tLiveTitle', name: 'oc-live-title', parent: 'parent',
      hc_state: 'live', hc_status: null, hc_title: 'OC | lane-oc-live-title', hc_fg_mode: 'launch',
      argv: ['/usr/bin/zsh', '-ic', 'opencode --standalone; exec /usr/bin/zsh'],
      created_ms: threeMinAgo,
      labels: {
        lane_of: 'parent', lane_mode: 'unit', lane_state: 'working',
        lane_report: 'start-g.111111111111', goal_mode: 'managed', goal_startup: 'ready',
      },
    },
    tLiveNoTitle: {
      id: 'tLiveNoTitle', name: 'oc-live-notitle', parent: 'parent',
      hc_state: 'live', hc_status: null, hc_title: '', hc_fg_mode: 'opencode',
      argv: ['/usr/bin/zsh', '-ic', 'opencode --standalone; exec /usr/bin/zsh'],
      created_ms: threeMinAgo,
      labels: {
        lane_of: 'parent', lane_mode: 'unit', lane_state: 'working',
        lane_report: 'start-g.222222222222', goal_mode: 'managed', goal_startup: 'ready',
      },
    },
    tExitedShell: {
      id: 'tExitedShell', name: 'oc-exited-shell', parent: 'parent',
      hc_state: 'live', hc_status: null, hc_title: 'OC | stale-title', hc_fg_mode: 'plain_shell',
      argv: ['/usr/bin/zsh', '-ic', 'opencode --standalone; exec /usr/bin/zsh'],
      created_ms: threeMinAgo,
      labels: {
        lane_of: 'parent', lane_mode: 'unit', lane_state: 'working',
        lane_report: 'start-g.333333333333', goal_mode: 'managed', goal_startup: 'ready',
      },
    },
    tFinished: {
      id: 'tFinished', name: 'oc-finished', parent: 'parent',
      hc_state: 'finished', hc_status: null, hc_title: 'OC | lane-oc-finished', hc_fg_mode: 'none',
      argv: ['/usr/bin/zsh', '-ic', 'opencode --standalone; exec /usr/bin/zsh'],
      created_ms: threeMinAgo,
      labels: {
        lane_of: 'parent', lane_mode: 'unit', lane_state: 'working',
        lane_report: 'start-g.444444444444', goal_mode: 'managed', goal_startup: 'ready',
      },
    },
    tClaudeExited: {
      id: 'tClaudeExited', name: 'cc-exited', parent: 'parent',
      hc_state: 'live', hc_status: null, hc_title: '', hc_fg_mode: 'plain_shell',
      argv: ['/usr/bin/zsh', '-ic', 'claude; exec /usr/bin/zsh'],
      created_ms: threeMinAgo,
      labels: {
        lane_of: 'parent', lane_mode: 'unit', lane_state: 'working',
        lane_report: 'start-g.555555555555', goal_mode: 'native', goal_startup: 'ready',
      },
    },
    tLoginShell: {
      id: 'tLoginShell', name: 'oc-login-shell', parent: 'parent',
      hc_state: 'live', hc_status: null, hc_title: 'OC | stale-title', hc_fg_mode: 'login_shell',
      argv: ['/usr/bin/zsh', '-ic', 'opencode --standalone; exec /usr/bin/zsh'],
      created_ms: threeMinAgo,
      labels: {
        lane_of: 'parent', lane_mode: 'unit', lane_state: 'working',
        lane_report: 'start-g.666666666666', goal_mode: 'managed', goal_startup: 'ready',
      },
    },
  };
  await writeFile(f.db, JSON.stringify(db));

  const { stdout } = await f.invoke('lane.sh', ['board']);
  const rowOf = name => {
    const line = stdout.split('\n').find(l => l.includes(name));
    assert.ok(line, `missing row for ${name} in:\n${stdout}`);
    return line.trim().split(/\s+/);
  };

  const liveTitle = rowOf('oc-live-title');
  assert.equal(liveTitle[0], 'working');
  assert.equal(liveTitle[3], '3m');

  const liveNoTitle = rowOf('oc-live-notitle');
  assert.equal(liveNoTitle[0], 'working');
  assert.equal(liveNoTitle[3], '3m');

  assert.equal(rowOf('oc-exited-shell')[0], 'exited');
  assert.equal(rowOf('oc-finished')[0], 'exited');
  assert.equal(rowOf('cc-exited')[0], 'exited');
  assert.equal(rowOf('oc-login-shell')[0], 'exited');
});

for (const surface of ['herdr', 'hc']) {
  test(`lane.sh board (${surface}): surfaces (goal unverified) only for unverified working Claude lanes`, async t => {
    const f = await makeFixture(t, surface);
    const projectDir = encodeProjectDir(f.workdir);
    const now = Math.floor(Date.now() / 1000);
    const twoMinAgo = now - 120;

    const writeManifest = async (goalId, agent, goalMode, objective) => {
      const dir = join(f.state, 'herdr-spawn', 'goals', goalId);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'goal.json'), JSON.stringify({
        goal_id: goalId, objective, goal_mode: goalMode, agent,
        lane_mode: 'unit', workdir: f.workdir, task_class: 'impl',
        parent_lane: null, model: null,
      }));
    };

    const gEmpty = 'g.ccEmpty00001';
    const gNoted = 'g.ccNoted00002';
    const gDone = 'g.ccDone000003';
    const gOc = 'g.ocWork000004';
    const notedSession = '22222222-3333-4444-8555-666666666666';

    await writeManifest(gEmpty, 'claude', 'native', 'Empty note objective');
    await writeManifest(gNoted, 'claude', 'native', 'Noted objective');
    await writeManifest(gDone, 'claude', 'native', 'Done objective');
    await writeManifest(gOc, 'opencode', 'managed', 'OpenCode objective');

    const db = surface === 'herdr'
      ? {
          pEmpty: {
            id: 'pEmpty', name: 'cc-empty', agent: 'claude', agent_status: 'working',
            sources: {
              'herdr-spawn': { lane_of: 'parent', lane_mode: 'unit', lane_state: 'working', lane_note: '', lane_report: `${twoMinAgo}-1-1` },
              'herdr-spawn-goal': { goal_id: gEmpty, goal_mode: 'native', goal_startup: 'ready' },
            },
          },
          pNoted: {
            id: 'pNoted', name: 'cc-noted', agent: 'claude', agent_status: 'working', session: notedSession,
            sources: {
              'herdr-spawn': { lane_of: 'parent', lane_mode: 'unit', lane_state: 'working', lane_note: 'running tests', lane_report: `${twoMinAgo}-2-2` },
              'herdr-spawn-goal': { goal_id: gNoted, goal_mode: 'native', goal_startup: 'ready' },
            },
          },
          pDone: {
            id: 'pDone', name: 'cc-done', agent: 'claude', agent_status: 'idle',
            sources: {
              'herdr-spawn': { lane_of: 'parent', lane_mode: 'unit', lane_state: 'done', lane_note: 'all green', lane_report: `${twoMinAgo}-3-3` },
              'herdr-spawn-goal': { goal_id: gDone, goal_mode: 'native', goal_startup: 'ready' },
            },
          },
          pOc: {
            id: 'pOc', name: 'oc-work', agent: 'opencode', agent_status: 'working',
            sources: {
              'herdr-spawn': { lane_of: 'parent', lane_mode: 'unit', lane_state: 'working', lane_note: 'building', lane_report: `${twoMinAgo}-4-4` },
              'herdr-spawn-goal': { goal_id: gOc, goal_mode: 'managed', goal_startup: 'ready' },
            },
          },
        }
      : {
          tEmpty: {
            id: 'tEmpty', name: 'cc-empty', parent: 'parent',
            hc_state: 'live', hc_status: { app: 'claude-code', state: 'working' }, hc_fg_mode: 'launch',
            created_ms: twoMinAgo * 1000,
            labels: {
              lane_of: 'parent', lane_mode: 'unit', lane_state: 'working', lane_note: '',
              lane_report: `start-${gEmpty}`, goal_id: gEmpty, goal_mode: 'native', goal_startup: 'ready',
            },
          },
          tNoted: {
            id: 'tNoted', name: 'cc-noted', parent: 'parent', session: notedSession,
            hc_state: 'live', hc_status: { app: 'claude-code', state: 'working', msg: 'running tests' }, hc_fg_mode: 'launch',
            created_ms: twoMinAgo * 1000,
            labels: {
              lane_of: 'parent', lane_mode: 'unit', lane_state: 'working', lane_note: '',
              lane_report: `start-${gNoted}`, goal_id: gNoted, goal_mode: 'native', goal_startup: 'ready',
            },
          },
          tDone: {
            id: 'tDone', name: 'cc-done', parent: 'parent',
            hc_state: 'live', hc_status: { app: 'claude-code', state: 'done' }, hc_fg_mode: 'launch',
            created_ms: twoMinAgo * 1000,
            labels: {
              lane_of: 'parent', lane_mode: 'unit', lane_state: 'done', lane_note: 'all green',
              lane_report: `${twoMinAgo}-3-3`, goal_id: gDone, goal_mode: 'native', goal_startup: 'ready',
            },
          },
          tOc: {
            id: 'tOc', name: 'oc-work', parent: 'parent',
            hc_state: 'live', hc_status: null, hc_title: 'OC | lane-oc-work', hc_fg_mode: 'opencode',
            argv: ['/usr/bin/zsh', '-ic', 'opencode --standalone; exec /usr/bin/zsh'],
            created_ms: twoMinAgo * 1000,
            labels: {
              lane_of: 'parent', lane_mode: 'unit', lane_state: 'working', lane_note: 'building',
              lane_report: `start-${gOc}`, goal_id: gOc, goal_mode: 'managed', goal_startup: 'ready',
            },
          },
        };
    await writeFile(f.db, JSON.stringify(db));

    const boardRows = async () => {
      const { stdout } = await f.invoke('lane.sh', ['board']);
      const lines = stdout.trimEnd().split('\n');
      assert.deepEqual(lines[0].trim().split(/\s+/), ['STATUS', 'LANE', 'AT', 'AGE', 'NOTE']);
      return name => {
        const line = lines.find(l => l.includes(name));
        assert.ok(line, `missing row for ${name} in:\n${stdout}`);
        return line;
      };
    };

    const before = await boardRows();
    assert.match(before('cc-empty'), /^working\s+cc-empty\s+\S+\s+\S+\s+\(goal unverified\)$/);
    assert.match(before('cc-noted'), /^working\s+cc-noted\s+\S+\s+\S+\s+running tests  \(goal unverified\)$/);
    assert.match(before('cc-done'), /^done\s+cc-done\s+\S+\s+\S+\s+all green$/);
    assert.doesNotMatch(before('cc-done'), /\(goal unverified\)/);
    assert.match(before('oc-work'), /^working\s+oc-work\s+\S+\s+\S+\s+building$/);
    assert.doesNotMatch(before('oc-work'), /\(goal unverified\)/);

    // Record the matching goal_status sentinel for cc-empty (found via workdir) and cc-noted (found via session ID).
    await f.writeTranscript(projectDir, 'empty-session', [
      sentinelRow(`Empty note objective (brief: ${f.briefOf(gEmpty)})`, { sessionId: 'empty-session' }),
    ]);
    await f.writeTranscript('-hashed-board-dir', notedSession, [
      sentinelRow(`Noted objective (brief: ${f.briefOf(gNoted)})`, { sessionId: notedSession }),
    ]);

    const after = await boardRows();
    assert.match(after('cc-empty'), /^working\s+cc-empty\s+\S+\s+\S+\s*$/);
    assert.doesNotMatch(after('cc-empty'), /\(goal unverified\)/);
    assert.match(after('cc-noted'), /^working\s+cc-noted\s+\S+\s+\S+\s+running tests$/);
    assert.doesNotMatch(after('cc-noted'), /\(goal unverified\)/);
    assert.doesNotMatch(after('cc-done'), /\(goal unverified\)/);
    assert.doesNotMatch(after('oc-work'), /\(goal unverified\)/);
  });
}

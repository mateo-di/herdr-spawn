import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const laneSh = fileURLToPath(new URL('../skills/herdr-spawn/scripts/lane.sh', import.meta.url));
const contextHook = fileURLToPath(new URL('../hooks/coordinator-context.sh', import.meta.url));
const id = '11111111-2222-4333-8444-abcdefabcdef';
const otherId = '99999999-8888-4777-8666-555555555555';
const opencodeId = 'ses_Coord123ABC';

const fakeCli = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const base = path.basename(process.argv[1]);
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CLI_LOG, JSON.stringify({ base, args }) + '\\n');
if (process.env.CLI_FAIL === base || process.env.CLI_FAIL === 'all') process.exit(1);
process.exit(0);
`;

function assertTableRules(rules) {
  assert.match(rules, /lane\.sh board --detail/);
  assert.ok(rules.includes('| Status | Lane | Mode | Goal | Done so far | Next step (who) | Age |'), 'activity table');
  assert.ok(rules.includes('| # | Lane | Decision / Ask | Impact / Risk | Recommendation |'), 'decision table');
  assert.match(rules, /end every reply to the user with one line of live counts, e\.g\. `Lanes: /);
  assert.match(rules, /coordinate only through `lane\.sh`/);
  assert.match(rules, /Never add a `SendMessage` reporting instruction to a lane brief/);
  assert.match(rules, /fact-query`\/`fact-reply/);
  assert.match(rules, /Keep `--goal` to checks the lane runs itself/);
  assert.match(rules, /never coordinator-level multi-lane integration/);
  // Every coordinator session pays for these rules, again after each compaction.
  assert.ok(Buffer.byteLength(rules) < 6000, `rules are ${Buffer.byteLength(rules)} bytes`);
  const [, ...bullets] = rules.trimEnd().split('\n');
  for (const line of bullets) assert.match(line, /^- /);
  assert.doesNotMatch(rules, /create_goal|lane-stop-check\.sh/);
}

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'herdr-coord-declare-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  const work = join(root, 'my-repo');
  const state = join(root, 'state');
  const claudeDir = join(root, 'claude');
  const log = join(root, 'cli.log');
  await writeFile(log, '');
  const cliPath = join(root, 'cli');
  await writeFile(cliPath, fakeCli, { mode: 0o700 });
  await chmod(cliPath, 0o700);
  await Promise.all([
    execFilePromise('mkdir', ['-p', bin, work, claudeDir]),
  ]);
  await symlink(cliPath, join(bin, 'hc'));
  await symlink(cliPath, join(bin, 'herdr'));

  const baseEnv = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    CLI_LOG: log,
    XDG_STATE_HOME: state,
    CLAUDE_CONFIG_DIR: claudeDir,
    GIT_CEILING_DIRECTORIES: root,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    HERDR_ENV: '',
    HERDR_PANE_ID: '',
    HC_TERMINAL_ID: '',
    CLAUDE_CODE_SESSION_ID: '',
    OPENCODE_SESSION_ID: '',
  };
  delete baseEnv.GIT_DIR;
  delete baseEnv.GIT_WORK_TREE;
  delete baseEnv.GIT_COMMON_DIR;
  delete baseEnv.LANE_MODE;

  const run = (script, args = [], extraEnv = {}, { cwd = work, stdin } = {}) => new Promise(resolve => {
    const child = execFile('bash', [script, ...args], { cwd, env: { ...baseEnv, ...extraEnv }, timeout: 10_000 },
      (error, stdout, stderr) => resolve({ stdout, stderr, code: error ? error.code : 0, error }));
    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();
  });

  const calls = async () => {
    const text = (await readFile(log, 'utf8')).trim();
    return text ? text.split('\n').map(line => JSON.parse(line)) : [];
  };

  return { root, work, state, claudeDir, run, calls };
}

function execFilePromise(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, (err, stdout, stderr) => (err ? reject(err) : resolve({ stdout, stderr })));
  });
}

test('lane.sh coordinator in Herdr app labels terminal, writes identity, prints derived rules', async t => {
  const f = await setup(t);
  const res = await f.run(laneSh, ['coordinator'], {
    HC_TERMINAL_ID: 't16g',
    CLAUDE_CODE_SESSION_ID: id.toUpperCase(),
  });
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(await f.calls(), [
    { base: 'hc', args: ['label', 't16g', 'lane_role=coordinator'] },
  ]);

  const reqPath = join(f.state, 'herdr-spawn', 'identity', `${id}.json`);
  const req = JSON.parse(await readFile(reqPath, 'utf8'));
  assert.deepEqual(req, { sessionId: id, name: 'coord-my-repo', color: 'orange', done: false });
  assert.equal((await stat(reqPath)).mode & 0o777, 0o600);

  assert.match(res.stderr, /coordinator name coord-my-repo and color orange requested for this session, not applied yet/);
  assert.match(res.stdout, /herdr-spawn coordinator/);
  assert.match(res.stdout, /Children stay quiet by default/);
  assert.match(res.stdout, /never with a question dialog/);
  assert.match(res.stdout, /lane\.sh board/);
  assert.match(res.stdout, /Answer escalations yourself/);
  // Non-bullet prose paragraphs from SKILL.md and lanes.md must not leak into the short rules.
  assert.doesNotMatch(res.stdout, /create_goal/);
  assert.doesNotMatch(res.stdout, /lane-stop-check\.sh/);
});

test('lane.sh coordinator in herdr TUI sets lane_role token under herdr-spawn-role source', async t => {
  const f = await setup(t);
  const res = await f.run(laneSh, ['coordinator'], {
    HERDR_ENV: '1',
    HERDR_PANE_ID: 'w1:p0',
    CLAUDE_CODE_SESSION_ID: id,
  });
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(await f.calls(), [
    {
      base: 'herdr',
      args: ['pane', 'report-metadata', 'w1:p0', '--source', 'herdr-spawn-role', '--token', 'lane_role=coordinator'],
    },
  ]);
  const req = JSON.parse(await readFile(join(f.state, 'herdr-spawn', 'identity', `${id}.json`), 'utf8'));
  assert.equal(req.name, 'coord-my-repo');
  assert.equal(req.color, 'orange');
});

test('lane.sh coordinator writes an orange identity request for a valid OpenCode session in the Herdr app', async t => {
  const f = await setup(t);
  const res = await f.run(laneSh, ['coordinator', '--quiet'], {
    HC_TERMINAL_ID: 't16g',
    OPENCODE_SESSION_ID: opencodeId,
  });
  assert.equal(res.code, 0, res.stderr);
  const path = join(f.state, 'herdr-spawn', 'identity', `${opencodeId}.json`);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), {
    sessionId: opencodeId, name: 'coord-my-repo', color: 'orange', done: false,
  });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual(await f.calls(), [
    { base: 'hc', args: ['label', 't16g', 'lane_role=coordinator'] },
  ]);
});

test('lane.sh coordinator writes an orange identity request for a valid OpenCode session in a Herdr pane', async t => {
  const f = await setup(t);
  const res = await f.run(laneSh, ['coordinator', '--quiet'], {
    HERDR_ENV: '1',
    HERDR_PANE_ID: 'w1:p0',
    OPENCODE_SESSION_ID: opencodeId,
  });
  assert.equal(res.code, 0, res.stderr);
  const path = join(f.state, 'herdr-spawn', 'identity', `${opencodeId}.json`);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), {
    sessionId: opencodeId, name: 'coord-my-repo', color: 'orange', done: false,
  });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual(await f.calls(), [{
    base: 'herdr',
    args: ['pane', 'report-metadata', 'w1:p0', '--source', 'herdr-spawn-role', '--token', 'lane_role=coordinator'],
  }]);
});

test('lane.sh coordinator ignores invalid OpenCode IDs, Claude callers and lanes', async t => {
  const f = await setup(t);
  const request = join(f.state, 'herdr-spawn', 'identity', `${opencodeId}.json`);
  for (const value of ['', 'abc123', 'ses_', 'ses_bad-id', 'ses_bad.id', 'ses_a/b', '../ses_escape']) {
    const res = await f.run(laneSh, ['coordinator', '--quiet'], {
      HC_TERMINAL_ID: 't16g',
      OPENCODE_SESSION_ID: value,
    });
    assert.equal(res.code, 0, res.stderr);
  }
  await assert.rejects(stat(join(f.state, 'herdr-spawn', 'identity')), { code: 'ENOENT' });
  await assert.rejects(stat(join(f.state, 'herdr-spawn', 'ses_escape.json')), { code: 'ENOENT' });

  const claude = await f.run(laneSh, ['coordinator', '--quiet'], {
    HC_TERMINAL_ID: 't16g',
    CLAUDE_CODE_SESSION_ID: id,
    OPENCODE_SESSION_ID: opencodeId,
  });
  assert.equal(claude.code, 0, claude.stderr);
  assert.ok(await stat(join(f.state, 'herdr-spawn', 'identity', `${id}.json`)));
  await assert.rejects(stat(request), { code: 'ENOENT' });

  const lane = await f.run(laneSh, ['coordinator', '--quiet'], {
    HC_TERMINAL_ID: 't16g',
    LANE_MODE: 'unit',
    OPENCODE_SESSION_ID: opencodeId,
  });
  assert.equal(lane.code, 0, lane.stderr);
  assert.ok(await stat(join(f.state, 'herdr-spawn', 'identity', `${id}.json`)));
  await assert.rejects(stat(request), { code: 'ENOENT' });
});

test('lane.sh coordinator works for a harness without a session ID (labels Herdr, prints rules, no identity file)', async t => {
  const f = await setup(t);
  const res = await f.run(laneSh, ['coordinator'], { HC_TERMINAL_ID: 't9' });
  assert.equal(res.code, 0, res.stderr);
  assert.equal(res.stderr, '');
  assert.match(res.stdout, /lane\.sh board/);
  assert.deepEqual(await f.calls(), [
    { base: 'hc', args: ['label', 't9', 'lane_role=coordinator'] },
  ]);
  await assert.rejects(stat(join(f.state, 'herdr-spawn', 'identity')), { code: 'ENOENT' });
});

test('lane.sh coordinator is idempotent and stays silent on stderr once identity is done', async t => {
  const f = await setup(t);
  const first = await f.run(laneSh, ['coordinator'], { HC_TERMINAL_ID: 't16g', CLAUDE_CODE_SESSION_ID: id });
  assert.equal(first.code, 0, first.stderr);
  const reqPath = join(f.state, 'herdr-spawn', 'identity', `${id}.json`);
  const doneReq = { sessionId: id, name: 'coord-my-repo', color: 'orange', done: true };
  await writeFile(reqPath, `${JSON.stringify(doneReq)}\n`);

  const second = await f.run(laneSh, ['coordinator'], { HC_TERMINAL_ID: 't16g', CLAUDE_CODE_SESSION_ID: id });
  assert.equal(second.code, 0, second.stderr);
  assert.equal(second.stderr, '');
  assert.deepEqual(JSON.parse(await readFile(reqPath, 'utf8')), doneReq);
});

test('lane.sh coordinator --quiet prints no rules and ignores Herdr labeling failures', async t => {
  const f = await setup(t);
  const res = await f.run(laneSh, ['coordinator', '--quiet'], {
    HC_TERMINAL_ID: 't16g',
    CLAUDE_CODE_SESSION_ID: id,
    CLI_FAIL: 'hc',
  });
  assert.equal(res.code, 0, res.stderr);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, /coordinator name coord-my-repo and color orange requested/);
});

test('lane.sh coordinator --rules prints rules without touching Herdr or state files', async t => {
  const f = await setup(t);
  const res = await f.run(laneSh, ['coordinator', '--rules']);
  assert.equal(res.code, 0, res.stderr);
  assert.equal(res.stderr, '');
  assert.deepEqual(await f.calls(), []);
  assert.match(res.stdout, /herdr-spawn coordinator/);
  assert.match(res.stdout, /Children stay quiet by default/);
  assert.match(res.stdout, /never with a question dialog/);
  assert.match(res.stdout, /lane\.sh board/);
  assertTableRules(res.stdout);
  await assert.rejects(stat(join(f.state, 'herdr-spawn')), { code: 'ENOENT' });
});

test('SKILL.md stays under the 20,000-character reload limit and links to lanes.md', async () => {
  const skill = await readFile(fileURLToPath(new URL('../skills/herdr-spawn/SKILL.md', import.meta.url)), 'utf8');
  assert.ok(skill.length < 20_000, `SKILL.md is ${skill.length} characters; Claude Code cuts a reloaded skill at 20,000 characters`);
  assert.match(skill, /\(lanes\.md\)/, 'SKILL.md should link to lanes.md for the lane details');
});

test('lane.sh coordinator outside Herdr warns for Claude and fails without Claude or Herdr', async t => {
  const f = await setup(t);
  const claudeOnly = await f.run(laneSh, ['coordinator'], { CLAUDE_CODE_SESSION_ID: id });
  assert.equal(claudeOnly.code, 0, claudeOnly.stderr);
  assert.match(claudeOnly.stderr, /not inside Herdr/);
  assert.match(claudeOnly.stdout, /lane\.sh board/);

  const neither = await f.run(laneSh, ['coordinator']);
  assert.notEqual(neither.code, 0);
  assert.match(neither.stderr, /not inside Herdr/);
});

test('coordinator-context.sh injects rules on compact for a declared coordinator', async t => {
  const f = await setup(t);
  await f.run(laneSh, ['coordinator', '--quiet'], { HC_TERMINAL_ID: 't16g', CLAUDE_CODE_SESSION_ID: id });
  const before = (await f.calls()).length;

  const res = await f.run(contextHook, [], { HC_TERMINAL_ID: 't16g' }, {
    stdin: JSON.stringify({ session_id: id.toUpperCase(), source: 'compact', hook_event_name: 'SessionStart' }),
  });
  assert.equal(res.code, 0, res.stderr);
  assert.equal((await f.calls()).length, before);
  const out = JSON.parse(res.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(out.hookSpecificOutput.additionalContext, /herdr-spawn coordinator/);
  assert.match(out.hookSpecificOutput.additionalContext, /Children stay quiet by default/);
  assert.match(out.hookSpecificOutput.additionalContext, /never with a question dialog/);
  assert.match(out.hookSpecificOutput.additionalContext, /lane\.sh board/);
  assert.doesNotMatch(out.hookSpecificOutput.additionalContext, /create_goal/);
  assertTableRules(out.hookSpecificOutput.additionalContext);
});

test('coordinator-context.sh injects rules and refreshes Herdr marker on resume', async t => {
  const f = await setup(t);
  await f.run(laneSh, ['coordinator', '--quiet'], { HC_TERMINAL_ID: 't1', CLAUDE_CODE_SESSION_ID: id });

  // Resumed in a new app terminal.
  const appRes = await f.run(contextHook, [], { HC_TERMINAL_ID: 't2' }, {
    stdin: JSON.stringify({ session_id: id, source: 'resume', hook_event_name: 'SessionStart' }),
  });
  assert.equal(appRes.code, 0, appRes.stderr);
  const appOut = JSON.parse(appRes.stdout);
  assert.equal(appOut.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(appOut.hookSpecificOutput.additionalContext, /Answer escalations yourself/);

  // Resumed in a TUI pane.
  const tuiRes = await f.run(contextHook, [], { HERDR_ENV: '1', HERDR_PANE_ID: 'w2:p1' }, {
    stdin: JSON.stringify({ session_id: id, source: 'resume', hook_event_name: 'SessionStart' }),
  });
  assert.equal(tuiRes.code, 0, tuiRes.stderr);
  assert.equal(JSON.parse(tuiRes.stdout).hookSpecificOutput.hookEventName, 'SessionStart');

  assert.deepEqual((await f.calls()).slice(1), [
    { base: 'hc', args: ['label', 't2', 'lane_role=coordinator'] },
    {
      base: 'herdr',
      args: ['pane', 'report-metadata', 'w2:p1', '--source', 'herdr-spawn-role', '--token', 'lane_role=coordinator'],
    },
  ]);
});

test('coordinator-context.sh stays silent for undeclared, mismatched, or invalid sessions', async t => {
  const f = await setup(t);
  await f.run(laneSh, ['coordinator', '--quiet'], { HC_TERMINAL_ID: 't1', CLAUDE_CODE_SESSION_ID: id });
  const before = (await f.calls()).length;

  // Different session (e.g. after /clear or /fork)
  const undeclared = await f.run(contextHook, [], { HC_TERMINAL_ID: 't1' }, {
    stdin: JSON.stringify({ session_id: otherId, source: 'compact' }),
  });
  assert.equal(undeclared.code, 0);
  assert.equal(undeclared.stdout, '');

  // Path-traversal session_id
  const badId = await f.run(contextHook, [], { HC_TERMINAL_ID: 't1' }, {
    stdin: JSON.stringify({ session_id: '../evil', source: 'resume' }),
  });
  assert.equal(badId.code, 0);
  assert.equal(badId.stdout, '');

  // Corrupt identity file
  await writeFile(join(f.state, 'herdr-spawn', 'identity', `${otherId}.json`), '{"sessionId":"wrong"}\n');
  const mismatched = await f.run(contextHook, [], { HC_TERMINAL_ID: 't1' }, {
    stdin: JSON.stringify({ session_id: otherId, source: 'resume' }),
  });
  assert.equal(mismatched.code, 0);
  assert.equal(mismatched.stdout, '');

  assert.equal((await f.calls()).length, before);
});

test('coordinator-context.sh still injects rules on resume when Herdr CLI fails', async t => {
  const f = await setup(t);
  await f.run(laneSh, ['coordinator', '--quiet'], { HC_TERMINAL_ID: 't1', CLAUDE_CODE_SESSION_ID: id });

  const res = await f.run(contextHook, [], { HC_TERMINAL_ID: 't2', CLI_FAIL: 'all' }, {
    stdin: JSON.stringify({ session_id: id, source: 'resume' }),
  });
  assert.equal(res.code, 0, res.stderr);
  assert.match(JSON.parse(res.stdout).hookSpecificOutput.additionalContext, /lane\.sh board/);
});

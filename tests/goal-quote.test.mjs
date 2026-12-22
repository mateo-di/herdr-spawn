import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const spawnScript = fileURLToPath(new URL('../skills/herdr-spawn/scripts/spawn.sh', import.meta.url));

// Single-line: bash `printf %q` uses backslash-escaping (leaving `#` and `~` unquoted for zsh EXTENDED_GLOB),
// unlike multiline strings where bash switches to `$'...'`.
const singleLineGoal =
  'Merge (#30440 then #30441) ~foo a~b ^bar *.mjs a?b [x] don\'t \'q\' "keep $HOME" $(false) `uname` !! !done; & | <in >out a\\b {name}';
const multiLineGoal = `${singleLineGoal}\nline 2 #999 'end'`;
const laneName = 'q_name-1';
const expectedSessionName = `lane-${laneName}`;
const nastyDirName = "dir #1 ~x ^y * ? [a] (b) 'q' \"$h\" `u` !s ; & | < >";

function findShell(name) {
  const probe = spawnSync('sh', ['-c', 'command -v "$1"', '--', name], { encoding: 'utf8' });
  return probe.status === 0 ? probe.stdout.trim() : null;
}

const shells = [
  { name: 'zsh', path: findShell('zsh') },
  { name: 'bash', path: findShell('bash') },
];
const posixSh = findShell('sh');

async function executable(path, content) {
  await writeFile(path, content);
  await chmod(path, 0o700);
}

async function setupFixture(t, shellName, shellPath, { nastyState = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'herdr-goal-quote-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const bin = join(root, 'bin');
  const fakeBin = join(root, 'fake-bin');
  const rcDir = join(root, 'rc');
  const workDir = join(root, nastyDirName);
  const stateDir = join(root, nastyState ? 'state #1 ~s' : 'state');
  const claudeDir = join(root, 'claude');
  const conf = join(root, 'agents.conf');
  const brief = join(workDir, "brief #2 'q' $x.md");
  const record = join(root, 'record.json');
  const shellErr = join(root, 'shell.err');
  const capturedLine = join(root, 'captured.line');

  await Promise.all([
    mkdir(bin),
    mkdir(fakeBin),
    mkdir(rcDir),
    mkdir(workDir),
    mkdir(stateDir),
    mkdir(claudeDir),
  ]);
  await writeFile(brief, 'Brief body with #123 and $HOME\n');
  await writeFile(conf, [
    'lane:custom fake-custom --name {name} --goal {goal} --slash {slashgoal} --file {promptfile} --prompt {prompt}',
    'custom-plain fake-custom --name {name} --file {promptfile} --prompt {prompt}',
    '',
  ].join('\n'));

  // Minimal rc files: never load the user's rc files, enable extendedglob/nomatch/banghist (zsh) or histexpand (bash).
  await writeFile(join(rcDir, '.zshrc'), [
    'setopt extendedglob nomatch banghist',
    'PATH="$TEST_FAKE_BIN:$PATH"',
    '',
  ].join('\n'));
  await writeFile(join(rcDir, 'bashrc'), [
    'set -o histexpand',
    'PATH="$TEST_FAKE_BIN:$PATH"',
    '',
  ].join('\n'));

  // Child shell shim passed as SHELL to spawn.sh. With no args (trailing `exec $shell`), exits 0.
  const testShell = join(bin, 'test-shell');
  await executable(testShell, `#!/usr/bin/env bash
set -eu
if [[ $# -eq 0 ]]; then exit 0; fi
[[ $# -eq 2 && $1 == -ic ]]
if [[ "$TEST_SHELL_NAME" == zsh ]]; then
  ZDOTDIR="$TEST_RC_DIR" exec "$TEST_SHELL_PATH" -d -ic "$2"
fi
exec "$TEST_SHELL_PATH" --noprofile --rcfile "$TEST_RC_DIR/bashrc" -ic "$2"
`);

  // Fake agents live only in fakeBin (added inside the child shell's rc file), so fake `node` never shadows real node.
  const recordHelper = `#!/usr/bin/env bash
set -eu
jq -cn --arg app "$1" --arg session "\${HERDR_SPAWN_SESSION_NAME:-}" --arg config "\${OPENCODE_CONFIG:-}" \\
  --arg inlineConfig "\${OPENCODE_CONFIG_CONTENT:-}" \\
  '{$app, $session, $config, $inlineConfig, argv: $ARGS.positional}' --args -- "\${@:2}" >"$TEST_RECORD"
`;
  await executable(join(fakeBin, 'record-args'), recordHelper);
  await executable(join(fakeBin, 'fake-custom'), '#!/usr/bin/env bash\nexec record-args fake-custom "$@"\n');
  await executable(join(fakeBin, 'omp'), '#!/usr/bin/env bash\nexec record-args omp "$@"\n');
  await executable(join(fakeBin, 'claude'), `#!/usr/bin/env bash
set -eu
if [[ \${1:-} == -p ]]; then
  color=\${!#}
  projects=\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects
  mkdir -p "$projects/child"
  : >"$projects/child/\${@:$#-1:1}.jsonl"
  printf 'Session color set to: %s\\n' "\${color#/color }"
  exit 0
fi
exec record-args claude "$@"
`);
  await executable(join(fakeBin, 'opencode'), `#!/usr/bin/env bash
set -eu
if [[ \${1:-} == api ]]; then
  jq -c '{data: {id: "ses_abc123", title, location}}' <<<"\${!#}"
  exit 0
fi
exec record-args opencode "$@"
`);
  await executable(join(fakeBin, 'node'), `#!/usr/bin/env bash
set -eu
[[ $1 == */codex-lane.mjs ]]
record-args codex-lane "$@"
shift
if [[ $1 == --name-only ]]; then
  printf 'test-thread\\n'
else
  printf 'ready test-thread\\n' >"$1/result"
fi
`);

  await executable(join(bin, 'setsid'), '#!/bin/sh\nexit 0\n');
  await executable(join(bin, 'herdr-app'), `#!/usr/bin/env bash
set -eu
case "\${1:-}:\${2:-}" in
  ls:) printf '{"spaces":[]}\\n' ;;
  do:pane.split)
    argv=()
    while IFS= read -r -d '' arg; do argv+=("$arg"); done < <(jq -j '.[] + "\\u0000"' <<<"$8")
    printf '%s' "\${argv[2]}" >"$TEST_CAPTURED_LINE"
    if ! "\${argv[@]}" >/dev/null 2>"$TEST_SHELL_ERR" || [[ ! -s "$TEST_RECORD" ]]; then
      cat "$TEST_SHELL_ERR" >&2
      exit 1
    fi
    printf '{"terminal":"t-child"}\\n'
    ;;
  *) exit 99 ;;
esac
`);
  await executable(join(bin, 'hc'), `#!/usr/bin/env bash
set -eu
case "$1:$2" in
  get:parent) printf '{"labels":{"herdr.space":"s1","herdr.tab":"tab1"}}\\n' ;;
  get:t-child) printf '{"status":{"app":"%s","state":"working"}}\\n' "\${TEST_APP:-claude}" ;;
  get:*) exit 3 ;;
  label:t-child) ;;
  run:*)
    while [[ $1 != -- ]]; do shift; done
    shift
    printf '%s' "$3" >"$TEST_CAPTURED_LINE"
    if ! "$@" >/dev/null 2>"$TEST_SHELL_ERR" || [[ ! -s "$TEST_RECORD" ]]; then
      cat "$TEST_SHELL_ERR" >&2
      exit 1
    fi
    printf '{"address":"t-child"}\\n'
    ;;
  *) exit 99 ;;
esac
`);
  await executable(join(bin, 'herdr'), `#!/usr/bin/env bash
set -eu
case "$1:$2" in
  agent:get)
    [[ $3 == p-child ]] || exit 1
    printf '{"result":{"agent":{"pane_id":"p-child","agent":"%s","agent_status":"working","agent_session":{"value":"s-1"}}}}\\n' "\${TEST_APP:-claude}"
    ;;
  tab:create) printf '{"result":{"root_pane":{"pane_id":"p-child"}}}\\n' ;;
  pane:split) printf '{"result":{"pane":{"pane_id":"p-child"}}}\\n' ;;
  pane:report-metadata|agent:rename) ;;
  pane:get) exit 1 ;;
  pane:run)
    printf '%s' "$4" >"$TEST_CAPTURED_LINE"
    if ! "$SHELL" -ic "$4" >/dev/null 2>"$TEST_SHELL_ERR" || [[ ! -s "$TEST_RECORD" ]]; then
      cat "$TEST_SHELL_ERR" >&2
      exit 1
    fi
    ;;
  *) exit 99 ;;
esac
`);

  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    SHELL: testShell,
    HOME: root,
    XDG_STATE_HOME: stateDir,
    CLAUDE_CONFIG_DIR: claudeDir,
    CLAUDE_CODE_SESSION_ID: '',
    HERDR_SPAWN_CONFIG: conf,
    OPENCODE_CONFIG_CONTENT: '',
    HERDR_ENV: '',
    HC_TERMINAL_ID: 'parent',
    HERDR_PANE_ID: 'parent',
    TEST_SHELL_NAME: shellName,
    TEST_SHELL_PATH: shellPath,
    TEST_RC_DIR: rcDir,
    TEST_FAKE_BIN: fakeBin,
    TEST_RECORD: record,
    TEST_SHELL_ERR: shellErr,
    TEST_CAPTURED_LINE: capturedLine,
  };

  async function runSpawn(args, extra = {}) {
    await rm(record, { force: true });
    await rm(shellErr, { force: true });
    await rm(capturedLine, { force: true });
    await run('bash', [spawnScript, ...args], {
      cwd: workDir,
      env: { ...env, ...extra },
      timeout: 15_000,
    });
    const recorded = JSON.parse(await readFile(record, 'utf8'));
    const line = await readFile(capturedLine, 'utf8');
    return { recorded, line };
  }

  return { root, workDir, stateDir, brief, rcDir, fakeBin, record, env, runSpawn };
}

for (const shell of shells) {
  for (const [label, goal] of [['single-line', singleLineGoal], ['multiline', multiLineGoal]]) {
    test(`lane:claude receives exact ${label} goal and paths in interactive ${shell.name}`, { skip: !shell.path }, async t => {
      const f = await setupFixture(t, shell.name, shell.path);
      const { recorded } = await f.runSpawn(
        ['--tab', f.workDir, '--lane', 'unit', '--goal', goal, 'claude', laneName, f.brief],
        { TEST_APP: 'claude' },
      );
      assert.equal(recorded.app, 'claude');
      const nameIdx = recorded.argv.indexOf('-n');
      assert.equal(recorded.argv[nameIdx + 1], expectedSessionName);
      const fileIdx = recorded.argv.indexOf('--append-system-prompt-file');
      const briefPath = recorded.argv[fileIdx + 1];
      assert.ok(briefPath.endsWith('/brief.md'), briefPath);
      assert.equal(recorded.argv.at(-1), `/goal ${goal} (brief: ${briefPath})`);
    });

    test(`lane:codex helper receives exact ${label} goal, brief path and session name in interactive ${shell.name}`, { skip: !shell.path }, async t => {
      const f = await setupFixture(t, shell.name, shell.path);
      const { recorded } = await f.runSpawn(
        ['--tab', f.workDir, '--lane', 'unit', '--goal', goal, 'codex', laneName, f.brief],
        { TEST_APP: 'codex' },
      );
      assert.equal(recorded.app, 'codex-lane');
      assert.ok(recorded.argv[0].endsWith('/codex-lane.mjs'));
      assert.ok(recorded.argv[2].endsWith('/brief.md'));
      assert.equal(recorded.argv[3], goal);
      assert.equal(recorded.argv[4], expectedSessionName);
    });
  }

  test(`lane:omp receives exact --goal and session name in interactive ${shell.name}`, { skip: !shell.path }, async t => {
    const f = await setupFixture(t, shell.name, shell.path);
    const { recorded } = await f.runSpawn(
      ['--tab', f.workDir, '--lane', 'unit', '--goal', singleLineGoal, 'omp', laneName, f.brief],
      { TEST_APP: 'omp' },
    );
    assert.equal(recorded.app, 'omp');
    assert.equal(recorded.session, expectedSessionName);
    const goalIdx = recorded.argv.indexOf('--goal');
    assert.equal(recorded.argv[goalIdx + 1], singleLineGoal);
    const promptIdx = recorded.argv.indexOf('--append-system-prompt');
    assert.ok(recorded.argv[promptIdx + 1].endsWith('/brief.md'));
  });

  test(`lane:opencode launches with special chars in state/brief paths in interactive ${shell.name}`, { skip: !shell.path }, async t => {
    const f = await setupFixture(t, shell.name, shell.path, { nastyState: true });
    const { recorded, line } = await f.runSpawn(
      ['--tab', f.workDir, '--lane', 'unit', '--goal', singleLineGoal, 'opencode', laneName, f.brief],
      { TEST_APP: 'opencode', OPENCODE_CONFIG_CONTENT: JSON.stringify({ permissions: { shell: 'deny' } }) },
    );
    assert.ok(!line.includes('\n'), `launch line should be single-line: ${line}`);
    assert.equal(recorded.app, 'opencode');
    assert.ok(recorded.config.endsWith('/opencode.json'));
    const ocConfig = JSON.parse(await readFile(recorded.config, 'utf8'));
    assert.ok(ocConfig.model, 'expected routed model in opencode.json');
    assert.deepEqual(JSON.parse(recorded.inlineConfig), {
      permissions: { shell: 'deny' },
      model: ocConfig.model,
      agent: { build: { model: ocConfig.model } },
    });
    const promptIdx = recorded.argv.indexOf('--prompt');
    assert.ok(recorded.argv[promptIdx + 1].includes(singleLineGoal));
  });

  test(`custom template, TUI stdin history expansion, and ordinary launch preserve exact text in ${shell.name}`, { skip: !shell.path }, async t => {
    const f = await setupFixture(t, shell.name, shell.path);
    const { recorded, line } = await f.runSpawn(
      ['--tab', f.workDir, '--lane', 'unit', '--goal', singleLineGoal, 'custom', laneName, f.brief],
      { HERDR_ENV: '1', HC_TERMINAL_ID: '', TEST_APP: 'custom' },
    );
    assert.equal(recorded.app, 'fake-custom');
    assert.equal(recorded.argv[1], expectedSessionName);
    assert.equal(recorded.argv[3], singleLineGoal);
    const briefPath = recorded.argv[7];
    assert.equal(recorded.argv[5], `/goal ${singleLineGoal} (brief: ${briefPath})`);
    assert.ok(recorded.argv[9].includes(singleLineGoal));

    // Feed the TUI launch line on stdin of an interactive shell with a history entry so `!`/`!!` would expand if unquoted.
    await rm(f.record, { force: true });
    const seed = shell.name === 'zsh' ? 'print -s "echo HISTORY_BOOM"\n' : 'history -s "echo HISTORY_BOOM"\n';
    const shellArgs = shell.name === 'zsh'
      ? ['-d', '-i']
      : ['--noprofile', '--rcfile', join(f.rcDir, 'bashrc'), '-i'];
    const interactive = spawnSync(shell.path, shellArgs, {
      cwd: f.workDir,
      env: { ...f.env, ZDOTDIR: f.rcDir },
      input: `${seed}${line}\nexit\n`,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(interactive.status, 0, interactive.stderr);
    const fromStdin = JSON.parse(await readFile(f.record, 'utf8'));
    assert.equal(fromStdin.argv[3], singleLineGoal);
    assert.equal(fromStdin.argv[5], `/goal ${singleLineGoal} (brief: ${briefPath})`);

    // Ordinary launch (non-lane) with a prompt path holding glob and quote characters.
    const ordinary = await f.runSpawn(['custom-plain', laneName, f.brief], { TEST_APP: 'custom' });
    assert.equal(ordinary.recorded.argv[1], laneName);
    assert.equal(ordinary.recorded.argv[3], f.brief);
    assert.equal(ordinary.recorded.argv[5], 'Brief body with #123 and $HOME');

    // App pane split from a cwd containing `#`, `~` and glob/quote characters.
    const split = await f.runSpawn(['custom-plain', laneName, f.brief, 'p-target', 'right'], { TEST_APP: 'custom' });
    assert.equal(split.recorded.argv[1], laneName);
    assert.equal(split.recorded.argv[3], f.brief);
    assert.equal(split.recorded.argv[5], 'Brief body with #123 and $HOME');
  });
}

test('POSIX sh runs expanded custom lane launch line intact', { skip: !posixSh }, async t => {
  const f = await setupFixture(t, 'bash', findShell('bash') ?? posixSh);
  const { recorded, line } = await f.runSpawn(
    ['--tab', f.workDir, '--lane', 'unit', '--goal', multiLineGoal, 'custom', laneName, f.brief],
    { HERDR_ENV: '1', HC_TERMINAL_ID: '', TEST_APP: 'custom' },
  );
  const briefPath = recorded.argv[7];
  await rm(f.record, { force: true });
  const res = spawnSync(posixSh, ['-c', line], {
    cwd: f.workDir,
    env: { ...f.env, PATH: `${f.fakeBin}:${f.env.PATH}` },
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(res.status, 0, res.stderr);
  const fromSh = JSON.parse(await readFile(f.record, 'utf8'));
  assert.equal(fromSh.argv[1], expectedSessionName);
  assert.equal(fromSh.argv[3], multiLineGoal);
  assert.equal(fromSh.argv[5], `/goal ${multiLineGoal} (brief: ${briefPath})`);
  assert.ok(fromSh.argv[9].includes(multiLineGoal));
});

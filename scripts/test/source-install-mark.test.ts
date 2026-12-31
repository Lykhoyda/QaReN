// Intent: the source installer marks its own clone for `qaren update` after a successful install,
// never a repository around it, and a mark it cannot write does not fail the install.
// The real installer and real git run; the build tools and the runtime installer stand in.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';

const installer = resolve(import.meta.dirname, '..', 'install-qaren-from-source.sh');
const notice = /could not write the source-install mark/;

function sandbox(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'source-install-mark-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  mkdirSync(join(root, 'home'));
  // `node -p` is asked for Node's major version and for the plugin version.
  writeFileSync(
    join(bin, 'node'),
    '#!/bin/sh\ncase "${2:-}" in *process.versions*) echo 24 ;; *plugin.json*) echo 2.0.0 ;; esac\n',
    { mode: 0o755 },
  );
  for (const tool of ['corepack', 'cargo']) {
    writeFileSync(join(bin, tool), '#!/bin/sh\n', { mode: 0o755 });
  }
  // Only these variables, so no inherited GIT_DIR or Git settings reach the fixtures.
  const env = {
    HOME: join(root, 'home'),
    TMPDIR: root,
    PATH: [bin, process.env.PATH].join(delimiter),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (dir: string, ...args: string[]) =>
    spawnSync('git', ['-C', dir, ...args], { env, encoding: 'utf8' });
  const repository = (dir: string) => {
    mkdirSync(dir, { recursive: true });
    assert.equal(git(dir, 'init', '-q').status, 0);
    const identity = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
    assert.equal(git(dir, ...identity, 'commit', '-q', '--allow-empty', '-m', 'seed').status, 0);
  };
  const checkout = (dir: string) => {
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    mkdirSync(join(dir, 'packages/qaren-plugin/scripts'), { recursive: true });
    copyFileSync(installer, join(dir, 'scripts/install-qaren-from-source.sh'));
    writeFileSync(
      join(dir, 'packages/qaren-plugin/scripts/ensure-qaren.sh'),
      'case "$1" in\n  --check-host) echo linux-x64-gnu ;;\n' +
        '  --install) [ -z "${FAIL_INSTALL:-}" ] || exit 1; echo /installed/bin/qaren ;;\nesac\n',
    );
  };
  const install = (dir: string, extra: Record<string, string> = {}) =>
    spawnSync('bash', [join(dir, 'scripts/install-qaren-from-source.sh')], {
      env: { ...env, ...extra },
      encoding: 'utf8',
    });
  const mark = (dir: string) => {
    const read = git(
      dir,
      `--git-dir=${join(dir, '.git')}`,
      'config',
      '--local',
      '--get',
      'qaren.sourceInstall',
    );
    // Git answers 1 for a missing key; any other failure is no answer.
    assert.equal(read.status, read.stdout === '' ? 1 : 0, read.stderr);
    return read.stdout.trim();
  };
  return { root, repository, checkout, install, mark };
}

function installed(result: ReturnType<typeof spawnSync>) {
  assert.equal(result.status, 0, String(result.stderr));
  assert.equal(result.stdout, '/installed/bin/qaren\n');
}

test('a successful install marks the clone and a failed one does not', (t) => {
  const { root, repository, checkout, install, mark } = sandbox(t);
  const clone = join(root, 'clone');
  repository(clone);
  checkout(clone);
  assert.notEqual(install(clone, { FAIL_INSTALL: '1' }).status, 0);
  assert.equal(mark(clone), '');
  installed(install(clone));
  assert.equal(mark(clone), 'true');
});

test('a copy without .git leaves the surrounding repository unmarked', (t) => {
  const { root, repository, checkout, install, mark } = sandbox(t);
  const outer = join(root, 'outer');
  repository(outer);
  checkout(join(outer, 'vendored'));
  const result = install(join(outer, 'vendored'));
  installed(result);
  assert.match(result.stderr, notice);
  assert.equal(mark(outer), '');
});

test('an install marks its own clone when GIT_COMMON_DIR names another', (t) => {
  const { root, repository, checkout, install, mark } = sandbox(t);
  const clone = join(root, 'clone');
  const other = join(root, 'other');
  repository(clone);
  repository(other);
  checkout(clone);
  installed(install(clone, { GIT_COMMON_DIR: join(other, '.git') }));
  assert.equal(mark(clone), 'true');
  assert.equal(mark(other), '');
});

for (const marked of [false, true]) {
  const name = marked ? 'an already marked clone' : 'an unmarked clone';
  test(`a mark that cannot be written keeps the install result in ${name}`, (t) => {
    const { root, repository, checkout, install, mark } = sandbox(t);
    const clone = join(root, 'clone');
    repository(clone);
    checkout(clone);
    if (marked) installed(install(clone));
    // A lock left on the settings file makes the write fail.
    writeFileSync(join(clone, '.git/config.lock'), '');
    const result = install(clone);
    installed(result);
    assert.match(result.stderr, notice);
    assert.equal(mark(clone), marked ? 'true' : '');
  });
}

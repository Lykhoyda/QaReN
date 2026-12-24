import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dirname, '../linux-android-check.mts');
const RUN_ID = 'check-20261224T074039Z';

// The refusal the emulator job hit in Actions run 51537550728, with the detail the CLI writes: the
// core's code, a colon and its message. That run's own detail was not kept.
const refused = (detail: string) => ({
  schema: 'qaren/1',
  verb: 'check',
  run_id: RUN_ID,
  result: 'refused',
  phase: 'cleaned',
  failure: { code: 'CORE_REFUSED', phase: 'prove', detail, next_action: detail },
  cleanup: {
    adb_reverse: 'removed',
    android_runner: 'absent',
    core: 'absent',
    device_lease: 'removed',
    metro: 'removed',
  },
  core_cleanup: { run_id: RUN_ID, pgid: 8326 },
});

// The two commands the workflow runs on a receipt; what they print and write is public.
function published(t: TestContext, detail: string): { log: string; kept: string } {
  const dir = mkdtempSync(join(tmpdir(), 'linux-android-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [receipt, metro, kept] = ['receipt', 'metro', 'kept'].map((n) => join(dir, `${n}.json`));
  writeFileSync(receipt, JSON.stringify(refused(detail)));
  writeFileSync(metro, JSON.stringify({ run_id: RUN_ID, pid: 8224, pgid: 8224 }));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  const projected = run('project', 'receipt', receipt, kept);
  assert.equal(projected.status, 0, projected.stderr);
  const judged = run('judge', 'pass', receipt, '4', dir, metro, '16', 'End of the list');
  assert.equal(judged.status, 1, judged.stderr);
  return {
    log: [projected.stdout, projected.stderr, judged.stdout, judged.stderr].join('\n'),
    kept: readFileSync(kept, 'utf8'),
  };
}

// Intent: the job log and the kept proof name the core's own code beside CORE_REFUSED, so the cause
// of a refusal can be found.
for (const [detail, inner] of [
  [
    'RN_ANDROID_RUNNER_DOWN: qaren-android-runner did not start: timed out',
    'RN_ANDROID_RUNNER_DOWN',
  ],
  // Quoted only in the Android runner's source; the core passes the runner's code on.
  ['KEYBOARD_VISIBILITY_UNKNOWN: Keyboard state could not be read', 'KEYBOARD_VISIBILITY_UNKNOWN'],
  ['ENOENT: no such file or directory', 'ENOENT'],
  ['cannot attach to the dev client before the walk deadline', 'none'],
]) {
  test(`a refusal's log line and kept receipt name ${inner}`, (t) => {
    const { log, kept } = published(t, detail);
    assert.match(log, new RegExp(`^result=refused exit=4 code=CORE_REFUSED inner=${inner} `, 'm'));
    const { code, inner_code } = JSON.parse(kept).failure;
    assert.deepEqual({ code, inner_code }, { code: 'CORE_REFUSED', inner_code: inner });
  });
}

// Intent: the log and the kept proof show codes only, never app text or typed values.
for (const [detail, inner, secrets] of [
  ['UNEXPECTED_ERROR: Welcome back, Dana Reyes', 'UNEXPECTED_ERROR', ['Welcome', 'Dana']],
  ['DANA_REYES: 4929 1111 2222 3333', 'unlisted', ['DANA', '4929']],
  ['WELCOME: Dana Reyes, balance 42', 'unlisted', ['WELCOME', 'Dana']],
] as const) {
  test(`app text in a refusal's detail is not published (${inner}, ${secrets[0]})`, (t) => {
    const { log, kept } = published(t, detail);
    for (const secret of secrets) {
      assert.ok(!log.includes(secret), `the log shows ${secret}`);
      assert.ok(!kept.includes(secret), `the kept receipt shows ${secret}`);
    }
    assert.equal(JSON.parse(kept).failure.inner_code, inner);
  });
}

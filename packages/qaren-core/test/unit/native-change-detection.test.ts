// Intent: a pull request that changes a native file runs that platform's checks, however many other
// files it changes. The detect steps of native-tests.yml and codeql.yml once skipped the native work
// on a large pull request, with no error.
import '../helpers/private-tmp.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadWorkflow, runJobSteps } from '../helpers/workflow-job-runner.ts';

const workflows = join(import.meta.dirname, '../../../../.github/workflows');
const IOS_FILE = 'packages/qaren-ios-runner/QarenIosRunner/QarenIosRunner/ContentView.swift';
const ANDROID_FILE = 'packages/qaren-android-runner/app/build.gradle.kts';

// These sort after both runners and fill about 300 KiB, more than a pipe holds, so a reader that
// stops at the first native path always leaves its writer with paths still to write.
const OTHER_FILES = Array.from(
  { length: 4000 },
  (_, i) => `packages/qaren-station/test/fixtures/pull-requests/request-${i}/changed-file.json`,
);

type Files = Record<string, string>;

function detect(t: TestContext, base: Files, head: Files): Record<string, string> {
  const cwd = mkdtempSync(join(tmpdir(), 'native-change-detection-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (args: string[], input?: string) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      input,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    }).trim();
  git(['init', '-q']);
  const commit = (files: Files, parents: string[]) => {
    const blobs = new Map(
      [...new Set(Object.values(files))].map((text) => [
        text,
        git(['hash-object', '-w', '--stdin'], text),
      ]),
    );
    git(['read-tree', '--empty']);
    git(
      ['update-index', '--index-info'],
      Object.entries(files)
        .map(([path, text]) => `100644 ${blobs.get(text)}\t${path}\n`)
        .join(''),
    );
    return git(['commit-tree', '-m', 'files', ...parents, git(['write-tree'])]);
  };
  const baseSha = commit(base, []);
  git(['update-ref', '--no-deref', 'HEAD', commit(head, ['-p', baseSha])]);

  const answers = (file: string, step: string) => {
    const run = runJobSteps({
      workflow: loadWorkflow(join(workflows, file)),
      jobId: 'changes',
      cwd,
      ctx: { 'github.event_name': 'pull_request', 'github.event.pull_request.base.sha': baseSha },
      only: [step],
    });
    assert.ok(run.ok, run.failed?.stderr);
    return run.outputs.detect;
  };
  return {
    ...answers('native-tests.yml', 'Detect native-source changes'),
    ...answers('codeql.yml', 'Detect Swift/Xcode changes'),
  };
}

const BASE = { [IOS_FILE]: 'old', [ANDROID_FILE]: 'old', 'README.md': 'old' };
const others = Object.fromEntries(OTHER_FILES.map((path) => [path, 'new']));

test('an iOS runner change among 4,000 other files runs the iOS tests and the Swift scan', (t) => {
  assert.deepEqual(detect(t, BASE, { ...BASE, ...others, [IOS_FILE]: 'new' }), {
    ios: 'true',
    android: 'false',
    swift: 'true',
  });
});

test('an Android runner change among 4,000 other files runs the Android tests', (t) => {
  assert.deepEqual(detect(t, BASE, { ...BASE, ...others, [ANDROID_FILE]: 'new' }), {
    ios: 'false',
    android: 'true',
    swift: 'false',
  });
});

test('moving a file out of a runner counts as changing that runner', (t) => {
  const { [IOS_FILE]: ios, [ANDROID_FILE]: android, ...rest } = BASE;
  const moved = { ...rest, 'tools/ContentView.swift': ios, 'tools/build.gradle.kts': android };
  assert.deepEqual(detect(t, BASE, moved), { ios: 'true', android: 'true', swift: 'true' });
});

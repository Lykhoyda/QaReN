// The release trust-root transaction: the first default-branch commit that
// advertises plugin version V must already carry runner-manifest.json for V,
// its named zips must already be public at vV with the producer's exact
// digests and lengths, and nothing rebuilds or replaces those bytes afterwards.
//
// The publication decision is tested through its exported functions; the
// workflow legs are tested by EXECUTING their steps the way the runner does
// (its own default shell, one process per step, abort on failure) against a
// real local git remote and a recording `gh` double, then asserting the
// resulting refs, releases, tags, uploads and CLI call sequence.

import '../helpers/private-tmp.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import {
  assertPreparedCandidate,
  assertVersion,
  decideRunnerPublication,
  expectedRunnerAssets,
  isNewerVersion,
} from '../../../../scripts/runner-manifest-publication.mts';
import {
  ghCommands,
  installGhStub,
  loadWorkflow,
  executableLines,
  resolveExpressions,
  runJobSteps,
  shellCommands,
  type GhCheckRun,
  type GhDispatchedRun,
  type GhPullRequest,
  type GhSeedRelease,
  type GhState,
  type GhStub,
  type JobRun,
  type Workflow,
  type WorkflowStep,
} from '../helpers/workflow-job-runner.ts';
import { writeSidecar } from '../../../../scripts/android-runner-handoff.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const release = loadWorkflow(join(repoRoot, '.github', 'workflows', 'release.yml'));
const artifacts = loadWorkflow(join(repoRoot, '.github', 'workflows', 'runner-artifacts.yml'));
const ci = loadWorkflow(join(repoRoot, '.github', 'workflows', 'ci.yml'));
const sweepWorkflow = loadWorkflow(
  join(repoRoot, '.github', 'workflows', 'runner-artifacts-sweep.yml'),
);

const ADVERTISED = '0.76.6';
const VERSION = '0.76.7';
const TAG = `v${VERSION}`;
const IOS_ZIP = `qaren-ios-runner-${VERSION}-sim.zip`;
const ANDROID_ZIP = `qaren-android-runner-${VERSION}.zip`;
const QAREN_ARM64_TGZ = `qaren-${VERSION}-darwin-arm64.tar.gz`;
const IOS_BYTES = 'ios-runner-zip-bytes';
const ANDROID_BYTES = 'android-runner-zip-bytes';
const QAREN_ARM64_BYTES = 'qaren-arm64-tarball-bytes';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const REPO = 'Lykhoyda/QaReN';

function sha256(content: string): string {
  return createHash('sha256').update(Buffer.from(content)).digest('hex');
}

function producer() {
  return {
    ios: { sha256: sha256(IOS_BYTES), bytes: IOS_BYTES.length },
    android: { sha256: sha256(ANDROID_BYTES), bytes: ANDROID_BYTES.length },
    qaren: {
      'darwin-arm64': { sha256: sha256(QAREN_ARM64_BYTES), bytes: QAREN_ARM64_BYTES.length },
    },
  };
}

// The manifest scripts/build-runner-manifest.mts produces for the seeded zips,
// serialised the way it writes the file.
function manifestFor(
  version = VERSION,
  ios = IOS_BYTES,
  android = ANDROID_BYTES,
  arm64 = QAREN_ARM64_BYTES,
): string {
  const tarball = (platform: string, bytes: string) => ({
    name: `qaren-${version}-${platform}.tar.gz`,
    sha256: sha256(bytes),
    bytes: bytes.length,
  });
  return (
    JSON.stringify(
      {
        version,
        assets: {
          ios: [
            { name: `qaren-ios-runner-${version}-sim.zip`, sha256: sha256(ios), bytes: ios.length },
          ],
          android: [
            {
              name: `qaren-android-runner-${version}.zip`,
              sha256: sha256(android),
              bytes: android.length,
            },
          ],
          qaren: {
            'darwin-arm64': tarball('darwin-arm64', arm64),
          },
        },
      },
      null,
      2,
    ) + '\n'
  );
}

const ALL_ASSETS = [IOS_ZIP, ANDROID_ZIP, QAREN_ARM64_TGZ];

function candidate(overrides: Record<string, unknown> = {}) {
  const manifest = manifestFor();
  return {
    candidateSha: SHA_A,
    pluginVersion: VERSION,
    advertisedVersion: ADVERTISED,
    repoManifest: manifest,
    pluginManifest: manifest,
    producer: producer(),
    ...overrides,
  };
}

function published(overrides: Record<string, unknown> = {}) {
  return {
    ...candidate(),
    release: {
      isDraft: false,
      targetCommitish: SHA_A,
      tagName: TAG,
      assets: [...ALL_ASSETS.map((name) => ({ name })), { name: 'runner-manifest.json' }],
    },
    tagSha: SHA_A,
    publishedManifest: manifestFor(),
    ...overrides,
  };
}

// --- the prepared candidate ---

test('a self-consistent candidate matching the producer handoff is prepared', () => {
  const prepared = assertPreparedCandidate(candidate());
  assert.equal(prepared.version, VERSION);
  assert.deepEqual(prepared.expected, {
    ios: IOS_ZIP,
    android: ANDROID_ZIP,
    qaren: { 'darwin-arm64': QAREN_ARM64_TGZ },
    manifest: 'runner-manifest.json',
  });
});

test('a candidate must advertise a version newer than main', () => {
  assert.throws(
    () => assertPreparedCandidate(candidate({ advertisedVersion: VERSION })),
    /not newer/,
  );
  assert.throws(
    () => assertPreparedCandidate(candidate({ advertisedVersion: '0.77.0' })),
    /not newer/,
  );
  assert.throws(
    () => assertPreparedCandidate(candidate({ advertisedVersion: undefined })),
    /not a release version/,
  );
});

test('version precedence follows semver, including numeric prerelease identifiers', () => {
  assert.equal(isNewerVersion('1.0.9', '1.0.8'), true);
  assert.equal(isNewerVersion('1.0.8', '1.0.8'), false);
  assert.equal(isNewerVersion('1.0.8', '1.0.9'), false);
  assert.equal(isNewerVersion('1.1.0', '1.0.9'), true);
  assert.equal(isNewerVersion('1.0.9', '1.0.9-rc.1'), true);
  assert.equal(isNewerVersion('1.0.9-rc.1', '1.0.9'), false);
  assert.equal(isNewerVersion('1.0.9-beta.10', '1.0.9-beta.2'), true);
  assert.equal(isNewerVersion('1.0.9-beta.2', '1.0.9-beta.10'), false);
  assert.equal(isNewerVersion('1.0.9-beta.2', '1.0.9-alpha.9'), true);
  assert.equal(isNewerVersion('1.0.9-beta', '1.0.9-beta.1'), false);
  assert.equal(isNewerVersion('1.0.9-rc.1', '1.0.9-1'), true);
});

test('the trust root must vouch for exactly the candidate version', () => {
  const stale = manifestFor(ADVERTISED);
  assert.throws(
    () => assertPreparedCandidate(candidate({ repoManifest: stale, pluginManifest: stale })),
    /trust root is v0\.76\.6 while plugin\.json is v0\.76\.7/,
  );
  assert.throws(
    () => assertPreparedCandidate(candidate({ repoManifest: 'not json' })),
    /missing or unparseable/,
  );
});

test('the distributed plugin copy must be present and identical to the root', () => {
  // packages/qaren-plugin is the one directory every host installs, so it
  // carries the single host copy of the trust root.
  assert.throws(
    () => assertPreparedCandidate(candidate({ pluginManifest: manifestFor(VERSION, 'x') })),
    /plugin runner-manifest\.json copy .* differs/,
  );
  assert.throws(
    () => assertPreparedCandidate(candidate({ pluginManifest: undefined })),
    /plugin runner-manifest\.json copy is missing/,
  );
});

test('property order never decides identity of the plugin copy', () => {
  const reordered = JSON.stringify({ assets: JSON.parse(manifestFor()).assets, version: VERSION });
  assert.doesNotThrow(() => assertPreparedCandidate(candidate({ pluginManifest: reordered })));
});

test('the full pair with exact names is required', () => {
  const parsed = JSON.parse(manifestFor());
  const noAndroid = JSON.stringify({ ...parsed, assets: { ios: parsed.assets.ios, android: [] } });
  assert.throws(
    () =>
      assertPreparedCandidate(
        candidate({
          repoManifest: noAndroid,
          pluginManifest: noAndroid,
        }),
      ),
    /exactly one android asset/,
  );
  const renamed = manifestFor().replace(IOS_ZIP, 'qaren-ios-runner-latest-sim.zip');
  assert.throws(
    () => assertPreparedCandidate(candidate({ repoManifest: renamed, pluginManifest: renamed })),
    /ios asset is qaren-ios-runner-latest-sim\.zip, expected qaren-ios-runner-0\.76\.7-sim\.zip/,
  );
});

test('only the Apple silicon qaren tarball with the exact name is required', () => {
  const parsed = JSON.parse(manifestFor());
  const variant = (qaren: unknown) => {
    const text = JSON.stringify({ ...parsed, assets: { ...parsed.assets, qaren } });
    return candidate({ repoManifest: text, pluginManifest: text });
  };
  assert.throws(() => assertPreparedCandidate(variant(undefined)), /lists no qaren tarballs/);
  assert.throws(() => assertPreparedCandidate(variant([])), /lists no qaren tarballs/);
  assert.throws(
    () => assertPreparedCandidate(variant({})),
    /exactly the Apple silicon qaren tarball/,
  );
  for (const unsupported of ['darwin-x64', 'linux-x64']) {
    assert.throws(
      () =>
        assertPreparedCandidate(
          variant({ ...parsed.assets.qaren, [unsupported]: parsed.assets.qaren['darwin-arm64'] }),
        ),
      /exactly the Apple silicon qaren tarball/,
    );
  }
  const renamed = {
    'darwin-arm64': {
      ...parsed.assets.qaren['darwin-arm64'],
      name: 'qaren-latest-darwin-arm64.tar.gz',
    },
  };
  assert.throws(
    () => assertPreparedCandidate(variant(renamed)),
    /qaren darwin-arm64 asset is qaren-latest-darwin-arm64\.tar\.gz, expected qaren-0\.76\.7-darwin-arm64\.tar\.gz/,
  );
});

test('the trust root must carry the producer handoff digests and lengths exactly', () => {
  const tampered = { ...producer(), ios: { sha256: sha256('other'), bytes: IOS_BYTES.length } };
  assert.throws(
    () => assertPreparedCandidate(candidate({ producer: tampered })),
    /ios digest .* does not match the producer handoff/,
  );
  const short = {
    ...producer(),
    android: { sha256: sha256(ANDROID_BYTES), bytes: ANDROID_BYTES.length - 1 },
  };
  assert.throws(
    () => assertPreparedCandidate(candidate({ producer: short })),
    /android digest .* does not match/,
  );
  assert.throws(
    () => assertPreparedCandidate(candidate({ producer: { ios: producer().ios } })),
    /no producer handoff identity for android/,
  );
  const rebuilt = {
    ...producer(),
    qaren: { ...producer().qaren, 'darwin-arm64': { sha256: sha256('rebuilt'), bytes: 7 } },
  };
  assert.throws(
    () => assertPreparedCandidate(candidate({ producer: rebuilt })),
    /qaren darwin-arm64 digest .* does not match the producer handoff/,
  );
  const { qaren: _qaren, ...runnersOnly } = producer();
  assert.throws(
    () => assertPreparedCandidate(candidate({ producer: runnersOnly })),
    /no producer handoff identity for qaren darwin-arm64/,
  );
  assert.throws(
    () =>
      assertPreparedCandidate(
        candidate({ producer: { ...producer(), ios: { sha256: 'abc', bytes: 1 } } }),
      ),
    /not a SHA-256/,
  );
  assert.throws(
    () =>
      assertPreparedCandidate(
        candidate({ producer: { ...producer(), ios: { sha256: sha256(IOS_BYTES), bytes: '' } } }),
      ),
    /not a positive byte count/,
  );
});

test('a candidate is identified by a full commit SHA', () => {
  assert.throws(
    () => assertPreparedCandidate(candidate({ candidateSha: 'main' })),
    /not a full commit SHA/,
  );
  assert.throws(
    () => assertPreparedCandidate(candidate({ candidateSha: SHA_A.slice(0, 7) })),
    /not a full commit SHA/,
  );
});

test('only exact SemVer releases are accepted as versions', () => {
  for (const bad of ['1.2', '01.2.3', '1.2.3-01', '1.2.3-alpha..1', 'v1.2.3', '', undefined]) {
    assert.throws(() => assertVersion(bad), /not a release version/);
  }
  assert.equal(assertVersion('1.2.3-rc.1'), '1.2.3-rc.1');
});

test('expected release asset names stay pinned to the client download contract', () => {
  assert.deepEqual(expectedRunnerAssets('1.0.9'), {
    ios: 'qaren-ios-runner-1.0.9-sim.zip',
    android: 'qaren-android-runner-1.0.9.zip',
    qaren: {
      'darwin-arm64': 'qaren-1.0.9-darwin-arm64.tar.gz',
    },
    manifest: 'runner-manifest.json',
  });
});

// --- deciding against the release state ---

test('an unreadable release state is never read as "no release"', () => {
  assert.throws(() => decideRunnerPublication(candidate()), /could not be determined/);
  assert.throws(
    () => decideRunnerPublication(candidate({ release: undefined })),
    /could not be determined/,
  );
  assert.throws(
    () => decideRunnerPublication(candidate({ release: { isDraft: false } })),
    /not a release listing/,
  );
});

test('no release and no tag means publish', () => {
  const decision = decideRunnerPublication(candidate({ release: null, tagSha: null }));
  assert.equal(decision.action, 'publish');
});

test('a tag already bound to another commit refuses both a fresh publication and a draft rebuild', () => {
  assert.throws(
    () => decideRunnerPublication(candidate({ release: null, tagSha: SHA_B })),
    /already points at b{40}, not the candidate/,
  );
  assert.throws(
    () =>
      decideRunnerPublication(
        candidate({
          release: { isDraft: true, targetCommitish: SHA_A, assets: [] },
          tagSha: SHA_B,
        }),
      ),
    /already points at/,
  );
  assert.equal(
    decideRunnerPublication(candidate({ release: null, tagSha: SHA_A })).action,
    'publish',
  );
});

test('a draft is prepublication state and is replaced from the retained bytes', () => {
  for (const target of [SHA_A, SHA_B]) {
    const decision = decideRunnerPublication(
      candidate({
        release: { isDraft: true, targetCommitish: target, assets: [{ name: IOS_ZIP }] },
        tagSha: null,
      }),
    );
    assert.equal(decision.action, 'replace-draft');
  }
});

test('a release already published from this exact candidate is a no-op retry', () => {
  const decision = decideRunnerPublication(published());
  assert.equal(decision.action, 'already-public');
  const reordered = JSON.stringify({ assets: JSON.parse(manifestFor()).assets, version: VERSION });
  assert.equal(
    decideRunnerPublication(published({ publishedManifest: reordered })).action,
    'already-public',
  );
});

test('a published release that diverges is refused, never replaced', () => {
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ tagSha: SHA_B }, /published from b{40}, not the candidate/],
    [
      { tagSha: null, release: { ...published().release, targetCommitish: SHA_B } },
      /published from b{40}/,
    ],
    [
      {
        release: {
          ...published().release,
          assets: [{ name: IOS_ZIP }, { name: 'runner-manifest.json' }],
        },
      },
      /without both runner zips/,
    ],
    [
      {
        release: {
          ...published().release,
          assets: [{ name: IOS_ZIP }, { name: ANDROID_ZIP }, { name: 'runner-manifest.json' }],
        },
      },
      /without the Apple silicon qaren tarball/,
    ],
    [
      {
        release: {
          ...published().release,
          assets: ALL_ASSETS.map((name) => ({ name })),
        },
      },
      /without its runner-manifest\.json/,
    ],
    [{ publishedManifest: null }, /could not be read/],
    [
      { publishedManifest: manifestFor(VERSION, 'replacement-bytes') },
      /differs from the candidate/,
    ],
  ];
  for (const [overrides, expected] of cases) {
    assert.throws(() => decideRunnerPublication(published(overrides)), expected);
    assert.throws(
      () => decideRunnerPublication(published(overrides)),
      /published-but-not-advertised.*new version/,
    );
  }
});

// --- executing the workflow legs ---

type Fixture = {
  root: string;
  origin: string;
  base: string;
  candidate: string;
  head: string | null;
  gh: GhStub;
  cleanup: () => void;
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.com',
      GIT_COMMITTER_NAME: 'fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.com',
    },
  }).toString();
}

function write(root: string, relative: string, content: string): void {
  const path = join(root, relative);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const MANIFEST_PATHS = ['runner-manifest.json', 'packages/qaren-plugin/runner-manifest.json'];

type FixtureOptions = {
  // Also commit the generated trust root onto the candidate: the release head H.
  prepared?: boolean;
  candidateExtraFiles?: Record<string, string>;
  releases?: Record<string, GhSeedRelease>;
  tags?: Record<string, string>;
  checks?: Record<string, GhCheckRun[]>;
  prs?: GhPullRequest[];
};

function createFixture(options: FixtureOptions = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'release-trust-root-'));
  const origin = join(root, 'origin.git');
  const seed = join(root, 'seed');
  git(root, 'init', '--quiet', '--bare', '--initial-branch=main', origin);

  mkdirSync(seed);
  git(seed, 'init', '--quiet', '--initial-branch=main');
  write(seed, 'packages/qaren-plugin/.claude-plugin/plugin.json', `{"version": "${ADVERTISED}"}\n`);
  write(
    seed,
    'packages/qaren-plugin/package.json',
    `{"name": "qaren", "version": "${ADVERTISED}"}\n`,
  );
  write(
    seed,
    'packages/qaren-plugin/CHANGELOG.md',
    `# qaren\n\n## ${ADVERTISED}\n\n### Patch Changes\n\n- older change\n`,
  );
  write(
    seed,
    'packages/qaren-cli/Cargo.toml',
    `[package]\nname = "qaren"\nversion = "${ADVERTISED}"\n`,
  );
  write(
    seed,
    'packages/qaren-cli/Cargo.lock',
    `[[package]]\nname = "qaren"\nversion = "${ADVERTISED}"\n`,
  );
  for (const path of MANIFEST_PATHS)
    write(seed, path, manifestFor(ADVERTISED, 'old-ios', 'old-android'));
  write(seed, 'packages/qaren-ios-runner/README.md', 'ios runner sources\n');
  write(seed, 'packages/qaren-android-runner/README.md', 'android runner sources\n');
  write(seed, 'README.md', 'unrelated repository content\n');
  write(seed, '.changeset/pending.md', "---\n'qaren': patch\n---\n\nA change.\n");
  for (const script of [
    'build-runner-manifest.mts',
    'runner-manifest-publication.mts',
    'release-notes-from-changelog.sh',
    'check-public-runner-assets.sh',
  ]) {
    mkdirSync(join(seed, 'scripts'), { recursive: true });
    copyFileSync(join(repoRoot, 'scripts', script), join(seed, 'scripts', script));
  }
  git(seed, 'add', '-A');
  git(seed, 'commit', '--quiet', '-m', 'seed');
  const base = git(seed, 'rev-parse', 'HEAD').trim();
  git(seed, 'remote', 'add', 'origin', `file://${origin}`);
  git(seed, 'push', '--quiet', 'origin', 'main');

  // What `corepack yarn version-packages` generates: one commit on top of main.
  git(seed, 'checkout', '--quiet', '-b', 'changeset-release/main');
  write(seed, 'packages/qaren-plugin/.claude-plugin/plugin.json', `{"version": "${VERSION}"}\n`);
  write(seed, 'packages/qaren-plugin/package.json', `{"name": "qaren", "version": "${VERSION}"}\n`);
  write(
    seed,
    'packages/qaren-cli/Cargo.toml',
    `[package]\nname = "qaren"\nversion = "${VERSION}"\n`,
  );
  write(
    seed,
    'packages/qaren-cli/Cargo.lock',
    `[[package]]\nname = "qaren"\nversion = "${VERSION}"\n`,
  );
  write(
    seed,
    'packages/qaren-plugin/CHANGELOG.md',
    `# qaren\n\n## ${VERSION}\n\n### Patch Changes\n\n- abc1234: A change.\n\n## ${ADVERTISED}\n\n### Patch Changes\n\n- older change\n`,
  );
  rmSync(join(seed, '.changeset/pending.md'));
  for (const [path, content] of Object.entries(options.candidateExtraFiles ?? {}))
    write(seed, path, content);
  git(seed, 'add', '-A');
  git(seed, 'commit', '--quiet', '-m', 'chore(release): version packages');
  const candidateSha = git(seed, 'rev-parse', 'HEAD').trim();
  let head: string | null = null;
  if (options.prepared) {
    for (const path of MANIFEST_PATHS) write(seed, path, manifestFor());
    git(seed, 'add', '-A');
    git(seed, 'commit', '--quiet', '-m', `chore(release): runner trust root for v${VERSION}`);
    head = git(seed, 'rev-parse', 'HEAD').trim();
  }
  git(seed, 'push', '--quiet', 'origin', 'changeset-release/main');
  git(seed, 'checkout', '--quiet', 'main');

  const gh = installGhStub(root, {
    releases: options.releases,
    tags: options.tags,
    checks: options.checks,
    prs: options.prs,
    nextPr: 11,
    gitDir: origin,
  });
  return {
    root,
    origin,
    base,
    candidate: candidateSha,
    head,
    gh,
    cleanup: () => rmSync(root, { force: true, recursive: true }),
  };
}

let cloneCounter = 0;

// actions/checkout at a ref: a shallow single-branch clone (or a detached SHA).
function checkout(fixture: Fixture, ref: string): string {
  const dir = join(fixture.root, `checkout-${cloneCounter++}`);
  if (/^[0-9a-f]{40}$/.test(ref)) {
    git(fixture.root, 'clone', '--quiet', `file://${fixture.origin}`, dir);
    git(dir, 'checkout', '--quiet', '--detach', ref);
  } else {
    git(
      fixture.root,
      'clone',
      '--quiet',
      '--depth',
      '1',
      '--single-branch',
      '--branch',
      ref,
      `file://${fixture.origin}`,
      dir,
    );
  }
  return dir;
}

function fullClone(fixture: Fixture): string {
  const dir = join(fixture.root, `clone-${cloneCounter++}`);
  git(fixture.root, 'clone', '--quiet', `file://${fixture.origin}`, dir);
  return dir;
}

function advanceMain(fixture: Fixture): string {
  const dir = fullClone(fixture);
  write(dir, 'README.md', `unrelated work on main ${cloneCounter}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'unrelated work on main');
  git(dir, 'push', '--quiet', 'origin', 'main');
  return git(dir, 'rev-parse', 'HEAD').trim();
}

function originRef(fixture: Fixture, ref: string): string | null {
  const out = git(
    fixture.root,
    '--git-dir',
    fixture.origin,
    'rev-parse',
    '--verify',
    '--quiet',
    ref,
  ).trim();
  return out === '' ? null : out;
}

function handoff(dir: string, ios = IOS_BYTES, android = ANDROID_BYTES): void {
  write(dir, `handoff/${IOS_ZIP}`, ios);
  write(dir, `handoff/${ANDROID_ZIP}`, android);
  write(dir, `handoff/${QAREN_ARM64_TGZ}`, QAREN_ARM64_BYTES);
}

function ghCalls(fixture: Fixture): string[] {
  return ghCommands(fixture.gh.calls());
}

function baseEnv(fixture: Fixture): Record<string, string> {
  return {
    ...fixture.gh.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.com',
    GIT_COMMITTER_NAME: 'fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.com',
    GITHUB_STEP_SUMMARY: join(fixture.root, 'summary.md'),
  };
}

// The expressions the workflow reads the release App's state through.
const APP_CONFIGURED_EXPR = "vars.RELEASE_APP_CLIENT_ID != ''";
const APP_MINTED_EXPR =
  "steps.app-token.outcome == 'success' && steps.app-token.outputs.token != ''";
const APP_TOKEN_OR_GITHUB_EXPR =
  "steps.app-token.outcome == 'success' && steps.app-token.outputs.token || github.token";
const SYNC_PR_TOKEN_EXPR =
  "steps.app-token.outcome == 'success' && steps.app-token.outputs.token || ''";

const HEAD_EXPR =
  "needs.version.outputs.resume == 'true' && needs.version.outputs.head-sha || needs.finalize.outputs.head-sha";

function releaseCtx(
  fixture: Fixture,
  overrides: Record<string, string> = {},
): Record<string, string> {
  const head = fixture.head ?? '';
  const p = producer();
  return {
    'secrets.GITHUB_TOKEN': 'stub-token',
    'github.repository': REPO,
    'github.sha': fixture.base,
    'github.run_id': '4242',
    'github.server_url': 'https://github.com',
    // The release App is not configured unless a test says so.
    [APP_CONFIGURED_EXPR]: 'false',
    [APP_MINTED_EXPR]: 'false',
    [SYNC_PR_TOKEN_EXPR]: '',
    'needs.version.outputs.candidate-sha': fixture.candidate,
    'needs.version.outputs.version': VERSION,
    'needs.version.outputs.advertised-version': ADVERTISED,
    'needs.version.outputs.pr-number': '11',
    'needs.version.outputs.resume': 'false',
    'needs.version.outputs.head-sha': '',
    'needs.finalize.outputs.head-sha': head,
    [HEAD_EXPR]: head,
    'needs.prepare.outputs.ios-sha256': p.ios.sha256,
    'needs.prepare.outputs.ios-bytes': String(p.ios.bytes),
    'needs.prepare.outputs.ios-tree': '',
    'needs.prepare.outputs.android-sha256': p.android.sha256,
    'needs.prepare.outputs.android-bytes': String(p.android.bytes),
    'needs.prepare.outputs.android-tree': '',
    'needs.prepare.outputs.qaren-darwin-arm64-sha256': p.qaren['darwin-arm64'].sha256,
    'needs.prepare.outputs.qaren-darwin-arm64-bytes': String(p.qaren['darwin-arm64'].bytes),
    ...overrides,
  };
}

function stepStdout(run: JobRun, name: string): string {
  const step = run.steps.find((s) => s.name === name);
  assert.ok(step, `the job never ran the step "${name}"`);
  return step.stdout;
}

function steps(workflow: Workflow, jobId: string): WorkflowStep[] {
  return workflow.jobs[jobId].steps ?? [];
}

function stepNames(workflow: Workflow, jobId: string): string[] {
  return steps(workflow, jobId).flatMap((s) => (s.run !== undefined && s.name ? [s.name] : []));
}

const PENDING_STEP = 'Retire armed auto-merge and detect a published candidate awaiting its merge';
const CANDIDATE_STEP = 'Pin the generated candidate and check its delta against main';

function versionPr(overrides: Partial<GhPullRequest> = {}): GhPullRequest {
  return {
    number: 11,
    headRefName: 'changeset-release/main',
    baseRefName: 'main',
    state: 'OPEN',
    autoMerge: null,
    ...overrides,
  };
}

function runVersionStep(fixture: Fixture, step: string) {
  return runJobSteps({
    workflow: release,
    jobId: 'version',
    cwd: fullClone(fixture),
    ctx: releaseCtx(fixture),
    env: baseEnv(fixture),
    only: [step],
  });
}

// --- version: retire auto-merge, resume a published candidate, pin P ---

test('no open Version PR: nothing to resume and nothing to retire', () => {
  const fixture = createFixture();
  try {
    const run = runVersionStep(fixture, PENDING_STEP);
    assert.ok(run.ok, run.failed?.stderr);
    assert.equal(run.outputs.pending.resume, 'false');
    assert.equal(run.outputs.pending['advertised-version'], ADVERTISED);
    assert.ok(!ghCalls(fixture).some((c) => c.startsWith('pr merge')));
  } finally {
    fixture.cleanup();
  }
});

test('an inherited armed auto-merge is retired before the branch is touched', () => {
  const fixture = createFixture({ prs: [versionPr({ autoMerge: 'squash' })] });
  try {
    const run = runVersionStep(fixture, PENDING_STEP);
    assert.ok(run.ok, run.failed?.stderr);
    assert.equal(run.outputs.pending.resume, 'false');
    assert.ok(ghCalls(fixture).includes('pr merge --disable-auto 11'));
    assert.equal(fixture.gh.state().prs[0].autoMerge, null);
  } finally {
    fixture.cleanup();
  }
});

test('an unpublished candidate is not resumed: main advancing regenerates it', () => {
  const fixture = createFixture({
    prepared: true,
    prs: [versionPr()],
    releases: { [TAG]: { assets: { [IOS_ZIP]: IOS_BYTES }, draft: true } },
  });
  try {
    const run = runVersionStep(fixture, PENDING_STEP);
    assert.ok(run.ok, run.failed?.stderr);
    assert.equal(run.outputs.pending.resume, 'false');
  } finally {
    fixture.cleanup();
  }
});

test('a published candidate whose tag is the PR head is resumed, never regenerated', () => {
  const fixture = createFixture({ prepared: true, prs: [versionPr()] });
  try {
    const head = fixture.head!;
    const state = fixture.gh.state();
    state.releases[TAG] = {
      assets: {
        ...Object.fromEntries(ALL_ASSETS.map((name) => [name, { uploads: 1 }])),
        'runner-manifest.json': { uploads: 1 },
      },
      draft: false,
      target: head,
    };
    state.tags[TAG] = head;
    writeFileSync(join(fixture.root, 'gh-state', 'state.json'), JSON.stringify(state));
    const run = runVersionStep(fixture, PENDING_STEP);
    assert.ok(run.ok, run.failed?.stderr);
    assert.equal(run.outputs.pending.resume, 'true');
    assert.equal(run.outputs.pending['head-sha'], head);
    assert.equal(run.outputs.pending['pr-number'], '11');
    assert.equal(run.outputs.pending.version, VERSION);
  } finally {
    fixture.cleanup();
  }
});

test('a lookup that cannot be read is never taken as "nothing published"', () => {
  for (const fail of ['api repos/{owner}/{repo}/git/ref', 'api repos/{owner}/{repo}/releases']) {
    const fixture = createFixture({ prepared: true, prs: [versionPr()], tags: { [TAG]: SHA_B } });
    try {
      const run = runJobSteps({
        workflow: release,
        jobId: 'version',
        cwd: fullClone(fixture),
        ctx: releaseCtx(fixture),
        env: { ...baseEnv(fixture), GH_STUB_FAIL: fail },
        only: [PENDING_STEP],
      });
      assert.equal(run.ok, false, fail);
      assert.match(run.failed!.stderr, /refusing to guess/);
      assert.equal(run.outputs.pending?.resume, undefined);
    } finally {
      fixture.cleanup();
    }
  }
});

test('the generated candidate is pinned as one commit on top of main with only generated paths', () => {
  const fixture = createFixture();
  try {
    const run = runVersionStep(fixture, CANDIDATE_STEP);
    assert.ok(run.ok, run.failed?.stderr);
    assert.equal(run.outputs.candidate.sha, fixture.candidate);
    assert.equal(run.outputs.candidate.version, VERSION);
  } finally {
    fixture.cleanup();
  }
});

test('a candidate carrying a path the generator never writes is refused', () => {
  const fixture = createFixture({
    candidateExtraFiles: { 'packages/qaren-core/src/index.ts': 'export {};\n' },
  });
  try {
    const run = runVersionStep(fixture, CANDIDATE_STEP);
    assert.equal(run.ok, false);
    assert.match(
      run.failed!.stderr,
      /changes paths a version bump never generates: packages\/qaren-core\/src\/index\.ts/,
    );
  } finally {
    fixture.cleanup();
  }
});

test('a candidate that is not one commit on top of the pushed main is refused', () => {
  const fixture = createFixture();
  try {
    advanceMain(fixture);
    const run = runJobSteps({
      workflow: release,
      jobId: 'version',
      cwd: fullClone(fixture),
      ctx: releaseCtx(fixture, { 'github.sha': originRef(fixture, 'refs/heads/main')! }),
      env: baseEnv(fixture),
      only: [CANDIDATE_STEP],
    });
    assert.equal(run.ok, false);
    assert.match(run.failed!.stderr, /not one generated commit on top of main/);
  } finally {
    fixture.cleanup();
  }
});

test('the qaren crate version bump is a generated path', () => {
  const fixture = createFixture();
  try {
    const changed = git(
      fixture.root,
      '--git-dir',
      fixture.origin,
      'diff',
      '--name-only',
      fixture.base,
      fixture.candidate,
    );
    assert.match(changed, /packages\/qaren-cli\/Cargo\.toml/);
    assert.match(changed, /packages\/qaren-cli\/Cargo\.lock/);
    const run = runVersionStep(fixture, CANDIDATE_STEP);
    assert.ok(run.ok, run.failed?.stderr);
  } finally {
    fixture.cleanup();
  }
});

test('a candidate whose native runner sources differ from main is refused even on a generated path', () => {
  const fixture = createFixture({
    candidateExtraFiles: { 'packages/qaren-android-runner/package.json': '{"version": "0.2.0"}\n' },
  });
  try {
    const run = runVersionStep(fixture, CANDIDATE_STEP);
    assert.equal(run.ok, false);
    assert.match(run.failed!.stderr, /native inputs under packages\/qaren-android-runner differ/);
  } finally {
    fixture.cleanup();
  }
});

// --- finalize: trust root from the retained bytes, committed as H ---

function runFinalize(
  fixture: Fixture,
  { ctx = {}, tamper }: { ctx?: Record<string, string>; tamper?: () => void } = {},
) {
  const dir = checkout(fixture, fixture.candidate);
  handoff(dir);
  tamper?.();
  return {
    dir,
    run: runJobSteps({
      workflow: release,
      jobId: 'finalize',
      cwd: dir,
      ctx: releaseCtx(fixture, ctx),
      env: baseEnv(fixture),
    }),
  };
}

test('finalize generates root + plugin copy from the retained bytes and pins H on the version branch', () => {
  const fixture = createFixture();
  try {
    const { run } = runFinalize(fixture);
    assert.ok(run.ok, run.failed?.stderr);
    const head = run.outputs.commit.sha;
    assert.match(head, /^[0-9a-f]{40}$/);
    assert.equal(originRef(fixture, 'refs/heads/changeset-release/main'), head);
    assert.equal(
      git(fixture.root, '--git-dir', fixture.origin, 'rev-parse', `${head}^`).trim(),
      fixture.candidate,
    );
    for (const path of MANIFEST_PATHS) {
      assert.equal(
        git(fixture.root, '--git-dir', fixture.origin, 'show', `${head}:${path}`),
        manifestFor(),
      );
    }
    const changed = git(
      fixture.root,
      '--git-dir',
      fixture.origin,
      'diff',
      '--name-only',
      fixture.candidate,
      head,
    )
      .trim()
      .split('\n')
      .sort();
    assert.deepEqual(changed, [...MANIFEST_PATHS].sort());
    assert.equal(originRef(fixture, 'refs/heads/main'), fixture.base, 'main is never written');
  } finally {
    fixture.cleanup();
  }
});

const MINT_WARNING_STEP = 'Warn when the release App is configured but gave no token';

test('a configured release App that gave no token is a warning with its next step, never a stopped release; otherwise the step is silent', () => {
  const cases: Array<[Record<string, string>, RegExp]> = [
    [{}, /^$/],
    [{ [APP_CONFIGURED_EXPR]: 'true', [APP_MINTED_EXPR]: 'true' }, /^$/],
    [
      { [APP_CONFIGURED_EXPR]: 'true', [APP_MINTED_EXPR]: 'false' },
      /^::warning::RELEASE_APP_TOKEN_UNAVAILABLE: .* goes on with GITHUB_TOKEN; if it then pushes to or opens a pull request.* Next: check that the App is installed/,
    ],
  ];
  for (const [ctx, expected] of cases) {
    const fixture = createFixture();
    try {
      const { run } = runFinalize(fixture, { ctx });
      assert.ok(run.ok, run.failed?.stderr);
      assert.match(stepStdout(run, MINT_WARNING_STEP), expected);
      // H is pushed either way.
      assert.equal(originRef(fixture, 'refs/heads/changeset-release/main'), run.outputs.commit.sha);
    } finally {
      fixture.cleanup();
    }
  }
});

test('the App token is selected only after a successful mint with a non-empty token, by the push and by the sync PR alike', () => {
  const expr = (value: unknown) => String(value).replace(/^\$\{\{\s*|\s*\}\}$/g, '');
  const checkoutStep = steps(release, 'finalize').find((s) =>
    s.uses?.startsWith('actions/checkout@'),
  )!;
  const open = steps(release, 'sync-develop').find((s) => s.id === 'open')!;
  assert.equal(expr(checkoutStep.with!.token), APP_TOKEN_OR_GITHUB_EXPR);
  assert.equal(expr(open.env!.SYNC_PR_TOKEN), SYNC_PR_TOKEN_EXPR);
  for (const jobId of ['finalize', 'sync-develop']) {
    const warn = steps(release, jobId).find((s) => s.name === MINT_WARNING_STEP)!;
    assert.equal(expr(warn.env!.APP_CONFIGURED), APP_CONFIGURED_EXPR, jobId);
    assert.equal(expr(warn.env!.APP_TOKEN_MINTED), APP_MINTED_EXPR, jobId);
  }
  // Only ==, !=, && and || on fixed lower-case words, where JavaScript and Actions agree.
  // The step id is not a JavaScript name, so it is spelled appToken for the evaluation.
  const evaluate = (expression: string, outcome: string, token: string) =>
    runInNewContext(expression.replaceAll('steps.app-token.', 'steps.appToken.'), {
      steps: { appToken: { outcome, outputs: { token } } },
      github: { token: 'workflow-token' },
    });
  const cases: Array<[string, string, boolean]> = [
    ['success', 'app-token', true],
    ['success', '', false],
    // A failed or skipped step never lends its output, whatever it left behind.
    ['failure', 'app-token', false],
    ['skipped', '', false],
  ];
  for (const [outcome, token, minted] of cases) {
    const label = `${outcome}/${token}`;
    assert.equal(
      evaluate(APP_TOKEN_OR_GITHUB_EXPR, outcome, token),
      minted ? 'app-token' : 'workflow-token',
      label,
    );
    assert.equal(evaluate(SYNC_PR_TOKEN_EXPR, outcome, token), minted ? 'app-token' : '', label);
    assert.equal(Boolean(evaluate(APP_MINTED_EXPR, outcome, token)), minted, label);
  }
});

test('a push of the release head that landed although git reported failure is read back and accepted, never reported as refused', () => {
  const fixture = createFixture();
  try {
    // A git whose push reaches the remote and then reports failure, as a lost answer would.
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    writeFileSync(
      join(fixture.root, 'bin', 'git'),
      `#!/bin/sh\nif [ "$1" = push ]; then ${JSON.stringify(realGit)} "$@" >/dev/null 2>&1; echo "fatal: the remote end hung up unexpectedly" >&2; exit 1; fi\nexec ${JSON.stringify(realGit)} "$@"\n`,
    );
    chmodSync(join(fixture.root, 'bin', 'git'), 0o755);
    const { run } = runFinalize(fixture);
    assert.ok(run.ok, run.failed?.stderr);
    const head = run.outputs.commit.sha;
    assert.equal(originRef(fixture, 'refs/heads/changeset-release/main'), head);
    assert.match(
      run.steps.at(-1)!.stdout,
      /git push reported a failure, but changeset-release\/main is at [0-9a-f]{40} — going on/,
    );
  } finally {
    fixture.cleanup();
  }
});

test('a retained zip that does not match the producer identity stops finalize before anything is generated', () => {
  const fixture = createFixture();
  try {
    const { run } = runFinalize(fixture, {
      ctx: { 'needs.prepare.outputs.ios-sha256': sha256('substituted') },
    });
    assert.equal(run.ok, false);
    assert.match(run.failed!.stderr, /retained sha256 .* != producer/);
    assert.equal(originRef(fixture, 'refs/heads/changeset-release/main'), fixture.candidate);
  } finally {
    fixture.cleanup();
  }
});

test('a retained zip of the wrong length is refused', () => {
  const fixture = createFixture();
  try {
    const { run } = runFinalize(fixture, {
      ctx: { 'needs.prepare.outputs.android-bytes': String(ANDROID_BYTES.length + 1) },
    });
    assert.equal(run.ok, false);
    assert.match(run.failed!.stderr, /retained length .* != producer/);
  } finally {
    fixture.cleanup();
  }
});

test('a retained qaren tarball that does not match the producer identity stops finalize', () => {
  const fixture = createFixture();
  try {
    const { run } = runFinalize(fixture, {
      ctx: { 'needs.prepare.outputs.qaren-darwin-arm64-sha256': sha256('substituted') },
    });
    assert.equal(run.ok, false);
    assert.match(
      run.failed!.stderr,
      /qaren-0\.76\.7-darwin-arm64\.tar\.gz: retained sha256 .* != producer/,
    );
    assert.equal(originRef(fixture, 'refs/heads/changeset-release/main'), fixture.candidate);
  } finally {
    fixture.cleanup();
  }
});

test('a missing retained zip is a partial handoff and refuses', () => {
  const fixture = createFixture();
  try {
    const dir = checkout(fixture, fixture.candidate);
    write(dir, `handoff/${IOS_ZIP}`, IOS_BYTES);
    const run = runJobSteps({
      workflow: release,
      jobId: 'finalize',
      cwd: dir,
      ctx: releaseCtx(fixture),
      env: baseEnv(fixture),
    });
    assert.equal(run.ok, false);
    assert.match(run.failed!.stderr, /retained qaren-android-runner-0\.76\.7\.zip is missing/);
  } finally {
    fixture.cleanup();
  }
});

test('finalize refuses to land on a version branch that moved away from its candidate', () => {
  const fixture = createFixture();
  try {
    const dir = checkout(fixture, fixture.candidate);
    handoff(dir);
    // The branch is regenerated underneath this run (main advanced).
    const other = fullClone(fixture);
    git(other, 'checkout', '--quiet', 'changeset-release/main');
    write(other, 'packages/qaren-plugin/CHANGELOG.md', 'regenerated\n');
    git(other, 'commit', '--quiet', '-am', 'chore(release): version packages');
    git(other, 'push', '--quiet', 'origin', 'changeset-release/main');
    const moved = originRef(fixture, 'refs/heads/changeset-release/main');
    const run = runJobSteps({
      workflow: release,
      jobId: 'finalize',
      cwd: dir,
      ctx: releaseCtx(fixture),
      env: baseEnv(fixture),
    });
    assert.equal(run.ok, false);
    assert.match(run.failed!.stderr, /stale info|rejected/);
    // The refusal of git is followed by the workflow's own: its code and the next step.
    assert.match(
      run.failed!.stderr,
      /::error::RELEASE_HEAD_PUSH_REFUSED: the push of the release head failed and changeset-release\/main is at [0-9a-f]{40}, not at [0-9a-f]{40}, so nothing of v0\.76\.7 is published\. Next: read the git error above\. If the branch is at another commit, a newer push to main owns it/,
    );
    assert.equal(originRef(fixture, 'refs/heads/changeset-release/main'), moved);
  } finally {
    fixture.cleanup();
  }
});

// --- validate: the prepared trust root against the handoff and native inputs ---

const PREPARED_STEP = 'Prepared trust root matches the retained bytes and the native inputs';

function treeCtx(fixture: Fixture, ref: string): Record<string, string> {
  return {
    'needs.prepare.outputs.ios-tree': git(
      fixture.root,
      '--git-dir',
      fixture.origin,
      'rev-parse',
      `${ref}:packages/qaren-ios-runner`,
    ).trim(),
    'needs.prepare.outputs.android-tree': git(
      fixture.root,
      '--git-dir',
      fixture.origin,
      'rev-parse',
      `${ref}:packages/qaren-android-runner`,
    ).trim(),
  };
}

test('validate accepts H when the trust root equals the producer handoff and native inputs are unchanged', () => {
  const fixture = createFixture({ prepared: true });
  try {
    const run = runJobSteps({
      workflow: release,
      jobId: 'validate',
      cwd: checkout(fixture, fixture.head!),
      ctx: releaseCtx(fixture, treeCtx(fixture, fixture.candidate)),
      env: baseEnv(fixture),
      only: [PREPARED_STEP],
    });
    assert.ok(run.ok, run.failed?.stderr);
    assert.match(stepStdout(run, PREPARED_STEP), /action=prepared/);
  } finally {
    fixture.cleanup();
  }
});

test('validate refuses H when the producer built other native inputs or other bytes', () => {
  const fixture = createFixture({ prepared: true });
  try {
    const trees = treeCtx(fixture, fixture.candidate);
    const otherTree = runJobSteps({
      workflow: release,
      jobId: 'validate',
      cwd: checkout(fixture, fixture.head!),
      ctx: releaseCtx(fixture, { ...trees, 'needs.prepare.outputs.ios-tree': SHA_B }),
      env: baseEnv(fixture),
      only: [PREPARED_STEP],
    });
    assert.equal(otherTree.ok, false);
    assert.match(otherTree.failed!.stderr, /iOS runner sources differ/);
    const otherBytes = runJobSteps({
      workflow: release,
      jobId: 'validate',
      cwd: checkout(fixture, fixture.head!),
      ctx: releaseCtx(fixture, {
        ...trees,
        'needs.prepare.outputs.android-sha256': sha256('rebuilt'),
      }),
      env: baseEnv(fixture),
      only: [PREPARED_STEP],
    });
    assert.equal(otherBytes.ok, false);
    assert.match(otherBytes.failed!.stderr, /does not match the producer handoff/);
    const otherTarball = runJobSteps({
      workflow: release,
      jobId: 'validate',
      cwd: checkout(fixture, fixture.head!),
      ctx: releaseCtx(fixture, {
        ...trees,
        'needs.prepare.outputs.qaren-darwin-arm64-bytes': '1',
      }),
      env: baseEnv(fixture),
      only: [PREPARED_STEP],
    });
    assert.equal(otherTarball.ok, false);
    assert.match(otherTarball.failed!.stderr, /qaren darwin-arm64 digest .* does not match/);
  } finally {
    fixture.cleanup();
  }
});

test('validate refuses a release head that is more than the candidate plus its trust root', () => {
  const fixture = createFixture({ prepared: true });
  try {
    const dir = checkout(fixture, fixture.head!);
    write(dir, 'README.md', 'slipped in after the producer built the tarballs\n');
    git(dir, 'commit', '--quiet', '-am', 'extra');
    const extra = runJobSteps({
      workflow: release,
      jobId: 'validate',
      cwd: dir,
      ctx: releaseCtx(fixture, {
        ...treeCtx(fixture, fixture.candidate),
        'needs.finalize.outputs.head-sha': git(dir, 'rev-parse', 'HEAD').trim(),
      }),
      env: baseEnv(fixture),
      only: [PREPARED_STEP],
    });
    assert.equal(extra.ok, false);
    assert.match(extra.failed!.stderr, /is not one commit on top of the candidate/);
  } finally {
    fixture.cleanup();
  }
});

test('validate fetches the candidate parent its trust-root check compares against', () => {
  // The fixture clones fully; the hosted checkout is shallow unless told otherwise.
  const checkoutStep = steps(release, 'validate').find((s) =>
    s.uses?.startsWith('actions/checkout@'),
  );
  assert.ok(Number(checkoutStep?.with?.['fetch-depth']) >= 2);
});

test('validate reaches its verdict offline: no release asset is ever consulted', () => {
  const fixture = createFixture({ prepared: true });
  try {
    const run = runJobSteps({
      workflow: release,
      jobId: 'validate',
      cwd: checkout(fixture, fixture.head!),
      ctx: releaseCtx(fixture, treeCtx(fixture, fixture.candidate)),
      env: baseEnv(fixture),
      only: [PREPARED_STEP],
    });
    assert.ok(run.ok, run.failed?.stderr);
    assert.deepEqual(ghCalls(fixture), []);
  } finally {
    fixture.cleanup();
  }
  // The remaining steps (dist freshness, unit/integration tests, version sync)
  // cannot run in the fixture; their commands are checked as commands.
  for (const step of steps(release, 'validate')) {
    if (!step.run) continue;
    for (const tokens of shellCommands(step.run).map(withoutGlobalOptions)) {
      assert.notEqual(tokens[0], 'gh', `validate step "${step.name}": ${tokens.join(' ')}`);
    }
  }
});

// --- publish: draft targeting H, read back, then published ---

const READ_STEP = "Read the candidate's files by SHA";
const HANDOFF_STEP = 'Verify the handoff against the producer identity and the candidate';
const DECIDE_STEP = 'Decide against the release state for this version';
const RETIRE_STEP = 'Retire the stale draft (prepublication state only)';
const STAGE_STEP = 'Stage the draft release from the retained bytes, targeting the candidate';
const READBACK_STEP = 'Read the release back and compare every byte with the candidate trust root';
const PUBLISH_STEP = 'Publish the verified draft';
const CONFIRM_STEP = 'Confirm the public release is from the exact candidate';

function runPublish(
  fixture: Fixture,
  only: string[],
  { ctx = {}, env = {} }: { ctx?: Record<string, string>; env?: Record<string, string> } = {},
) {
  const dir = checkout(fixture, 'main');
  handoff(dir);
  return runJobSteps({
    workflow: release,
    jobId: 'publish',
    cwd: dir,
    ctx: releaseCtx(fixture, ctx),
    env: { ...baseEnv(fixture), ...env },
    only,
  });
}

const PUBLISH_PATH = [
  READ_STEP,
  HANDOFF_STEP,
  DECIDE_STEP,
  STAGE_STEP,
  READBACK_STEP,
  PUBLISH_STEP,
  CONFIRM_STEP,
];

test('first publication stages a draft targeting H, uploads the retained bytes once, reads them back, then publishes', () => {
  const fixture = createFixture({ prepared: true });
  try {
    const run = runPublish(fixture, PUBLISH_PATH);
    assert.ok(run.ok, run.failed?.stderr);
    assert.equal(run.outputs.decide.action, 'publish');
    const state = fixture.gh.state();
    assert.equal(state.releases[TAG].draft, false);
    assert.equal(state.releases[TAG].target, fixture.head);
    assert.equal(state.tags[TAG], fixture.head);
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(state.releases[TAG].assets).map(([name, a]) => [name, a.uploads]),
      ),
      {
        [IOS_ZIP]: 1,
        [ANDROID_ZIP]: 1,
        [QAREN_ARM64_TGZ]: 1,
        'runner-manifest.json': 1,
      },
    );
    assert.equal(
      readFileSync(fixture.gh.assetPath(TAG, 'runner-manifest.json'), 'utf8'),
      manifestFor(),
    );
    const calls = ghCalls(fixture);
    assert.ok(
      calls.some((c) => c.startsWith(`release create ${TAG} --draft --target ${fixture.head}`)),
      calls.join('\n'),
    );
    const create = calls.findIndex((c) => c.startsWith('release create'));
    const publish = calls.findIndex((c) => c === `release edit ${TAG} --draft=false`);
    const readback = calls.findIndex((c) => c.startsWith(`release download ${TAG} --dir readback`));
    assert.ok(create < readback && readback < publish, 'draft -> read back -> publish');
    assert.ok(!calls.some((c) => c.includes('--clobber')), 'no upload ever clobbers');
    assert.ok(!calls.some((c) => c.startsWith('release delete')));
  } finally {
    fixture.cleanup();
  }
});

test('a rerun after publication is a no-op retry: nothing is created, uploaded or re-published', () => {
  const fixture = createFixture({ prepared: true });
  try {
    assert.ok(runPublish(fixture, PUBLISH_PATH).ok);
    const before = fixture.gh.state();
    const run = runPublish(fixture, [
      READ_STEP,
      HANDOFF_STEP,
      DECIDE_STEP,
      READBACK_STEP,
      CONFIRM_STEP,
    ]);
    assert.ok(run.ok, run.failed?.stderr);
    assert.equal(run.outputs.decide.action, 'already-public');
    assert.deepEqual(fixture.gh.state().releases, before.releases);
    const calls = ghCalls(fixture).slice(fixture.gh.calls().length / 2);
    assert.ok(!calls.some((c) => /^release (create|upload|edit|delete)/.test(c)), calls.join('\n'));
  } finally {
    fixture.cleanup();
  }
});

test("a stale draft from an earlier candidate is retired and rebuilt from this run's retained bytes", () => {
  const fixture = createFixture({
    prepared: true,
    releases: {
      [TAG]: { assets: { [IOS_ZIP]: 'draft-from-an-older-candidate' }, draft: true, target: SHA_B },
    },
  });
  try {
    const run = runPublish(fixture, [
      READ_STEP,
      HANDOFF_STEP,
      DECIDE_STEP,
      RETIRE_STEP,
      STAGE_STEP,
      READBACK_STEP,
      PUBLISH_STEP,
      CONFIRM_STEP,
    ]);
    assert.ok(run.ok, run.failed?.stderr);
    assert.equal(run.outputs.decide.action, 'replace-draft');
    const state = fixture.gh.state();
    assert.equal(state.releases[TAG].target, fixture.head);
    assert.equal(readFileSync(fixture.gh.assetPath(TAG, IOS_ZIP), 'utf8'), IOS_BYTES);
    const calls = ghCalls(fixture);
    assert.ok(
      calls.indexOf(`release delete ${TAG} --yes`) <
        calls.findIndex((c) => c.startsWith('release create')),
    );
  } finally {
    fixture.cleanup();
  }
});

test('a release already published from another head refuses before any write', () => {
  const fixture = createFixture({
    prepared: true,
    releases: {
      [TAG]: {
        assets: {
          [IOS_ZIP]: IOS_BYTES,
          [ANDROID_ZIP]: ANDROID_BYTES,
          [QAREN_ARM64_TGZ]: QAREN_ARM64_BYTES,
          'runner-manifest.json': manifestFor(),
        },
        draft: false,
        target: SHA_B,
      },
    },
    tags: { [TAG]: SHA_B },
  });
  try {
    const run = runPublish(fixture, PUBLISH_PATH);
    assert.equal(run.ok, false);
    assert.equal(run.failed!.name, DECIDE_STEP);
    assert.match(run.failed!.stderr, /published from b{40}, not the candidate/);
    assert.match(run.failed!.stderr, /published-but-not-advertised/);
    assert.ok(!ghCalls(fixture).some((c) => /^release (create|upload|edit|delete)/.test(c)));
  } finally {
    fixture.cleanup();
  }
});

test('a tag bound elsewhere regenerates the candidate; publish alone refuses it', () => {
  const fixture = createFixture({
    prepared: true,
    prs: [versionPr()],
    tags: { [TAG]: SHA_B },
    releases: { [TAG]: { assets: {}, draft: false, target: SHA_B } },
  });
  try {
    const pending = runVersionStep(fixture, PENDING_STEP);
    assert.ok(pending.ok, pending.failed?.stderr);
    assert.equal(pending.outputs.pending.resume, 'false');
    const publish = runPublish(fixture, PUBLISH_PATH);
    assert.equal(publish.ok, false);
    assert.equal(publish.failed!.name, DECIDE_STEP);
    assert.match(publish.failed!.stderr, /published from b{40}, not the candidate/);
    assert.match(publish.failed!.stderr, /published-but-not-advertised/);
    assert.ok(!ghCalls(fixture).some((c) => /^release (create|upload|edit|delete)/.test(c)));
  } finally {
    fixture.cleanup();
  }
});

test('a published release missing a zip is partial and refuses', () => {
  const fixture = createFixture({
    prepared: true,
    releases: {
      [TAG]: {
        assets: { [IOS_ZIP]: IOS_BYTES, 'runner-manifest.json': manifestFor() },
        draft: false,
        target: SHA_A,
      },
    },
  });
  try {
    const head = fixture.head!;
    const state = fixture.gh.state();
    state.releases[TAG].target = head;
    state.tags[TAG] = head;
    writeFileSync(join(fixture.root, 'gh-state', 'state.json'), JSON.stringify(state));
    const run = runPublish(fixture, PUBLISH_PATH);
    assert.equal(run.ok, false);
    assert.match(run.failed!.stderr, /without both runner zips/);
  } finally {
    fixture.cleanup();
  }
});

test('a published release missing a qaren tarball is partial and refuses', () => {
  const fixture = createFixture({
    prepared: true,
    releases: {
      [TAG]: {
        assets: {
          [IOS_ZIP]: IOS_BYTES,
          [ANDROID_ZIP]: ANDROID_BYTES,
          'runner-manifest.json': manifestFor(),
        },
        draft: false,
        target: SHA_A,
      },
    },
  });
  try {
    const head = fixture.head!;
    const state = fixture.gh.state();
    state.releases[TAG].target = head;
    state.tags[TAG] = head;
    writeFileSync(join(fixture.root, 'gh-state', 'state.json'), JSON.stringify(state));
    const run = runPublish(fixture, PUBLISH_PATH);
    assert.equal(run.ok, false);
    assert.equal(run.failed!.name, DECIDE_STEP);
    assert.match(run.failed!.stderr, /without the Apple silicon qaren tarball/);
  } finally {
    fixture.cleanup();
  }
});

test('tampered public bytes fail the read-back and are never re-published', () => {
  const fixture = createFixture({ prepared: true });
  try {
    assert.ok(runPublish(fixture, PUBLISH_PATH).ok);
    writeFileSync(fixture.gh.assetPath(TAG, ANDROID_ZIP), 'replacement-bytes-of-the-same-length');
    const run = runPublish(fixture, [
      READ_STEP,
      HANDOFF_STEP,
      DECIDE_STEP,
      READBACK_STEP,
      CONFIRM_STEP,
    ]);
    assert.equal(run.ok, false);
    assert.equal(run.failed!.name, READBACK_STEP);
    assert.match(run.failed!.stderr, /release sha256 .* != candidate/);
    assert.ok(!ghCalls(fixture).some((c) => c.includes('--clobber')));
  } finally {
    fixture.cleanup();
  }
});

test('a staged draft whose bytes were swapped before publication never publishes', () => {
  const fixture = createFixture({ prepared: true });
  try {
    const run = runPublish(fixture, [READ_STEP, HANDOFF_STEP, DECIDE_STEP, STAGE_STEP], {});
    assert.ok(run.ok, run.failed?.stderr);
    writeFileSync(fixture.gh.assetPath(TAG, QAREN_ARM64_TGZ), 'swapped');
    const readback = runPublish(fixture, [READ_STEP, READBACK_STEP, PUBLISH_STEP, CONFIRM_STEP]);
    assert.equal(readback.ok, false);
    assert.equal(readback.failed!.name, READBACK_STEP);
    assert.equal(fixture.gh.state().releases[TAG].draft, true, 'stays a draft');
    assert.equal(fixture.gh.state().tags[TAG], undefined, 'no tag is created');
  } finally {
    fixture.cleanup();
  }
});

test('retained bytes that disagree with the candidate trust root are refused before the release is touched', () => {
  const fixture = createFixture({ prepared: true });
  try {
    const dir = checkout(fixture, 'main');
    handoff(dir, 'different-ios-bytes');
    const run = runJobSteps({
      workflow: release,
      jobId: 'publish',
      cwd: dir,
      ctx: releaseCtx(fixture, {
        'needs.prepare.outputs.ios-sha256': sha256('different-ios-bytes'),
      }),
      env: baseEnv(fixture),
      only: PUBLISH_PATH,
    });
    assert.equal(run.ok, false);
    assert.equal(run.failed!.name, HANDOFF_STEP);
    assert.match(run.failed!.stderr, /!= candidate trust root/);
    assert.ok(!ghCalls(fixture).some((c) => c.startsWith('release')));
  } finally {
    fixture.cleanup();
  }
});

test('a release listing that cannot be read is never taken as "no release"', () => {
  const fixture = createFixture({ prepared: true });
  try {
    const run = runPublish(fixture, PUBLISH_PATH, { env: { GH_STUB_FAIL: 'release view,api' } });
    assert.equal(run.ok, false);
    assert.equal(run.failed!.name, DECIDE_STEP);
    assert.match(run.failed!.stderr, /refusing to guess/);
    assert.ok(!ghCalls(fixture).some((c) => c.startsWith('release create')));
  } finally {
    fixture.cleanup();
  }
});

test('a candidate that does not advertise the pinned version is refused', () => {
  const fixture = createFixture({ prepared: true });
  try {
    const run = runPublish(fixture, PUBLISH_PATH, {
      ctx: { 'needs.version.outputs.version': '0.76.8' },
    });
    assert.equal(run.ok, false);
    assert.equal(run.failed!.name, READ_STEP);
  } finally {
    fixture.cleanup();
  }
});

test('a resumed published candidate is read back byte for byte before its merge', () => {
  const fixture = createFixture({ prepared: true });
  try {
    assert.ok(runPublish(fixture, PUBLISH_PATH).ok);
    const resumed = runJobSteps({
      workflow: release,
      jobId: 'publish',
      cwd: checkout(fixture, 'main'),
      ctx: releaseCtx(fixture, {
        'needs.version.outputs.resume': 'true',
        'needs.version.outputs.head-sha': fixture.head!,
        'needs.finalize.outputs.head-sha': '',
      }),
      env: baseEnv(fixture),
      only: [READ_STEP, READBACK_STEP, CONFIRM_STEP],
    });
    assert.ok(resumed.ok, resumed.failed?.stderr);
    writeFileSync(fixture.gh.assetPath(TAG, IOS_ZIP), 'swapped-after-publication');
    const tampered = runJobSteps({
      workflow: release,
      jobId: 'publish',
      cwd: checkout(fixture, 'main'),
      ctx: releaseCtx(fixture, {
        'needs.version.outputs.resume': 'true',
        'needs.version.outputs.head-sha': fixture.head!,
        'needs.finalize.outputs.head-sha': '',
      }),
      env: baseEnv(fixture),
      only: [READ_STEP, READBACK_STEP, CONFIRM_STEP],
    });
    assert.equal(tampered.ok, false);
    assert.equal(tampered.failed!.name, READBACK_STEP);
  } finally {
    fixture.cleanup();
  }
});

// --- merge: readiness on the exact head, then --match-head-commit ---

function check(conclusion: string | null, status = 'completed'): GhCheckRun {
  return {
    name: 'Build & Test',
    status,
    conclusion,
    html_url: 'https://github.com/x/actions/runs/1/job/2',
    app: { slug: 'github-actions' },
  };
}

// The three checks main and develop require, each concluded as given.
const REQUIRED_CHECKS = ['Build & Test', 'Lint & format', 'Require changeset'];

function requiredChecks(conclusions: Record<string, string | null> = {}): GhCheckRun[] {
  return REQUIRED_CHECKS.map((name) => {
    const conclusion = name in conclusions ? conclusions[name] : 'success';
    return { ...check(conclusion, conclusion === null ? 'in_progress' : 'completed'), name };
  });
}

// A CI run GitHub parked for approval: listed as completed/action_required, no check run.
const CI_RUN_URL = 'https://github.com/x/actions/runs/7';
function ciRunRecord(status: string, conclusion: string | null) {
  return { event: 'pull_request', status, conclusion, html_url: CI_RUN_URL };
}
const PARKED_RUN = ciRunRecord('completed', 'action_required');

function seed(fixture: Fixture, change: (state: GhState) => void): void {
  const state = fixture.gh.state();
  change(state);
  writeFileSync(join(fixture.root, 'gh-state', 'state.json'), JSON.stringify(state));
}

const WAIT_MERGE_STEP = "Wait for main's required checks on the candidate";

// A controlled clock for one fixture: `sleep N` returns at once and moves the
// clock N seconds on, `date +%s` reads it. Every pause is recorded, so a test
// can assert what was waited for without waiting and without racing the host.
function fakeClock(fixture: Fixture): { sleeps: () => string[] } {
  const bin = join(fixture.root, 'bin');
  const now = join(fixture.root, 'clock');
  const log = join(fixture.root, 'sleeps');
  writeFileSync(now, '1000000\n');
  writeFileSync(log, '');
  writeFileSync(join(bin, 'date'), `#!/bin/sh\ncat ${JSON.stringify(now)}\n`);
  writeFileSync(
    join(bin, 'sleep'),
    `#!/bin/sh\necho "$1" >> ${JSON.stringify(log)}\necho $(( $(cat ${JSON.stringify(now)}) + $1 )) > ${JSON.stringify(now)}\n`,
  );
  chmodSync(join(bin, 'date'), 0o755);
  chmodSync(join(bin, 'sleep'), 0o755);
  return { sleeps: () => readFileSync(log, 'utf8').split('\n').filter(Boolean) };
}

function checkReads(fixture: Fixture): number {
  return ghCalls(fixture).filter((c) => c.includes('/check-runs?')).length;
}

function runListings(fixture: Fixture): number {
  return ghCalls(fixture).filter((c) => c.includes('/actions/workflows/ci.yml/runs')).length;
}

const KEEP_VERSION_PR =
  /Keep the Version PR open and its head unchanged: never close it, push to it or resolve a conflict on it\. If it cannot land as it is, report it; changed content ships as a new version/;

// A job with its default polling budget and poll interval, on the controlled
// clock: for a state the double changes while the job polls.
function runWaiting(
  fixture: Fixture,
  jobId: 'merge' | 'sync-develop',
  { env = {}, ctx = {} }: { env?: Record<string, string>; ctx?: Record<string, string> } = {},
) {
  const clock = fakeClock(fixture);
  const run = runJobSteps({
    workflow: release,
    jobId,
    cwd: fixture.root,
    ctx: releaseCtx(fixture, ctx),
    env: { ...baseEnv(fixture), ...env },
  });
  return { run, pauses: clock.sleeps() };
}

function runMergeWaiting(fixture: Fixture, env: Record<string, string> = {}) {
  return runWaiting(fixture, 'merge', { env }).run;
}

// The three required contexts, asked for by name on the server, newest run of each.
const CHECK_QUERIES = ['Build%20%26%20Test', 'Lint%20%26%20format', 'Require%20changeset'].map(
  (name) => `check_name=${name}&filter=latest`,
);

function checkQueries(fixture: Fixture): string[] {
  return ghCalls(fixture)
    .filter((c) => c.includes('/check-runs?'))
    .map((c) => c.slice(c.indexOf('/check-runs?') + '/check-runs?'.length).split(' ')[0]);
}

function runMerge(fixture: Fixture, ctx: Record<string, string> = {}) {
  return runJobSteps({
    workflow: release,
    jobId: 'merge',
    cwd: fixture.root,
    ctx: releaseCtx(fixture, ctx),
    env: { ...baseEnv(fixture), READINESS_WAIT_MINUTES: '0', READINESS_POLL_SECONDS: '0' },
  });
}

// A release published from H the way the publish job leaves it.
function publishedFixture(options: FixtureOptions = {}): Fixture {
  const fixture = createFixture({ prepared: true, prs: [versionPr()], ...options });
  const head = fixture.head!;
  const state = fixture.gh.state();
  state.releases[TAG] = {
    assets: {
      ...Object.fromEntries(ALL_ASSETS.map((name) => [name, { uploads: 1 }])),
      'runner-manifest.json': { uploads: 1 },
    },
    draft: false,
    target: head,
  };
  state.tags[TAG] = head;
  writeFileSync(join(fixture.root, 'gh-state', 'state.json'), JSON.stringify(state));
  mkdirSync(dirname(fixture.gh.assetPath(TAG, IOS_ZIP)), { recursive: true });
  writeFileSync(fixture.gh.assetPath(TAG, IOS_ZIP), IOS_BYTES);
  writeFileSync(fixture.gh.assetPath(TAG, ANDROID_ZIP), ANDROID_BYTES);
  writeFileSync(fixture.gh.assetPath(TAG, QAREN_ARM64_TGZ), QAREN_ARM64_BYTES);
  writeFileSync(fixture.gh.assetPath(TAG, 'runner-manifest.json'), manifestFor());
  return fixture;
}

test("with the release public and main's required checks green on H, exactly H lands as a merge commit", () => {
  const fixture = publishedFixture();
  try {
    seed(fixture, (state) => {
      state.checks[fixture.head!] = requiredChecks();
    });
    const run = runMerge(fixture);
    assert.ok(run.ok, run.failed?.stderr);
    assert.equal(fixture.gh.state().prs[0].mergedWith, 'stub-token');
    assert.equal(fixture.gh.state().prs[0].state, 'MERGED');
    assert.ok(ghCalls(fixture).includes(`pr merge --merge --match-head-commit ${fixture.head} 11`));
    assert.ok(!ghCalls(fixture).some((c) => c.includes('--auto')), 'never auto-merge');
  } finally {
    fixture.cleanup();
  }
});

const PR_URL = /https:\/\/github\.com\/Lykhoyda\/QaReN\/pull\/11/;

test('a bot-opened PR whose CI run is parked refuses as RELEASE_CI_APPROVAL_REQUIRED with both ways out, and merges nothing', () => {
  const fixture = publishedFixture();
  try {
    seed(fixture, (state) => {
      state.runs[fixture.head!] = [PARKED_RUN];
    });
    const run = runMerge(fixture);
    assert.equal(run.ok, false);
    assert.equal(run.failed!.name, WAIT_MERGE_STEP);
    assert.match(
      run.failed!.stderr,
      /^::error::RELEASE_CI_APPROVAL_REQUIRED: PR #11 has no required check on .* a CI run on that commit waits for approval \(https:\/\/github\.com\/x\/actions\/runs\/7\)/,
    );
    assert.match(run.failed!.stderr, PR_URL);
    // The run is listed by commit: the named pull request may or may not be the one that offers the approval.
    assert.match(
      run.failed!.stderr,
      /If it offers "Approve workflows to run", select it, wait until its checks are green, then re-run this workflow's failed jobs\. If it offers no approval, re-run this workflow's failed jobs once and, if nothing changes, report the pull request, [0-9a-f]{40} and this run/,
    );
    assert.match(
      run.failed!.stderr,
      /A fresh release needs no approval once the release App is configured and mints its token/,
    );
    assert.match(run.failed!.stderr, KEEP_VERSION_PR);
    assert.equal(fixture.gh.state().prs[0].state, 'OPEN');
    assert.ok(!ghCalls(fixture).some((c) => c.startsWith('pr merge')));
  } finally {
    fixture.cleanup();
  }
});

test('a head with no check and no parked run refuses as RELEASE_CI_PENDING: every way out keeps the Version PR open and unchanged', () => {
  const cases: Array<[string, (state: GhState, head: string) => void]> = [
    ['no CI run at all', () => {}],
    [
      'a CI run under way with no check listed yet',
      (s, h) => (s.runs[h] = [ciRunRecord('queued', null)]),
    ],
    [
      'a CI run that ended with no check listed',
      (s, h) => (s.runs[h] = [ciRunRecord('completed', 'cancelled')]),
    ],
  ];
  for (const [label, change] of cases) {
    const fixture = publishedFixture();
    try {
      seed(fixture, (state) => change(state, fixture.head!));
      const run = runMerge(fixture);
      assert.equal(run.ok, false, label);
      assert.match(
        run.failed!.stderr,
        /^::error::RELEASE_CI_PENDING: PR #11 has no successful/,
        label,
      );
      assert.match(run.failed!.stderr, /Build & Test: no check run; Lint & format: no check run/);
      assert.match(run.failed!.stderr, PR_URL);
      assert.match(
        run.failed!.stderr,
        /If it shows no CI run at all, re-run this workflow's failed jobs once and, if nothing changes, report the pull request, [0-9a-f]{40} and this run/,
      );
      assert.match(run.failed!.stderr, KEEP_VERSION_PR);
      assert.doesNotMatch(run.failed!.stderr, /reopen/i);
      assert.ok(!ghCalls(fixture).some((c) => c.startsWith('pr merge')), label);
    } finally {
      fixture.cleanup();
    }
  }
});

test('a parked run on the same commit is not taken for this pull request once any of its required checks exists', () => {
  const fixture = publishedFixture();
  try {
    seed(fixture, (state) => {
      // The listing is by commit: this parked run may belong to another pull request.
      state.runs[fixture.head!] = [PARKED_RUN];
      state.checks[fixture.head!] = requiredChecks({ 'Build & Test': null });
    });
    const run = runMerge(fixture);
    assert.equal(run.ok, false);
    assert.match(
      run.failed!.stderr,
      /^::error::RELEASE_CI_PENDING: .* \(Build & Test: in_progress/,
    );
    assert.equal(runListings(fixture), 0, 'the run listing is not consulted while a check exists');
  } finally {
    fixture.cleanup();
  }
});

test('an unreadable run listing is never taken for an approval to give or a reason to stop, even when the failed call prints a body', () => {
  const failing = {
    GH_STUB_FAIL: 'api repos/{owner}/{repo}/actions/workflows',
    GH_STUB_FAIL_BODY: '{"message":"Service Unavailable","status":"503"}',
  };
  const refused = publishedFixture();
  try {
    seed(refused, (state) => {
      state.runs[refused.head!] = [PARKED_RUN];
    });
    const run = runJobSteps({
      workflow: release,
      jobId: 'merge',
      cwd: refused.root,
      ctx: releaseCtx(refused),
      env: {
        ...baseEnv(refused),
        READINESS_WAIT_MINUTES: '0',
        READINESS_POLL_SECONDS: '0',
        ...failing,
      },
    });
    assert.equal(run.ok, false);
    assert.equal(run.failed!.name, WAIT_MERGE_STEP);
    assert.match(run.failed!.stderr, /^::error::RELEASE_CI_PENDING: /);
    assert.doesNotMatch(run.failed!.stderr, /Service Unavailable|waits for approval/);
  } finally {
    refused.cleanup();
  }
  const merged = publishedFixture();
  try {
    seed(merged, (state) => {
      state.approveAfterReads = { [merged.head!]: { reads: 6, checks: requiredChecks() } };
    });
    const run = runMergeWaiting(merged, failing);
    assert.ok(run.ok, run.failed?.stderr);
    assert.doesNotMatch(
      stepStdout(run, WAIT_MERGE_STEP),
      /RELEASE_CI_APPROVAL_REQUIRED|Service Unavailable/,
    );
    assert.ok(runListings(merged) >= 2, 'asked on each poll that found no check');
    assert.equal(merged.gh.state().prs[0].state, 'MERGED');
  } finally {
    merged.cleanup();
  }
});

test('an approval given while the merge job waits needs no re-run: the job announces it once, then merges H', () => {
  const fixture = publishedFixture();
  try {
    seed(fixture, (state) => {
      state.runs[fixture.head!] = [PARKED_RUN];
      // Two full polls of the three checks see nothing, then the run is approved and green.
      state.approveAfterReads = { [fixture.head!]: { reads: 6, checks: requiredChecks() } };
    });
    const { run, pauses } = runWaiting(fixture, 'merge');
    assert.ok(run.ok, run.failed?.stderr);
    assert.deepEqual(pauses, ['60', '60'], 'two pauses of the default poll interval');
    assert.deepEqual(checkQueries(fixture), [...CHECK_QUERIES, ...CHECK_QUERIES, ...CHECK_QUERIES]);
    const waited = stepStdout(run, WAIT_MERGE_STEP);
    assert.equal(waited.match(/::notice::RELEASE_CI_APPROVAL_REQUIRED: /g)?.length, 1);
    assert.match(waited, PR_URL);
    assert.match(waited, /goes on by itself if the required checks turn green in that time/);
    assert.equal(fixture.gh.state().prs[0].state, 'MERGED');
  } finally {
    fixture.cleanup();
  }
});

test('a check list that cannot be read is asked for again, not taken for a verdict', () => {
  const fixture = publishedFixture();
  try {
    seed(fixture, (state) => {
      state.checks[fixture.head!] = requiredChecks();
      state.unreadableCheckLists = { [fixture.head!]: 4 };
    });
    const run = runMergeWaiting(fixture);
    assert.ok(run.ok, run.failed?.stderr);
    assert.equal(fixture.gh.state().prs[0].state, 'MERGED');
  } finally {
    fixture.cleanup();
  }
  const never = publishedFixture();
  try {
    seed(never, (state) => {
      state.checks[never.head!] = requiredChecks();
      state.unreadableCheckLists = { [never.head!]: 1000 };
    });
    const run = runMerge(never);
    assert.equal(run.ok, false);
    assert.match(run.failed!.stderr, /^::error::RELEASE_CI_PENDING: .*Build & Test: unreadable/);
    assert.ok(!ghCalls(never).some((c) => c.startsWith('pr merge')));
  } finally {
    never.cleanup();
  }
});

test('a queued or running check is waited for, not treated as failure', () => {
  const fixture = publishedFixture();
  try {
    seed(fixture, (state) => {
      state.checks[fixture.head!] = requiredChecks({ 'Build & Test': null });
    });
    const run = runMerge(fixture);
    assert.equal(run.ok, false);
    assert.match(
      run.failed!.stderr,
      /^::error::RELEASE_CI_PENDING: PR #11 has no successful required checks on .* yet \(Build & Test: in_progress/,
    );
  } finally {
    fixture.cleanup();
  }
});

test('a green check of the same name from another app never counts: only GitHub Actions reports the required checks', () => {
  const fixture = publishedFixture();
  try {
    seed(fixture, (state) => {
      state.checks[fixture.head!] = requiredChecks().map((run) => ({
        ...run,
        app: { slug: 'some-other-app' },
      }));
    });
    const run = runMerge(fixture);
    assert.equal(run.ok, false);
    assert.match(run.failed!.stderr, /^::error::RELEASE_CI_PENDING: .*Build & Test: no check run/);
    assert.ok(!ghCalls(fixture).some((c) => c.startsWith('pr merge')));
  } finally {
    fixture.cleanup();
  }
});

test('Build & Test green while a sibling required check is still running is waited for: no merge is sent for GitHub to refuse', () => {
  const pending = publishedFixture();
  try {
    seed(pending, (state) => {
      state.checks[pending.head!] = requiredChecks({ 'Lint & format': null });
    });
    const run = runMerge(pending);
    assert.equal(run.ok, false);
    assert.equal(run.failed!.name, WAIT_MERGE_STEP);
    assert.match(
      run.failed!.stderr,
      /^::error::RELEASE_CI_PENDING: .* yet \(Lint & format: in_progress/,
    );
    assert.ok(!ghCalls(pending).some((c) => c.startsWith('pr merge')));
  } finally {
    pending.cleanup();
  }
  const late = publishedFixture();
  try {
    seed(late, (state) => {
      state.checks[late.head!] = requiredChecks({ 'Require changeset': null });
      state.approveAfterReads = { [late.head!]: { reads: 6, checks: requiredChecks() } };
    });
    const run = runMergeWaiting(late);
    assert.ok(run.ok, run.failed?.stderr);
    assert.equal(late.gh.state().prs[0].state, 'MERGED');
  } finally {
    late.cleanup();
  }
});

test('a failed required check on H refuses at once as RELEASE_CI_FAILED and names the rerun, never a bypass', () => {
  for (const [index, name] of REQUIRED_CHECKS.entries()) {
    const fixture = publishedFixture();
    try {
      seed(fixture, (state) => {
        state.checks[fixture.head!] = requiredChecks({ [name]: 'failure' });
      });
      // A long wait: the refusal must not depend on the deadline.
      const run = runMergeWaiting(fixture);
      assert.equal(run.ok, false, name);
      assert.match(
        run.failed!.stderr,
        new RegExp(
          `^::error::RELEASE_CI_FAILED: ${name} on PR #11 .* concluded failure .* Next: rerun that CI run`,
        ),
      );
      assert.match(run.failed!.stderr, KEEP_VERSION_PR);
      assert.equal(checkReads(fixture), index + 1, 'refused on the first read of that check');
      assert.deepEqual(checkQueries(fixture), CHECK_QUERIES.slice(0, index + 1));
      assert.equal(runListings(fixture), 0);
      assert.ok(!ghCalls(fixture).some((c) => c.startsWith('pr merge')), name);
    } finally {
      fixture.cleanup();
    }
  }
});

test('a merge that does not happen only states what is — the pull request, the head, the tag and the run — and tells nobody what to do', () => {
  const ADVICE =
    /\b(next|re-run|rerun|retry|sync|push|close|reopen|resolve|approve|open the|report)\b/i;
  // GitHub refuses the merge request.
  const refused = publishedFixture();
  try {
    seed(refused, (state) => {
      state.checks[refused.head!] = requiredChecks();
    });
    const run = runJobSteps({
      workflow: release,
      jobId: 'merge',
      cwd: refused.root,
      ctx: releaseCtx(refused),
      env: {
        ...baseEnv(refused),
        READINESS_WAIT_MINUTES: '0',
        READINESS_POLL_SECONDS: '0',
        GITHUB_RUN_ID: '4242',
        GH_STUB_FAIL: 'pr merge',
      },
    });
    assert.equal(run.ok, false);
    assert.equal(run.failed!.name, 'Merge exactly the candidate');
    const line = run.failed!.stderr.split('\n').find((l) => l.startsWith('::error::'))!;
    assert.equal(
      line,
      `::error::gh pr merge did not succeed for PR #11: head ${refused.head}, tag v0.76.7, run 4242 — v0.76.7 is published but not advertised`,
    );
    assert.doesNotMatch(line, ADVICE);
    assert.equal(refused.gh.state().prs[0].state, 'OPEN');
  } finally {
    refused.cleanup();
  }
  // The request is accepted, but the pull request is read back as not merged.
  const closed = publishedFixture();
  try {
    seed(closed, (state) => {
      state.checks[closed.head!] = requiredChecks();
    });
    const real = join(closed.root, 'bin', 'gh');
    const wrapped = join(closed.root, 'bin', 'gh-real');
    writeFileSync(wrapped, readFileSync(real, 'utf8'));
    chmodSync(wrapped, 0o755);
    writeFileSync(
      real,
      `#!/bin/sh\ncase "$1 $2" in "pr merge") exit 0;; esac\nexec ${JSON.stringify(wrapped)} "$@"\n`,
    );
    const run = runJobSteps({
      workflow: release,
      jobId: 'merge',
      cwd: closed.root,
      ctx: releaseCtx(closed),
      env: { ...baseEnv(closed), GITHUB_RUN_ID: '4242' },
      only: ['Merge exactly the candidate'],
    });
    assert.equal(run.ok, false);
    const line = run.failed!.stderr.split('\n').find((l) => l.startsWith('::error::'))!;
    assert.equal(
      line,
      `::error::PR #11 did not merge (OPEN ): head ${closed.head}, tag v0.76.7, run 4242 — v0.76.7 is published but not advertised`,
    );
    assert.doesNotMatch(line, ADVICE);
  } finally {
    closed.cleanup();
  }
});

test('a check that passed on another head never counts for H', () => {
  const fixture = publishedFixture();
  try {
    seed(fixture, (state) => {
      state.checks[fixture.candidate] = requiredChecks();
    });
    const run = runMerge(fixture);
    assert.equal(run.ok, false);
    assert.match(
      run.failed!.stderr,
      /no successful required checks on .* \(Build & Test: no check run/,
    );
  } finally {
    fixture.cleanup();
  }
});

test('a PR head that moved after publication voids readiness before any check is consulted', () => {
  const fixture = publishedFixture();
  try {
    const other = fullClone(fixture);
    git(other, 'checkout', '--quiet', 'changeset-release/main');
    write(other, 'README.md', 'rebased\n');
    git(other, 'commit', '--quiet', '-am', 'rebase');
    git(other, 'push', '--quiet', 'origin', 'changeset-release/main');
    const state = fixture.gh.state();
    state.checks[originRef(fixture, 'refs/heads/changeset-release/main')!] = requiredChecks();
    writeFileSync(join(fixture.root, 'gh-state', 'state.json'), JSON.stringify(state));
    const run = runMerge(fixture);
    assert.equal(run.ok, false);
    assert.match(run.failed!.stderr, /head moved from the published candidate/);
    assert.match(run.failed!.stderr, /published-but-not-advertised/);
    assert.ok(!ghCalls(fixture).some((c) => c.includes('check-runs')));
    assert.ok(!ghCalls(fixture).some((c) => c.startsWith('pr merge')));
  } finally {
    fixture.cleanup();
  }
});

test('publication order: a draft or absent release never merges even with a green check', () => {
  const draft = createFixture({
    prepared: true,
    prs: [versionPr()],
    releases: { [TAG]: { assets: {}, draft: true } },
  });
  try {
    const state = draft.gh.state();
    state.checks[draft.head!] = requiredChecks();
    writeFileSync(join(draft.root, 'gh-state', 'state.json'), JSON.stringify(state));
    const run = runMerge(draft);
    assert.equal(run.ok, false);
    assert.equal(run.failed!.name, 'Require the public release from the exact candidate');
    assert.ok(!ghCalls(draft).some((c) => c.startsWith('pr merge')));
  } finally {
    draft.cleanup();
  }
  const absent = createFixture({ prepared: true, prs: [versionPr()] });
  try {
    const run = runMerge(absent);
    assert.equal(run.ok, false);
    assert.equal(run.failed!.name, 'Require the public release from the exact candidate');
  } finally {
    absent.cleanup();
  }
});

test('a tag that no longer points at H refuses the merge', () => {
  const fixture = publishedFixture({ tags: { [TAG]: SHA_B } });
  try {
    const state = fixture.gh.state();
    state.tags[TAG] = SHA_B;
    state.checks[fixture.head!] = requiredChecks();
    writeFileSync(join(fixture.root, 'gh-state', 'state.json'), JSON.stringify(state));
    const run = runMerge(fixture);
    assert.equal(run.ok, false);
    assert.match(run.failed!.stderr, /points at b{40}, not the candidate/);
  } finally {
    fixture.cleanup();
  }
});

// --- sync-develop: the main -> develop sync lands as a merge commit ---

// main carries the merged release H; develop is still at the release base.
function syncFixture({
  headChecks,
  developAtMain,
  ...options
}: FixtureOptions & { headChecks?: GhCheckRun[]; developAtMain?: boolean } = {}): Fixture {
  const fixture = createFixture({
    prepared: true,
    prs: [versionPr({ state: 'MERGED' })],
    ...options,
  });
  const head = fixture.head!;
  git(fixture.root, '--git-dir', fixture.origin, 'update-ref', 'refs/heads/main', head);
  git(
    fixture.root,
    '--git-dir',
    fixture.origin,
    'update-ref',
    'refs/heads/develop',
    developAtMain ? head : fixture.base,
  );
  const state = fixture.gh.state();
  state.checks[head] = headChecks ?? requiredChecks();
  writeFileSync(join(fixture.root, 'gh-state', 'state.json'), JSON.stringify(state));
  return fixture;
}

function runSync(fixture: Fixture) {
  return runJobSteps({
    workflow: release,
    jobId: 'sync-develop',
    cwd: fixture.root,
    ctx: releaseCtx(fixture),
    env: { ...baseEnv(fixture), READINESS_WAIT_MINUTES: '0', READINESS_POLL_SECONDS: '0' },
  });
}

function syncPr(fixture: Fixture) {
  return fixture.gh
    .state()
    .prs.find(
      (pr) => pr.headRefName === 'main' && pr.headRepo == null && pr.baseRefName === 'develop',
    );
}

test('after the release merge, main is synced into develop with a merge commit', () => {
  const fixture = syncFixture();
  try {
    const run = runSync(fixture);
    assert.ok(run.ok, run.failed?.stderr);
    const pr = syncPr(fixture)!;
    assert.equal(pr.title, `Sync main into develop after v${VERSION}`);
    assert.equal(pr.state, 'MERGED');
    assert.equal(pr.mergeMethod, 'merge');
    assert.ok(
      ghCalls(fixture).includes(
        `pr merge --merge --match-head-commit ${fixture.head} ${pr.number}`,
      ),
    );
    assert.ok(!ghCalls(fixture).some((c) => c.includes('--squash') || c.includes('--admin')));
  } finally {
    fixture.cleanup();
  }
});

test('an open sync PR is reused, never duplicated', () => {
  const fixture = syncFixture({
    prs: [
      versionPr({ state: 'MERGED' }),
      { number: 12, headRefName: 'main', baseRefName: 'develop', state: 'OPEN', autoMerge: null },
    ],
  });
  try {
    const run = runSync(fixture);
    assert.ok(run.ok, run.failed?.stderr);
    assert.ok(!ghCalls(fixture).some((c) => c.startsWith('pr create')));
    assert.equal(syncPr(fixture)!.number, 12);
    assert.equal(syncPr(fixture)!.state, 'MERGED');
  } finally {
    fixture.cleanup();
  }
});

for (const autoMerge of ['squash', 'merge']) {
  for (const ready of [false, true]) {
    test(`a reused sync PR retires ${autoMerge} auto-merge before checking readiness (${ready})`, () => {
      const fixture = syncFixture({
        headChecks: ready ? requiredChecks() : [],
        prs: [
          versionPr({ state: 'MERGED' }),
          { number: 12, headRefName: 'main', baseRefName: 'develop', state: 'OPEN', autoMerge },
        ],
      });
      try {
        const run = runSync(fixture);
        assert.equal(run.ok, ready, run.failed?.stderr);
        const pr = syncPr(fixture)!;
        assert.equal(pr.autoMerge, null);
        assert.equal(pr.state, ready ? 'MERGED' : 'OPEN');
        assert.equal(pr.mergeMethod, ready ? 'merge' : undefined);
        const calls = ghCalls(fixture);
        const disabled = calls.indexOf('pr merge --disable-auto 12');
        assert.ok(disabled >= 0);
        assert.ok(disabled < calls.findIndex((call) => call.includes('check-runs')));
        assert.ok(!calls.some((call) => call.startsWith('pr create')));
      } finally {
        fixture.cleanup();
      }
    });
  }
}

test('a fork PR from a branch named main is never taken for the sync', () => {
  const fork: GhPullRequest = {
    number: 12,
    headRefName: 'main',
    headRepo: 'someone/QaReN',
    headRefOid: 'f'.repeat(40),
    baseRefName: 'develop',
    state: 'OPEN',
    autoMerge: null,
  };
  const fixture = syncFixture({ prs: [versionPr({ state: 'MERGED' }), fork] });
  try {
    const run = runSync(fixture);
    assert.ok(run.ok, run.failed?.stderr);
    assert.equal(fixture.gh.state().prs.find((pr) => pr.number === 12)!.state, 'OPEN');
    assert.equal(syncPr(fixture)!.state, 'MERGED');
    assert.ok(!ghCalls(fixture).some((c) => c.startsWith('pr merge') && c.endsWith(' 12')));
  } finally {
    fixture.cleanup();
  }
});

test('develop that already contains main opens and merges nothing', () => {
  const fixture = syncFixture({ developAtMain: true });
  try {
    const run = runSync(fixture);
    assert.ok(run.ok, run.failed?.stderr);
    assert.match(stepStdout(run, 'Open the main to develop sync PR'), /already in develop/);
    assert.ok(!ghCalls(fixture).some((c) => c.startsWith('pr create') || c.startsWith('pr merge')));
  } finally {
    fixture.cleanup();
  }
});

test('a red required check on the sync PR fails naming the PR and merges nothing', () => {
  const fixture = syncFixture({ headChecks: requiredChecks({ 'Lint & format': 'failure' }) });
  try {
    const run = runSync(fixture);
    assert.equal(run.ok, false);
    assert.match(
      run.failed!.stderr,
      /::error::RELEASE_CI_FAILED: Lint & format on sync PR https:\/\/github\.com\/Lykhoyda\/QaReN\/pull\/\d+ .* concluded failure/,
    );
    assert.ok(!ghCalls(fixture).some((c) => c.startsWith('pr merge')));
  } finally {
    fixture.cleanup();
  }
});

// GitHub's rule for a pull request a workflow opens, as the gh double models it:
// opened with the workflow's own token its CI is parked for approval, opened
// with the App token a CI run exists and reports the required checks, and any
// other credential is refused.
const APP_TOKEN = 'app-installation-token';

function ciOnOpen(fixture: Fixture): void {
  seed(fixture, (state) => {
    state.ciOnOpen = {
      workflowToken: 'stub-token',
      appToken: APP_TOKEN,
      checks: requiredChecks(),
    };
  });
}

const APP_CTX = {
  [APP_CONFIGURED_EXPR]: 'true',
  [APP_MINTED_EXPR]: 'true',
  [SYNC_PR_TOKEN_EXPR]: APP_TOKEN,
};

test('without the release App the sync PR is opened with GITHUB_TOKEN, its CI parks, and the job refuses as RELEASE_CI_APPROVAL_REQUIRED naming the PR', () => {
  const fixture = syncFixture({ headChecks: [] });
  try {
    ciOnOpen(fixture);
    const run = runSync(fixture);
    assert.equal(run.ok, false);
    assert.match(
      run.failed!.stderr,
      /^::error::RELEASE_CI_APPROVAL_REQUIRED: sync PR https:\/\/github\.com\/.*\/pull\/\d+ has no required check on/,
    );
    assert.match(
      run.failed!.stderr,
      /open https:\/\/github\.com\/.*\/pull\/\d+\. If it offers "Approve workflows to run", select it.* If it offers no approval, re-run this workflow's failed jobs once/,
    );
    assert.equal(syncPr(fixture)!.createdWith, 'stub-token');
    assert.ok(!ghCalls(fixture).some((c) => c.startsWith('pr merge')));
  } finally {
    fixture.cleanup();
  }
});

test('with the release App the sync PR is opened with the App token, a CI run exists unparked, and the merge stays on GITHUB_TOKEN', () => {
  const fixture = syncFixture({ headChecks: [] });
  try {
    ciOnOpen(fixture);
    const run = runJobSteps({
      workflow: release,
      jobId: 'sync-develop',
      cwd: fixture.root,
      ctx: releaseCtx(fixture, APP_CTX),
      env: { ...baseEnv(fixture), READINESS_WAIT_MINUTES: '0', READINESS_POLL_SECONDS: '0' },
    });
    assert.ok(run.ok, run.failed?.stderr);
    const pr = syncPr(fixture)!;
    assert.equal(pr.createdWith, APP_TOKEN);
    assert.equal(pr.state, 'MERGED');
    // Merging with the App token would start workflow runs on develop.
    assert.equal(pr.mergedWith, 'stub-token');
    assert.deepEqual(
      fixture.gh.state().runs[fixture.head!].map((r) => r.conclusion),
      ['success'],
      'one CI run, never parked',
    );
  } finally {
    fixture.cleanup();
  }
});

test('an approval of the sync PR given while the job waits needs no re-run: announced once, then merged', () => {
  const fixture = syncFixture({ headChecks: [] });
  try {
    ciOnOpen(fixture);
    seed(fixture, (state) => {
      state.approveAfterReads = { [fixture.head!]: { reads: 6, checks: requiredChecks() } };
    });
    const { run, pauses } = runWaiting(fixture, 'sync-develop');
    assert.ok(run.ok, run.failed?.stderr);
    assert.deepEqual(pauses, ['60', '60']);
    assert.deepEqual(checkQueries(fixture), [...CHECK_QUERIES, ...CHECK_QUERIES, ...CHECK_QUERIES]);
    const waited = stepStdout(run, "Wait for develop's required checks on the sync PR");
    assert.equal(waited.match(/::notice::RELEASE_CI_APPROVAL_REQUIRED: /g)?.length, 1);
    assert.equal(syncPr(fixture)!.state, 'MERGED');
  } finally {
    fixture.cleanup();
  }
});

test('a sync PR with no check and no parked run refuses as RELEASE_CI_PENDING', () => {
  const fixture = syncFixture({ headChecks: [] });
  try {
    const run = runSync(fixture);
    assert.equal(run.ok, false);
    assert.match(
      run.failed!.stderr,
      /^::error::RELEASE_CI_PENDING: sync PR https:\/\/github\.com\/.*\/pull\/\d+ has no successful required checks on .* \(Build & Test: no check run; Lint & format: no check run; Require changeset: no check run\)/,
    );
    assert.ok(!ghCalls(fixture).some((c) => c.startsWith('pr merge')));
  } finally {
    fixture.cleanup();
  }
});

test('a sync PR whose check list cannot be read is asked for again, and merges only after a readable green answer', () => {
  const fixture = syncFixture();
  try {
    seed(fixture, (state) => {
      state.unreadableCheckLists = { [fixture.head!]: 4 };
    });
    const { run, pauses } = runWaiting(fixture, 'sync-develop');
    assert.ok(run.ok, run.failed?.stderr);
    // Four failed reads spread over two polls, then one poll of three readable green answers.
    assert.equal(checkReads(fixture), 9);
    assert.deepEqual(pauses, ['60', '60']);
    assert.ok(!fixture.gh.state().unreadableCheckLists![fixture.head!]);
    const calls = ghCalls(fixture);
    const lastRead = calls.findLastIndex((c) => c.includes('/check-runs?'));
    assert.ok(
      calls.findIndex((c) => c.startsWith('pr merge')) > lastRead,
      'merged after the last read',
    );
    assert.equal(syncPr(fixture)!.state, 'MERGED');
  } finally {
    fixture.cleanup();
  }
});

test('a sync PR that cannot be opened fails as RELEASE_SYNC_PR_NOT_OPENED with its next step', () => {
  const fixture = syncFixture({ headChecks: [] });
  try {
    const run = runJobSteps({
      workflow: release,
      jobId: 'sync-develop',
      cwd: fixture.root,
      ctx: releaseCtx(fixture, APP_CTX),
      env: {
        ...baseEnv(fixture),
        READINESS_WAIT_MINUTES: '0',
        READINESS_POLL_SECONDS: '0',
        GH_STUB_FAIL: 'pr create',
      },
    });
    assert.equal(run.ok, false);
    assert.equal(run.failed!.name, 'Open the main to develop sync PR');
    assert.match(
      run.failed!.stderr,
      /::error::RELEASE_SYNC_PR_NOT_OPENED: opening the main to develop sync pull request failed and no open one was found afterwards; v0\.76\.7 is released and advertised, only the sync is missing\. Next: read the error above/,
    );
    assert.equal(syncPr(fixture), undefined);
  } finally {
    fixture.cleanup();
  }
});

test('a sync PR that was opened although gh reported failure is found again and used, never reported as not opened', () => {
  const fixture = syncFixture();
  try {
    const run = runJobSteps({
      workflow: release,
      jobId: 'sync-develop',
      cwd: fixture.root,
      ctx: releaseCtx(fixture, APP_CTX),
      env: {
        ...baseEnv(fixture),
        READINESS_WAIT_MINUTES: '0',
        READINESS_POLL_SECONDS: '0',
        GH_STUB_CREATE_LOST: '1',
      },
    });
    assert.ok(run.ok, run.failed?.stderr);
    assert.match(
      stepStdout(run, 'Open the main to develop sync PR'),
      /gh pr create reported a failure, but sync PR #\d+ is open — using it/,
    );
    assert.equal(ghCalls(fixture).filter((c) => c.startsWith('pr create')).length, 1);
    assert.equal(syncPr(fixture)!.state, 'MERGED');
  } finally {
    fixture.cleanup();
  }
});

test('a configured release App that gave no token warns in the sync job too, and the sync PR is then opened with GITHUB_TOKEN', () => {
  const fixture = syncFixture();
  try {
    const run = runJobSteps({
      workflow: release,
      jobId: 'sync-develop',
      cwd: fixture.root,
      ctx: releaseCtx(fixture, { [APP_CONFIGURED_EXPR]: 'true' }),
      env: { ...baseEnv(fixture), READINESS_WAIT_MINUTES: '0', READINESS_POLL_SECONDS: '0' },
    });
    assert.ok(run.ok, run.failed?.stderr);
    assert.match(stepStdout(run, MINT_WARNING_STEP), /^::warning::RELEASE_APP_TOKEN_UNAVAILABLE: /);
    assert.equal(syncPr(fixture)!.createdWith, 'stub-token');
  } finally {
    fixture.cleanup();
  }
});

test('a conflicting sync PR fails without waiting, squashing or forcing', () => {
  const fixture = syncFixture({
    prs: [
      versionPr({ state: 'MERGED' }),
      {
        number: 12,
        headRefName: 'main',
        baseRefName: 'develop',
        state: 'OPEN',
        mergeable: 'CONFLICTING',
        autoMerge: null,
      },
    ],
  });
  try {
    const run = runSync(fixture);
    assert.equal(run.ok, false);
    assert.match(run.failed!.stderr, /::error::sync PR .*\/pull\/12 conflicts with develop/);
    assert.ok(!ghCalls(fixture).some((c) => c.includes('check-runs') || c.startsWith('pr merge')));
  } finally {
    fixture.cleanup();
  }
});

test('the sync runs only after a successful release merge and unless cancelled', () => {
  assert.deepEqual(release.jobs['sync-develop'].needs, ['version', 'merge']);
  const condition = release.jobs['sync-develop'].if!.replace(/^\$\{\{\s*|\s*\}\}$/g, '');
  const outcomes = ['success', 'failure', 'cancelled', 'skipped'];
  for (const version of outcomes) {
    for (const merge of outcomes) {
      for (const cancelled of [false, true]) {
        const actual = runInNewContext(condition, {
          cancelled: () => cancelled,
          needs: { version: { result: version }, merge: { result: merge } },
        });
        assert.equal(actual, !cancelled && merge === 'success', `${version}/${merge}/${cancelled}`);
      }
    }
  }
});

// --- ci.yml: postpublication public-asset assertion ---

const CI_STEP = 'Published runner assets match the trust root';

function runCi(
  fixture: Fixture,
  dir: string,
  ctx: Record<string, string>,
  env: Record<string, string> = {},
) {
  return runJobSteps({
    workflow: ci,
    jobId: 'core-tests',
    cwd: dir,
    ctx: {
      'secrets.GITHUB_TOKEN': 'stub-token',
      'github.repository': REPO,
      'github.base_ref': '',
      'github.event.before': '',
      'github.event_name': 'push',
      'github.head_ref': '',
      'github.event.pull_request.head.repo.full_name': '',
      ...ctx,
    },
    env: { ...baseEnv(fixture), ...env },
    only: [CI_STEP],
  });
}

// A release head whose release another job is about to publish: the by-tag
// lookup finds no published release `lookups` times, then the release is public.
function publishingFixture(lookups: number, listsDraft = false): Fixture {
  const fixture = publishedFixture();
  seed(fixture, (state) => {
    state.releases[TAG].draft = true;
    state.releases[TAG].publishesAfterLookups = lookups;
    state.releases[TAG].listsDraft = listsDraft;
    delete state.tags[TAG];
  });
  return fixture;
}

function releaseLookups(fixture: Fixture): number {
  return ghCalls(fixture).filter((c) => c.includes(`/releases/tags/${TAG}`)).length;
}

// The Version PR's run: the budget ci.yml gives it, with no pause between lookups.
const VERSION_PR_RUN = {
  'github.event_name': 'pull_request',
  'github.base_ref': 'main',
  'github.head_ref': 'changeset-release/main',
  'github.event.pull_request.head.repo.full_name': REPO,
};

test('the Version PR run asks again until its release is published instead of failing early, then asserts the public bytes', () => {
  for (const listsDraft of [false, true]) {
    const fixture = publishingFixture(2, listsDraft);
    try {
      const clock = fakeClock(fixture);
      const run = runCi(fixture, checkout(fixture, fixture.head!), VERSION_PR_RUN);
      assert.ok(run.ok, run.failed?.stderr);
      assert.equal(releaseLookups(fixture), 3, 'two "not yet" answers, then the published release');
      assert.deepEqual(clock.sleeps(), ['15', '15'], 'the default pause between lookups');
      const out = stepStdout(run, CI_STEP);
      assert.equal(
        out.match(/asking again for up to 1800s while release\.yml publishes it/g)?.length,
        1,
      );
      assert.match(out, listsDraft ? /\(draft\)/ : /\(unpublished\)/);
      assert.match(out, /public runner assets for v0\.76\.7 match the trust root/);
    } finally {
      fixture.cleanup();
    }
  }
});

test('a run that is not the Version PR never asks again: an unpublished release, a draft and an unreadable lookup each fail on the first answer', () => {
  const cases: Array<[() => Fixture, RegExp]> = [
    [
      () => publishingFixture(2),
      /release v0\.76\.7 is not published, so the trust root this checkout advertises has no public bytes\n$/,
    ],
    [() => publishingFixture(2, true), /release v0\.76\.7 is still a draft\n$/],
    [
      () => {
        const fixture = publishedFixture();
        seed(fixture, (state) => {
          state.releases[TAG].unreadableLookups = 2;
        });
        return fixture;
      },
      /could not determine whether release v0\.76\.7 is published — refusing to guess\n$/,
    ],
  ];
  for (const [make, expected] of cases) {
    const fixture = make();
    try {
      const run = runCi(fixture, checkout(fixture, fixture.head!), { 'github.base_ref': 'main' });
      assert.equal(run.ok, false);
      assert.match(run.failed!.stderr, expected);
      assert.equal(releaseLookups(fixture), 1);
    } finally {
      fixture.cleanup();
    }
  }
});

test('the polling budget is spent, not exceeded: a release that never appears is asked for until 1800 s are used, the last pause cut to what is left, then fails with its code and the re-run', () => {
  const fixture = createFixture({ prepared: true });
  try {
    const clock = fakeClock(fixture);
    const run = runCi(fixture, checkout(fixture, fixture.head!), VERSION_PR_RUN, {
      PUBLICATION_POLL_SECONDS: '700',
    });
    assert.equal(run.ok, false);
    assert.deepEqual(clock.sleeps(), ['700', '700', '400']);
    assert.equal(releaseLookups(fixture), 4);
    assert.match(
      run.failed!.stderr,
      /::error::RELEASE_UNPUBLISHED_AFTER_WAIT: release v0\.76\.7 is not published.* \(asked again for 1800s\); next: once the Release workflow run has published v0\.76\.7, re-run this job/,
    );
  } finally {
    fixture.cleanup();
  }
});

test('a draft the credential is shown, when the budget is spent, fails as RELEASE_DRAFT_AFTER_WAIT', () => {
  const fixture = publishingFixture(100000, true);
  try {
    const clock = fakeClock(fixture);
    const run = runCi(fixture, checkout(fixture, fixture.head!), VERSION_PR_RUN, {
      PUBLICATION_POLL_SECONDS: '900',
    });
    assert.equal(run.ok, false);
    assert.deepEqual(clock.sleeps(), ['900', '900']);
    assert.match(
      run.failed!.stderr,
      /::error::RELEASE_DRAFT_AFTER_WAIT: release v0\.76\.7 is still a draft \(asked again for 1800s\); next: once the Release workflow run has published/,
    );
  } finally {
    fixture.cleanup();
  }
});

test('an unreadable release lookup is asked again inside the budget; when it is spent it fails as itself with its own code and next step', () => {
  const unreadable = (lookups: number) => {
    const fixture = publishedFixture();
    seed(fixture, (state) => {
      state.releases[TAG].unreadableLookups = lookups;
    });
    return fixture;
  };
  const recovered = unreadable(2);
  try {
    fakeClock(recovered);
    const run = runCi(recovered, checkout(recovered, recovered.head!), VERSION_PR_RUN);
    assert.ok(run.ok, run.failed?.stderr);
    assert.equal(
      releaseLookups(recovered),
      3,
      'two unreadable answers, then the published release',
    );
  } finally {
    recovered.cleanup();
  }
  const never = unreadable(100000);
  try {
    fakeClock(never);
    const run = runCi(never, checkout(never, never.head!), VERSION_PR_RUN, {
      PUBLICATION_POLL_SECONDS: '900',
    });
    assert.equal(run.ok, false);
    assert.match(
      run.failed!.stderr,
      /::error::RELEASE_UNREADABLE_AFTER_WAIT: could not determine whether release v0\.76\.7 is published — refusing to guess \(asked again for 1800s\); next: check that the GitHub API answers and whether release v0\.76\.7 is public, then re-run this job/,
    );
    assert.doesNotMatch(
      run.failed!.stderr,
      /is not published|once the Release workflow run has published/,
    );
  } finally {
    never.cleanup();
  }
});

test('an answer that says nothing readable about draft is malformed: never a draft, never a release, and it names its next step', () => {
  for (const body of ['{"tag_name":"v0.76.7"}', '', 'not json']) {
    const fixture = publishedFixture();
    try {
      const dir = checkout(fixture, fixture.head!);
      // A gh that answers the by-tag lookup with success and this body.
      const real = join(fixture.root, 'bin', 'gh');
      const wrapped = join(fixture.root, 'bin', 'gh-real');
      writeFileSync(wrapped, readFileSync(real, 'utf8'));
      chmodSync(wrapped, 0o755);
      writeFileSync(join(fixture.root, 'body'), body);
      writeFileSync(
        real,
        `#!/bin/sh\ncase "$*" in *releases/tags/*) cat ${JSON.stringify(join(fixture.root, 'body'))}; exit 0;; esac\nexec ${JSON.stringify(wrapped)} "$@"\n`,
      );
      const run = runCi(fixture, dir, { 'github.base_ref': 'main' });
      assert.equal(run.ok, false, body);
      assert.match(
        run.failed!.stderr,
        /could not determine whether release v0\.76\.7 is published: the API answered without a readable draft field — refusing to guess; next: look at the answer of the GitHub API for release v0\.76\.7, then re-run this job\n$/,
        body,
      );
    } finally {
      fixture.cleanup();
    }
  }
});

test('a budget or a poll interval that is not a whole number of seconds is refused before any lookup, with its next step', () => {
  for (const [name, value] of [
    ['PUBLICATION_WAIT_SECONDS', 'soon'],
    ['PUBLICATION_POLL_SECONDS', '1.5'],
    ['PUBLICATION_POLL_SECONDS', ''],
  ]) {
    const fixture = publishedFixture();
    try {
      const run = runCi(
        fixture,
        checkout(fixture, fixture.head!),
        { 'github.base_ref': 'main' },
        { [name]: value },
      );
      // An empty poll interval falls back to the default: only a set, non-numeric value is refused.
      if (value === '') {
        assert.ok(run.ok, run.failed?.stderr);
        continue;
      }
      assert.equal(run.ok, false, name);
      assert.match(
        run.failed!.stderr,
        new RegExp(
          `${name} must be a whole number of seconds, not '${value}'; next: correct it in the step that calls this script`,
        ),
      );
      assert.equal(releaseLookups(fixture), 0, name);
    } finally {
      fixture.cleanup();
    }
  }
});

test("only this repository's Version Packages pull request into main gets the 30-minute polling budget, compared exactly", () => {
  const cases: Array<[string, Record<string, string>, boolean]> = [
    ['the Version PR', {}, true],
    ['the same branch into develop', { 'github.base_ref': 'develop' }, false],
    [
      'a fork branch of that name',
      { 'github.event.pull_request.head.repo.full_name': 'someone/QaReN' },
      false,
    ],
    ['another branch', { 'github.head_ref': 'feature' }, false],
    // Actions compares strings without regard to case; the shell does not.
    ['the branch name in another case', { 'github.head_ref': 'Changeset-Release/main' }, false],
    ['a push', { 'github.event_name': 'push', 'github.head_ref': '' }, false],
  ];
  for (const [label, ctx, budget] of cases) {
    const fixture = publishingFixture(1);
    try {
      // The script compares against its base branch, so develop has to exist.
      git(
        fixture.root,
        '--git-dir',
        fixture.origin,
        'update-ref',
        'refs/heads/develop',
        fixture.base,
      );
      const clock = fakeClock(fixture);
      const run = runCi(fixture, checkout(fixture, fixture.head!), { ...VERSION_PR_RUN, ...ctx });
      assert.equal(run.ok, budget, label);
      // The step says which budget it runs with: this line is the control on a real pull request.
      const said = (run.ok ? stepStdout(run, CI_STEP) : run.failed!.stdout).split('\n')[0];
      assert.equal(said, `publication polling budget: ${budget ? 1800 : 0}s`, label);
      assert.equal(releaseLookups(fixture), budget ? 2 : 1, label);
      assert.deepEqual(clock.sleeps(), budget ? ['15'] : [], label);
    } finally {
      fixture.cleanup();
    }
  }
  // The four values reach the shell through the environment, never by interpolation.
  const step = steps(ci, 'core-tests').find((s) => s.name === CI_STEP)!;
  assert.deepEqual(
    Object.fromEntries(
      ['EVENT_NAME', 'BASE_REF', 'HEAD_REF', 'HEAD_REPO'].map((key) => [key, step.env![key]]),
    ),
    {
      EVENT_NAME: '${{ github.event_name }}',
      BASE_REF: '${{ github.base_ref }}',
      HEAD_REF: '${{ github.head_ref }}',
      HEAD_REPO: '${{ github.event.pull_request.head.repo.full_name }}',
    },
  );
  assert.doesNotMatch(step.run!, /\$\{\{/);
});

test('the release PR run asserts the public bytes of the version it advertises', () => {
  const fixture = publishedFixture();
  try {
    const run = runCi(fixture, checkout(fixture, fixture.head!), { 'github.base_ref': 'main' });
    assert.ok(run.ok, run.failed?.stderr);
    assert.match(
      stepStdout(run, CI_STEP),
      /public runner assets for v0\.76\.7 match the trust root/,
    );
  } finally {
    fixture.cleanup();
  }
});

test('before publication the release PR run fails on the missing release — the required check cannot pass early', () => {
  const fixture = createFixture({ prepared: true });
  try {
    const run = runCi(fixture, checkout(fixture, fixture.head!), { 'github.base_ref': 'main' });
    assert.equal(run.ok, false);
    assert.match(run.failed!.stderr, /release v0\.76\.7 is not published/);
  } finally {
    fixture.cleanup();
  }
});

test('an ordinary PR that keeps the base version and root stays offline', () => {
  const fixture = createFixture();
  try {
    const run = runCi(fixture, checkout(fixture, 'main'), { 'github.base_ref': 'main' });
    assert.ok(run.ok, run.failed?.stderr);
    assert.match(stepStdout(run, CI_STEP), /staying offline/);
    assert.deepEqual(ghCalls(fixture), []);
  } finally {
    fixture.cleanup();
  }
});

test('a manifest edit without a version bump still faces the public bytes', () => {
  const fixture = createFixture();
  try {
    const dir = checkout(fixture, 'main');
    for (const path of MANIFEST_PATHS)
      write(dir, path, manifestFor(ADVERTISED, 'edited-ios', 'old-android'));
    const run = runCi(fixture, dir, { 'github.base_ref': 'main' });
    assert.equal(run.ok, false);
    assert.match(run.failed!.stderr, /release v0\.76\.6 is not published/);
  } finally {
    fixture.cleanup();
  }
});

test('the push of the merged version to main is asserted against the previous head', () => {
  const fixture = publishedFixture();
  try {
    const run = runCi(fixture, checkout(fixture, fixture.head!), {
      'github.event.before': fixture.base,
    });
    assert.ok(run.ok, run.failed?.stderr);
    assert.ok(ghCalls(fixture).some((c) => c.startsWith('release download')));
  } finally {
    fixture.cleanup();
  }
});

test('a failed asset transfer fails as itself, never as a missing or divergent public byte', () => {
  const fixture = publishedFixture();
  try {
    const run = runCi(
      fixture,
      checkout(fixture, fixture.head!),
      { 'github.base_ref': 'main' },
      { GH_STUB_FAIL: 'release download' },
    );
    assert.equal(run.ok, false);
    assert.match(run.failed!.stderr, /a failed transfer is not divergence/);
    assert.doesNotMatch(run.failed!.stderr, /carries no|!= trust root/);
  } finally {
    fixture.cleanup();
  }
});

test('a stale root, tampered bytes, a wrong length, a missing zip, a draft or a divergent manifest asset all fail', () => {
  const cases: Array<[string, (f: Fixture) => void, RegExp]> = [
    [
      'tampered',
      (f) => writeFileSync(f.gh.assetPath(TAG, IOS_ZIP), 'tampered-bytes-same-len'),
      /public sha256 .* != trust root/,
    ],
    [
      'length',
      (f) => writeFileSync(f.gh.assetPath(TAG, ANDROID_ZIP), ANDROID_BYTES + 'x'),
      /public sha256|public length/,
    ],
    [
      'missing',
      (f) => {
        const s = f.gh.state();
        delete s.releases[TAG].assets[ANDROID_ZIP];
        writeFileSync(join(f.root, 'gh-state', 'state.json'), JSON.stringify(s));
      },
      /carries no qaren-android-runner/,
    ],
    [
      'draft',
      (f) => {
        const s = f.gh.state();
        s.releases[TAG].draft = true;
        writeFileSync(join(f.root, 'gh-state', 'state.json'), JSON.stringify(s));
      },
      /not published/,
    ],
    [
      'manifest',
      (f) => writeFileSync(f.gh.assetPath(TAG, 'runner-manifest.json'), manifestFor(VERSION, 'x')),
      /differs from the trust root/,
    ],
    [
      'tarball',
      (f) => writeFileSync(f.gh.assetPath(TAG, QAREN_ARM64_TGZ), 'tampered-arm64-tarball-xx'),
      /qaren-0\.76\.7-darwin-arm64\.tar\.gz: public sha256 .* != trust root/,
    ],
    [
      'missing tarball',
      (f) => {
        const s = f.gh.state();
        delete s.releases[TAG].assets[QAREN_ARM64_TGZ];
        writeFileSync(join(f.root, 'gh-state', 'state.json'), JSON.stringify(s));
      },
      /carries no qaren-0\.76\.7-darwin-arm64\.tar\.gz/,
    ],
  ];
  for (const [label, mutate, expected] of cases) {
    const fixture = publishedFixture();
    try {
      mutate(fixture);
      const run = runCi(fixture, checkout(fixture, fixture.head!), { 'github.base_ref': 'main' });
      assert.equal(run.ok, false, label);
      assert.match(run.failed!.stderr, expected, label);
      assert.ok(
        !ghCalls(fixture).some((c) => c.startsWith('release upload')),
        `${label}: CI never writes`,
      );
    } finally {
      fixture.cleanup();
    }
  }
  const divergentCopy = createFixture({ prepared: true });
  try {
    const dir = checkout(divergentCopy, divergentCopy.head!);
    write(dir, 'packages/qaren-plugin/runner-manifest.json', manifestFor(VERSION, 'other-ios'));
    const run = runCi(divergentCopy, dir, { 'github.base_ref': 'main' });
    assert.equal(run.ok, false);
    assert.match(run.failed!.stderr, /qaren-plugin\/runner-manifest\.json is missing or differs/);
  } finally {
    divergentCopy.cleanup();
  }
  const stale = createFixture({ prepared: true });
  try {
    const dir = checkout(stale, stale.head!);
    for (const path of MANIFEST_PATHS) write(dir, path, manifestFor(ADVERTISED));
    const run = runCi(stale, dir, { 'github.base_ref': 'main' });
    assert.equal(run.ok, false);
    assert.match(
      run.failed!.stderr,
      /vouches for v0\.76\.6 while plugin\.json advertises v0\.76\.7/,
    );
  } finally {
    stale.cleanup();
  }
});

// --- the sweep: verify, repair only a missing manifest asset ---

const SWEEP_STEP =
  "Public runner assets match main's trust root (repair a missing manifest asset only)";

function runSweep(fixture: Fixture) {
  return runJobSteps({
    workflow: sweepWorkflow,
    jobId: 'sweep',
    cwd: checkout(fixture, fixture.head!),
    ctx: { 'secrets.GITHUB_TOKEN': 'stub-token', 'github.repository': REPO },
    env: baseEnv(fixture),
    only: [SWEEP_STEP],
  });
}

test('the sweep re-attaches a missing manifest asset from the trust root and never touches a zip', () => {
  const fixture = publishedFixture();
  try {
    const state = fixture.gh.state();
    delete state.releases[TAG].assets['runner-manifest.json'];
    rmSync(fixture.gh.assetPath(TAG, 'runner-manifest.json'));
    writeFileSync(join(fixture.root, 'gh-state', 'state.json'), JSON.stringify(state));
    const run = runSweep(fixture);
    assert.ok(run.ok, run.failed?.stderr);
    assert.match(stepStdout(run, SWEEP_STEP), /re-attached the missing runner-manifest\.json/);
    assert.equal(
      readFileSync(fixture.gh.assetPath(TAG, 'runner-manifest.json'), 'utf8'),
      manifestFor(),
    );
    const uploads = ghCalls(fixture).filter((c) => c.startsWith('release upload'));
    assert.equal(uploads.length, 1);
    assert.ok(!uploads[0].includes('.zip') && !uploads[0].includes('--clobber'));
  } finally {
    fixture.cleanup();
  }
});

test('the sweep fails on divergent public bytes instead of rebuilding or replacing them', () => {
  const fixture = publishedFixture();
  try {
    writeFileSync(fixture.gh.assetPath(TAG, IOS_ZIP), 'rebuilt-by-someone-else');
    const run = runSweep(fixture);
    assert.equal(run.ok, false);
    assert.match(run.failed!.stderr, /public sha256 .* != trust root/);
    assert.ok(!ghCalls(fixture).some((c) => /^release (upload|create|edit|delete)/.test(c)));
  } finally {
    fixture.cleanup();
  }
});

// --- the producer ---

test('the producer refuses anything but a full candidate SHA before checking out', () => {
  for (const jobId of ['build-ios', 'build-android', 'build-qaren']) {
    for (const [ref, ok] of [
      [SHA_A, true],
      ['main', false],
      ['', false],
      [SHA_A.slice(0, 12), false],
      ['refs/heads/main', false],
    ] as const) {
      const run = runJobSteps({
        workflow: artifacts,
        jobId,
        cwd: repoRoot,
        ctx: {
          'inputs.ref': ref,
          'inputs.android-candidate-run-id': '',
          'inputs.android-candidate-artifact-id': '',
          'inputs.android-candidate-commit': '',
        },
        env: {},
        only: ['Refuse anything but a full candidate SHA'],
      });
      assert.equal(run.ok, ok, `${jobId} ref='${ref}'`);
    }
  }
  for (const [run, artifact, commit, ok] of [
    ['', '', '', true],
    ['123', '456', SHA_B, true],
    ['123', '', SHA_B, false],
    ['', '456', SHA_B, false],
    ['123', '456', '', false],
    ['', '', SHA_B, false],
    ['123', '456', SHA_B.slice(0, 12), false],
    ['123', '456', 'develop', false],
    ['123', '456', SHA_B.toUpperCase(), false],
    ['latest', '456', SHA_B, false],
    ['123', '45 6', SHA_B, false],
  ] as const) {
    const result = runJobSteps({
      workflow: artifacts,
      jobId: 'build-android',
      cwd: repoRoot,
      ctx: {
        'inputs.ref': SHA_A,
        'inputs.android-candidate-run-id': run,
        'inputs.android-candidate-artifact-id': artifact,
        'inputs.android-candidate-commit': commit,
      },
      env: {},
      only: ['Refuse anything but a full candidate SHA'],
    });
    assert.equal(result.ok, ok, `candidate run='${run}' artifact='${artifact}' commit='${commit}'`);
  }
});

// --- the Android runner handoff: candidate promotion and the Android-only consumer ---

const CANDIDATE_VERSION = '2.4.0-dev.0123456789ab';
const PROMOTE_STEP = "Promote the candidate pair only if it is this tree's exact distribution pair";
const RUNTIME_MANIFEST_STEP = "Runtime runner manifest from this run's runner zips";

// A git checkout holding the two handoff scripts and an Android runner tree, like the producer's.
function androidProducerRepo(): {
  root: string;
  head: string;
  tree: string;
  producer: string;
  cleanup: () => void;
} {
  const root = mkdtempSync(join(tmpdir(), 'android-handoff-repo-'));
  mkdirSync(join(root, 'scripts'));
  for (const script of ['android-runner-handoff.ts', 'build-runner-manifest.mts']) {
    copyFileSync(join(repoRoot, 'scripts', script), join(root, 'scripts', script));
  }
  mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
  copyFileSync(
    join(repoRoot, '.github', 'workflows', 'runner-artifacts.yml'),
    join(root, '.github', 'workflows', 'runner-artifacts.yml'),
  );
  mkdirSync(join(root, 'packages', 'qaren-android-runner'), { recursive: true });
  writeFileSync(join(root, 'packages', 'qaren-android-runner', 'build.gradle.kts'), '// runner\n');
  git(root, 'init', '-q');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'fixture');
  return {
    root,
    head: git(root, 'rev-parse', 'HEAD').trim(),
    tree: git(root, 'rev-parse', 'HEAD:packages/qaren-android-runner').trim(),
    producer: git(root, 'rev-parse', 'HEAD:.github/workflows/runner-artifacts.yml').trim(),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function retainedAndroidPair(
  dir: string,
  opts: { runId: string; commit: string; tree: string; producer: string },
) {
  mkdirSync(dir, { recursive: true });
  const zip = join(dir, `qaren-android-runner-${CANDIDATE_VERSION}.zip`);
  writeFileSync(join(dir, 'app-debug.apk'), 'candidate app');
  writeFileSync(join(dir, 'app-debug-androidTest.apk'), 'candidate test');
  execFileSync('zip', [
    '-q',
    '-j',
    zip,
    join(dir, 'app-debug.apk'),
    join(dir, 'app-debug-androidTest.apk'),
  ]);
  rmSync(join(dir, 'app-debug.apk'));
  rmSync(join(dir, 'app-debug-androidTest.apk'));
  const sidecar = writeSidecar({
    zip,
    version: CANDIDATE_VERSION,
    signerSha256: 'c'.repeat(64),
    ...opts,
  });
  writeFileSync(join(dir, 'android-runner-sidecar.json'), JSON.stringify(sidecar));
  return { zip, sidecar };
}

test("a release promotes only the named candidate pair built from its own Android tree at its run's head commit, else builds it", () => {
  const repo = androidProducerRepo();
  const runnerTemp = mkdtempSync(join(tmpdir(), 'android-handoff-temp-'));
  try {
    const promote = (runId: string, commit = SHA_A) =>
      runJobSteps({
        workflow: artifacts,
        jobId: 'build-android',
        cwd: repo.root,
        ctx: {
          'inputs.android-candidate-run-id': runId,
          'inputs.android-candidate-commit': commit,
        },
        env: { RUNNER_TEMP: runnerTemp },
        only: [PROMOTE_STEP],
      });
    const appApk = join(repo.root, artifacts.jobs['build-android'].env!.APP);
    const testApk = join(repo.root, artifacts.jobs['build-android'].env!.TEST);
    const candidate = join(runnerTemp, 'candidate');
    const notPromoted = (run: ReturnType<typeof promote>, why: string) => {
      assert.ok(run.ok, run.failed?.stderr);
      assert.equal(run.outputs.promote['promoted-from'], undefined, why);
      assert.match(stepStdout(run, PROMOTE_STEP), /building the release pair/, why);
      assert.equal(existsSync(appApk), false, why);
    };

    retainedAndroidPair(candidate, {
      runId: '777',
      commit: SHA_A,
      tree: 'f'.repeat(40),
      producer: repo.producer,
    });
    notPromoted(promote('777'), 'another tree is never promoted');

    rmSync(candidate, { recursive: true, force: true });
    retainedAndroidPair(candidate, {
      runId: '777',
      commit: SHA_A,
      tree: repo.tree,
      producer: 'e'.repeat(40),
    });
    notPromoted(promote('777'), 'another producer workflow is never promoted');

    rmSync(candidate, { recursive: true, force: true });
    retainedAndroidPair(candidate, {
      runId: '777',
      commit: SHA_A,
      tree: repo.tree,
      producer: repo.producer,
    });
    notPromoted(promote('778'), 'another run is never promoted');
    notPromoted(
      promote('777', SHA_B),
      "a pair whose recorded source commit is not the run's head commit is never promoted",
    );

    const run = promote('777');
    assert.ok(run.ok, run.failed?.stderr);
    assert.equal(run.outputs.promote['promoted-from'], '777');
    assert.equal(readFileSync(appApk, 'utf8'), 'candidate app');
    assert.equal(readFileSync(testApk, 'utf8'), 'candidate test');

    rmSync(join(candidate, 'android-runner-sidecar.json'));
    rmSync(appApk);
    notPromoted(promote('777'), 'no sidecar, no promotion');
  } finally {
    repo.cleanup();
    rmSync(runnerTemp, { recursive: true, force: true });
  }
});

test("an Android-only candidate's tarball manifest names this run's verified Android pair and no iOS runner", () => {
  const repo = androidProducerRepo();
  const runnerTemp = mkdtempSync(join(tmpdir(), 'android-handoff-temp-'));
  try {
    const { sidecar } = retainedAndroidPair(join(repo.root, 'handoff'), {
      runId: '4242',
      commit: repo.head,
      tree: repo.tree,
      producer: repo.producer,
    });
    const consume = (runId: string, tree = repo.tree) =>
      runJobSteps({
        workflow: artifacts,
        jobId: 'build-qaren',
        cwd: repo.root,
        ctx: {
          'inputs.version': CANDIDATE_VERSION,
          'inputs.ref': repo.head,
          'inputs.include-ios': 'false',
          'github.run_id': runId,
          'needs.build-ios.outputs.sha256': '',
          'needs.build-ios.outputs.bytes': '',
          'needs.build-android.outputs.sha256': sidecar.zip.sha256,
          'needs.build-android.outputs.bytes': String(sidecar.zip.bytes),
          'needs.build-android.outputs.tree': tree,
        },
        env: { RUNNER_TEMP: runnerTemp },
        only: [RUNTIME_MANIFEST_STEP],
      });
    assert.equal(consume('4243').ok, false, "another run's sidecar is refused");
    assert.equal(consume('4242', 'f'.repeat(40)).ok, false, 'another tree is refused');
    const run = consume('4242');
    assert.ok(run.ok, run.failed?.stderr);
    const manifest = JSON.parse(
      readFileSync(join(runnerTemp, 'runtime-runner-manifest.json'), 'utf8'),
    );
    assert.deepEqual(manifest, {
      version: CANDIDATE_VERSION,
      assets: { ios: [], android: [sidecar.zip] },
    });
  } finally {
    repo.cleanup();
    rmSync(runnerTemp, { recursive: true, force: true });
  }
});

const CANDIDATE_SEARCH_STEP =
  "Find a retained Android runner candidate built from the candidate's runner tree";

test("a release picks the newest unexpired develop-push attempt for its pinned commit's runner tree, or none", () => {
  const repo = androidProducerRepo();
  const root = mkdtempSync(join(tmpdir(), 'android-candidate-search-'));
  const attempt = (n: number) => `qaren-android-runner-tree-${repo.tree}-attempt-${n}`;
  // A run of the candidate workflow as the REST API reports it: by default a successful develop push.
  const pushed = (id: number, overrides: Partial<GhDispatchedRun> = {}): GhDispatchedRun => ({
    id,
    path: '.github/workflows/android-runner-candidate.yml',
    head_branch: 'develop',
    head_sha: `${String(id).padStart(3, '0')}${'d'.repeat(37)}`,
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    ...overrides,
  });
  const artifact = (id: number, name: string, created_at: string, expired = false) => ({
    id,
    name,
    expired,
    created_at,
  });
  const search = (runIds: number[]) => {
    const all = [
      pushed(100),
      pushed(101),
      pushed(102),
      pushed(103, { conclusion: 'failure' }),
      pushed(104, { head_branch: 'feature' }),
      pushed(105, { event: 'workflow_dispatch' }),
    ];
    const gh = installGhStub(join(root, String(runIds.join('-'))), {
      workflowRuns: {
        'android-runner-candidate.yml': all.filter((run) => runIds.includes(run.id)),
      },
      artifacts: {
        '100': [artifact(1001, attempt(1), '2026-12-01T00:00:00Z')],
        '101': [
          artifact(1012, attempt(2), '2026-12-02T02:00:00Z'),
          artifact(1011, attempt(1), '2026-12-02T01:00:00Z'),
        ],
        '102': [
          artifact(1021, attempt(1), '2026-12-03T00:00:00Z', true),
          artifact(
            1022,
            `qaren-android-runner-tree-${'f'.repeat(40)}-attempt-1`,
            '2026-12-03T01:00:00Z',
          ),
        ],
        '103': [artifact(1031, attempt(1), '2026-12-04T00:00:00Z')],
        '104': [artifact(1041, attempt(1), '2026-12-05T00:00:00Z')],
        '105': [artifact(1051, attempt(1), '2026-12-06T00:00:00Z')],
      },
    });
    return runJobSteps({
      workflow: release,
      jobId: 'version',
      cwd: repo.root,
      ctx: {
        'secrets.GITHUB_TOKEN': 'stub-token',
        'github.repository': REPO,
        'steps.candidate.outputs.sha': repo.head,
      },
      env: gh.env,
      only: [CANDIDATE_SEARCH_STEP],
    });
  };
  try {
    const found = search([100, 101, 102, 103, 104, 105]);
    assert.ok(found.ok, found.failed?.stderr);
    assert.deepEqual(found.outputs['android-candidate'], {
      'run-id': '101',
      'artifact-id': '1012',
      commit: `101${'d'.repeat(37)}`,
    });
    const none = search([102, 103, 104, 105]);
    assert.ok(none.ok, none.failed?.stderr);
    assert.deepEqual(none.outputs['android-candidate'], {});
  } finally {
    repo.cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a release hands prepare only the exact candidate IDs it found; the candidate workflow is an Android producer of qualifying develop pushes', () => {
  assert.deepEqual(release.jobs.version.permissions, {
    contents: 'write',
    'pull-requests': 'write',
    actions: 'read',
  });
  const search = steps(release, 'version').find((s) => s.id === 'android-candidate');
  assert.equal(search?.if, 'steps.candidate.outputs.sha');
  assert.deepEqual((release.jobs.prepare as unknown as { with: Record<string, string> }).with, {
    ref: '${{ needs.version.outputs.candidate-sha }}',
    version: '${{ needs.version.outputs.version }}',
    'android-candidate-run-id': '${{ needs.version.outputs.android-candidate-run-id }}',
    'android-candidate-artifact-id': '${{ needs.version.outputs.android-candidate-artifact-id }}',
    'android-candidate-commit': '${{ needs.version.outputs.android-candidate-commit }}',
  });
  const candidate = loadWorkflow(
    join(repoRoot, '.github', 'workflows', 'android-runner-candidate.yml'),
  );
  assert.deepEqual((candidate as unknown as { on: unknown }).on, {
    push: {
      branches: ['develop'],
      paths: [
        'packages/qaren-android-runner/**',
        '.github/workflows/android-runner-candidate.yml',
        '.github/workflows/runner-artifacts.yml',
        'scripts/android-runner-handoff.ts',
      ],
    },
  });
  assert.deepEqual((candidate as unknown as { permissions: unknown }).permissions, {
    contents: 'read',
  });
  const build = candidate.jobs.build as unknown as {
    uses: string;
    permissions: unknown;
    with: Record<string, unknown>;
  };
  assert.equal(build.uses, './.github/workflows/runner-artifacts.yml');
  assert.deepEqual(build.permissions, { contents: 'read', actions: 'read' });
  assert.equal(build.with['include-ios'], false);
  assert.equal(build.with.ref, '${{ github.sha }}');
  const admit = (ctx: Record<string, string>) =>
    runJobSteps({
      workflow: candidate,
      jobId: 'verify',
      cwd: repoRoot,
      ctx: {
        'github.event_name': 'push',
        'github.repository': REPO,
        'github.ref': 'refs/heads/develop',
        'github.event.deleted': 'false',
        'github.sha': SHA_A,
        ...ctx,
      },
      env: {},
      only: ['Refuse anything but a live develop push in this repository'],
    });
  const ok = admit({});
  assert.ok(ok.ok, ok.failed?.stderr);
  for (const [ctx, why] of [
    [{ 'github.event_name': 'workflow_dispatch' }, 'a dispatch builds nothing'],
    [{ 'github.event_name': 'pull_request' }, 'a pull request builds nothing'],
    [{ 'github.ref': 'refs/heads/main' }, 'a push to main builds nothing'],
    [{ 'github.ref': 'refs/tags/v2.4.0' }, 'a tag push builds nothing'],
    [{ 'github.repository': 'someone/fork' }, "a fork's develop builds nothing"],
    [{ 'github.event.deleted': 'true' }, 'a branch deletion builds nothing'],
    [{ 'github.sha': SHA_A.slice(0, 12) }, 'only a full commit SHA is built'],
  ] as const) {
    assert.equal(admit(ctx).ok, false, why);
  }
});

test('the candidate workflow names its build by the release version and the pushed commit it checked out', () => {
  const candidate = loadWorkflow(
    join(repoRoot, '.github', 'workflows', 'android-runner-candidate.yml'),
  );
  const derive = (sha: string) =>
    runJobSteps({
      workflow: candidate,
      jobId: 'verify',
      cwd: repoRoot,
      ctx: { 'github.sha': sha },
      env: {},
      only: ['Derive the candidate version from the pushed commit'],
    });
  const head = git(repoRoot, 'rev-parse', 'HEAD').trim();
  const run = derive(head);
  assert.ok(run.ok, run.failed?.stderr);
  const release = JSON.parse(
    readFileSync(
      join(repoRoot, 'packages', 'qaren-plugin', '.claude-plugin', 'plugin.json'),
      'utf8',
    ),
  ).version;
  assert.deepEqual(run.outputs.candidate, {
    version: `${release}-dev.${head.slice(0, 12)}`,
  });
  const other = head === SHA_A ? 'b'.repeat(40) : SHA_A;
  assert.equal(derive(other).ok, false, 'a checkout that is not the pushed commit builds nothing');
});

// --- structure pinned across both workflows ---

// Global options never hide a subcommand: `git -c k=v push` and
// `gh -R owner/repo pr merge` match the same as their bare spellings.
function withoutGlobalOptions(tokens: string[]): string[] {
  const out = [...tokens];
  if (out[0] === 'git') {
    while (out.length > 1 && out[1].startsWith('-')) {
      out.splice(
        1,
        out[1].startsWith('--') && out[1].includes('=')
          ? 1
          : /^-(c|C)$|^--(git-dir|work-tree|namespace)$/.test(out[1])
            ? 2
            : 1,
      );
    }
  } else if (out[0] === 'gh') {
    while (out.length > 1 && out[1].startsWith('-')) {
      out.splice(1, /^(-R|--repo)$/.test(out[1]) ? 2 : 1);
    }
  }
  return out;
}

function everyRun(workflow: Workflow): Array<{ jobId: string; step: WorkflowStep }> {
  return Object.entries(workflow.jobs).flatMap(([jobId, job]) =>
    (job.steps ?? []).flatMap((step) => (step.run ? [{ jobId, step }] : [])),
  );
}

test('the producer is a read-only callable: no release writes, no branch pushes, no persisted credential', () => {
  // actions: read only lets build-android download a named candidate artifact from another run.
  assert.deepEqual(artifacts.permissions, { contents: 'read', actions: 'read' });
  // GitHub validates a called workflow's nested-job permissions against the
  // CALLING job at run startup and ignores the nested `if:`, so any job here
  // asking for more than the caller's contents: read rejects every release run.
  assert.deepEqual(
    Object.fromEntries(Object.entries(artifacts.jobs).map(([id, job]) => [id, job.permissions])),
    { 'build-ios': undefined, 'build-android': undefined, 'build-qaren': undefined },
  );
  for (const jobId of ['build-ios', 'build-android', 'build-qaren']) {
    const job = artifacts.jobs[jobId];
    const checkoutStep = (job.steps ?? []).find((s) => s.uses?.startsWith('actions/checkout@'));
    assert.equal(checkoutStep?.with?.ref, '${{ inputs.ref }}');
    assert.equal(String(checkoutStep?.with?.['persist-credentials']), 'false');
    for (const step of job.steps ?? []) {
      if (!step.run) continue;
      for (const tokens of shellCommands(step.run).map(withoutGlobalOptions)) {
        assert.notEqual(tokens[0], 'gh', `${jobId}: ${tokens.join(' ')}`);
        assert.ok(!(tokens[0] === 'git' && tokens[1] === 'push'), `${jobId}: ${tokens.join(' ')}`);
      }
    }
  }
  const on = (artifacts as unknown as { on: Record<string, unknown> }).on;
  assert.deepEqual(Object.keys(on), ['workflow_call'], 'callable only: no mutable-main builds');
  const sweepOn = (sweepWorkflow as unknown as { on: Record<string, unknown> }).on;
  assert.deepEqual(Object.keys(sweepOn).sort(), ['schedule', 'workflow_dispatch']);
  assert.deepEqual(sweepWorkflow.permissions, { contents: 'read' });
  assert.deepEqual(sweepWorkflow.jobs.sweep.permissions, { contents: 'write' });
  assert.match(String(sweepWorkflow.jobs.sweep.if), /github\.ref == 'refs\/heads\/main'/);
  const sweepCheckout = (sweepWorkflow.jobs.sweep.steps ?? []).find((s) =>
    s.uses?.startsWith('actions/checkout@'),
  );
  assert.equal(sweepCheckout?.with?.ref, 'main');
  assert.equal(String(sweepCheckout?.with?.['persist-credentials']), 'false');
});

test('no step in either workflow clobbers a release asset, arms auto-merge or pushes main', () => {
  for (const workflow of [release, artifacts, sweepWorkflow]) {
    for (const { jobId, step } of everyRun(workflow)) {
      for (const tokens of shellCommands(step.run!).map(withoutGlobalOptions)) {
        const line = tokens.join(' ');
        assert.ok(!tokens.includes('--clobber'), `${jobId}: ${line}`);
        assert.ok(
          !(
            tokens[0] === 'gh' &&
            tokens[1] === 'pr' &&
            tokens[2] === 'merge' &&
            tokens.includes('--auto')
          ),
          `${jobId}: ${line}`,
        );
        if (tokens[0] === 'git' && tokens[1] === 'push') {
          assert.ok(
            tokens.some((t) => t.startsWith('HEAD:refs/heads/changeset-release/main')),
            `${jobId}: ${line}`,
          );
          assert.ok(
            tokens.some((t) =>
              t.startsWith('--force-with-lease=refs/heads/changeset-release/main:'),
            ),
            `${jobId}: ${line}`,
          );
        }
      }
    }
  }
});

test('the release transaction is ordered: prepare -> finalize -> validate -> publish -> merge, merge by exact head', () => {
  assert.equal(release.jobs.prepare.needs, 'version');
  assert.equal(
    (release.jobs.prepare as unknown as { uses: string }).uses,
    './.github/workflows/runner-artifacts.yml',
  );
  assert.deepEqual(release.jobs.prepare.permissions, { contents: 'read', actions: 'read' });
  for (const [id, job] of Object.entries(artifacts.jobs)) {
    for (const [scope, level] of Object.entries(job.permissions ?? {})) {
      assert.ok(
        scope === 'contents' && level !== 'write',
        `nested job "${id}" requests ${scope}: ${level}, exceeding prepare's contents: read`,
      );
    }
  }
  assert.deepEqual(release.jobs.finalize.needs, ['version', 'prepare']);
  assert.deepEqual(release.jobs.validate.needs, ['version', 'prepare', 'finalize']);
  assert.deepEqual(release.jobs.publish.needs, ['version', 'prepare', 'finalize', 'validate']);
  assert.deepEqual(release.jobs.merge.needs, ['version', 'finalize', 'publish']);
  assert.match(String(release.jobs.publish.if), /needs\.validate\.result == 'success'/);
  assert.match(String(release.jobs.merge.if), /needs\.publish\.result == 'success'/);
  const mergeStep = steps(release, 'merge').find((s) => s.name === 'Merge exactly the candidate');
  assert.ok(
    shellCommands(mergeStep!.run!).some(
      (t) =>
        t[0] === 'gh' && t[1] === 'pr' && t[2] === 'merge' && t.includes('--match-head-commit'),
    ),
  );
  const artifactSteps = [...steps(release, 'finalize'), ...steps(release, 'publish')].filter((s) =>
    s.uses?.startsWith('actions/download-artifact@'),
  );
  assert.equal(artifactSteps.length, 2);
  const expectedIds = {
    'ios-artifact-id': '101',
    'android-artifact-id': '102',
    'qaren-darwin-arm64-artifact-id': '103',
  };
  const producerIds = {
    'jobs.build-ios.outputs.artifact-id': expectedIds['ios-artifact-id'],
    'jobs.build-android.outputs.artifact-id': expectedIds['android-artifact-id'],
    'jobs.build-qaren.outputs.darwin-arm64-artifact-id':
      expectedIds['qaren-darwin-arm64-artifact-id'],
  };
  const exposedOutputs = (
    artifacts as unknown as {
      on: { workflow_call: { outputs: Record<string, { value: string }> } };
    }
  ).on.workflow_call.outputs;
  const prepareOutputs = Object.fromEntries(
    Object.entries(expectedIds).map(([name, id]) => {
      assert.ok(exposedOutputs[name], `producer must expose ${name}`);
      const resolved = resolveExpressions(exposedOutputs[name].value, producerIds);
      assert.equal(resolved, id, `producer output ${name}`);
      return [`needs.prepare.outputs.${name}`, resolved];
    }),
  );
  for (const step of artifactSteps) {
    const ids = resolveExpressions(String(step.with?.['artifact-ids']), prepareOutputs)
      .split(',')
      .map((id) => id.trim());
    assert.deepEqual(new Set(ids), new Set(Object.values(expectedIds)));
  }
  for (const name of [RETIRE_STEP]) {
    assert.equal(
      steps(release, 'publish').find((s) => s.name === name)?.if,
      "steps.decide.outputs.action == 'replace-draft'",
    );
  }
  for (const name of [STAGE_STEP, PUBLISH_STEP]) {
    assert.equal(
      steps(release, 'publish').find((s) => s.name === name)?.if,
      "steps.decide.outputs.action == 'publish' || steps.decide.outputs.action == 'replace-draft'",
    );
  }
  assert.equal(
    steps(release, 'publish').find((s) => s.name === READBACK_STEP)?.if,
    undefined,
    'read-back runs on every path',
  );
  assert.ok(stepNames(release, 'version').includes(PENDING_STEP));
  const changesets = steps(release, 'version').find((s) =>
    s.uses?.startsWith('changesets/action@'),
  );
  assert.equal(changesets?.if, "steps.pending.outputs.resume != 'true'");
});

test('the release App token is optional, pinned, minimal, and used for exactly the two writes that start CI', () => {
  const APP_TOKEN_ACTION =
    'actions/create-github-app-token@f418cff399f7aef4c2f0ad47e25ca7a6abbdd6fc';
  const expected: Record<string, Record<string, string>> = {
    finalize: { 'permission-contents': 'write' },
    'sync-develop': { 'permission-contents': 'read', 'permission-pull-requests': 'write' },
  };
  for (const [jobId, job] of Object.entries(release.jobs)) {
    const minted = (job.steps ?? []).filter((s) =>
      s.uses?.startsWith('actions/create-github-app-token@'),
    );
    if (!(jobId in expected)) {
      assert.equal(minted.length, 0, `${jobId} must not mint the release App token`);
      continue;
    }
    assert.equal(minted.length, 1, jobId);
    const [mint] = minted;
    assert.equal(mint.uses, APP_TOKEN_ACTION);
    assert.equal(mint.id, 'app-token');
    // Not configured: skipped. Configured but unusable: the job goes on with GITHUB_TOKEN.
    assert.equal(mint.if, "${{ vars.RELEASE_APP_CLIENT_ID != '' }}");
    assert.equal((mint as unknown as Record<string, unknown>)['continue-on-error'], true);
    assert.deepEqual(mint.with, {
      'client-id': '${{ vars.RELEASE_APP_CLIENT_ID }}',
      'private-key': '${{ secrets.RELEASE_APP_PRIVATE_KEY }}',
      ...expected[jobId],
    });
  }
  // finalize: the checkout that precedes the push of H persists the App token for it.
  const finalizeSteps = steps(release, 'finalize');
  const checkoutAt = finalizeSteps.findIndex((s) => s.uses?.startsWith('actions/checkout@'));
  assert.ok(finalizeSteps.findIndex((s) => s.id === 'app-token') < checkoutAt);
  assert.deepEqual(finalizeSteps[checkoutAt].with, {
    ref: '${{ needs.version.outputs.candidate-sha }}',
    token: `\${{ ${APP_TOKEN_OR_GITHUB_EXPR} }}`,
  });
  // sync-develop: the token is minted before the step that opens the pull request,
  // and only `gh pr create` runs as the App.
  const syncSteps = steps(release, 'sync-develop');
  assert.ok(
    syncSteps.findIndex((s) => s.id === 'app-token') < syncSteps.findIndex((s) => s.id === 'open'),
  );
  const open = steps(release, 'sync-develop').find((s) => s.id === 'open')!;
  assert.deepEqual(open.env, { SYNC_PR_TOKEN: `\${{ ${SYNC_PR_TOKEN_EXPR} }}` });
  const everyLine = steps(release, 'sync-develop').flatMap((s) =>
    s.run ? executableLines(s.run) : [],
  );
  const withAppToken = everyLine.filter((line) => line.includes('SYNC_PR_TOKEN'));
  assert.equal(withAppToken.length, 1);
  assert.match(
    withAppToken[0],
    /GH_TOKEN="\$\{?SYNC_PR_TOKEN:-\$GH_TOKEN\}?" gh pr create --head main --base develop/,
  );
  // Nothing else in any workflow sees the key or the token, and no step prints either.
  const text = readFileSync(join(repoRoot, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.equal(text.match(/secrets\.RELEASE_APP_PRIVATE_KEY/g)?.length, 2);
  // The token itself is read by the checkout and by SYNC_PR_TOKEN only; the two
  // warning steps test it for emptiness without receiving it.
  assert.equal(text.match(/steps\.app-token\.outputs\.token \|\|/g)?.length, 2);
  assert.equal(text.match(/steps\.app-token\.outputs\.token != ''/g)?.length, 2);
  assert.equal(text.match(/steps\.app-token\.outputs\.token/g)?.length, 4);
  for (const { jobId, step } of everyRun(release)) {
    assert.doesNotMatch(step.run!, /echo[^\n]*SYNC_PR_TOKEN|printf[^\n]*SYNC_PR_TOKEN/, jobId);
  }
  for (const name of ['ci.yml', 'runner-artifacts.yml', 'runner-artifacts-sweep.yml']) {
    assert.doesNotMatch(
      readFileSync(join(repoRoot, '.github', 'workflows', name), 'utf8'),
      /RELEASE_APP|app-token/,
      name,
    );
  }
  // The two waits only read: checks and the run listing. No job may write Actions or checks.
  for (const jobId of ['merge', 'sync-develop']) {
    assert.deepEqual(release.jobs[jobId].permissions, {
      actions: 'read',
      checks: 'read',
      contents: 'write',
      'pull-requests': 'write',
    });
  }
  for (const [jobId, job] of Object.entries(release.jobs)) {
    assert.notEqual(job.permissions?.actions, 'write', jobId);
    assert.notEqual(job.permissions?.checks, 'write', jobId);
  }
});

test("each refusal of the two waits ends with its keep rule and says exactly the reviewed next steps, and both merges stay on the job's GITHUB_TOKEN", () => {
  for (const jobId of ['merge', 'sync-develop']) {
    assert.equal(release.jobs[jobId].env!.GH_TOKEN, '${{ secrets.GITHUB_TOKEN }}');
    for (const step of steps(release, jobId)) {
      // No step may swap the credential, by its environment or inline in front of a merge.
      assert.equal(step.env?.GH_TOKEN, undefined, `${jobId}: ${step.name}`);
      if (!step.run) continue;
      assert.doesNotMatch(step.run, /reopen/i, `${jobId}: ${step.name}`);
      for (const line of executableLines(step.run)) {
        if (/gh pr merge/.test(line)) assert.doesNotMatch(line, /GH_TOKEN=/, `${jobId}: ${line}`);
      }
    }
  }
  assert.match(String(release.jobs.merge.env!.KEEP), KEEP_VERSION_PR);
  // What a person is told to do is fixed text: changing it is a reviewed change of this list.
  const APPROVE =
    'open $PR_URL. If it offers \\"Approve workflows to run\\", select it, wait until its checks are green, then re-run this workflow\'s failed jobs. If it offers no approval, re-run this workflow\'s failed jobs once and, if nothing changes, report the pull request, $HEAD and this run. A fresh release needs no approval once the release App is configured and mints its token (PREREQUISITES in release.yml).';
  const PENDING =
    'open $PR_URL. If it offers \\"Approve workflows to run\\", select it; if its CI run is still running, wait for it; then re-run this workflow\'s failed jobs. If it shows no CI run at all, re-run this workflow\'s failed jobs once and, if nothing changes, report the pull request, $HEAD and this run.';
  const expected: Record<string, [string, string[]]> = {
    merge: [
      WAIT_MERGE_STEP,
      ["rerun that CI run, then re-run this workflow's failed jobs.", APPROVE, PENDING],
    ],
    'sync-develop': [
      "Wait for develop's required checks on the sync PR",
      [
        "rerun that CI run, then re-run this workflow's failed jobs; never squash the sync.",
        APPROVE,
        PENDING,
      ],
    ],
  };
  for (const [jobId, [name, nextSteps]] of Object.entries(expected)) {
    const step = steps(release, jobId).find((s) => s.name === name)!;
    const refusals = step.run!.split('\n').filter((line) => line.includes('::error::RELEASE_CI_'));
    assert.deepEqual(
      refusals.map((line) => /Next: (.*) \$KEEP" >&2$/.exec(line.trim())?.[1]),
      nextSteps,
      jobId,
    );
  }
});

test('each wait asks GitHub for exactly the three required contexts by name, newest run of each', () => {
  const merge = publishedFixture();
  try {
    seed(merge, (state) => {
      state.checks[merge.head!] = requiredChecks();
    });
    assert.ok(runMerge(merge).ok);
    assert.deepEqual(checkQueries(merge), CHECK_QUERIES);
  } finally {
    merge.cleanup();
  }
  const sync = syncFixture();
  try {
    assert.ok(runSync(sync).ok);
    assert.deepEqual(checkQueries(sync), CHECK_QUERIES);
  } finally {
    sync.cleanup();
  }
});

test('the public-asset assertion feeds the required Build & Test aggregate through core-tests', () => {
  assert.ok(stepNames(ci, 'core-tests').includes(CI_STEP));
  assert.ok((ci.jobs.test.needs as string[]).includes('core-tests'));
  assert.equal((ci.jobs.test as unknown as { name: string }).name, 'Build & Test');
  assert.ok(existsSync(join(repoRoot, 'scripts', 'check-public-runner-assets.sh')));
});

// --- the whole transaction: main never advertises a version its bundled trust
// root does not describe, and the named zips are already public when it does ---

const trace = process.env.RELEASE_TRUST_ROOT_TRANSCRIPT ? console.log : () => {};

function rootOf(fixture: Fixture, ref: string): { version: string; ios: string; android: string } {
  const root = JSON.parse(
    git(fixture.root, '--git-dir', fixture.origin, 'show', `${ref}:runner-manifest.json`),
  );
  return {
    version: root.version,
    ios: `${root.assets.ios[0].name} sha256=${root.assets.ios[0].sha256.slice(0, 12)}… ${root.assets.ios[0].bytes}B`,
    android: `${root.assets.android[0].name} sha256=${root.assets.android[0].sha256.slice(0, 12)}… ${root.assets.android[0].bytes}B`,
  };
}

function advertisedVersion(fixture: Fixture, ref: string): string {
  return JSON.parse(
    git(
      fixture.root,
      '--git-dir',
      fixture.origin,
      'show',
      `${ref}:packages/qaren-plugin/.claude-plugin/plugin.json`,
    ),
  ).version;
}

test('end to end: the first main commit advertising V carries V’s trust root and its zips are already public', () => {
  const fixture = createFixture({ prs: [versionPr()] });
  try {
    trace(
      `main before      ${fixture.base.slice(0, 12)} advertises ${advertisedVersion(fixture, 'refs/heads/main')}, root ${rootOf(fixture, 'refs/heads/main').version}`,
    );

    const pending = runVersionStep(fixture, PENDING_STEP);
    assert.ok(pending.ok, pending.failed?.stderr);
    assert.notEqual(pending.outputs.pending.resume, 'true');
    const pinned = runVersionStep(fixture, CANDIDATE_STEP);
    assert.ok(pinned.ok, pinned.failed?.stderr);
    assert.equal(pinned.outputs.candidate.version, VERSION);

    // P is what the pre-fix transaction merged: it advertises V while the
    // bundled trust root still describes V-1 and no zip for V is public.
    assert.equal(advertisedVersion(fixture, fixture.candidate), VERSION);
    assert.equal(rootOf(fixture, fixture.candidate).version, ADVERTISED);
    assert.equal(fixture.gh.state().releases[TAG], undefined);
    trace(
      `candidate P      ${fixture.candidate.slice(0, 12)} advertises ${advertisedVersion(fixture, fixture.candidate)}, root ${rootOf(fixture, fixture.candidate).version}  <- the lag`,
    );

    const finalized = runFinalize(fixture);
    assert.ok(finalized.run.ok, finalized.run.failed?.stderr);
    const head = finalized.run.outputs.commit.sha;
    const atHead = { 'needs.finalize.outputs.head-sha': head, [HEAD_EXPR]: head };
    trace(
      `release head H   ${head.slice(0, 12)} advertises ${advertisedVersion(fixture, head)}, root ${rootOf(fixture, head).version}`,
    );

    const beforeValidate = ghCalls(fixture).length;
    const validated = runJobSteps({
      workflow: release,
      jobId: 'validate',
      cwd: checkout(fixture, head),
      ctx: releaseCtx(fixture, { ...treeCtx(fixture, fixture.candidate), ...atHead }),
      env: baseEnv(fixture),
      only: [PREPARED_STEP],
    });
    assert.ok(validated.ok, validated.failed?.stderr);
    assert.equal(ghCalls(fixture).length, beforeValidate, 'validation is offline');

    const publishRun = runPublish(fixture, PUBLISH_PATH, { ctx: atHead });
    assert.ok(publishRun.ok, publishRun.failed?.stderr);
    assert.equal(publishRun.outputs.decide.action, 'publish');
    assert.equal(fixture.gh.state().releases[TAG].draft, false);
    assert.equal(fixture.gh.state().releases[TAG].target, head);
    assert.equal(
      originRef(fixture, 'refs/heads/main'),
      fixture.base,
      'the bytes are public while main still advertises V-1',
    );
    trace(
      `published        ${TAG} -> ${head.slice(0, 12)} while main is still ${advertisedVersion(fixture, 'refs/heads/main')}`,
    );

    const ciRun = runCi(fixture, checkout(fixture, head), { 'github.base_ref': 'main' });
    assert.ok(ciRun.ok, ciRun.failed?.stderr);
    trace(`CI on H          ${stepStdout(ciRun, CI_STEP).trim().split('\n').pop()}`);

    const state = fixture.gh.state();
    state.checks[head] = requiredChecks();
    writeFileSync(join(fixture.root, 'gh-state', 'state.json'), JSON.stringify(state));
    const merged = runMerge(fixture, atHead);
    assert.ok(merged.ok, merged.failed?.stderr);
    assert.ok(ghCalls(fixture).includes(`pr merge --merge --match-head-commit ${head} 11`));

    // The merge commit lands exactly H's tree on main, so H is what an install made
    // the instant the version becomes visible reads.
    assert.equal(fixture.gh.state().prs[0].state, 'MERGED');
    assert.equal(originRef(fixture, 'refs/heads/main'), fixture.base, 'nothing else reached main');
    assert.equal(advertisedVersion(fixture, head), VERSION);
    const root = rootOf(fixture, head);
    assert.equal(root.version, VERSION);
    for (const path of MANIFEST_PATHS) {
      assert.equal(
        git(fixture.root, '--git-dir', fixture.origin, 'show', `${head}:${path}`),
        manifestFor(),
        `${path} is the same trust root`,
      );
    }
    const bundled = JSON.parse(
      git(fixture.root, '--git-dir', fixture.origin, 'show', `${head}:runner-manifest.json`),
    );
    for (const asset of [
      bundled.assets.ios[0],
      bundled.assets.android[0],
      ...Object.values(
        bundled.assets.qaren as Record<string, { name: string; sha256: string; bytes: number }>,
      ),
    ]) {
      const bytes = readFileSync(fixture.gh.assetPath(TAG, asset.name));
      assert.equal(createHash('sha256').update(bytes).digest('hex'), asset.sha256, asset.name);
      assert.equal(bytes.length, asset.bytes, asset.name);
    }
    trace(
      `merged           --merge --match-head-commit ${head.slice(0, 12)} -> main advertises ${advertisedVersion(fixture, head)}, root ${root.version}`,
    );
    trace(`  bundled root   ${root.ios}`);
    trace(`                 ${root.android}`);
    trace(
      `  public ${TAG}  both zips + runner-manifest.json, bytes verified against the bundled root`,
    );
  } finally {
    fixture.cleanup();
  }
});

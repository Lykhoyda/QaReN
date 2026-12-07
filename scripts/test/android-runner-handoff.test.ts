import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  parseArgs,
  readAndroidRunnerZip,
  verifyHandoff,
  writeSidecar,
  type AndroidRunnerSidecar,
} from '../android-runner-handoff.ts';

const TREE = 'a'.repeat(40);
const COMMIT = 'b'.repeat(40);
const SIGNER = 'c'.repeat(64);
const RUN = '1234567890';
const PRODUCER = 'f'.repeat(40);

function producer(
  t: TestContext,
  version = '2.4.0-dev.0123456789ab',
  app = 'app',
  testApk = 'test',
) {
  const dir = mkdtempSync(join(tmpdir(), 'qaren-android-handoff-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const zip = join(dir, `qaren-android-runner-${version}.zip`);
  writeFileSync(join(dir, 'app-debug.apk'), app);
  writeFileSync(join(dir, 'app-debug-androidTest.apk'), testApk);
  execFileSync('zip', [
    '-q',
    '-j',
    zip,
    join(dir, 'app-debug.apk'),
    join(dir, 'app-debug-androidTest.apk'),
  ]);
  const sidecar = writeSidecar({
    zip,
    runId: RUN,
    commit: COMMIT,
    tree: TREE,
    producer: PRODUCER,
    version,
    signerSha256: SIGNER,
  });
  return { dir, zip, sidecar, text: JSON.stringify(sidecar) };
}

const refused = (fn: () => unknown, why: RegExp) =>
  assert.throws(fn, (err: Error) => {
    assert.match(err.message, /^Android runner handoff refused: /);
    assert.match(err.message, why);
    return true;
  });

const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

test('P8 the consumer accepts the exact producer pair: same artifact bytes, tree and APKs', (t) => {
  const { zip, sidecar, text } = producer(t);
  const archive = readFileSync(zip);
  assert.deepEqual(sidecar.zip, {
    name: zip.split('/').pop(),
    sha256: sha(archive),
    bytes: archive.length,
  });
  assert.deepEqual(sidecar.apks, [
    { name: 'app-debug.apk', sha256: sha('app'), bytes: 3 },
    { name: 'app-debug-androidTest.apk', sha256: sha('test'), bytes: 4 },
  ]);
  const { apks } = verifyHandoff(text, zip, {
    tree: TREE,
    producer: PRODUCER,
    runId: RUN,
    commit: COMMIT,
    zipSha256: sha(archive),
    zipBytes: archive.length,
  });
  assert.deepEqual(
    apks.map((apk) => [apk.name, apk.data.toString()]),
    [
      ['app-debug.apk', 'app'],
      ['app-debug-androidTest.apk', 'test'],
    ],
  );
  assert.equal(sidecar.profile, 'distribution');
  assert.equal(sidecar.signing, 'debug');
});

test('P8 another tree, producer workflow, run, commit, version or producer digest refuses', (t) => {
  const { zip, sidecar, text } = producer(t);
  for (const [change, why] of [
    [{ tree: 'd'.repeat(40) }, /tree differs/],
    [{ producer: 'e'.repeat(40) }, /another producer workflow/],
    [{ runId: '1' }, /another producer run/],
    [{ commit: 'e'.repeat(40) }, /another source commit/],
    [{ version: '2.4.0' }, /another version/],
    [{ zipSha256: '0'.repeat(64), zipBytes: sidecar.zip.bytes }, /producer outputs/],
    [{ zipSha256: sidecar.zip.sha256, zipBytes: sidecar.zip.bytes + 1 }, /producer outputs/],
  ] as const) {
    refused(() => verifyHandoff(text, zip, { tree: TREE, producer: PRODUCER, ...change }), why);
  }
  const { runId: _run, ...anonymous } = sidecar;
  refused(
    () => verifyHandoff(JSON.stringify(anonymous), zip, { tree: TREE, producer: PRODUCER }),
    /producer run, commit/,
  );
});

test('P8 a sidecar that names another profile, signing mode or no signer refuses', (t) => {
  const { zip, sidecar } = producer(t);
  for (const [change, why] of [
    [{ profile: 'fixtures' }, /distribution profile/],
    [{ signing: 'stable' }, /signing mode stable/],
    [{ signerSha256: '' }, /no signer fingerprint/],
    [{ schema: 'other' }, /unknown sidecar schema/],
  ] as const) {
    refused(
      () =>
        verifyHandoff(JSON.stringify({ ...sidecar, ...change }), zip, {
          tree: TREE,
          producer: PRODUCER,
        }),
      why,
    );
  }
});

test('P8 swapped or rebuilt APK bytes under the same digest labels refuse', (t) => {
  const { zip, sidecar } = producer(t);
  const swapped: AndroidRunnerSidecar = { ...sidecar, apks: [sidecar.apks[1], sidecar.apks[0]] };
  refused(
    () => verifyHandoff(JSON.stringify(swapped), zip, { tree: TREE, producer: PRODUCER }),
    /APK bytes differ/,
  );
  const rebuilt = producer(t, sidecar.version, 'rebuilt app', 'test');
  const relabelled = { ...rebuilt.sidecar, apks: sidecar.apks };
  refused(
    () =>
      verifyHandoff(JSON.stringify(relabelled), rebuilt.zip, { tree: TREE, producer: PRODUCER }),
    /APK bytes differ/,
  );
  refused(
    () => verifyHandoff(JSON.stringify(sidecar), rebuilt.zip, { tree: TREE, producer: PRODUCER }),
    /ZIP bytes differ/,
  );
});

test('P8 a ZIP with an extra, missing, renamed or nested entry or under another basename refuses', (t) => {
  const { dir, zip, text } = producer(t);
  writeFileSync(join(dir, 'fixture.txt'), 'x');
  const extra = join(dir, 'extra', 'qaren-android-runner-2.4.0-dev.0123456789ab.zip');
  mkdirSync(join(dir, 'extra'));
  writeFileSync(extra, readFileSync(zip));
  execFileSync('zip', ['-q', '-j', extra, join(dir, 'fixture.txt')]);
  assert.throws(() => readAndroidRunnerZip(extra), /exactly the two flat runner APK entries/);
  const missing = join(dir, 'missing.zip');
  execFileSync('zip', ['-q', '-j', missing, join(dir, 'app-debug.apk')]);
  assert.throws(() => readAndroidRunnerZip(missing), /exactly the two flat runner APK entries/);
  const renamedEntry = join(dir, 'renamed.zip');
  writeFileSync(join(dir, 'other-androidTest.apk'), 'test');
  execFileSync('zip', [
    '-q',
    '-j',
    renamedEntry,
    join(dir, 'app-debug.apk'),
    join(dir, 'other-androidTest.apk'),
  ]);
  assert.throws(
    () => readAndroidRunnerZip(renamedEntry),
    /exactly the two flat runner APK entries/,
  );
  const nested = join(dir, 'nested.zip');
  mkdirSync(join(dir, 'nest'));
  writeFileSync(join(dir, 'nest', 'app-debug-androidTest.apk'), 'test');
  execFileSync('zip', ['-q', nested, 'app-debug.apk', 'nest/app-debug-androidTest.apk'], {
    cwd: dir,
  });
  assert.throws(() => readAndroidRunnerZip(nested), /exactly the two flat runner APK entries/);
  const renamed = join(dir, 'qaren-android-runner-2.4.0.zip');
  writeFileSync(renamed, readFileSync(zip));
  refused(() => verifyHandoff(text, renamed, { tree: TREE, producer: PRODUCER }), /ZIP name/);
});

test('the producer records only a full commit, tree and SHA-256 signer for its own ZIP name', (t) => {
  const { zip } = producer(t);
  const base = {
    zip,
    runId: RUN,
    commit: COMMIT,
    tree: TREE,
    producer: PRODUCER,
    version: '2.4.0-dev.0123456789ab',
    signerSha256: SIGNER,
  };
  assert.throws(() => writeSidecar({ ...base, commit: 'main' }), /full SHAs/);
  assert.throws(() => writeSidecar({ ...base, producer: '' }), /full SHAs/);
  assert.throws(() => writeSidecar({ ...base, signerSha256: 'x' }), /SHA-256/);
  assert.throws(() => writeSidecar({ ...base, version: '2.4.0' }), /must be named/);
  assert.throws(() => writeSidecar({ ...base, runId: 'latest' }), /numeric/);
});

test('the handoff command refuses an unknown flag or a flag with no value', () => {
  assert.deepEqual(parseArgs(['--tree', TREE, '--producer', PRODUCER, '--zip-bytes', '12']), {
    tree: TREE,
    producer: PRODUCER,
    'zip-bytes': '12',
  });
  assert.throws(() => parseArgs(['--tree', TREE, '--zip-sha256']), /missing value/);
  assert.throws(() => parseArgs(['--commit', '--tree', TREE]), /missing value/);
  assert.throws(() => parseArgs(['--skip-check', 'yes']), /unknown flag/);
});

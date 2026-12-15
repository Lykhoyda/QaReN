import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveAndroidRunnerArtifacts } from '../../dist/runners/runner-artifacts.js';
import { androidRunnerSource } from '../../dist/domain/android-runner-build.js';
import { runnerStartRefusal } from '../../dist/domain/runner-start-refusal.js';

const local = { appApk: '/local/app.apk', testApk: '/local/test.apk' };
const names = ['app-debug.apk', 'app-debug-androidTest.apk'];
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function runtime(t: TestContext, version = '2.4.0') {
  const root = mkdtempSync(join(tmpdir(), 'qaren-android-prebuilt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const qa = join(root, 'qa');
  const apks = join(root, 'android-runner-apks');
  mkdirSync(qa);
  mkdirSync(apks);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'qaren-runtime', version }));
  const records = names.map((name) => {
    const bytes = Buffer.from(`retained bytes for ${name}`);
    writeFileSync(join(apks, name), bytes);
    return { name, bytes: bytes.length, sha256: sha(bytes) };
  });
  const writeManifest = (extra: Record<string, unknown>) =>
    writeFileSync(
      join(root, 'runner-manifest.json'),
      JSON.stringify({ version, assets: { ios: [], android: [] }, ...extra }),
    );
  writeManifest({ androidRunnerMode: 'embedded', embeddedAndroidRunner: records });
  return { root, qa, apks, records, writeManifest };
}

const refuses = (qa: string) =>
  assert.throws(
    () => resolveAndroidRunnerArtifacts(local, qa),
    /^Error: ANDROID_RUNNER_ARTIFACT_UNAVAILABLE: /,
  );

test('P1 an installed runtime selects its exact embedded pair and declares both hashes', (t) => {
  const { qa, apks, records } = runtime(t);
  assert.deepEqual(resolveAndroidRunnerArtifacts(local, qa), {
    provenance: 'embedded',
    appApk: join(apks, names[0]),
    testApk: join(apks, names[1]),
    expectedBuild: { appSha256: records[0].sha256, testSha256: records[1].sha256 },
  });
});

test('P2 a changed, missing, resized or linked packaged APK refuses with no local fallback', (t) => {
  const { qa, apks } = runtime(t);
  const original = Buffer.from(`retained bytes for ${names[1]}`);
  writeFileSync(join(apks, names[1]), Buffer.alloc(original.length, 1));
  refuses(qa);
  writeFileSync(join(apks, names[1]), Buffer.concat([original, Buffer.from('x')]));
  refuses(qa);
  rmSync(join(apks, names[1]));
  refuses(qa);
  writeFileSync(join(qa, 'copy.apk'), original);
  symlinkSync(join(qa, 'copy.apk'), join(apks, names[1]));
  refuses(qa);
});

test('P3 a packaged runtime needs its pair; only a source build marked local builds with Gradle', (t) => {
  const release = runtime(t);
  release.writeManifest({});
  refuses(release.qa);
  release.writeManifest({ androidRunnerMode: 'local' });
  refuses(release.qa);
  release.writeManifest({
    androidRunnerMode: 'embedded',
    embeddedAndroidRunner: [release.records[1], release.records[0]],
  });
  refuses(release.qa);
  release.writeManifest({
    androidRunnerMode: 'embedded',
    embeddedAndroidRunner: [...release.records, release.records[0]],
  });
  refuses(release.qa);

  const dev = runtime(t, '2.4.0-dev.012345abcdef');
  dev.writeManifest({ androidRunnerMode: 'local' });
  assert.deepEqual(resolveAndroidRunnerArtifacts(local, dev.qa), {
    provenance: 'build-local',
    ...local,
  });
  dev.writeManifest({ androidRunnerMode: 'local', embeddedAndroidRunner: dev.records });
  refuses(dev.qa);
});

test('a source checkout, not an installed runtime, keeps the local Gradle build', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qaren-android-checkout-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'runners'));
  assert.deepEqual(resolveAndroidRunnerArtifacts(local, join(root, 'runners')), {
    provenance: 'build-local',
    ...local,
  });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'qaren-core' }));
  assert.deepEqual(resolveAndroidRunnerArtifacts(local, join(root, 'runners')), {
    provenance: 'build-local',
    ...local,
  });
});

test('the runtime manifest must vouch for this runtime version', () => {
  assert.throws(
    () => androidRunnerSource({ version: '2.4.1', androidRunnerMode: 'local' }, '2.4.0-dev.0a'),
    /version does not match/,
  );
  assert.deepEqual(
    androidRunnerSource({ version: '2.4.0-dev.0a', androidRunnerMode: 'local' }, '2.4.0-dev.0a'),
    {
      mode: 'local',
    },
  );
});

test('the runner start refusal parser names an unproven packaged pair by its own code', () => {
  assert.deepEqual(runnerStartRefusal('ANDROID_RUNNER_ARTIFACT_UNAVAILABLE: fixture'), {
    code: 'ANDROID_RUNNER_ARTIFACT_UNAVAILABLE',
    text: 'fixture',
  });
  assert.equal(runnerStartRefusal('saw ANDROID_RUNNER_ARTIFACT_UNAVAILABLE later'), undefined);
});

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import test from 'node:test';
import {
  copyNative,
  embeddedRunnerManifest,
  packDirectory,
  releaseOf,
  runtimeRunnerManifest,
  sourceRunnerManifest,
  tarballName,
} from '../build-qaren-tarball.ts';

function tree(files: Record<string, { body: string; mode: number }>, mtime: number): string {
  const dir = mkdtempSync(join(tmpdir(), 'qaren-pack-'));
  for (const [path, { body, mode }] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), body);
    chmodSync(join(dir, path), mode);
    utimesSync(join(dir, path), mtime, mtime);
  }
  return dir;
}

const LONG = `qaren-1.2.3-darwin-arm64/runtime/runners/qaren-android-runner/app/src/androidTest/java/dev/${'x'.repeat(60)}/Test.kt`;

test('two packs of one tree are byte-identical regardless of disk mtimes, modes and creation order', () => {
  const first = tree(
    {
      'qaren-1.2.3-darwin-arm64/bin/qaren': { body: 'bin', mode: 0o700 },
      'qaren-1.2.3-darwin-arm64/VERSION': { body: '1.2.3\n', mode: 0o600 },
      [LONG]: { body: 'kt', mode: 0o664 },
    },
    1_000,
  );
  const second = tree(
    {
      [LONG]: { body: 'kt', mode: 0o644 },
      'qaren-1.2.3-darwin-arm64/VERSION': { body: '1.2.3\n', mode: 0o644 },
      'qaren-1.2.3-darwin-arm64/bin/qaren': { body: 'bin', mode: 0o755 },
    },
    2_000_000,
  );
  try {
    assert.deepEqual(packDirectory(first, 1_700_000_000), packDirectory(second, 1_700_000_000));
    assert.notDeepEqual(packDirectory(first, 1_700_000_000), packDirectory(first, 1_700_000_001));
  } finally {
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  }
});

test('the archive carries sorted entries, root ownership, normalised modes and the fixed mtime', () => {
  const dir = tree(
    {
      'top/b.txt': { body: 'b', mode: 0o600 },
      'top/a/run': { body: 'a', mode: 0o700 },
      [LONG]: { body: 'kt', mode: 0o644 },
    },
    5,
  );
  try {
    const gz = packDirectory(dir, 1_700_000_000);
    const archive = join(dir, 'out.tar.gz');
    writeFileSync(archive, gz);
    const names = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n');
    assert.deepEqual(names, [...names].sort());
    assert.ok(names.includes(LONG), 'a path beyond 100 bytes survives through the ustar prefix');
    const listing = execFileSync('tar', ['--numeric-owner', '-tvzf', archive], {
      encoding: 'utf8',
    });
    for (const line of listing.trim().split('\n')) {
      // bsdtar lists `<links> 0 0`, GNU tar `0/0`.
      assert.match(line, /^(drwxr-xr-x|-rwxr-xr-x|-rw-r--r--)\s+(\d+\s+0\s+0|0\/0)\s/, line);
    }
    assert.match(listing, /-rwxr-xr-x.*top\/a\/run/);
    assert.match(listing, /-rw-r--r--.*top\/b\.txt/);
    const tar = gunzipSync(gz);
    let headers = 0;
    for (let offset = 0; tar[offset] !== 0; headers++) {
      const field = (start: number, length: number) =>
        parseInt(tar.subarray(offset + start, offset + start + length).toString('ascii'), 8);
      assert.equal(field(136, 12), 1_700_000_000, 'every header carries the fixed mtime');
      offset += 512 + Math.ceil(field(124, 12) / 512) * 512;
    }
    assert.equal(headers, names.length);
    assert.equal(gz.readUInt32LE(4), 0, 'gzip header carries no mtime');
    assert.equal(gz[9], 0xff, 'gzip header carries no build-host OS');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('every header mode is one of the three the installer accepts, whatever the input modes', () => {
  const dir = tree(
    {
      'top/private/run': { body: 'r', mode: 0o700 },
      'top/private/secret': { body: 's', mode: 0o600 },
      'top/readonly/tool': { body: 't', mode: 0o555 },
      'top/readonly/data': { body: 'd', mode: 0o644 },
    },
    5,
  );
  chmodSync(join(dir, 'top', 'private'), 0o700);
  chmodSync(join(dir, 'top', 'readonly'), 0o555);
  try {
    const tar = gunzipSync(packDirectory(dir, 1_700_000_000));
    const seen = new Set<string>();
    for (let offset = 0; tar[offset] !== 0; ) {
      const field = (start: number, length: number) =>
        tar.subarray(offset + start, offset + start + length).toString('ascii');
      const entry = `${field(156, 1) === '5' ? 'directory' : 'file'} ${parseInt(field(100, 8), 8).toString(8)}`;
      assert.ok(['directory 755', 'file 755', 'file 644'].includes(entry), entry);
      seen.add(entry);
      offset += 512 + Math.ceil(parseInt(field(124, 12), 8) / 512) * 512;
    }
    assert.deepEqual([...seen].sort(), ['directory 755', 'file 644', 'file 755']);
  } finally {
    chmodSync(join(dir, 'top', 'readonly'), 0o755);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('anything but regular files and directories is refused', () => {
  const dir = tree({ 'top/file': { body: 'x', mode: 0o644 } }, 5);
  try {
    symlinkSync('/etc/passwd', join(dir, 'top', 'link'));
    assert.throws(() => packDirectory(dir, 0), /only regular files and directories ship/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the Apple silicon archive ships both Darwin helpers and manifests and passes offline install and verification', () => {
  const root = join(import.meta.dirname, '..', '..');
  const version = '1.2.3';
  const dir = mkdtempSync(join(tmpdir(), 'qaren-darwin-pack-'));
  try {
    const plugin = join(dir, 'plugin');
    const script = join(plugin, 'scripts', 'ensure-qaren.sh');
    mkdirSync(join(plugin, 'scripts'), { recursive: true });
    copyFileSync(join(root, 'packages', 'qaren-plugin', 'scripts', 'ensure-qaren.sh'), script);
    const stubs = join(dir, 'stubs');
    mkdirSync(stubs);
    const sysctl = join(stubs, 'sysctl');
    // Substitute the hardware adapter only in the test copy.
    writeFileSync(script, readFileSync(script, 'utf8').replace('/usr/sbin/sysctl', sysctl));
    writeFileSync(sysctl, '#!/bin/sh\necho 1\n');
    chmodSync(sysctl, 0o755);
    for (const platform of ['darwin-arm64'] as const) {
      const top = `qaren-${version}-${platform}`;
      const stage = tree(
        {
          [`${top}/bin/qaren`]: { body: '#!/bin/sh\necho qaren\n', mode: 0o755 },
          // The installer refuses an archive without these, as scripts/build-qaren-tarball.ts writes them.
          [`${top}/VERSION`]: { body: `${version}\n`, mode: 0o644 },
          [`${top}/runtime/qa/walk.js`]: { body: '// walk\n', mode: 0o644 },
        },
        5,
      );
      try {
        copyNative(
          platform,
          join(root, 'packages', 'qaren-core', 'native'),
          join(stage, top, 'runtime'),
        );
        const tarball = packDirectory(stage, 1_700_000_000);
        assert.deepEqual(tarball, packDirectory(stage, 1_700_000_000));
        const archive = join(dir, tarballName(version, platform));
        writeFileSync(archive, tarball);
        const names = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' })
          .trim()
          .split('\n');
        assert.deepEqual(
          names.filter((name) => name.startsWith(`${top}/runtime/native/`)),
          [
            `${top}/runtime/native/`,
            `${top}/runtime/native/darwin-process-birth`,
            `${top}/runtime/native/darwin-process-birth.json`,
            `${top}/runtime/native/darwin-text-reader`,
            `${top}/runtime/native/darwin-text-reader.json`,
          ],
        );
        assert.ok(names.every((name) => !name.includes('linux-conditional-publication-')));
        const sha256 = createHash('sha256').update(tarball).digest('hex');
        writeFileSync(
          join(plugin, 'runner-manifest.json'),
          JSON.stringify({
            version,
            assets: {
              qaren: {
                [platform]: { name: tarballName(version, platform), sha256, bytes: tarball.length },
              },
            },
          }),
        );
        const uname = join(stubs, 'uname');
        writeFileSync(uname, `#!/bin/sh\ncase "$1" in -s) echo Darwin ;; -m) echo arm64 ;; esac\n`);
        chmodSync(uname, 0o755);
        const env = {
          ...process.env,
          HOME: join(dir, platform),
          PATH: `${stubs}:${process.env.PATH}`,
          // An inherited report path would let this fixture install overwrite the caller's report.
          QAREN_INSTALL_REPORT: undefined,
        };
        mkdirSync(env.HOME);
        // The installer resolves the runtime root to its real path (/var is /private/var on macOS).
        const binary = join(realpathSync(env.HOME), '.qaren', 'runtime', version, 'bin', 'qaren');
        assert.equal(
          execFileSync('bash', [script, '--install', '--from-file', archive], {
            env,
            encoding: 'utf8',
          }).trim(),
          binary,
        );
        let verified = false;
        for (let attempt = 0; attempt < 3; attempt++) {
          const result = spawnSync('bash', [script, '--print-bin'], {
            env: {
              ...env,
              NODE_OPTIONS: attempt === 0 ? '--inspect-brk=127.0.0.1:0' : process.env.NODE_OPTIONS,
            },
            encoding: 'utf8',
            timeout: 2_000,
          });
          assert.ifError(result.error);
          assert.equal(result.status, 0);
          assert.equal(result.stderr, '');
          if (attempt === 0) assert.notEqual(result.stdout, `${binary}\n`);
          if (result.stdout === `${binary}\n`) {
            verified = true;
            break;
          }
          assert.equal(
            result.stdout,
            `qaren: the runtime check did not finish in time; run: bash ${script} --install\n`,
          );
        }
        assert.ok(verified, 'the installed runtime verifies within three bounded attempts');
        for (const name of [
          'darwin-process-birth',
          'darwin-process-birth.json',
          'darwin-text-reader',
          'darwin-text-reader.json',
        ]) {
          assert.deepEqual(
            readFileSync(join(env.HOME, '.qaren', 'runtime', version, 'runtime', 'native', name)),
            readFileSync(join(root, 'packages', 'qaren-core', 'native', name)),
          );
        }
      } finally {
        rmSync(stage, { recursive: true, force: true });
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Ask: run QaReN on hosted x86_64 Linux CI; the Linux runtime runs only its own helper.
test('the Linux runtime ships the x64 publication helper and its record, and no Darwin helper', () => {
  const root = join(import.meta.dirname, '..', '..');
  const native = join(root, 'packages', 'qaren-core', 'native');
  const runtime = mkdtempSync(join(tmpdir(), 'qaren-linux-native-'));
  try {
    copyNative('linux-x64-gnu', native, runtime);
    const shipped = execFileSync('ls', ['-1', join(runtime, 'native')], { encoding: 'utf8' })
      .trim()
      .split('\n');
    assert.deepEqual(shipped, [
      'linux-conditional-publication-x64',
      'linux-conditional-publication-x64.json',
    ]);
    const helper = readFileSync(join(runtime, 'native', 'linux-conditional-publication-x64'));
    const record = JSON.parse(
      readFileSync(join(native, 'linux-conditional-publication-x64.json'), 'utf8'),
    ) as { binarySha256: string };
    assert.equal(createHash('sha256').update(helper).digest('hex'), record.binarySha256);
  } finally {
    rmSync(runtime, { recursive: true, force: true });
  }
});

test('the tarball builder refuses Intel Macs and arm64 Linux before building a runtime', () => {
  for (const platform of ['darwin-x64', 'linux-arm64-gnu', 'linux-x64-musl', 'toString']) {
    const result = spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, '..', 'build-qaren-tarball.ts'),
        '--version',
        '1.2.3',
        '--platform',
        platform,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 2, platform);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /usage: build-qaren-tarball/);
  }
});

test('the runtime manifest names only the runner zips, never a qaren tarball', () => {
  const root = {
    version: '1.2.3',
    xcodeBuildVersion: '16.4',
    assets: {
      ios: [{ name: 'qaren-ios-runner-1.2.3-sim.zip', sha256: 'a'.repeat(64), bytes: 1 }],
      android: [{ name: 'qaren-android-runner-1.2.3.zip', sha256: 'b'.repeat(64), bytes: 2 }],
      qaren: {
        'darwin-arm64': {
          name: tarballName('1.2.3', 'darwin-arm64'),
          sha256: 'c'.repeat(64),
          bytes: 3,
        },
      },
    },
  };
  assert.deepEqual(JSON.parse(runtimeRunnerManifest(JSON.stringify(root), '1.2.3')), {
    version: '1.2.3',
    assets: { ios: root.assets.ios, android: root.assets.android },
    xcodeBuildVersion: '16.4',
  });
  assert.throws(() => runtimeRunnerManifest(JSON.stringify(root), '1.2.4'), /vouches for v1\.2\.3/);
  assert.throws(
    () => runtimeRunnerManifest(JSON.stringify({ version: '1.2.3', assets: {} }), '1.2.3'),
    /no ios and android assets/,
  );
});

test('a source build is its own version and its runtime vouches for no published runner', () => {
  const dev = '1.2.3-dev.abcdef123456';
  assert.equal(releaseOf(dev), '1.2.3');
  assert.equal(releaseOf('1.2.3'), '1.2.3');
  assert.equal(releaseOf('1.2.3-beta.1'), '1.2.3-beta.1');
  assert.deepEqual(JSON.parse(sourceRunnerManifest(dev)), {
    version: dev,
    assets: { ios: [], android: [] },
    androidRunnerMode: 'local',
  });
});

function retainedZip(dir: string, version: string, entries: Record<string, string>): string {
  const zip = join(dir, `qaren-android-runner-${version}.zip`);
  for (const [name, body] of Object.entries(entries)) writeFileSync(join(dir, name), body);
  execFileSync('zip', ['-q', '-j', zip, ...Object.keys(entries).map((name) => join(dir, name))]);
  return zip;
}

function androidManifest(version: string, zip: string, ios: unknown[] = []): string {
  const bytes = readFileSync(zip);
  return JSON.stringify({
    version,
    assets: {
      ios,
      android: [
        {
          name: `qaren-android-runner-${version}.zip`,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          bytes: bytes.length,
        },
      ],
    },
  });
}

test('P4 the runtime embeds exactly the two APK byte strings of the retained ZIP its manifest vouches for', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'qaren-retained-runner-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const version = '2.4.0-dev.012345abcdef';
  const zip = retainedZip(dir, version, {
    'app-debug.apk': 'the app APK',
    'app-debug-androidTest.apk': 'the test APK',
  });
  const { manifest, apks } = embeddedRunnerManifest(androidManifest(version, zip), version, zip);
  assert.deepEqual(
    apks.map((apk) => apk.data.toString()),
    ['the app APK', 'the test APK'],
  );
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  assert.deepEqual(JSON.parse(manifest), {
    ...JSON.parse(androidManifest(version, zip)),
    androidRunnerMode: 'embedded',
    embeddedAndroidRunner: [
      { name: 'app-debug.apk', sha256: sha('the app APK'), bytes: 11 },
      { name: 'app-debug-androidTest.apk', sha256: sha('the test APK'), bytes: 12 },
    ],
  });
  const stale = JSON.parse(androidManifest(version, zip));
  stale.assets.android[0].sha256 = '0'.repeat(64);
  assert.throws(
    () => embeddedRunnerManifest(JSON.stringify(stale), version, zip),
    /does not match the runner manifest/,
  );
  assert.throws(
    () => embeddedRunnerManifest(androidManifest(version, zip), '2.4.0-dev.ffffffffffff', zip),
    /vouches for/,
  );
});

test('the packer refuses an unexplained Android runner source before building anything', () => {
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, '..', 'build-qaren-tarball.ts'),
        '--platform',
        'darwin-arm64',
        ...args,
      ],
      { encoding: 'utf8' },
    );
  const release = JSON.parse(
    readFileSync(
      join(import.meta.dirname, '..', '..', 'packages', 'qaren-cli', 'Cargo.toml'),
      'utf8',
    ).match(/^version\s*=\s*("[^"]+")/m)![1],
  ) as string;
  for (const args of [
    ['--version', release],
    ['--version', release, '--local-android-runner'],
    ['--version', release, '--runner-manifest', 'runner-manifest.json'],
  ]) {
    const result = run(...args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /--local-android-runner/);
  }
});

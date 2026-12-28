// An Android runner build is the pair of main and instrumentation APK bytes.
// Package registration and version metadata do not establish build identity.
export interface AndroidRunnerBuildIdentity {
  appSha256: string;
  testSha256: string;
}

export type AndroidInstallAction = 'reuse' | 'install' | 'build-then-install';

export type RunnerInstallBlock = 'signature' | 'downgrade';

export function runnerInstallBlock(text: string): RunnerInstallBlock | undefined {
  if (text.includes('INSTALL_FAILED_UPDATE_INCOMPATIBLE')) return 'signature';
  if (text.includes('INSTALL_FAILED_VERSION_DOWNGRADE')) return 'downgrade';
  return undefined;
}

// adb can report the install reason on stdout without including it in the error message.
export function failureText(error: unknown): string {
  const failure = error && typeof error === 'object' ? error : {};
  return [
    'stdout' in failure ? failure.stdout : undefined,
    'stderr' in failure ? failure.stderr : undefined,
    error instanceof Error ? error.message : String(error),
  ]
    .filter((part) => typeof part === 'string' || Buffer.isBuffer(part))
    .map(String)
    .join('\n');
}

export function resolveAndroidInstallAction(opts: {
  instrumentationRegistered: boolean;
  apksExist: boolean;
  expectedBuild?: AndroidRunnerBuildIdentity;
  installedBuild?: AndroidRunnerBuildIdentity;
}): AndroidInstallAction {
  const expected = opts.expectedBuild;
  const installed = opts.installedBuild;
  if (
    opts.instrumentationRegistered &&
    opts.apksExist &&
    expected &&
    installed &&
    /^[a-f0-9]{64}$/.test(expected.appSha256) &&
    /^[a-f0-9]{64}$/.test(expected.testSha256) &&
    installed.appSha256 === expected.appSha256 &&
    installed.testSha256 === expected.testSha256
  ) {
    return 'reuse';
  }
  return opts.apksExist ? 'install' : 'build-then-install';
}

// A runtime that cannot prove its packaged runner pair refuses: it never rebuilds those apps.
export const ANDROID_RUNNER_ARTIFACT_UNAVAILABLE = 'ANDROID_RUNNER_ARTIFACT_UNAVAILABLE';

// A source build or checkout builds its own runner pair with Gradle before the app's attach clock starts.
export const ANDROID_RUNNER_BUILD_FAILED = 'ANDROID_RUNNER_BUILD_FAILED';
export const ANDROID_RUNNER_BUILD_TIMEOUT = 'ANDROID_RUNNER_BUILD_TIMEOUT';
// A cold assembleDebug can take minutes on a fresh machine; this is the hard ceiling, not a typical time.
export const ANDROID_RUNNER_BUILD_CEILING_MS = 600_000;

// The two flat entries of qaren-android-runner-<version>.zip, in install order.
export const ANDROID_RUNNER_APK_NAMES = ['app-debug.apk', 'app-debug-androidTest.apk'] as const;
export const ANDROID_RUNNER_APK_MAX_BYTES = 64 * 1024 * 1024;

export interface EmbeddedAndroidRunnerApk {
  name: (typeof ANDROID_RUNNER_APK_NAMES)[number];
  sha256: string;
  bytes: number;
}

// Where an installed runtime's runner pair comes from: the bytes it ships, or (source builds only) Gradle.
export type AndroidRunnerSource =
  | { mode: 'local' }
  | { mode: 'embedded'; apks: readonly [EmbeddedAndroidRunnerApk, EmbeddedAndroidRunnerApk] };

const SOURCE_BUILD_VERSION = /^\d+\.\d+\.\d+-dev\.[0-9a-f]+$/;

/** Reads the runtime manifest's Android runner declaration; throws the reason it is unusable. */
export function androidRunnerSource(
  manifest: unknown,
  runtimeVersion: string,
): AndroidRunnerSource {
  const m = (manifest ?? {}) as {
    version?: unknown;
    androidRunnerMode?: unknown;
    embeddedAndroidRunner?: unknown;
  };
  if (m.version !== runtimeVersion) {
    throw new Error('the runtime manifest version does not match the runtime');
  }
  if (m.androidRunnerMode === 'local') {
    if (!SOURCE_BUILD_VERSION.test(runtimeVersion) || m.embeddedAndroidRunner !== undefined) {
      throw new Error('only a source build may build its Android runner locally');
    }
    return { mode: 'local' };
  }
  if (m.androidRunnerMode !== 'embedded') {
    throw new Error('the runtime manifest names no Android runner source');
  }
  const entries = m.embeddedAndroidRunner;
  if (!Array.isArray(entries) || entries.length !== ANDROID_RUNNER_APK_NAMES.length) {
    throw new Error('the runtime manifest must name exactly the two Android runner APKs');
  }
  const apks = ANDROID_RUNNER_APK_NAMES.map((name, i) => {
    const entry = (entries[i] ?? {}) as { name?: unknown; sha256?: unknown; bytes?: unknown };
    if (
      entry.name !== name ||
      typeof entry.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(entry.sha256) ||
      !Number.isSafeInteger(entry.bytes) ||
      (entry.bytes as number) < 1 ||
      (entry.bytes as number) > ANDROID_RUNNER_APK_MAX_BYTES
    ) {
      throw new Error(`the runtime manifest entry for ${name} is malformed`);
    }
    return { name, sha256: entry.sha256, bytes: entry.bytes as number };
  });
  return { mode: 'embedded', apks: [apks[0], apks[1]] };
}

// GH #397 (Story 13 Phase 1): the tested maestro-runner pin.
//
// UPGRADE RITUAL (until the Story 06 golden-set harness automates it):
//   1. Install the candidate: curl -fsSL https://open.devicelab.dev/install/maestro-runner | bash -s -- --version <V>
//   2. Run the committed action corpus (cdp_run_e2e_suite) on iOS AND Android.
//   3. Reconcile knownQuirks (retest each listed quirk; add/remove entries).
//   4. Update version + sha256 here; add a changeset.

import { createHash } from 'node:crypto';
import { accessSync, constants, lstatSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { qarenHome } from '../util/secure-state-file.js';
import pinManifest from './maestro-runner-pin.json' with { type: 'json' };

interface MaestroRunnerPinManifest {
  readonly version: string;
  readonly sha256: Readonly<Partial<Record<string, string>>>;
  readonly archiveSha256: Readonly<Partial<Record<string, string>>>;
  readonly knownQuirks: ReadonlyArray<Readonly<{ id: string; ref: string; note: string }>>;
}

export const MAESTRO_RUNNER_PIN: MaestroRunnerPinManifest = Object.freeze({
  version: pinManifest.version,
  sha256: Object.freeze({ ...pinManifest.sha256 }),
  archiveSha256: Object.freeze({ ...pinManifest.archiveSha256 }),
  knownQuirks: Object.freeze(pinManifest.knownQuirks.map((quirk) => Object.freeze({ ...quirk }))),
});

const TRUSTED_DRIFT_SHA256 = Object.freeze({
  '1.0.9': Object.freeze({
    'darwin-arm64': '7d3777a67f8cc3d5e3927f498ddda8a56c424a10158f7cd4fa494ecc3ed97923',
    'darwin-x64': '36f8a973c3231b6b8125db4a3e131b8c3193aec6774145584b18070be979fd5f',
    'linux-arm64': 'a8e8197c63502fba874ce69b908174d46a47c6539025184e3003e70576d9451e',
    'linux-x64': 'bf7e9ef297c35712e9fad0ad56a65b7fd94e1f30168733cf09459b4ea80c4c3e',
  }),
});

export const ACTION_ENGINE_PIN = `maestro-runner@${MAESTRO_RUNNER_PIN.version}` as const;

const ACTION_ENGINE_PIN_RE = /^maestro-runner@(\d+(?:\.\d+)*)$/;

export function parseActionEnginePinVersion(enginePin: string): string | null {
  const match = ACTION_ENGINE_PIN_RE.exec(enginePin.trim());
  return match?.[1] ?? null;
}

// No qaren command installs the pinned engine, so this text must not name one.
export const PINNED_RUNNER_INSTALL_HINT =
  'No qaren command installs maestro-runner, so the Maestro engine is unavailable.' as const;

export type EnginePinClassification =
  | 'pinned-ok'
  | 'unverified'
  | 'drift-newer'
  | 'drift-older'
  | 'checksum-mismatch'
  | 'unknown-version'
  | 'not-installed';

export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

export function meetsMaestroRunnerFloor(version: string): boolean {
  return (
    /^\d+(?:\.\d+)*$/.test(version) && compareVersions(version, MAESTRO_RUNNER_PIN.version) >= 0
  );
}

export type RunnerProvenance = 'pin-cache' | 'none';

export interface ReplayEngineStatus {
  engine: 'maestro-runner' | 'none';
  version: string | null;
  pin: { pinned: string; status: EnginePinClassification };
  quirks: string[];
  selectedPath?: string | null;
  provenance?: RunnerProvenance;
}

export function pinCacheRoot(qarenHomeDir = qarenHome()): string {
  const override = process.env.QAREN_RUNNER_CACHE;
  const base = override && override.length > 0 ? override : join(qarenHomeDir, 'runtime');
  return resolve(base, 'maestro-runner', MAESTRO_RUNNER_PIN.version);
}

export function pinnedRunnerBinPath(qarenHomeDir?: string): string {
  return join(pinCacheRoot(qarenHomeDir), 'bin', 'maestro-runner');
}

type PayloadEntry = { kind: 'file'; sha256: string } | { kind: 'symlink'; target: string };

function isPinCacheMetadataPath(relPath: string): boolean {
  return relPath
    .split(/[/\\]/)
    .some(
      (part) => part.startsWith('._') || part === 'PaxHeader' || part.startsWith('PaxHeaders.'),
    );
}

function tarText(buffer: Buffer, offset: number, length: number): string {
  const end = buffer.indexOf(0, offset);
  return buffer
    .subarray(offset, end >= offset && end < offset + length ? end : offset + length)
    .toString();
}

function expectedPayloadEntries(archive: Buffer): Map<string, PayloadEntry> | null {
  const tar = gunzipSync(archive, { maxOutputLength: 1024 * 1024 * 1024 });
  const raw: Array<{ path: string; type: string; data: Buffer; link: string }> = [];
  let offset = 0;
  let longPath: string | null = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const prefix = tarText(header, 345, 155);
    const name = tarText(header, 0, 100);
    const sizeText = tarText(header, 124, 12).trim();
    const size = Number.parseInt(sizeText || '0', 8);
    if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > tar.length) return null;
    const type = String.fromCharCode(header[156] || 48);
    const data = tar.subarray(offset + 512, offset + 512 + size);
    const archivePath = longPath ?? [prefix, name].filter(Boolean).join('/');
    longPath = null;
    if (type === 'L') {
      longPath = data.toString().split('\u0000')[0].trim();
    } else if (type === '0' || type === '\0' || type === '2' || type === '5') {
      raw.push({ path: archivePath, type, data, link: tarText(header, 157, 100) });
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  const runner = raw.find(
    (entry) =>
      (entry.type === '0' || entry.type === '\0') &&
      (entry.path === 'bin/maestro-runner' || entry.path.endsWith('/bin/maestro-runner')),
  );
  if (!runner) return null;
  const rootPrefix = runner.path.slice(0, -'bin/maestro-runner'.length);
  const expected = new Map<string, PayloadEntry>();
  for (const entry of raw) {
    if (!entry.path.startsWith(rootPrefix) || entry.type === '5') continue;
    const path = entry.path.slice(rootPrefix.length).replace(/^\.\//, '');
    if (!path || path.startsWith('/') || path.split('/').some((part) => part === '..')) return null;
    if (isPinCacheMetadataPath(path)) continue;
    if (entry.type === '2') {
      expected.set(path, { kind: 'symlink', target: entry.link });
    } else {
      expected.set(path, {
        kind: 'file',
        sha256: createHash('sha256').update(entry.data).digest('hex'),
      });
    }
  }
  return expected;
}

export function payloadMatchesPinnedArchive(
  root: string,
  archive: Buffer,
  expectedArchiveSha256: string,
): boolean {
  if (createHash('sha256').update(archive).digest('hex') !== expectedArchiveSha256) return false;
  const expected = expectedPayloadEntries(archive);
  if (!expected) return false;
  const seen = new Set<string>();
  const visit = (directory: string): boolean => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const rel = relative(root, path).split(sep).join('/');
      if (rel === '.payload.tar.gz' || isPinCacheMetadataPath(rel)) continue;
      if (entry.isDirectory()) {
        if (!visit(path)) return false;
        continue;
      }
      const wanted = expected.get(rel);
      if (!wanted) return false;
      seen.add(rel);
      if (entry.isSymbolicLink()) {
        if (wanted.kind !== 'symlink' || readlinkSync(path) !== wanted.target) return false;
        continue;
      }
      if (!entry.isFile() || wanted.kind !== 'file') return false;
      const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
      if (sha256 !== wanted.sha256) return false;
    }
    return true;
  };
  return visit(root) && seen.size === expected.size;
}

function installedPayloadMatchesPin(platformKey: string, root = pinCacheRoot()): boolean {
  try {
    const expectedArchiveSha = MAESTRO_RUNNER_PIN.archiveSha256[platformKey];
    if (!expectedArchiveSha) return false;
    const archive = readFileSync(join(root, '.payload.tar.gz'));
    return payloadMatchesPinnedArchive(root, archive, expectedArchiveSha);
  } catch {
    return false;
  }
}

function isRegularPinCacheBinary(path: string): boolean {
  try {
    const stat = lstatSync(path);
    const ancestors = [dirname(path), dirname(dirname(path)), dirname(dirname(dirname(path)))];
    const contained = ancestors.every((ancestor) => {
      const ancestorStat = lstatSync(ancestor);
      return ancestorStat.isDirectory() && !ancestorStat.isSymbolicLink();
    });
    accessSync(path, constants.X_OK);
    return contained && stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

export function getMaestroRunnerPath(): string | null {
  const path = pinnedRunnerBinPath();
  return isRegularPinCacheBinary(path) ? path : null;
}

function runnerCacheVersionsRoot(): string {
  return dirname(pinCacheRoot());
}

function pinCacheVersionForPath(path: string): string | null {
  if (!isRegularPinCacheBinary(path) || basename(path) !== 'maestro-runner') return null;
  const versionDir = dirname(dirname(resolve(path)));
  if (dirname(versionDir) !== resolve(runnerCacheVersionsRoot())) return null;
  const version = basename(versionDir);
  return /^\d+(?:\.\d+)*$/.test(version) ? version : null;
}

function getMaestroRunnerDetectionPath(): string | null {
  const exact = getMaestroRunnerPath();
  if (exact) return exact;
  const root = runnerCacheVersionsRoot();
  try {
    const candidates = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\d+(?:\.\d+)*$/.test(entry.name))
      .map((entry) => ({
        version: entry.name,
        path: join(root, entry.name, 'bin', 'maestro-runner'),
      }))
      .filter((candidate) => isRegularPinCacheBinary(candidate.path))
      .sort((left, right) => compareVersions(right.version, left.version));
    return candidates[0]?.path ?? null;
  } catch {
    return null;
  }
}

export function nodePlatformKey(platform = process.platform, arch = process.arch): string {
  return `${platform}-${arch}`;
}

export function pinArchiveCoords(
  platformKey: string,
): { os: 'darwin' | 'linux'; arch: 'arm64' | 'amd64' } | null {
  switch (platformKey) {
    case 'darwin-arm64':
      return { os: 'darwin', arch: 'arm64' };
    case 'darwin-x64':
      return { os: 'darwin', arch: 'amd64' };
    case 'linux-x64':
      return { os: 'linux', arch: 'amd64' };
    case 'linux-arm64':
      return { os: 'linux', arch: 'arm64' };
    default:
      return null;
  }
}

export function buildReplayEngineStatus(
  cls: EnginePinClassification,
  version: string | null,
  _cliPresent: boolean,
  extras: { selectedPath?: string | null; provenance?: RunnerProvenance } = {},
): ReplayEngineStatus {
  const engine = cls === 'pinned-ok' ? 'maestro-runner' : 'none';
  return {
    engine,
    version,
    pin: { pinned: MAESTRO_RUNNER_PIN.version, status: cls },
    quirks: MAESTRO_RUNNER_PIN.knownQuirks.map((q) => q.id),
    selectedPath: extras.selectedPath ?? null,
    provenance: extras.provenance ?? (cls === 'not-installed' ? 'none' : 'pin-cache'),
  };
}

// GH #750 (B223-class): maestro-runner text selectors are regex. Any unescaped
// metacharacter — including the wildcard `.` in forms like `Log.n` — is
// unsupported here and must be rewritten as id or literal text before replay.
const REGEX_METACHARACTERS = new Set([
  '.',
  '^',
  '$',
  '*',
  '+',
  '?',
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  '|',
]);

export function isRegexShapedSelector(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (ch === '\\') return true;
    if (REGEX_METACHARACTERS.has(ch)) return true;
  }
  return false;
}

const TEXT_SELECTOR_KEYS = new Set([
  'tapOn',
  'doubleTapOn',
  'longPressOn',
  'assertVisible',
  'assertNotVisible',
  'copyTextFrom',
]);

const RELATIVE_SELECTOR_KEYS = new Set([
  'above',
  'below',
  'leftOf',
  'rightOf',
  'childOf',
  'containsChild',
  'containsDescendants',
]);

function selectorTextValues(value: unknown, found: string[]): void {
  if (typeof value === 'string') {
    if (isRegexShapedSelector(value)) found.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) selectorTextValues(entry, found);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, nested] of Object.entries(value)) {
    if (key === 'text' || RELATIVE_SELECTOR_KEYS.has(key)) {
      selectorTextValues(nested, found);
    }
  }
}

function conditionTextValues(value: unknown, found: string[]): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  for (const [key, nested] of Object.entries(value)) {
    if (key === 'visible' || key === 'notVisible') selectorTextValues(nested, found);
  }
}

export function findRegexTextSelectors(commands: readonly unknown[]): string[] {
  const found: string[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry);
      return;
    }
    if (value && typeof value === 'object') {
      for (const [key, nested] of Object.entries(value)) {
        if (TEXT_SELECTOR_KEYS.has(key)) selectorTextValues(nested, found);
        if (key === 'scrollUntilVisible' && nested && typeof nested === 'object') {
          selectorTextValues((nested as Record<string, unknown>).element, found);
        }
        if (key === 'extendedWaitUntil') conditionTextValues(nested, found);
        if (key === 'when') conditionTextValues(nested, found);
        visit(nested);
      }
    }
  };
  visit(commands);
  return found;
}

export function pinCorrection(status: ReplayEngineStatus, platformKey = nodePlatformKey()): string {
  const cls = status.pin.status;
  const pinned = status.pin.pinned;
  const installed = status.version ?? 'unknown';
  const install = `${PINNED_RUNNER_INSTALL_HINT} The session pin-cache takes only attested ${pinned} (floor >= ${pinned}); PATH and brew maestro are never used.`;
  if (pinArchiveCoords(platformKey) === null) {
    return (
      `maestro-runner is unsupported on ${platformKey}. Supported platforms: darwin-arm64, darwin-x64, ` +
      `linux-x64, linux-arm64. ${install}`
    );
  }
  switch (cls) {
    case 'not-installed':
      return `Session maestro-runner ${pinned} is not installed. ${install}`;
    case 'drift-older':
      return `Session maestro-runner ${installed} is older than the required pin ${pinned}. ${install}`;
    case 'drift-newer':
      return `Session maestro-runner ${installed} is newer than the attested default ${pinned} and is not executed without attestation. ${install}`;
    case 'checksum-mismatch':
      return `Session maestro-runner binary checksum does not match the ${pinned} pin manifest. ${install}`;
    case 'unknown-version':
      return `Session maestro-runner version could not be read. ${install}`;
    case 'unverified':
      if (status.version && compareVersions(status.version, pinned) > 0) {
        return (
          `UNVERIFIED_NEWER_DRIFT: Session pin-cache contains an unverified newer maestro-runner entry ${installed}; ` +
          `its directory name is not trusted binary evidence and it will not be executed. ${install}`
        );
      }
      return `Session maestro-runner ${installed} could not be checksum-verified on ${platformKey}. ${install}`;
    case 'pinned-ok':
      return `Session maestro-runner ${pinned} is selected from the pin-cache.`;
  }
}

export interface PinDoctorReport {
  ok: boolean;
  status: EnginePinClassification;
  platformStatus: 'supported' | 'unsupported';
  platformKey: string;
  pinned: string;
  installedVersion: string | null;
  selectedPath: string | null;
  provenance: RunnerProvenance;
  correction: string | null;
  iosProofPolicy: {
    exactTestId: 'react-tree';
    nativeSurface: 'xctest-native';
    nativeBlindRefusal: 'NATIVE_SURFACE_BLIND';
    runtimeVersionHeuristicIsProof: false;
  };
}

export function doctorPinnedRunner(
  status: ReplayEngineStatus,
  platformKey = nodePlatformKey(),
): PinDoctorReport {
  const platformStatus = pinArchiveCoords(platformKey) === null ? 'unsupported' : 'supported';
  const ok = status.pin.status === 'pinned-ok' && platformStatus === 'supported';
  return {
    ok,
    status: status.pin.status,
    platformStatus,
    platformKey,
    pinned: status.pin.pinned,
    installedVersion: status.version,
    selectedPath: status.selectedPath ?? null,
    provenance: status.provenance ?? (status.pin.status === 'not-installed' ? 'none' : 'pin-cache'),
    correction: ok ? null : pinCorrection(status, platformKey),
    iosProofPolicy: {
      exactTestId: 'react-tree',
      nativeSurface: 'xctest-native',
      nativeBlindRefusal: 'NATIVE_SURFACE_BLIND',
      runtimeVersionHeuristicIsProof: false,
    },
  };
}

export interface EngineStatusResolvers {
  binPath?: () => string | null;
  hashFile?: (bin: string) => string | null;
  platformKey?: string;
}

function defaultHashFile(bin: string): string | null {
  return createHash('sha256').update(readFileSync(bin)).digest('hex');
}

async function detect(resolvers: EngineStatusResolvers): Promise<ReplayEngineStatus> {
  const binPath = (resolvers.binPath ?? getMaestroRunnerDetectionPath)();
  const platformKey = resolvers.platformKey ?? nodePlatformKey();
  if (!binPath) {
    return buildReplayEngineStatus('not-installed', null, false, {
      selectedPath: null,
      provenance: 'none',
    });
  }
  const cacheVersion = pinCacheVersionForPath(binPath);
  if (cacheVersion && cacheVersion !== MAESTRO_RUNNER_PIN.version) {
    let sha256: string | null = null;
    try {
      sha256 = (resolvers.hashFile ?? defaultHashFile)(binPath);
    } catch {
      sha256 = null;
    }
    const expectedSha256 = (
      TRUSTED_DRIFT_SHA256 as Readonly<Record<string, Readonly<Partial<Record<string, string>>>>>
    )[cacheVersion]?.[platformKey];
    if (!sha256) {
      return buildReplayEngineStatus('unverified', null, false, {
        selectedPath: binPath,
        provenance: 'pin-cache',
      });
    }
    const comparison = compareVersions(cacheVersion, MAESTRO_RUNNER_PIN.version);
    if (!expectedSha256) {
      return buildReplayEngineStatus('unverified', cacheVersion, false, {
        selectedPath: binPath,
        provenance: 'pin-cache',
      });
    }
    if (sha256 !== expectedSha256) {
      return buildReplayEngineStatus('checksum-mismatch', null, false, {
        selectedPath: binPath,
        provenance: 'pin-cache',
      });
    }
    const cls = comparison < 0 ? 'drift-older' : comparison > 0 ? 'drift-newer' : 'unknown-version';
    return buildReplayEngineStatus(cls, cacheVersion, false, {
      selectedPath: binPath,
      provenance: 'pin-cache',
    });
  }
  let sha256: string | null = null;
  try {
    sha256 = (resolvers.hashFile ?? defaultHashFile)(binPath);
  } catch {
    sha256 = null;
  }
  const expectedSha256 = MAESTRO_RUNNER_PIN.sha256[platformKey];
  if (!expectedSha256 || !sha256) {
    return buildReplayEngineStatus('unverified', null, false, {
      selectedPath: binPath,
      provenance: 'pin-cache',
    });
  }
  if (sha256 !== expectedSha256) {
    return buildReplayEngineStatus('checksum-mismatch', null, false, {
      selectedPath: binPath,
      provenance: 'pin-cache',
    });
  }
  if (!resolvers.binPath && !resolvers.hashFile && !installedPayloadMatchesPin(platformKey)) {
    return buildReplayEngineStatus('checksum-mismatch', null, false, {
      selectedPath: binPath,
      provenance: 'pin-cache',
    });
  }
  return buildReplayEngineStatus('pinned-ok', MAESTRO_RUNNER_PIN.version, false, {
    selectedPath: binPath,
    provenance: 'pin-cache',
  });
}

export function getEngineStatus(resolvers?: EngineStatusResolvers): Promise<ReplayEngineStatus> {
  return detect(resolvers ?? {}).catch(() =>
    buildReplayEngineStatus('unknown-version', null, false),
  );
}

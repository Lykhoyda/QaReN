import { execFileSync } from '../device-exec.js';
import { existsSync, cpSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import yaml from 'yaml';
import { containsClearState } from '../domain/maestro-validator.js';

/**
 * GH#201: true when the flow clears app state and so needs `--app-file` to
 * reinstall on maestro-runner. Every caller passes validator-canonical YAML, so
 * this decides on the parsed command structure via the shared predicate rather
 * than on the flow text — the `- clearState: <appId>` argument form counts, and
 * `clearState: false` or a selector value spelled `clearState` does not.
 */
export function flowUsesClearState(flowText: string): boolean {
  return yaml.parseAllDocuments(flowText).some((doc) => {
    if (doc.errors.length > 0) throw doc.errors[0];
    return containsClearState(doc.toJS());
  });
}

export interface ResolveAppFileDeps {
  /** GH #705: exact simulator UDID to read the container from; `booted` otherwise. */
  deviceId?: string;
  /** Returns the installed `.app` container path for a bundle id, or null. */
  getAppContainer?: (bundleId: string, deviceId?: string) => string | null;
  /** Returns the newest built `.app` under DerivedData, or null. */
  newestDerivedDataApp?: () => string | null;
  /** Existence check (injectable for tests). */
  exists?: (path: string) => boolean;
  /** Copies an installed .app OUT of the device container; returns the copy's path or null. */
  snapshotApp?: (appPath: string) => string | null;
}

/** GH#186 live-gate finding: clearState UNINSTALLS the app, deleting the very
 * container `--app-file` pointed into — the reinstall then read a deleted
 * path. Snapshot the bundle outside the container (APFS clonefile via cp -c
 * fallback to plain copy) so it survives the uninstall. */
function defaultSnapshotApp(appPath: string): string | null {
  try {
    // Fixed per-app destination, replaced each resolve — an mkdtemp per
    // clearState flow would accumulate full .app copies in $TMPDIR until OS
    // reaping (PR #276 review). Concurrent same-app flows can't race: the
    // arbiter makes the flow plane exclusive.
    const destDir = join(tmpdir(), 'rn-appfile-snapshots');
    const dest = join(destDir, basename(appPath));
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(destDir, { recursive: true });
    try {
      execFileSync('cp', ['-Rc', appPath, dest], { timeout: 30_000, stdio: 'ignore' });
    } catch {
      cpSync(appPath, dest, { recursive: true });
    }
    return dest;
  } catch {
    return null;
  }
}

/**
 * GH#201: locate a built `.app` to pass to `maestro-runner --app-file` so an
 * iOS `clearState` flow can reinstall after uninstall. The installed container
 * is the most current source, but its path dies with the uninstall — so it is
 * snapshotted out first. Falls back to the newest DerivedData product.
 */
export function resolveIosAppFile(bundleId: string, deps: ResolveAppFileDeps = {}): string | null {
  const exists = deps.exists ?? existsSync;
  const getAppContainer = deps.getAppContainer ?? defaultGetAppContainer;
  const snapshotApp = deps.snapshotApp ?? defaultSnapshotApp;
  const fromContainer = getAppContainer(bundleId, deps.deviceId);
  if (fromContainer && exists(fromContainer)) {
    const snapshot = snapshotApp(fromContainer);
    if (snapshot) return snapshot;
  }
  const fromDerived = (deps.newestDerivedDataApp ?? (() => null))();
  if (fromDerived && exists(fromDerived)) return fromDerived;
  return null;
}

export type AppFileResolution = { ok: true; appFile?: string } | { ok: false; error: string };

/**
 * GH#201: decide the `--app-file` value for a single flow. Returns the explicit
 * override untouched; otherwise only an iOS `clearState` flow needs one (so it
 * can reinstall after uninstall).
 */
export function resolveAppFileForClearState(
  platform: 'ios' | 'android',
  flowText: string,
  headerAppId: string | undefined,
  explicitAppFile?: string,
  deps?: ResolveAppFileDeps,
): AppFileResolution {
  if (explicitAppFile) return { ok: true, appFile: explicitAppFile };
  if (platform !== 'ios' || !flowUsesClearState(flowText)) return { ok: true };
  if (!headerAppId) {
    return {
      ok: false,
      error:
        'Flow uses clearState on iOS but no appId is known to locate the .app. ' +
        'Add `appId:` to the flow header or pass appFile=<path-to-.app>.',
    };
  }
  const appFile = resolveIosAppFile(headerAppId, deps) ?? undefined;
  if (!appFile) {
    return {
      ok: false,
      error:
        `Flow uses clearState on iOS but no built .app could be located for ${headerAppId}. ` +
        'Pass appFile=<path-to-.app> (e.g. <DerivedData>/Build/Products/Debug-iphonesimulator/<App>.app).',
    };
  }
  return { ok: true, appFile };
}

function defaultGetAppContainer(bundleId: string, deviceId?: string): string | null {
  try {
    const target = deviceId && !/\s/.test(deviceId) ? deviceId : 'booted';
    const out = execFileSync('xcrun', ['simctl', 'get_app_container', target, bundleId, 'app'], {
      encoding: 'utf8',
      timeout: 5_000,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

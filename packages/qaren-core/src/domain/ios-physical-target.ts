import { isIP } from 'node:net';

/**
 * A physical iPhone the CLI admitted for an installed-app run. The CLI owns discovery, admission,
 * the app's launch and its process proof; the core receives these values over the wire and never
 * runs simctl for this target. Pure.
 */
export interface IosPhysicalTarget {
  /** The hardware UDID: xcodebuild's destination, the lease name and the runner's device id. */
  hardwareUdid: string;
  /** devicectl's CoreDevice identifier; the core passes it on and never uses it itself. */
  coredeviceId: string;
  /** The CoreDevice tunnel address the runner listens on and the host reaches it at. */
  tunnelAddress: string;
  teamId: string;
  runnerBundleId: string;
  /** The app process the CLI launched or reused and proved; the runner binds only this one. */
  appPid: number;
  /**
   * The testIDs the runner may tap, set only by a navigation-only walk with a nonempty list. Absent
   * means the runner only reads. It travels with the target so a relaunched runner keeps the same list.
   */
  navigationTargets?: readonly string[];
}

const KEYS = [
  'appPid',
  'coredeviceId',
  'hardwareUdid',
  'runnerBundleId',
  'teamId',
  'tunnelAddress',
] as const;

function isNavigationTargets(value: unknown): value is string[] | undefined {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.length > 0 &&
      value.every((target) => typeof target === 'string' && target.trim() !== ''))
  );
}

export function isPhysicalIosUdid(value: string): boolean {
  return /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{16}$/.test(value) || /^[0-9A-Fa-f]{40}$/.test(value);
}

export function isIosTeamId(value: string): boolean {
  return /^[A-Z0-9]{10}$/.test(value);
}

/** The runner host app's bundle id signed by `teamId`; its UI-test runner adds `.uitests.xctrunner`. */
export function physicalRunnerBundleId(teamId: string): string {
  return `dev.qaren.runner.${teamId.toLowerCase()}`;
}

export function physicalRunnerTestBundleId(runnerBundleId: string): string {
  return `${runnerBundleId}.uitests.xctrunner`;
}

// A zone index cannot travel in the runner's URL host, and CoreDevice tunnels use routable addresses.
function isTunnelAddress(value: string): boolean {
  return value.trim() === value && !value.includes('%') && isIP(value) !== 0;
}

/** The validated target, or undefined for any missing, extra or malformed field. */
export function parseIosPhysicalTarget(value: unknown): IosPhysicalTarget | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const { navigationTargets, ...identity } = v;
  if (Object.keys(identity).sort().join(',') !== KEYS.join(',')) return undefined;
  if (!isNavigationTargets(navigationTargets)) return undefined;
  const { hardwareUdid, coredeviceId, tunnelAddress, teamId, runnerBundleId, appPid } = identity;
  if (
    typeof hardwareUdid !== 'string' ||
    !isPhysicalIosUdid(hardwareUdid) ||
    typeof coredeviceId !== 'string' ||
    !/^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/.test(
      coredeviceId,
    ) ||
    typeof tunnelAddress !== 'string' ||
    !isTunnelAddress(tunnelAddress) ||
    typeof teamId !== 'string' ||
    !isIosTeamId(teamId) ||
    runnerBundleId !== physicalRunnerBundleId(teamId) ||
    typeof appPid !== 'number' ||
    !Number.isSafeInteger(appPid) ||
    appPid <= 0
  )
    return undefined;
  return {
    hardwareUdid,
    coredeviceId,
    tunnelAddress,
    teamId,
    runnerBundleId,
    appPid,
    ...(navigationTargets ? { navigationTargets } : {}),
  };
}

import { join, relative, sep } from 'node:path';
import {
  lstatSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { isIP } from 'node:net';
import type { IosPhysicalTarget } from '../domain/ios-physical-target.js';
import { isAbort, spawn } from '../domain/cancellation.js';

/** The xcodebuild steps that start QaReN's runner on a physical iPhone. Pure where it can be. */

export const IOS_RUNNER_SIGNING_FAILED = 'IOS_RUNNER_SIGNING_FAILED';

export type SigningFailureCause = 'account' | 'device' | 'profile';

// Each cause has its own next step; none quotes xcodebuild, whose output can name accounts and teams.
const SIGNING_NEXT_STEP: Record<SigningFailureCause, (team: string) => string> = {
  account: (team) =>
    `Xcode has no signed-in account for team ${team}. Add an Apple ID that belongs to team ${team} in Xcode > Settings > Accounts, then rerun`,
  device: (team) =>
    `this iPhone is not registered with team ${team}. Register the iPhone in team ${team}'s Apple Developer account (QaReN never registers devices), then rerun`,
  profile: (team) =>
    `Xcode could not create or use a development provisioning profile for QaReN's runner with team ${team}. Check in Xcode that team ${team} can sign development apps, then rerun`,
};

export class IosRunnerSigningError extends Error {
  readonly nextStep: string;
  constructor(
    readonly signingCause: SigningFailureCause,
    readonly teamId: string,
  ) {
    const nextStep = SIGNING_NEXT_STEP[signingCause](teamId);
    super(`${IOS_RUNNER_SIGNING_FAILED}: ${nextStep}`);
    this.nextStep = nextStep;
    this.name = 'IosRunnerSigningError';
  }
}

// Account first: a missing account also leaves no profiles. The device test precedes the generic profile one.
export function signingFailureCause(output: string): SigningFailureCause | undefined {
  if (/No Account for Team/i.test(output)) return 'account';
  if (
    /no devices from which to generate a provisioning profile|doesn['’]t include the currently selected device|valid provisioning profile for this executable was not found/i.test(
      output,
    )
  )
    return 'device';
  if (/No profiles for/i.test(output)) return 'profile';
  return undefined;
}

// Xcode can name a profile it has not finished writing as a build input; one clean rebuild settles it.
export function isMissingProvisioningInput(output: string): boolean {
  return output.includes('Build input file cannot be found') && output.includes('.mobileprovision');
}

/** Builds are kept per team: products signed for one team never launch for another. */
export function physicalDerivedDataPath(runnerProject: string, teamId: string): string {
  return join(runnerProject, 'build', `DerivedData-device-${teamId.toLowerCase()}`);
}

export type RunnerResultsRemoval =
  | { status: 'removed' | 'absent' }
  | { status: 'unresolved'; detail: string };

/**
 * Removes one team's XCTest results (`Logs/Test`), whose session log holds the text of the fields
 * XCTest queried. Every folder below the runner project must be a real one: a symlink there could
 * point the recursive removal at files QaReN does not own.
 */
export function removePhysicalRunnerResults(
  runnerProject: string,
  teamId: string,
): RunnerResultsRemoval {
  const results = join(physicalDerivedDataPath(runnerProject, teamId), 'Logs', 'Test');
  const unresolved = (detail: string): RunnerResultsRemoval => ({ status: 'unresolved', detail });
  const lstat = (path: string): Stats | undefined => lstatSync(path, { throwIfNoEntry: false });
  try {
    if (!lstat(results)) return { status: 'absent' };
    let path = runnerProject;
    for (const name of relative(runnerProject, results).split(sep)) {
      path = join(path, name);
      const shown = relative(runnerProject, path);
      const stats = lstat(path);
      if (stats?.isSymbolicLink()) return unresolved(`${shown} is a symlink`);
      if (stats && !stats.isDirectory()) return unresolved(`${shown} is not a folder`);
    }
    rmSync(results, { recursive: true, force: true });
    return lstat(results) ? unresolved('Logs/Test is still there') : { status: 'removed' };
  } catch (error) {
    // Node's own message quotes absolute paths, and this reason reaches the receipt.
    return unresolved(`Logs/Test could not be removed (${(error as NodeJS.ErrnoException).code})`);
  }
}

/** The runner's HTTP host: an IPv6 literal is bracketed, IPv4 is plain, a simulator keeps loopback. */
export function runnerHttpHost(physical: Pick<IosPhysicalTarget, 'tunnelAddress'> | undefined) {
  if (!physical) return '127.0.0.1';
  return isIP(physical.tunnelAddress) === 6
    ? `[${physical.tunnelAddress}]`
    : physical.tunnelAddress;
}

export interface PhysicalRunnerProject {
  projectPath: string;
  scheme: string;
  derivedDataPath: string;
}

// Automatic signing may create a profile, but never registers a device with the team.
export function physicalRunnerBuildArgs(
  opts: PhysicalRunnerProject & { teamId: string; runnerBundleId: string },
): string[] {
  return [
    'build-for-testing',
    '-project',
    opts.projectPath,
    '-scheme',
    opts.scheme,
    '-destination',
    'generic/platform=iOS',
    '-derivedDataPath',
    opts.derivedDataPath,
    `DEVELOPMENT_TEAM=${opts.teamId}`,
    `RN_FAST_RUNNER_APP_BUNDLE_ID=${opts.runnerBundleId}`,
    '-allowProvisioningUpdates',
  ];
}

export function physicalRunnerLaunchArgs(
  opts: PhysicalRunnerProject & { onlyTesting: string; hardwareUdid: string },
): string[] {
  return [
    'test-without-building',
    '-project',
    opts.projectPath,
    '-scheme',
    opts.scheme,
    '-destination',
    `id=${opts.hardwareUdid}`,
    '-derivedDataPath',
    opts.derivedDataPath,
    `-only-testing:${opts.onlyTesting}`,
  ];
}

/** The phone runner's launch values; each also goes with TEST_RUNNER_, which xcodebuild strips for XCTest. */
export function buildRunnerPhysicalEnv(
  physical: Pick<IosPhysicalTarget, 'tunnelAddress' | 'appPid' | 'navigationTargets'>,
): Record<string, string> {
  const values: Record<string, string> = {
    RN_FAST_RUNNER_BIND_ADDRESS: physical.tunnelAddress,
    RN_RUNNER_APP_PID: String(physical.appPid),
    RN_RUNNER_PHYSICAL: '1',
    ...(physical.navigationTargets?.length
      ? { RN_RUNNER_NAVIGATION_TARGETS: JSON.stringify(physical.navigationTargets) }
      : {}),
  };
  return Object.fromEntries(
    Object.entries(values).flatMap(([key, value]) => [
      [key, value],
      [`TEST_RUNNER_${key}`, value],
    ]),
  );
}

export interface XcodebuildExit {
  code: number | null;
  output: string;
}

const BUILD_OUTPUT_TAIL = 64 * 1024;

/** One build-phase xcodebuild to its exit, keeping the tail of both streams for classification only. */
export function runXcodebuildCapturing(args: string[], timeoutMs: number): Promise<XcodebuildExit> {
  return new Promise((resolve, reject) => {
    const child = spawn('xcodebuild', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const keep = (chunk: string): void => {
      output = (output + chunk).slice(-BUILD_OUTPUT_TAIL);
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`xcodebuild ${args[0]} did not complete within ${timeoutMs / 1000}s`));
    }, timeoutMs);
    child.stdout!.setEncoding('utf-8');
    child.stdout!.on('data', keep);
    child.stderr!.setEncoding('utf-8');
    child.stderr!.on('data', keep);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(isAbort(err) ? err : new Error(`Failed to spawn xcodebuild: ${err.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

/**
 * The physical runner's build-for-testing: a missing provisioning input earns exactly one rebuild
 * from clean products; a signing failure, or a second failure, refuses with its cause. Other
 * failures carry no xcodebuild text, which can name the signed-in account.
 */
export async function buildPhysicalRunner(input: {
  args: string[];
  derivedDataPath: string;
  teamId: string;
  run: (args: string[]) => Promise<XcodebuildExit>;
  removeProducts?: (productsDir: string) => void;
}): Promise<void> {
  const first = await input.run(input.args);
  if (first.code === 0) return;
  const cause = signingFailureCause(first.output);
  if (cause) throw new IosRunnerSigningError(cause, input.teamId);
  if (!isMissingProvisioningInput(first.output))
    throw new Error(
      `xcodebuild ${input.args[0]} failed (code ${first.code}) building QaReN's iPhone runner`,
    );
  (input.removeProducts ?? ((dir) => rmSync(dir, { recursive: true, force: true })))(
    join(input.derivedDataPath, 'Build', 'Products'),
  );
  const second = await input.run(input.args);
  if (second.code === 0) return;
  throw new IosRunnerSigningError(signingFailureCause(second.output) ?? 'profile', input.teamId);
}

// The session never builds: a cold signed build can outlast the session's start deadline, so the CLI
// runs it as its own stage under the build deadline (runners/ios-physical-build.ts).
export function physicalRunnerNotBuiltMessage(teamId: string): string {
  return `QaReN's iPhone runner for team ${teamId} has no build products; qaren check builds it before the session starts, so re-run qaren check`;
}

export const PHYSICAL_RUNNER_STAMP = 'qaren-runner-stamp.json';

/** What a cached phone build was made from; any difference, or an expired profile, means a rebuild. */
export interface PhysicalRunnerStamp {
  v: 1;
  runnerVersion: string;
  /** `xcodebuild -version` output. */
  xcode: string;
  teamId: string;
  runnerBundleIds: [string, string];
}

function sameStamp(read: unknown, expected: PhysicalRunnerStamp): boolean {
  return JSON.stringify(read) === JSON.stringify(expected);
}

function readStamp(derivedDataPath: string): unknown {
  try {
    return JSON.parse(readFileSync(join(derivedDataPath, PHYSICAL_RUNNER_STAMP), 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * The ExpirationDate of a provisioning profile, read from the plist between its CMS envelope's
 * `<?xml` and `</plist>`; undefined when the bytes hold no such date. Pure.
 */
export function provisioningProfileExpiry(bytes: Buffer): number | undefined {
  const text = bytes.toString('latin1');
  const start = text.indexOf('<?xml');
  const end = start < 0 ? -1 : text.indexOf('</plist>', start);
  if (end < 0) return undefined;
  const plist = text.slice(start, end);
  const date = /<key>ExpirationDate<\/key>\s*<date>([^<]+)<\/date>/.exec(plist)?.[1];
  const ms = date === undefined ? NaN : Date.parse(date);
  return Number.isFinite(ms) ? ms : undefined;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The signed apps a device build leaves under Build/Products: the runner host and its UI-test runner. */
export function signedRunnerProducts(productsDir: string): string[] {
  try {
    return readdirSync(productsDir)
      .filter((dir) => dir.endsWith('-iphoneos') && isDirectory(join(productsDir, dir)))
      .flatMap((dir) =>
        readdirSync(join(productsDir, dir))
          .filter((entry) => entry.endsWith('.app'))
          .map((entry) => join(productsDir, dir, entry)),
      );
  } catch {
    return [];
  }
}

// Both products must carry a profile that is still valid; a half-built folder with one app is not a cache.
export function runnerProfilesValid(productsDir: string, now: number): boolean {
  const apps = signedRunnerProducts(productsDir);
  return (
    apps.length >= 2 &&
    apps.every((app) => {
      try {
        const expiry = provisioningProfileExpiry(
          readFileSync(join(app, 'embedded.mobileprovision')),
        );
        return expiry !== undefined && expiry > now;
      } catch {
        return false;
      }
    })
  );
}

export type PhysicalRunnerBuildStatus = 'built' | 'reused';

/**
 * Builds the team's signed runner, or reuses its cached products when their stamp matches this
 * runner version, Xcode, team and both ids and every product's profile is unexpired. A stamp is
 * written only after a build whose products pass the same profile check, so an unreadable layout
 * costs a rebuild, never a stale launch.
 */
export async function ensurePhysicalRunnerBuilt(input: {
  project: PhysicalRunnerProject;
  teamId: string;
  runnerBundleIds: [string, string];
  /** Either undefined when it could not be read: nothing is then reused or stamped. */
  runnerVersion: string | undefined;
  /** `xcodebuild -version` output. */
  xcode: string | undefined;
  now: number;
  hasTestProduct: () => boolean;
  run: (args: string[]) => Promise<XcodebuildExit>;
  removeProducts?: (productsDir: string) => void;
}): Promise<PhysicalRunnerBuildStatus> {
  const { derivedDataPath } = input.project;
  const products = join(derivedDataPath, 'Build', 'Products');
  const remove = input.removeProducts ?? ((dir) => rmSync(dir, { recursive: true, force: true }));
  const expected: PhysicalRunnerStamp | undefined =
    input.xcode === undefined || input.runnerVersion === undefined
      ? undefined
      : {
          v: 1,
          runnerVersion: input.runnerVersion,
          xcode: input.xcode,
          teamId: input.teamId,
          runnerBundleIds: input.runnerBundleIds,
        };
  if (
    expected &&
    sameStamp(readStamp(derivedDataPath), expected) &&
    input.hasTestProduct() &&
    runnerProfilesValid(products, input.now)
  )
    return 'reused';
  // Products signed with an expired profile or by another Xcode are never relaunched or re-stamped.
  rmSync(join(derivedDataPath, PHYSICAL_RUNNER_STAMP), { force: true });
  remove(products);
  const args = physicalRunnerBuildArgs({
    ...input.project,
    teamId: input.teamId,
    runnerBundleId: input.runnerBundleIds[0],
  });
  await buildPhysicalRunner({
    args,
    derivedDataPath,
    teamId: input.teamId,
    run: input.run,
    removeProducts: remove,
  });
  if (!input.hasTestProduct())
    throw new Error(
      `xcodebuild build-for-testing completed but left no .xctestrun under ${products}`,
    );
  if (expected && runnerProfilesValid(products, input.now))
    writeFileSync(join(derivedDataPath, PHYSICAL_RUNNER_STAMP), `${JSON.stringify(expected)}\n`);
  return 'built';
}

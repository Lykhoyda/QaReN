import { join } from 'node:path';
import { rmSync } from 'node:fs';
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
  constructor(
    readonly signingCause: SigningFailureCause,
    readonly teamId: string,
  ) {
    super(`${IOS_RUNNER_SIGNING_FAILED}: ${SIGNING_NEXT_STEP[signingCause](teamId)}`);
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

/** The runner's HTTP host: an IPv6 literal is bracketed, IPv4 is plain, a simulator keeps loopback. */
export function runnerHttpHost(physical: Pick<IosPhysicalTarget, 'tunnelAddress'> | undefined) {
  if (!physical) return '127.0.0.1';
  return isIP(physical.tunnelAddress) === 6
    ? `[${physical.tunnelAddress}]`
    : physical.tunnelAddress;
}

export interface PhysicalRunnerStartStep {
  action: 'build-for-testing' | 'test-without-building';
  args: string[];
}

export function resolvePhysicalRunnerStartPlan(opts: {
  projectPath: string;
  scheme: string;
  derivedDataPath: string;
  onlyTesting: string;
  hasBuiltTestProduct: boolean;
  physical: Pick<IosPhysicalTarget, 'hardwareUdid' | 'teamId' | 'runnerBundleId'>;
}): PhysicalRunnerStartStep[] {
  const project = ['-project', opts.projectPath, '-scheme', opts.scheme];
  const launch: PhysicalRunnerStartStep = {
    action: 'test-without-building',
    args: [
      'test-without-building',
      ...project,
      '-destination',
      `id=${opts.physical.hardwareUdid}`,
      '-derivedDataPath',
      opts.derivedDataPath,
      `-only-testing:${opts.onlyTesting}`,
    ],
  };
  if (opts.hasBuiltTestProduct) return [launch];
  // Automatic signing may create a profile, but never registers a device with the team.
  const build: PhysicalRunnerStartStep = {
    action: 'build-for-testing',
    args: [
      'build-for-testing',
      ...project,
      '-destination',
      'generic/platform=iOS',
      '-derivedDataPath',
      opts.derivedDataPath,
      `DEVELOPMENT_TEAM=${opts.physical.teamId}`,
      `RN_FAST_RUNNER_APP_BUNDLE_ID=${opts.physical.runnerBundleId}`,
      '-allowProvisioningUpdates',
    ],
  };
  return [build, launch];
}

/** The phone runner's launch values; each also goes with TEST_RUNNER_, which xcodebuild strips for XCTest. */
export function buildRunnerPhysicalEnv(
  physical: Pick<IosPhysicalTarget, 'tunnelAddress' | 'appPid'>,
): Record<string, string> {
  const values: Record<string, string> = {
    RN_FAST_RUNNER_BIND_ADDRESS: physical.tunnelAddress,
    RN_RUNNER_APP_PID: String(physical.appPid),
    RN_RUNNER_PHYSICAL: '1',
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

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isIosTeamId, physicalRunnerBundleId } from '../domain/ios-physical-target.js';
import {
  IOS_RUNNER_SIGNING_FAILED,
  IosRunnerSigningError,
  type PhysicalRunnerBuildStatus,
} from './ios-physical-runner.js';
import { preparePhysicalRunner } from './qaren-ios-runner-client.js';

/**
 * The CLI's runner build stage for a physical iPhone:
 * `node <runtime>/runners/ios-physical-build.js --team <TEAM> --runner-bundle-id <id>`.
 * It builds or reuses the team's signed runner and prints one JSON result line; exit 0 built or
 * reused, 4 a typed refusal, 1 any other failure. The CLI gives it the build deadline, apart from
 * the session's start deadline, so a cold signed build never ends the session's open.
 */
export interface PhysicalRunnerBuildLine {
  v: 1;
  status: PhysicalRunnerBuildStatus | 'refused' | 'failed';
  code?: typeof IOS_RUNNER_SIGNING_FAILED;
  detail?: string;
  next?: string;
}

function parseArgs(args: string[]): { teamId: string; runnerBundleId: string } | undefined {
  if (args.length !== 4) return undefined;
  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    if (!['--team', '--runner-bundle-id'].includes(args[i]) || options.has(args[i]))
      return undefined;
    options.set(args[i], args[i + 1]);
  }
  const teamId = options.get('--team');
  const runnerBundleId = options.get('--runner-bundle-id');
  if (!teamId || !isIosTeamId(teamId) || runnerBundleId !== physicalRunnerBundleId(teamId))
    return undefined;
  return { teamId, runnerBundleId };
}

export async function physicalRunnerBuild(
  args: string[],
  build: typeof preparePhysicalRunner = preparePhysicalRunner,
): Promise<{ line: PhysicalRunnerBuildLine; exitCode: 0 | 1 | 4 }> {
  const target = parseArgs(args);
  if (!target)
    return {
      line: { v: 1, status: 'failed', detail: 'invalid runner build arguments' },
      exitCode: 1,
    };
  try {
    return { line: { v: 1, status: await build(target) }, exitCode: 0 };
  } catch (error) {
    if (error instanceof IosRunnerSigningError)
      return {
        line: {
          v: 1,
          status: 'refused',
          code: IOS_RUNNER_SIGNING_FAILED,
          detail: `Xcode could not sign QaReN's iPhone runner for team ${error.teamId}`,
          next: error.nextStep,
        },
        exitCode: 4,
      };
    // Messages from the build carry no xcodebuild text, which can name the signed-in account.
    return {
      line: {
        v: 1,
        status: 'failed',
        detail: error instanceof Error ? error.message : String(error),
      },
      exitCode: 1,
    };
  }
}

function invokedDirectly(): boolean {
  try {
    return (
      !!process.argv[1] &&
      realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  const { line, exitCode } = await physicalRunnerBuild(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(line)}\n`);
  process.exitCode = exitCode;
}

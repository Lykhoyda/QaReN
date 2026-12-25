import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { sleep } from '../domain/cancellation.js';
import type { launchBundleRequests } from './admission.js';

const LOOK_MS = 250;
const GIVE_UP_MS = 30_000;
const PROGRESS = { waiting: 0, requested: 1, built: 2 } as const;

// Opening a debugger session while the bundle runs can crash the app: Hermes before 250829098.0.17 frees what the
// running code still uses. So on iOS QaReN waits for the app's registration on Metro, which follows the bundle's run.
export function bundleHold({
  counts,
  budgetMs,
  log,
  at,
}: {
  counts: Pick<ReturnType<typeof launchBundleRequests>, 'requested' | 'built' | 'registered'>;
  budgetMs: number;
  log(line: string): void;
  at(): number;
}) {
  let over = false;
  const end = (outcome: 'loaded' | 'build failed' | 'signal missing'): void => {
    over = true;
    log(`ios start: the hold ended at ${at()} ms: ${outcome}`);
  };
  return {
    // A new start of the app: hold it again until its own bundle has run.
    restart(): void {
      over = false;
    },
    // Called with the app's page listed. It only waits: a page that goes away is the next connection's finding.
    async wait(): Promise<void> {
      if (over) return;
      const listedAt = performance.now();
      let progress: number = PROGRESS.waiting;
      let progressAt = listedAt;
      for (let first = true; ; first = false) {
        const registered = counts.registered();
        if (registered) return end('loaded');
        const built = counts.built();
        if (built === 'failed') return end('build failed');
        const now = performance.now();
        const reached =
          built === 'completed'
            ? PROGRESS.built
            : counts.requested()
              ? PROGRESS.requested
              : PROGRESS.waiting;
        if (reached > progress) {
          progress = reached;
          progressAt = now;
        }
        const building = progress === PROGRESS.requested && built === 'none';
        const until = listedAt + budgetMs;
        if (
          registered === undefined ||
          now >= (building ? until : Math.min(until, progressAt + GIVE_UP_MS))
        )
          return end('signal missing');
        if (first)
          log(`ios start: holding the debugger until the app has loaded its bundle at ${at()} ms`);
        await sleep(LOOK_MS);
      }
    },
  };
}

function packageFile(name: string, from: string | undefined): string | undefined {
  if (from === undefined) return undefined;
  try {
    return createRequire(from).resolve(`${name}/package.json`);
  } catch {
    return undefined;
  }
}

function atLeast(file: string | undefined, minor: number, patch: number): boolean {
  if (file === undefined) return false;
  let version: unknown;
  try {
    ({ version } = JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown });
  } catch {
    return false;
  }
  const found = typeof version === 'string' ? /^(\d+)\.(\d+)\.(\d+)/.exec(version) : null;
  if (!found) return false;
  const [major, foundMinor, foundPatch] = found.slice(1).map(Number);
  return major > 0 || foundMinor > minor || (foundMinor === minor && foundPatch >= patch);
}

// Metro prints the registration line since 0.83.2, and an app registers after its bundle has run since React Native
// 0.83. QaReN starts Metro through Expo's CLI, so that Metro must be found; any other one in the app must be as new.
export function registersItsBundle(appRoot: string): boolean {
  const app = join(appRoot, 'package.json');
  const through = (...names: string[]): string | undefined =>
    names.reduce<string | undefined>((from, name) => packageFile(name, from), app);
  const others = [
    through('react-native', '@react-native/community-cli-plugin', 'metro'),
    through('metro'),
  ].filter((file) => file !== undefined);
  return (
    atLeast(through('react-native'), 83, 0) &&
    [through('expo', '@expo/cli', '@expo/metro', 'metro'), ...others].every((file) =>
      atLeast(file, 83, 2),
    )
  );
}

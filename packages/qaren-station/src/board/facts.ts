import { run } from '../processes.ts';
import type { Qaren } from '../qaren.ts';
import { countSteps, qarenVersion, type Facts, type Simulator, type StepCount } from './view.ts';

// A run in progress is read again this often. With the page's own interval the board stays within
// the five seconds people may wait for a change.
const LIVE_MS = 2000;
const SIMULATOR_MS = 10_000;
const VERSION_MS = 60_000;

// One reading that is taken again in the background once it is older than its interval. Nothing is
// read while nobody looks at the board, and at most one reading of each kind runs at a time.
class Reading<T> {
  value: T;
  #at = 0;
  #busy = false;
  #final = false;

  constructor(initial: T) {
    this.value = initial;
  }

  get(intervalMs: number, read: () => Promise<{ value: T; final?: boolean }>): T {
    if (!this.#final && !this.#busy && Date.now() - this.#at >= intervalMs) {
      this.#busy = true;
      void read()
        .then(({ value, final }) => {
          this.value = value;
          this.#final = Boolean(final);
        })
        .catch(() => undefined)
        .finally(() => {
          this.#at = Date.now();
          this.#busy = false;
        });
    }
    return this.value;
  }
}

export class StationFacts implements Facts {
  readonly #qaren: Qaren;
  readonly #device: string;
  readonly #environment: () => Promise<NodeJS.ProcessEnv>;
  readonly #steps = new Map<string, Reading<StepCount | null>>();
  readonly #simulator = new Reading<Simulator>('unknown');
  readonly #version = new Reading<string | null>(null);

  constructor(qaren: Qaren, device: string, environment: () => Promise<NodeJS.ProcessEnv>) {
    this.#qaren = qaren;
    this.#device = device;
    this.#environment = environment;
  }

  steps(runId: string): StepCount | null {
    let reading = this.#steps.get(runId);
    if (!reading) this.#steps.set(runId, (reading = new Reading<StepCount | null>(null)));
    return reading.get(LIVE_MS, async () => {
      const snapshot = (await this.#qaren.watch(runId)) as { state?: unknown } | null;
      // A run that ended does not change again, so it is read once.
      return {
        value: countSteps(snapshot),
        final: snapshot?.state === 'finished' || snapshot?.state === 'incomplete',
      };
    });
  }

  simulator(): Simulator {
    return this.#simulator.get(SIMULATOR_MS, async () => {
      const answer = await run('xcrun', ['simctl', 'list', 'devices', '--json'], {
        env: await this.#environment(),
        seconds: 30,
      });
      return { value: simulatorState(answer.code === 0 ? answer.stdout : null, this.#device) };
    });
  }

  qaren(): string | null {
    return this.#version.get(VERSION_MS, async () => ({
      value: qarenVersion(await this.#qaren.version()),
    }));
  }
}

export function simulatorState(listing: string | null, device: string): Simulator {
  let devices: Record<string, { udid?: string; state?: string }[]>;
  try {
    devices = (JSON.parse(listing ?? '') as { devices: typeof devices }).devices;
  } catch {
    return 'unknown';
  }
  const found = Object.values(devices)
    .flat()
    .find((entry) => entry.udid?.toUpperCase() === device.toUpperCase());
  if (!found) return 'missing';
  if (found.state === 'Booted') return 'booted';
  return found.state === 'Shutdown' ? 'shutdown' : 'unknown';
}

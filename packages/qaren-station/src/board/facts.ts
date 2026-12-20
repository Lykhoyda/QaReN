import { run } from '../processes.ts';
import type { Qaren } from '../qaren.ts';
import {
  countSteps,
  qarenVersion,
  type Facts,
  type ShownRun,
  type Simulator,
  type StepCount,
} from './view.ts';

// A request for the board waits at most this long for fresh readings, then is answered with what
// is known. With the page's pause between reads, a step reaches the page within five seconds.
const WAIT_MS = 2000;
const LIVE_MS = 1000;
const SIMULATOR_MS = 10_000;
const VERSION_MS = 60_000;
// Watch reads that run at once. Each is one `qaren` process.
const WATCHES = 2;

class Reading<T> {
  value: T;
  #at = 0;
  #final = false;

  constructor(initial: T) {
    this.value = initial;
  }

  due(intervalMs: number): boolean {
    return !this.#final && Date.now() - this.#at >= intervalMs;
  }

  async take(read: () => Promise<{ value: T; final?: boolean }>): Promise<void> {
    try {
      const { value, final } = await read();
      this.value = value;
      this.#final = Boolean(final);
    } catch {
      // A failed reading keeps the last value and is taken again at its next interval.
    } finally {
      this.#at = Date.now();
    }
  }
}

// Readings are taken only while someone reads the board, in one round at a time.
export class StationFacts implements Facts {
  readonly #qaren: Qaren;
  readonly #device: string;
  readonly #environment: () => Promise<NodeJS.ProcessEnv>;
  readonly #steps = new Map<string, Reading<StepCount | null>>();
  readonly #simulator = new Reading<Simulator>('unknown');
  readonly #version = new Reading<string | null>(null);
  #round: Promise<void> | null = null;

  constructor(qaren: Qaren, device: string, environment: () => Promise<NodeJS.ProcessEnv>) {
    this.#qaren = qaren;
    this.#device = device;
    this.#environment = environment;
  }

  // Readings of runs the board no longer shows are forgotten. A request joins a round already
  // running rather than starting another, so the processes stay bounded however many people look.
  async refresh(runs: ShownRun[], waitMs = WAIT_MS): Promise<void> {
    const shown = new Set(runs.map(({ runId }) => runId));
    for (const runId of this.#steps.keys()) if (!shown.has(runId)) this.#steps.delete(runId);
    for (const runId of shown) {
      if (!this.#steps.has(runId)) this.#steps.set(runId, new Reading<StepCount | null>(null));
    }
    this.#round ??= this.#take(runs).finally(() => (this.#round = null));
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.#round,
      new Promise((resolve) => (timer = setTimeout(resolve, waitMs))),
    ]);
    clearTimeout(timer);
  }

  async #take(runs: ShownRun[]): Promise<void> {
    const queue = runs
      .filter(({ runId }) => this.#steps.get(runId)?.due(LIVE_MS))
      .sort((a, b) => Number(b.active) - Number(a.active));
    const watch = async () => {
      for (let next = queue.shift(); next; next = queue.shift()) await this.#watch(next);
    };
    await Promise.all([
      this.#simulator.due(SIMULATOR_MS) ? this.#readSimulator() : undefined,
      this.#version.due(VERSION_MS) ? this.#readVersion() : undefined,
      ...Array.from({ length: WATCHES }, watch),
    ]);
  }

  #watch({ runId, active }: ShownRun): Promise<void> {
    return this.#steps.get(runId)!.take(async () => {
      const snapshot = (await this.#qaren.watch(runId)) as { state?: unknown } | null;
      // A run that ended does not change again. Nor does a missing one whose job has ended, so
      // neither is read twice.
      const ended = snapshot?.state === 'finished' || snapshot?.state === 'incomplete';
      return { value: countSteps(snapshot), final: ended || (!active && snapshot === null) };
    });
  }

  #readSimulator(): Promise<void> {
    return this.#simulator.take(async () => {
      const answer = await run('xcrun', ['simctl', 'list', 'devices', '--json'], {
        env: await this.#environment(),
        seconds: 30,
      });
      return { value: simulatorState(answer.code === 0 ? answer.stdout : null, this.#device) };
    });
  }

  #readVersion(): Promise<void> {
    return this.#version.take(async () => ({ value: qarenVersion(await this.#qaren.version()) }));
  }

  steps(runId: string): StepCount | null {
    return this.#steps.get(runId)?.value ?? null;
  }

  simulator(): Simulator {
    return this.#simulator.value;
  }

  qaren(): string | null {
    return this.#version.value;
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

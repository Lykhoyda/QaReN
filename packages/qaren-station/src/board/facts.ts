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

// A request for the board waits at most this long for fresh step counts of running jobs, then is
// answered with what is known. With the page's pause between reads, a step reaches the page within
// five seconds.
const WAIT_MS = 2000;
const LIVE_MS = 1000;
const SIMULATOR_MS = 10_000;
const VERSION_MS = 60_000;
// Watch reads that run at once, each one `qaren` process. Runs whose job ended take at most one of
// them, so a backlog of those never holds back a running job.
const WATCHES = 2;
const HISTORY_WATCHES = 1;
// A reading that could not be taken is tried again after twice as long each time, up to this.
const BACKOFF_MS = 60_000;

class Unreadable extends Error {}

interface Queued {
  run: ShownRun;
  reading: Reading<StepCount | null>;
  done: () => void;
}

class Reading<T> {
  value: T;
  // The reading in progress, from when it is asked for until it is taken.
  pending: Promise<void> | null = null;
  #at = 0;
  #failures = 0;
  #final = false;

  constructor(initial: T) {
    this.value = initial;
  }

  due(intervalMs: number): boolean {
    const wait = Math.min(intervalMs * 2 ** this.#failures, Math.max(intervalMs, BACKOFF_MS));
    return !this.#final && !this.pending && Date.now() - this.#at >= wait;
  }

  async take(read: () => Promise<{ value: T; final?: boolean }>): Promise<void> {
    try {
      const { value, final } = await read();
      this.value = value;
      this.#final = Boolean(final);
      this.#failures = 0;
    } catch {
      // The last value stays; it is read again after the backoff.
      this.#failures += 1;
    } finally {
      this.#at = Date.now();
    }
  }
}

// Readings are taken only while someone reads the board, each kind on its own, so a slow simulator
// or version read never holds back a step count.
export class StationFacts implements Facts {
  readonly #qaren: Qaren;
  readonly #device: string;
  readonly #environment: () => Promise<NodeJS.ProcessEnv>;
  readonly #signal: AbortSignal;
  readonly #steps = new Map<string, Reading<StepCount | null>>();
  readonly #simulator = new Reading<Simulator>('unknown');
  readonly #version = new Reading<string | null>(null);
  readonly #queue: Queued[] = [];
  #watching = 0;
  #historyWatching = 0;

  constructor(
    qaren: Qaren,
    device: string,
    environment: () => Promise<NodeJS.ProcessEnv>,
    signal: AbortSignal,
  ) {
    this.#qaren = qaren;
    this.#device = device;
    this.#environment = environment;
    this.#signal = signal;
    signal.addEventListener('abort', () => this.#drop(() => true), { once: true });
  }

  // Readings of runs the board no longer shows are forgotten, with their queued reads.
  async refresh(runs: ShownRun[], waitMs = WAIT_MS): Promise<void> {
    if (this.#signal.aborted) return;
    const shown = new Set(runs.map(({ runId }) => runId));
    for (const runId of this.#steps.keys()) if (!shown.has(runId)) this.#steps.delete(runId);
    this.#drop(({ reading, run }) => this.#steps.get(run.runId) !== reading);
    if (this.#simulator.due(SIMULATOR_MS)) this.#simulator.pending = this.#readSimulator();
    if (this.#version.due(VERSION_MS)) this.#version.pending = this.#readVersion();
    const live: Promise<void>[] = [];
    for (const run of runs) {
      let reading = this.#steps.get(run.runId);
      if (!reading) this.#steps.set(run.runId, (reading = new Reading<StepCount | null>(null)));
      if (reading.due(LIVE_MS)) this.#enqueue(run, reading);
      if (run.active && reading.pending) live.push(reading.pending);
    }
    this.#pump();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(live),
      new Promise((resolve) => (timer = setTimeout(resolve, waitMs))),
    ]);
    clearTimeout(timer);
  }

  #enqueue(run: ShownRun, reading: Reading<StepCount | null>): void {
    let done!: () => void;
    reading.pending = new Promise<void>((resolve) => (done = resolve)).finally(
      () => (reading.pending = null),
    );
    const entry = { run, reading, done };
    if (run.active) this.#queue.unshift(entry);
    else this.#queue.push(entry);
  }

  #drop(retired: (entry: Queued) => boolean): void {
    for (let i = this.#queue.length - 1; i >= 0; i -= 1) {
      if (retired(this.#queue[i]!)) this.#queue.splice(i, 1)[0]!.done();
    }
  }

  #pump(): void {
    while (this.#watching < WATCHES) {
      const index = this.#queue.findIndex(
        ({ run }) => run.active || this.#historyWatching < HISTORY_WATCHES,
      );
      if (index < 0) return;
      const { run, reading, done } = this.#queue.splice(index, 1)[0]!;
      this.#watching += 1;
      if (!run.active) this.#historyWatching += 1;
      void this.#watch(run, reading).finally(() => {
        this.#watching -= 1;
        if (!run.active) this.#historyWatching -= 1;
        done();
        this.#pump();
      });
    }
  }

  #watch({ runId, active }: ShownRun, reading: Reading<StepCount | null>): Promise<void> {
    return reading.take(async () => {
      const answer = await this.#qaren.watch(runId);
      if (answer === null) throw new Unreadable(runId);
      // A run with no projection keeps none while its job has ended; a running job's run may
      // still start one.
      if (answer === 'missing') return { value: null, final: !active };
      const snapshot = answer.snapshot as { state?: unknown } | null;
      // A run that ended does not change again, so it is not read twice.
      const ended = snapshot?.state === 'finished' || snapshot?.state === 'incomplete';
      return { value: countSteps(snapshot), final: ended };
    });
  }

  #readSimulator(): Promise<void> {
    return this.#simulator
      .take(async () => {
        const answer = await run('xcrun', ['simctl', 'list', 'devices', '--json'], {
          env: await this.#environment(),
          seconds: 30,
        });
        // A failed listing shows as unknown rather than keeping a state no longer proven.
        return { value: simulatorState(answer.code === 0 ? answer.stdout : null, this.#device) };
      })
      .finally(() => (this.#simulator.pending = null));
  }

  #readVersion(): Promise<void> {
    return this.#version
      .take(async () => {
        const version = qarenVersion(await this.#qaren.version());
        if (version === null) throw new Unreadable('version');
        return { value: version };
      })
      .finally(() => (this.#version.pending = null));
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

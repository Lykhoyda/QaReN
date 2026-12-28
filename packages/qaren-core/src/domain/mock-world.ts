import { AsyncLocalStorage } from 'node:async_hooks';
import { isAbort } from './cancellation.js';

// One start per call; a run that needs a third start has an unstable runner and is refused.
export const RUNNER_RELAUNCH_LIMIT = 2;

// The app process and JavaScript runtime a named mock walk was proven in, as the last gate before
// a send or a runner start sees it. `identity` narrows a check to the one an earlier proof returned.
export interface MockWorld {
  // Runner starts spent on repairs, whichever path asked for them.
  starts: number;
  live(identity?: object): boolean;
  // Rejects with the mock refusal when the process or runtime is not the proven one.
  prove(identity?: object): Promise<object>;
}

interface MockScope {
  world: MockWorld;
  establishing?: true;
  repair?: { identity?: object; spent: boolean };
}

const scope = new AsyncLocalStorage<MockScope>();

export const withMockWorld = <T>(world: MockWorld, run: () => T): T => scope.run({ world }, run);

// The walk's own session open: its runner starts are not repairs.
export function establishRunner<T>(run: () => T): T {
  const current = scope.getStore();
  return current ? scope.run({ ...current, establishing: true }, run) : run();
}

export const currentMockWorld = (): MockWorld | undefined => scope.getStore()?.world;

export const isMockWalk = (): boolean => currentMockWorld() !== undefined;

// A repair never pays for a second start, so its first one keeps the whole time it has.
export function runnerStartsOnce(): boolean {
  const current = scope.getStore();
  return current !== undefined && !current.establishing;
}

// Synchronous, so nothing can change between this answer and the send it guards.
export const mockWorldLost = (): boolean => currentMockWorld()?.live() === false;

const mayStart = ({ world, repair }: MockScope): boolean =>
  repair?.spent === false && world.starts < RUNNER_RELAUNCH_LIMIT;

// Runs one repair under the walk's shared start allowance and proves the same app after it, whether it
// succeeded or threw. `disrupts` proves the app before the runner is touched and answers undefined when
// no start is left; otherwise the proof waits until a start is really needed.
export async function repairRunner<T>(
  run: () => Promise<T>,
  disrupts: true,
): Promise<T | undefined>;
export async function repairRunner<T>(run: () => Promise<T>, disrupts: false): Promise<T>;
export async function repairRunner<T>(
  run: () => Promise<T>,
  disrupts: boolean,
): Promise<T | undefined> {
  const current = scope.getStore();
  if (!current || current.establishing || current.repair) return run();
  const { world } = current;
  const repair: NonNullable<MockScope['repair']> = { spent: false };
  if (disrupts) {
    if (!mayStart({ world, repair })) return undefined;
    try {
      repair.identity = await world.prove();
    } catch (error) {
      if (isAbort(error) || !world.live()) throw error;
      return undefined;
    }
  }
  const settled = await scope.run({ world, repair }, run).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  if ('error' in settled && isAbort(settled.error)) throw settled.error;
  if (repair.identity) await world.prove(repair.identity);
  if ('error' in settled) throw settled.error;
  return settled.value;
}

// Proves the app for a runner start. The returned function counts the start and must run immediately
// before the spawn: the proof is awaited, the count and the last runtime check are not.
export async function prepareRunnerStart(runner: string): Promise<() => void> {
  const current = scope.getStore();
  if (!current || current.establishing) return () => {};
  const { world, repair } = current;
  let failure: unknown;
  if (mayStart(current))
    await world.prove(repair!.identity).then(
      (identity) => (repair!.identity = identity),
      (error: unknown) => (failure = error),
    );
  return () => {
    if (failure) throw failure;
    if (!mayStart(current) || !world.live(repair!.identity))
      throw new Error(`${runner} not started: this mocked run may not start it again`);
    repair!.spent = true;
    world.starts += 1;
  };
}

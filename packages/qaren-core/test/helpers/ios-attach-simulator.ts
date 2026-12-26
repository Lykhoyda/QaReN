// The attach of an iOS app on a stand-in simulator with a fake clock: the real admission, process watch,
// bundle hold and Metro counters run against one app process that can end, its page and its bundle.
import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import type { TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import {
  admit,
  launchBundleRequests,
  type AdmissionRefusalFacts,
  type AdmissionSteps,
} from '../../dist/qa/admission.js';
import type { AttachRestart } from '../../dist/qa/admission-facts.js';
import { createIosAppWatch, type AppWatch } from '../../dist/qa/ios-app-watch.js';
import { bundleHold } from '../../dist/qa/ios-bundle-hold.js';
import { TargetReadinessTimeoutError } from '../../dist/cdp/discovery.js';
import { CDPTargetClosedError, DevTargetUnavailableError } from '../../dist/cdp/connect.js';
import { sleep } from '../../dist/domain/cancellation.js';
import { createStop } from '../../dist/qa/stop.js';

const PROVEN = {
  ok: true,
  scriptURL: 'http://127.0.0.1:8081/index.bundle',
  appModules: 3,
} as const;
// What a page whose bundle has not run yet answered in the baseline runs: `__DEV__` undefined.
const UNPROVEN = { targetsTotal: 1, devTrue: 0, devFalse: 0, devUndefined: 1, devUnknown: 0 };
export const WALK_MS = 1_199_000;
export const ATTACH_MS = 120_000;
export const READY_MS = 30_000;

interface Start {
  // Milliseconds after the process started; undefined means never.
  pageAfterMs?: number;
  // The page answers QaReN's checks.
  bundleAfterMs?: number;
  // What Metro sees of this start; each comes with the bundle unless it is given. Infinity means never.
  requestAfterMs?: number;
  builtAfterMs?: number;
  registeredAfterMs?: number;
  buildFailedAfterMs?: number;
}
export const NORMAL: Start = { pageAfterMs: 2_000, bundleAfterMs: 5_000 };

// One simulator with one app: a process that can end, its page on Metro, and its bundle.
export function simulator(
  t: TestContext,
  options: {
    first?: Start;
    next?: Start;
    walkMs?: number;
    // Holds the debugger until the bundle has run, as the walk does when it may.
    hold?: boolean;
    // Metro's counter files that cannot be read.
    unreadable?: string[];
    events?: Record<number, (app: App) => void>;
    steps?: (app: App, watch: AppWatch) => Partial<AdmissionSteps>;
  } = {},
) {
  let now = 0;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  syncBuiltinESMExports();
  t.mock.method(performance, 'now', () => now);
  const stop = createStop();
  const restarts: AttachRestart[] = [];
  const app = new App(() => now, options.next ?? NORMAL);
  app.start(options.first ?? NORMAL);
  const log: string[] = [];
  const counts = launchBundleRequests(
    {
      path: 'requests',
      atLaunch: 0,
      outcomesPath: 'outcomes',
      completedAtLaunch: 0,
      failedAtLaunch: 0,
      registeredPath: 'registered',
      registeredAtLaunch: 0,
    },
    (path) => {
      if (options.unreadable?.includes(path)) throw new Error('ENOENT');
      const { requests, completed, failed, registered } = app.counted();
      return path === 'outcomes'
        ? `${completed} ${failed}\n`
        : `${path === 'requests' ? requests : registered}\n`;
    },
  );
  const hold = options.hold
    ? bundleHold({ counts, budgetMs: ATTACH_MS, log: (line) => log.push(line), at: () => now })
    : undefined;
  const newStart = (): void => {
    counts.relaunching();
    hold?.restart();
  };
  const watch = createIosAppWatch({
    read: async () => {
      if (!app.readable) throw new Error('launchctl did not answer');
      return app.pid;
    },
    alive: (pid) => pid === app.pid,
    onEnd: newStart,
  });
  const steps: AdmissionSteps = {
    metroPort: 8081,
    readinessMs: READY_MS,
    attachBudgetMs: ATTACH_MS,
    remainingMs: () => (options.walkMs ?? WALK_MS) - now,
    waitTargets: async (deadline) => {
      const until = Math.min(deadline, now + READY_MS);
      while (now < until) {
        if (app.page()) return hold?.wait();
        await sleep(500);
      }
      throw new TargetReadinessTimeoutError('no target', 'empty');
    },
    ...(hold
      ? { holdsForBundle: true, bundleRequestCount: counts.count, bundleBuilt: counts.built }
      : {}),
    attach: async () => {
      app.tried.push(now);
      if (!app.page()) throw new CDPTargetClosedError('target closed');
      if (!app.bundle()) throw new DevTargetUnavailableError(UNPROVEN, true, 'page-1');
      app.connected.push(now);
    },
    bundleReady: async () => undefined,
    appAlive: async () => app.pid !== undefined,
    bundleRequested: async () => counts.requested(),
    manifest: async () => ({ ms: 100, attempts: 2 }),
    relaunch: async () => {
      newStart();
      app.sent.push(now);
      app.start();
    },
    foreignDriver: async () => app.driver,
    open: async () => {
      app.opened++;
    },
    prove: async () => PROVEN,
    close: async () => undefined,
    appWatch: watch,
    appStartedAgain: (restart) => void restarts.push(restart),
    ...options.steps?.(app, watch),
  };
  let settled = false;
  const result: Promise<Outcome> = admit(steps, stop).then(
    () => ({ proven: true }) as const,
    (error: Error & { code?: string; meta?: AdmissionRefusalFacts }) => ({ proven: false, error }),
  );
  void result.then(() => (settled = true));
  t.after(async () => {
    stop.begin();
    await result;
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
  return {
    app,
    stop,
    restarts,
    log,
    elapsed: () => now,
    async settle(limit = 700_000): Promise<Outcome> {
      await nextTurn();
      while (!settled) {
        assert.ok(now < limit, `admission had not settled after ${limit} ms`);
        now += 500;
        for (const [at, event] of Object.entries(options.events ?? {}))
          if (Number(at) === now) event(app);
        t.mock.timers.tick(500);
        for (let turn = 0; turn < 4; turn++) await nextTurn();
      }
      return result;
    },
  };
}

export type Outcome =
  | { proven: true }
  | { proven: false; error: Error & { code?: string; meta?: AdmissionRefusalFacts } };

export class App {
  pid: number | undefined;
  readable = true;
  driver: string | undefined;
  opened = 0;
  endedAt: number[] = [];
  readonly sent: number[] = [];
  // Every connection QaReN tried, and those the app answered.
  readonly tried: number[] = [];
  readonly connected: number[] = [];
  #born = 0;
  #start: Start = NORMAL;
  #next: number = 4_000;
  #past = { requests: 0, completed: 0, failed: 0, registered: 0 };
  readonly #now: () => number;
  readonly #later: Start;
  constructor(now: () => number, later: Start) {
    this.#now = now;
    this.#later = later;
  }
  start(start: Start = this.#later): void {
    this.#past = this.counted();
    this.pid = ++this.#next;
    this.#born = this.#now();
    this.#start = start;
  }
  end(): void {
    this.#past = this.counted();
    this.pid = undefined;
    this.endedAt.push(this.#now());
  }
  // What Metro has counted since it started, this process included.
  counted() {
    const start = this.#start;
    const now = (after: number | undefined): number => Number(this.#reached(after));
    return {
      requests: this.#past.requests + now(start.requestAfterMs ?? start.bundleAfterMs),
      completed: this.#past.completed + now(start.builtAfterMs ?? start.bundleAfterMs),
      failed: this.#past.failed + now(start.buildFailedAfterMs),
      registered: this.#past.registered + now(start.registeredAfterMs ?? start.bundleAfterMs),
    };
  }
  page = (): boolean => this.#reached(this.#start.pageAfterMs);
  bundle = (): boolean => this.#reached(this.#start.bundleAfterMs);
  #reached(after: number | undefined): boolean {
    return this.pid !== undefined && after !== undefined && this.#now() - this.#born >= after;
  }
}

export const end = (app: App): void => app.end();

export function proven(outcome: Outcome): void {
  if (!outcome.proven) assert.fail(`admission refused: ${outcome.error.message}`);
}

export function refused(outcome: Outcome): Error & { code?: string; meta: AdmissionRefusalFacts } {
  if (outcome.proven) assert.fail('admission proved the app');
  const { error } = outcome;
  assert.ok(error.meta, `refused without facts: ${error.message}`);
  return error as Error & { code?: string; meta: AdmissionRefusalFacts };
}

export function namesTheEndedApp(
  outcome: Outcome,
): Error & { code?: string; meta: AdmissionRefusalFacts } {
  const error = refused(outcome);
  assert.equal(error.meta.inner, 'app_process_ended');
  assert.equal(error.meta.liveness, 'dead');
  return error;
}

export const secondsSince = (from: number, to: number): number => (to - from) / 1_000;

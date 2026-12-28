import { interruptible, sleep, withCancellation } from '../domain/cancellation.js';

const LOOK_MS = 500;
const READ_RETRY_MS = 2_000;

export interface AppEnd {
  // Epoch milliseconds of the first look that missed the process.
  endedAtMs: number;
  // The process that ended, when it was read before its end: it tells two ends' crash reports apart.
  pid?: number;
}

export class AppEndedError extends Error {
  constructor(readonly end: AppEnd) {
    super("the app's process ended");
    this.name = 'AppEndedError';
  }
}

export interface AppWatch {
  // Aborted with an AppEndedError once the followed process has ended.
  readonly signal: AbortSignal;
  readonly ended: AppEndedError | undefined;
  readonly pid: number | undefined;
  // Follows the process that runs next. `running`: it should be there already, so its absence is an end;
  // `starting`: something else is starting it, so only a process that was seen can end.
  follow(expected: 'running' | 'starting'): void;
  // A launch has just answered with this process. It may end before the next look, and that end counts too.
  launched(pid: number): Promise<void>;
  // One look now, at a process already seen; a wait that failed may have failed because it ended.
  check(): Promise<AppEndedError | undefined>;
  // The followed process id once it is read; rejects with the end when there is none.
  started(): Promise<number>;
  // The process id now, straight from the simulator.
  read(): Promise<number | undefined>;
  // QaReN's own relaunch ends the process on purpose.
  pause(): void;
}

export interface AppWatchSource {
  read(): Promise<number | undefined>;
  alive?(pid: number): boolean;
  // Runs before any wait is interrupted.
  onEnd?(end: AppEnd): void;
}

// Simulator processes are processes of this computer. EPERM still proves one exists.
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

interface Life {
  expected: 'running' | 'starting';
  loop: AbortController;
  gone: AbortController;
  known: Promise<number>;
  seen(pid: number): void;
  pid?: number;
  missedAtMs?: number;
  ended?: AppEndedError;
  looking?: Promise<number>;
}

export function createIosAppWatch(source: AppWatchSource): AppWatch {
  const alive = source.alive ?? processAlive;

  const end = (life: Life): void => {
    life.ended = new AppEndedError({
      endedAtMs: life.missedAtMs ?? Date.now(),
      ...(life.pid === undefined ? {} : { pid: life.pid }),
    });
    source.onEnd?.(life.ended.end);
    life.gone.abort(life.ended);
    life.loop.abort();
  };

  // Answers how long to wait for the next look. A failed read proves nothing.
  const lookOnce = async (life: Life): Promise<number> => {
    if (life.pid !== undefined && alive(life.pid)) {
      life.missedAtMs = undefined;
      return LOOK_MS;
    }
    if (life.pid !== undefined) life.missedAtMs ??= Date.now();
    let running: number | undefined;
    try {
      running = await source.read();
    } catch {
      return READ_RETRY_MS;
    }
    if (life.loop.signal.aborted || (life.pid !== undefined && running === life.pid))
      return LOOK_MS;
    if (life.pid !== undefined) end(life);
    else if (running !== undefined) {
      life.pid = running;
      life.missedAtMs = undefined;
      life.seen(running);
    } else if (life.expected === 'running') {
      if (life.missedAtMs !== undefined) end(life);
      else life.missedAtMs = Date.now();
    }
    return LOOK_MS;
  };
  const look = (life: Life): Promise<number> =>
    (life.looking ??= withCancellation(life.loop.signal, () => lookOnce(life)).finally(() => {
      life.looking = undefined;
    }));

  const begin = (expected: Life['expected']): Life => {
    const gone = new AbortController();
    let seen: Life['seen'] = () => undefined;
    const known = new Promise<number>((resolve, reject) => {
      seen = resolve;
      gone.signal.addEventListener('abort', () => reject(gone.signal.reason), { once: true });
    });
    known.catch(() => undefined);
    return { expected, loop: new AbortController(), gone, known, seen };
  };

  let life = begin('starting');
  return {
    get signal() {
      return life.gone.signal;
    },
    get ended() {
      return life.ended;
    },
    get pid() {
      return life.pid;
    },
    follow(expected) {
      life.loop.abort();
      const next = (life = begin(expected));
      // Its own scope: the caller's deadline must not end the watch.
      void withCancellation(next.loop.signal, async () => {
        while (!next.loop.signal.aborted) await sleep(await look(next));
      }).catch(() => undefined);
    },
    async launched(pid) {
      if (life.loop.signal.aborted) return;
      // First the process followed so far: a launch that started another one shows that it has ended.
      await interruptible(() => look(life));
      if (life.pid !== undefined || life.loop.signal.aborted) return;
      life.pid = pid;
      life.missedAtMs = undefined;
      life.seen(pid);
    },
    async check() {
      const current = life;
      if (current.pid !== undefined && !current.loop.signal.aborted)
        await interruptible(() => look(current));
      return current.ended;
    },
    started: () => interruptible(() => life.known),
    read: () => interruptible(() => source.read()),
    pause: () => life.loop.abort(),
  };
}

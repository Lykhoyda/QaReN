import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { cancellationSignal } from '../../../dist/domain/cancellation.js';
import { QaDispatchError } from '../../../dist/domain/qa-dispatch.js';
import { HandlerError } from '../../../dist/qa/adapt.js';
import { openSession } from '../../../dist/qa/walk.js';
import { boundedCapture, CaptureDeadline } from '../../../dist/qa/capture.js';
import { walkBlock } from '../../../dist/qa/walker.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { JevError } from '../../../dist/qa/questions.js';
import { parsePlan, preparePlan } from '../../../dist/qa/plan.js';
import { failResult, okResult } from '../../../dist/utils.js';
import type { WireRequest } from '../../../dist/qa/wire.js';
import { QaDispatchContext } from '../../../dist/domain/qa-dispatch.js';
import {
  resetActiveSessionInMemoryForTest,
  setActiveSessionInMemoryForTest,
} from '../../../dist/agent-device-wrapper.js';
import {
  _setFastRunnerStateForTest,
  _setFetchForTest,
  finishCutCommand,
  runIOS,
} from '../../../dist/runners/qaren-ios-runner-client.js';
import {
  REQUIRED_IOS_COMMANDS,
  REQUIRED_IOS_FEATURES,
  RUNNER_PROTOCOL_VERSION,
  getPluginVersion,
} from '../../../dist/runners/protocol.js';
import { createDeviceSnapshotHandler } from '../../../dist/handlers/device-session.js';
import { ownClock } from '../../helpers/own-clock.ts';

const root = fileURLToPath(new URL('../../../../../', import.meta.url));
const RECT = { x: 0, y: 0, width: 402, height: 874 };
const nodes = [
  { ref: 'e0', index: 0, parentIndex: -1, depth: 0, type: 'Application', rect: RECT },
  {
    ref: 'e1',
    index: 1,
    parentIndex: 0,
    depth: 1,
    type: 'Button',
    label: 'Start',
    rect: { x: 16, y: 780, width: 370, height: 48 },
  },
];
// Every read: a complete native tree of one app process, labelled as the dev launcher.
const snapshot = async () =>
  okResult(
    { appProcessIdentifier: 41, nodes, truncated: false, normalizationDroppedNodes: 0 },
    {
      meta: {
        foregroundSurface: 'dev_client_picker',
        snapshotVerdict: { state: 'ok', nodeCount: nodes.length, refMapUpdated: true, reasons: [] },
      },
    },
  );

test('an installed-app session opens without the debugger, the model or dev surfaces', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'qaren-installed-session-'));
  let serverRequests = 0;
  const server = createServer((_request, response) => {
    serverRequests++;
    response.setHeader('Content-Type', 'application/json');
    response.end('[]');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
    fetches++;
    return realFetch(...args);
  }) as typeof fetch;
  const envKey = process.env.TYPESAFE_API_KEY;
  process.env.TYPESAFE_API_KEY = 'synthetic-environment-key';
  delete process.env.RN_KEYBOARD_GUARD;
  let close: (() => Promise<void>) | undefined;
  t.after(async () => {
    globalThis.fetch = realFetch;
    if (envKey === undefined) delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY = envKey;
    await close?.();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(scratch, { recursive: true, force: true });
  });
  const plan = '1. Tap "Start"';
  const request: WireRequest = {
    runId: 'synthetic-installed',
    t0: Date.now(),
    walkBudgetMs: 6000,
    attachBudgetMs: 2000,
    plan,
    prepared: preparePlan(plan, parsePlan(plan).blocks!),
    platform: 'ios',
    appId: 'com.example.synthetic',
    appRoot: root,
    runDir: scratch,
    lease: 'synthetic-installed:0123456789abcdef0123456789abcdef',
    target: {
      deviceId: '00000000-0000-0000-0000-000000000000',
      deviceName: 'Synthetic iPhone',
      metroPort: address.port,
      metroUrlForDevice: `http://127.0.0.1:${address.port}`,
      worktree: root,
    },
    appSource: 'installed',
  };
  const session = await openSession(
    request,
    () => undefined,
    () => undefined,
    (onClose) => {
      close = onClose;
    },
    new ObservedPrivacy(),
    undefined,
    () => undefined,
    'synthetic-argument-key',
    undefined,
    () => snapshot,
    async () => ({ active: false, warning: null, fromCache: false, scanMs: 0 }),
    async () => 41,
  );
  const { deps } = session;
  assert.equal(serverRequests, 0, 'nothing asked the debugger port');
  await assert.rejects(
    deps.judge.ask(
      'ready',
      { ready: { type: 'noul', instructions: 'The screen is ready.' } },
      'walk',
    ),
    (error: unknown) => error instanceof JevError && error.code === 'JEV_AUTH_FAILED',
  );
  assert.equal(fetches, 0, 'the judge made no request');
  assert.equal(deps.interruptionVeto, false);
  assert.equal(typeof deps.hideDevMenu, 'function');
  assert.equal(typeof deps.dismissKeyboard, 'function');
  for (const absent of [
    'typeFocused',
    'fillAlreadySet',
    'reactFocused',
    'setByHandler',
    'blurFocusedInput',
  ] as const)
    assert.equal(deps[absent], undefined, absent);
  const written: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    written.push(String(chunk));
    return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  let screen;
  try {
    screen = await deps.captureScreen();
  } finally {
    process.stderr.write = write;
  }
  assert.equal(screen.front, 'app');
  assert.equal(screen.devError, undefined);
  assert.equal(screen.captureCoverage?.react, 'unknown');
  assert.doesNotMatch(written.join(''), /React coverage is unknown|interactive digest/);
  assert.equal(deps.publicationInterrupted?.(), false);
  assert.ok(!deps.continuityEvents?.().some((event) => event.signal === 'dev-client-picker'));
});

test('a session carrying private history inherits it and refuses every Jev question unasked', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'qaren-history-session-'));
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
    fetches++;
    return realFetch(...args);
  }) as typeof fetch;
  let close: (() => Promise<void>) | undefined;
  t.after(async () => {
    globalThis.fetch = realFetch;
    await close?.();
    await rm(scratch, { recursive: true, force: true });
  });
  const plan = '1. Tap "Start"';
  const request: WireRequest = {
    runId: 'synthetic-history',
    t0: Date.now(),
    walkBudgetMs: 6000,
    attachBudgetMs: 2000,
    plan,
    prepared: preparePlan(plan, parsePlan(plan).blocks!),
    platform: 'ios',
    appId: 'com.example.synthetic',
    appRoot: root,
    runDir: scratch,
    lease: 'synthetic-history:0123456789abcdef0123456789abcdef',
    target: {
      deviceId: '00000000-0000-0000-0000-000000000000',
      deviceName: 'Synthetic iPhone',
      metroPort: 65535,
      metroUrlForDevice: 'http://127.0.0.1:65535',
      worktree: root,
    },
    appSource: 'installed',
    privateHistory: true,
  };
  const privacy = new ObservedPrivacy();
  const { deps } = await openSession(
    request,
    () => undefined,
    () => undefined,
    (onClose) => {
      close = onClose;
    },
    privacy,
    undefined,
    () => undefined,
    'synthetic-argument-key',
    undefined,
    () => snapshot,
    async () => ({ active: false, warning: null, fromCache: false, scanMs: 0 }),
    async () => 41,
  );
  assert.equal(privacy.screensWithheld, true);
  assert.equal(privacy.canScreenshot(), false);
  await assert.rejects(
    deps.judge.ask(
      'ready',
      { ready: { type: 'noul', instructions: 'The screen is ready.' } },
      'walk',
    ),
    (error: unknown) => error instanceof JevError && error.code === 'JEV_WITHHELD',
  );
  assert.equal(fetches, 0, 'the judge made no request');
  assert.equal(deps.interruptionVeto, false);
});

type SnapshotHandler = ReturnType<typeof createDeviceSnapshotHandler>;
type AppProcessRead = (appId: string, deviceId: string) => Promise<number | undefined>;

function start(
  handler: SnapshotHandler,
  appProcessId: AppProcessRead,
  options: {
    attachBudgetMs?: number;
    walkBudgetMs?: number;
    checkDriver?: () => Promise<unknown>;
    platform?: 'ios' | 'android';
    appId?: string;
    prepare?: () => void;
  } = {},
) {
  const plan = '1. Tap "Start"';
  const android = options.platform === 'android';
  const request: WireRequest = {
    runId: 'synthetic-installed-start',
    t0: Date.now(),
    walkBudgetMs: options.walkBudgetMs ?? 6000,
    attachBudgetMs: options.attachBudgetMs ?? 2000,
    plan,
    prepared: preparePlan(plan, parsePlan(plan).blocks!),
    platform: options.platform ?? 'ios',
    appId: options.appId ?? 'com.example.synthetic',
    appRoot: root,
    runDir: root,
    lease: 'synthetic-installed-start:0123456789abcdef0123456789abcdef',
    target: {
      deviceId: android ? 'emulator-5554' : '00000000-0000-0000-0000-000000000000',
      deviceName: android ? 'Synthetic_AVD' : 'Synthetic iPhone',
      metroPort: 65535,
      metroUrlForDevice: 'http://127.0.0.1:65535',
      worktree: root,
    },
    appSource: 'installed',
  };
  return openSession(
    request,
    () => undefined,
    () => undefined,
    () => undefined,
    new ObservedPrivacy(),
    undefined,
    () => undefined,
    undefined,
    undefined,
    () => handler,
    async () => {
      await options.checkDriver?.();
      return { active: false, warning: null, fromCache: false, scanMs: 0 };
    },
    appProcessId,
    async () => {
      await options.checkDriver?.();
      return undefined;
    },
    // QaReN's own runner build stands in as not built.
    async () => {
      options.prepare?.();
      return { status: 'deferred', ms: 0 };
    },
  );
}

const completeTree = (pid: number | undefined) =>
  okResult(
    { appProcessIdentifier: pid, nodes, truncated: false, normalizationDroppedNodes: 0 },
    {
      meta: {
        snapshotVerdict: { state: 'ok', nodeCount: nodes.length, refMapUpdated: true, reasons: [] },
      },
    },
  );

const processUnproven = 'INSTALLED_APP_PROCESS_UNPROVEN';
const processRead = 'process-read:com.example.synthetic:00000000-0000-0000-0000-000000000000';
const bindCall = 'bind:false';
const proofCall = 'proof-read:undefined';

function refusal(code: string, message?: RegExp) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof HandlerError);
    assert.equal(error.code, code);
    assert.equal(error.meta, undefined);
    if (message) assert.match(error.message, message);
    return true;
  };
}

type BindingCase = {
  name: string;
  launched?: AppProcessRead;
  bind?: SnapshotHandler;
  skipBinding?: boolean;
  read?: SnapshotHandler;
  code?: string;
  message?: RegExp;
  calls: string[];
};

const bindingCases: BindingCase[] = [
  {
    name: 'binds before the first read-only capture',
    calls: [processRead, 'open', bindCall, proofCall],
  },
  {
    name: 'refuses a missing pre-open process',
    launched: async () => undefined,
    code: processUnproven,
    message: /process-read: no process/,
    calls: [processRead],
  },
  {
    name: 'refuses a failed pre-open process read',
    launched: async () => {
      throw new Error('private diagnostic');
    },
    code: processUnproven,
    message: /process-read: process read failed/,
    calls: [processRead],
  },
  ...[41, 42].map((proofPid) => ({
    name: `refuses a different process at bind before proof could return ${proofPid}`,
    bind: async () => completeTree(42),
    read: async () => completeTree(proofPid),
    code: processUnproven,
    message: /bind: process 41 became 42/,
    calls: [processRead, 'open', bindCall, 'close'],
  })),
  {
    name: 'refuses a bind without a process id',
    bind: async () => completeTree(undefined),
    code: processUnproven,
    message: /bind: no process id in the read/,
    calls: [processRead, 'open', bindCall, 'close'],
  },
  {
    name: 'reports a failed bind with its inner code',
    bind: async () => failResult('private diagnostic', 'RN_FAST_RUNNER_DOWN'),
    code: 'INSTALLED_APP_BIND_FAILED',
    message: /\(RN_FAST_RUNNER_DOWN\)$/,
    calls: [processRead, 'open', bindCall, 'close'],
  },
  {
    name: 'refuses an ordinary read that did not bind the target',
    skipBinding: true,
    code: 'INSTALLED_APP_READ_FAILED',
    message: /\(ACTION_CONTEXT_CHANGED\)$/,
    calls: [processRead, 'open', bindCall, proofCall, 'close'],
  },
  {
    name: 'refuses a different process at proof',
    read: async () => completeTree(42),
    code: processUnproven,
    message: /proof-read: process 41 became 42/,
    calls: [processRead, 'open', bindCall, proofCall, 'close'],
  },
  {
    name: 'refuses a proof without a process id',
    read: async () => completeTree(undefined),
    code: processUnproven,
    message: /proof-read: no process id in the read/,
    calls: [processRead, 'open', bindCall, proofCall, 'close'],
  },
  {
    name: 'refuses a process that exited before proof',
    read: async () =>
      failResult('private diagnostic', {
        code: 'ACTION_CONTEXT_CHANGED',
        reason: 'app-not-running',
      }),
    code: processUnproven,
    message: /proof-read: app not running/,
    calls: [processRead, 'open', bindCall, proofCall, 'close'],
  },
  {
    name: 'admits an empty truncated proof from the same process',
    read: async () => okResult({ appProcessIdentifier: 41, nodes: [], truncated: true }),
    calls: [processRead, 'open', bindCall, proofCall],
  },
];

for (const entry of bindingCases) {
  test(`installed-app start ${entry.name}`, async () => {
    const calls: string[] = [];
    let bound = false;
    const starting = start(
      async (args) => {
        if (args.action !== 'snapshot') {
          calls.push(args.action);
          if (args.action === 'open') {
            assert.equal(args.attachOnly, false);
            assert.equal(args.attachFirst, true);
          }
          return okResult({});
        }
        if (args.qaReadOnly) {
          calls.push(`proof-read:${args.leakRecovery}`);
          if (!bound) throw new QaDispatchError('ACTION_CONTEXT_CHANGED');
          return entry.read?.(args) ?? completeTree(41);
        }
        calls.push(`bind:${args.leakRecovery}`);
        bound = !entry.skipBinding;
        return entry.bind?.(args) ?? completeTree(41);
      },
      async (appId, deviceId) => {
        calls.push(`process-read:${appId}:${deviceId}`);
        return entry.launched ? entry.launched(appId, deviceId) : 41;
      },
    );

    if (entry.code) {
      await assert.rejects(starting, refusal(entry.code, entry.message));
      assert.deepEqual(calls, entry.calls);
    } else {
      const session = await starting;
      try {
        if (!entry.read) {
          const screen = await session.deps.captureScreen();
          assert.equal(screen.appProcessIdentifier, 41);
          assert.equal(session.deps.publicationInterrupted?.(), false);
          assert.equal(calls.pop(), proofCall, 'the walk still uses a read-only capture');
        }
        assert.deepEqual(calls, entry.calls);
      } finally {
        await session.close();
      }
    }
  });
}

const androidProcessRead = 'process-read:com.example.synthetic:emulator-5554';
// An Android tree names no app process: the start reads the process again after each runner read.
const androidTree = () =>
  okResult(
    { nodes, truncated: false, normalizationDroppedNodes: 0 },
    {
      meta: {
        snapshotVerdict: { state: 'ok', nodeCount: nodes.length, refMapUpdated: true, reasons: [] },
      },
    },
  );

const androidCases: {
  name: string;
  pids: (number | undefined)[];
  code?: string;
  message?: RegExp;
  calls: string[];
}[] = [
  {
    name: 'proves the same process after the bind and the proof read',
    pids: [41, 41, 41],
    calls: [
      androidProcessRead,
      'open',
      bindCall,
      androidProcessRead,
      proofCall,
      androidProcessRead,
    ],
  },
  {
    name: 'refuses a process that changed by the bind',
    pids: [41, 42],
    code: processUnproven,
    message: /bind: process 41 became 42/,
    calls: [androidProcessRead, 'open', bindCall, androidProcessRead, 'close'],
  },
  {
    name: 'refuses a process gone by the bind',
    pids: [41, undefined],
    code: processUnproven,
    message: /bind: no process/,
    calls: [androidProcessRead, 'open', bindCall, androidProcessRead, 'close'],
  },
  {
    name: 'refuses a process that changed by the proof read',
    pids: [41, 41, 42],
    code: processUnproven,
    message: /proof-read: process 41 became 42/,
    calls: [
      androidProcessRead,
      'open',
      bindCall,
      androidProcessRead,
      proofCall,
      androidProcessRead,
      'close',
    ],
  },
];

for (const entry of androidCases) {
  test(`Android installed-app start ${entry.name}`, async () => {
    const calls: string[] = [];
    const pids = [...entry.pids];
    const starting = start(
      async (args) => {
        if (args.action !== 'snapshot') {
          calls.push(args.action);
          if (args.action === 'open') {
            assert.equal(args.platform, 'android');
            assert.equal(args.attachOnly, false);
          }
          return okResult({});
        }
        calls.push(
          args.qaReadOnly ? `proof-read:${args.leakRecovery}` : `bind:${args.leakRecovery}`,
        );
        return androidTree();
      },
      async (appId, deviceId) => {
        calls.push(`process-read:${appId}:${deviceId}`);
        return pids.shift();
      },
      { platform: 'android' },
    );

    if (entry.code) {
      await assert.rejects(starting, refusal(entry.code, entry.message));
      assert.deepEqual(calls, entry.calls);
    } else {
      const session = await starting;
      try {
        assert.deepEqual(calls, entry.calls);
      } finally {
        await session.close();
      }
    }
  });
}

// Whether a view lies over an Android list is decided by the paint of its words, and only a read that asks for it has it.
test("an Android step's read asks the device for the paint of the words only when told to", async () => {
  const asked: (boolean | undefined)[] = [];
  const session = await start(
    async (args) => {
      if (args.action !== 'snapshot') return okResult({});
      asked.push(args.textPaint);
      return androidTree();
    },
    async () => 41,
    { platform: 'android' },
  );
  try {
    asked.length = 0;
    await session.deps.captureScreen({ textPaint: true });
    await session.deps.captureScreen();
    assert.deepEqual(asked, [true, undefined]);
  } finally {
    await session.close();
  }
});

test("Android installed-app start refuses QaReN's own runner app before any device read", async () => {
  const calls: string[] = [];
  await assert.rejects(
    start(
      async (args) => {
        calls.push(args.action ?? 'snapshot');
        return okResult({});
      },
      async () => {
        calls.push('process-read');
        return 41;
      },
      {
        platform: 'android',
        appId: 'dev.lykhoyda.qaren.androidrunner',
        prepare: () => calls.push('prepare'),
      },
    ),
    refusal('CORE_REFUSED', /QaReN's own runner apps/),
  );
  // B1c: the own-runner refusal comes before QaReN builds its runner.
  assert.deepEqual(calls, []);
});

const openTimeout = refusal('INSTALLED_APP_OPEN_TIMEOUT', /stage session-open/);

for (const { limit, abortsAtMs, ...budgets } of [
  { attachBudgetMs: 400, walkBudgetMs: 60_000, limit: 'attach budget', abortsAtMs: 400 },
  // The walk ends one second before its budget.
  { attachBudgetMs: 60_000, walkBudgetMs: 1700, limit: 'remaining walk budget', abortsAtMs: 700 },
]) {
  test(
    `installed-app start uses the ${limit} and waits for open cleanup`,
    { timeout: 5000 },
    async (t) => {
      const advance = ownClock(t);
      const calls: [string, number][] = [];
      const note = (call: string) => calls.push([call, Date.now()]);
      let ended = false;
      const starting = assert
        .rejects(
          start(
            async ({ action }) => {
              note(action);
              assert.notEqual(action, 'snapshot');
              if (action === 'close') return okResult({});
              const signal = cancellationSignal();
              if (!signal) return new Promise(() => undefined);
              await once(signal, 'abort');
              note('aborted');
              await delay(100);
              note('cleaned');
              throw signal.reason;
            },
            async () => 41,
            { ...budgets, checkDriver: () => delay(300) },
          ),
          openTimeout,
        )
        .finally(() => (ended = true));
      while (!ended && Date.now() < 2000) await advance(10);
      assert.deepEqual(calls, [
        ['open', 300],
        ['aborted', abortsAtMs],
        ['cleaned', abortsAtMs + 100],
        ['close', abortsAtMs + 100],
      ]);
      await starting;
    },
  );
}

test(
  'installed-app start limits the wait for an open that never cleans up',
  { timeout: 5000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls: string[] = [];
    let settled = false;
    const starting = start(
      async ({ action }) => {
        calls.push(action);
        if (action === 'open') return new Promise(() => undefined);
        return okResult({});
      },
      async () => 41,
      {
        attachBudgetMs: 400,
        checkDriver: () => new Promise((resolve) => setTimeout(resolve, 300)),
      },
    );
    const rejected = assert.rejects(starting, openTimeout).then(() => {
      settled = true;
    });
    t.mock.timers.tick(300);
    await new Promise(setImmediate);
    assert.deepEqual(calls, ['open']);
    t.mock.timers.tick(150);
    await new Promise(setImmediate);
    assert.equal(settled, false);
    assert.deepEqual(calls, ['open']);
    t.mock.timers.tick(35_000);
    await rejected;
    assert.deepEqual(calls, ['open', 'close']);
  },
);

test('installed-app start refuses an open that outruns its timer', { timeout: 5000 }, async () => {
  const calls: string[] = [];
  await assert.rejects(
    start(
      async ({ action }) => {
        calls.push(action);
        if (action === 'open') {
          const until = performance.now() + 500;
          while (performance.now() < until) {
            /* Keep the timer from firing before open resolves. */
          }
        }
        return completeTree(41);
      },
      async () => 41,
      { attachBudgetMs: 400 },
    ),
    openTimeout,
  );
  assert.deepEqual(calls, ['open', 'close']);
});

function captureStartLog(t: TestContext): string[] {
  const lines: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    const prefix = 'qaren-core: installed app: ';
    const line = String(chunk);
    if (line.startsWith(prefix)) {
      lines.push(line.slice(prefix.length).trimEnd());
      return true;
    }
    return Reflect.apply(write, process.stderr, [chunk, ...rest]);
  }) as typeof process.stderr.write;
  t.after(() => {
    process.stderr.write = write;
  });
  return lines;
}

test('installed-app start logs each stage and its process proof', async (t) => {
  // A fractional clock origin can put the deadline difference just above the budget.
  t.mock.method(performance, 'now', () => 1000.3);
  const lines = captureStartLog(t);
  const session = await start(
    async () => completeTree(41),
    async () => 41,
  );
  try {
    assert.deepEqual(
      lines.slice(0, -1).map((line) => line.replace(/\d+ ms/g, '<ms> ms')),
      [
        'start (budget 2 s)',
        'driver-check done in <ms> ms',
        'process-read done in <ms> ms, process 41',
        'session-open done in <ms> ms',
        'bind done in <ms> ms, process 41',
        'proof-read done in <ms> ms, process 41',
        'start done in <ms> ms',
      ],
    );
    assert.match(lines.at(-1)!, /^no debugger and no bundle proof/);
  } finally {
    await session.close();
  }
});

// The first-build hint is iOS's: Android's prepare normally builds the runner before this clock.
for (const platform of ['ios', 'android'] as const)
  test(`installed-app start logs while open is pending and stops after admission (${platform})`, async (t) => {
    t.mock.method(performance, 'now', () => 20_000.2);
    const lines = captureStartLog(t);
    t.mock.timers.enable({ apis: ['setInterval'] });
    const pending = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const starting = start(
      async ({ action }) => {
        if (action === 'open') {
          entered.resolve();
          await pending.promise;
        }
        return completeTree(41);
      },
      async () => 41,
      { attachBudgetMs: 120_000, walkBudgetMs: 125_000, platform },
    );
    await entered.promise;
    t.mock.timers.tick(10_000);
    t.mock.timers.tick(10_000);
    pending.resolve();
    const session = await starting;
    try {
      t.mock.timers.tick(10_000);
      const progress = lines.filter((line) => line.includes(' running for '));
      assert.equal(progress.length, 2);
      for (const line of progress) {
        assert.match(
          line,
          platform === 'ios'
            ? /^session-open running for \d+ s of 120 s; a first start on a device builds or downloads the runner$/
            : /^session-open running for \d+ s of 120 s$/,
        );
      }
    } finally {
      await session.close();
    }
  });

const iosPhysical = {
  hardwareUdid: '00008130-0000000000000001',
  coredeviceId: '11111111-2222-3333-4444-555555555555',
  tunnelAddress: 'fd00::1',
  teamId: 'ABCDE12345',
  runnerBundleId: 'dev.qaren.runner.abcde12345',
  appPid: 36623,
};

// A phone has no simctl: the driver check and the host process read fail the test if they run.
// A phone's plan only reads unless it lists navigation targets; the walk entry refuses any other line.
function startPhysical(
  handler: SnapshotHandler,
  appId = 'com.example.synthetic',
  interaction?: WireRequest['interaction'],
  open = openSession,
) {
  const plan = '1. Wait for "Start"\n✓ "Start"';
  const request: WireRequest = {
    runId: 'synthetic-installed-physical',
    t0: Date.now(),
    walkBudgetMs: 6000,
    attachBudgetMs: 2000,
    plan,
    prepared: preparePlan(plan, parsePlan(plan).blocks!),
    platform: 'ios',
    appId,
    appRoot: root,
    runDir: root,
    lease: 'synthetic-installed-physical:0123456789abcdef0123456789abcdef',
    target: {
      deviceId: iosPhysical.hardwareUdid,
      deviceName: 'Synthetic iPhone',
      metroPort: 65535,
      metroUrlForDevice: 'http://127.0.0.1:65535',
      worktree: root,
      iosPhysical,
    },
    appSource: 'installed',
    ...(interaction ? { interaction } : {}),
  };
  return open(
    request,
    () => undefined,
    () => undefined,
    () => undefined,
    new ObservedPrivacy(),
    undefined,
    () => undefined,
    undefined,
    undefined,
    () => handler,
    async () => assert.fail('the simulator driver check ran for a physical iPhone'),
    async () => assert.fail('the simulator process read ran for a physical iPhone'),
  );
}

function physicalHandler(calls: string[], opens: Record<string, unknown>[], pid?: number) {
  return (async (args: Record<string, unknown>) => {
    if (args.action === 'snapshot') {
      calls.push(args.qaReadOnly ? 'proof-read' : `bind:${args.leakRecovery}`);
      return completeTree(pid);
    }
    calls.push(String(args.action));
    if (args.action === 'open') opens.push(args);
    return okResult({});
  }) as unknown as SnapshotHandler;
}

test('a physical iPhone opens attach-only on the proven process with no simulator reads', async () => {
  const calls: string[] = [];
  const opens: Record<string, unknown>[] = [];
  const session = await startPhysical(physicalHandler(calls, opens, iosPhysical.appPid));
  try {
    assert.equal(opens.length, 1);
    assert.equal(opens[0].attachOnly, true);
    assert.equal(opens[0].deviceId, iosPhysical.hardwareUdid);
    assert.deepEqual(opens[0].iosPhysical, iosPhysical);
    assert.deepEqual(calls, ['open', bindCall, 'proof-read']);
    const { deps } = session;
    assert.deepEqual(deps.mediaUnavailable, { reason: 'physical-device' });
    assert.equal(deps.comparisonScreenshot, undefined);
    assert.equal(await deps.screenshot('01-line1.png'), undefined);
    assert.deepEqual(calls, ['open', bindCall, 'proof-read'], 'no screenshot request');
    assert.equal(deps.readOnly, true);
    assert.equal(deps.dismissKeyboard, undefined);
    const sent = [
      await deps.press('e1', undefined as never),
      await deps.fill('e1', 'text', undefined as never),
      await deps.scroll('down', undefined as never),
      await deps.back(undefined as never),
      await deps.dialog('dismiss', undefined as never),
      await deps.dialog('accept', undefined as never),
    ];
    for (const result of sent) {
      assert.equal(result.ok, false);
      assert.equal(result.executed, false);
      assert.equal(result.mutation, 'none');
      assert.match(result.error ?? '', /^IOS_PHYSICAL_READ_ONLY: /);
    }
    assert.deepEqual(calls, ['open', bindCall, 'proof-read'], 'nothing reached the runner');
  } finally {
    await session.close();
  }
});

// Intent: on a phone, listed testIDs open taps and scrolls; text, dialogs and Back gestures stay closed.
test('a phone with listed testIDs hands them to the runner and opens only press and scroll', async () => {
  const closed = (result: { error?: string; mutation?: string }) =>
    (result.error ?? '').startsWith('IOS_PHYSICAL_READ_ONLY: ') && result.mutation === 'none';
  for (const targets of [['tab-home'], []]) {
    const opens: Record<string, unknown>[] = [];
    const session = await startPhysical(
      physicalHandler([], opens, iosPhysical.appPid),
      'com.example.synthetic',
      { policy: 'navigation-only', targets },
    );
    try {
      assert.deepEqual(
        opens[0].iosPhysical,
        targets.length ? { ...iosPhysical, navigationTargets: targets } : iosPhysical,
      );
      const { deps } = session;
      const reaches = async (send: () => Promise<{ error?: string; mutation?: string }>) => {
        try {
          return !closed(await send());
        } catch {
          return true;
        }
      };
      assert.deepEqual(
        {
          press: await reaches(() => deps.press('e1', undefined as never)),
          scroll: await reaches(() => deps.scroll('down', undefined as never)),
          fill: await reaches(() => deps.fill('e1', 'text', undefined as never)),
          back: await reaches(() => deps.back(undefined as never)),
          dismiss: await reaches(() => deps.dialog('dismiss', undefined as never)),
          accept: await reaches(() => deps.dialog('accept', undefined as never)),
        },
        {
          press: targets.length > 0,
          scroll: targets.length > 0,
          fill: false,
          back: false,
          dismiss: false,
          accept: false,
        },
      );
    } finally {
      await session.close();
    }
  }
});

test('an installed session aborts the pending health request at the next Wait deadline', async (t) => {
  const session = await startPhysical(physicalHandler([], [], iosPhysical.appPid));
  const advance = ownClock(t);
  const deviceId = iosPhysical.hardwareUdid;
  const bundleId = 'com.example.synthetic';
  _setFastRunnerStateForTest({
    schemaVersion: 1,
    pid: process.pid,
    port: 12345,
    deviceId,
    bundleId,
    startedAt: new Date().toISOString(),
    protocolVersion: RUNNER_PROTOCOL_VERSION,
  });
  const health = () =>
    Response.json({
      ok: true,
      protocolVersion: RUNNER_PROTOCOL_VERSION,
      runnerVersion: getPluginVersion(),
      commands: REQUIRED_IOS_COMMANDS,
      capabilities: [...REQUIRED_IOS_FEATURES, 'QA_READ_ONLY_V1'],
    });
  let sent = false;
  let probe: AbortSignal | undefined;
  const late = Promise.withResolvers<Response>();
  _setFetchForTest(async (url, init) => {
    if (String(url).endsWith('/health')) {
      if (!sent) return health();
      probe = init?.signal ?? undefined;
      return late.promise;
    }
    sent = true;
    return new Promise(() => undefined);
  });
  try {
    const cut = assert.rejects(
      boundedCapture(10, () =>
        runIOS({ command: 'snapshot', qaReadOnly: true, deviceId, bundleId }),
      ),
      CaptureDeadline,
    );
    await advance(0);
    assert.ok(sent);
    await advance(10);
    await cut;
    const waiting = walkBlock(parsePlan('1. Wait for "Start" within 1 s').blocks![0], {
      ...session.deps,
      now: Date.now,
      recoverRunner: undefined,
      captureScreen: async () => assert.fail('the reader was not ready'),
    });
    await advance(0);
    assert.equal(probe?.aborted, false);
    await advance(1_000);
    assert.equal(probe?.aborted, true);
    assert.match(String((await waiting).failure?.seen), /TARGET_WAIT_TIMEOUT/);
    late.resolve(health());
    await advance(0);
    assert.equal(await finishCutCommand(), true, 'the late reply did not clear the pending read');
  } finally {
    late.resolve(health());
    _setFastRunnerStateForTest(null);
    _setFetchForTest(fetch);
    await session.close();
  }
});

function promptRunner(t: TestContext) {
  const sends: string[] = [];
  setActiveSessionInMemoryForTest({
    name: 'synthetic-installed-physical',
    platform: 'ios',
    deviceId: iosPhysical.hardwareUdid,
    appId: 'com.example.synthetic',
    openedAt: new Date().toISOString(),
  });
  _setFastRunnerStateForTest({
    pid: process.pid,
    port: 12345,
    deviceId: iosPhysical.hardwareUdid,
    bundleId: 'com.example.synthetic',
    capability: 'test-capability',
    protocolVersion: RUNNER_PROTOCOL_VERSION,
  });
  _setFetchForTest(async (url, init) => {
    if (String(url).endsWith('/health'))
      return Response.json({
        ok: true,
        protocolVersion: RUNNER_PROTOCOL_VERSION,
        runnerVersion: getPluginVersion(),
        commands: REQUIRED_IOS_COMMANDS,
        capabilities: [...REQUIRED_IOS_FEATURES, 'QA_READ_ONLY_V1', 'PLATFORM_PRESENCE_V2'],
      });
    const { command, platformPresence } = JSON.parse(String(init?.body));
    sends.push(platformPresence ? `${command}:presence` : command);
    if (command === 'snapshot' && !platformPresence) return new Promise(() => undefined);
    return Response.json({
      ok: false,
      error: {
        code: 'IOS_OWNER_PROMPT_PRESENT',
        // A presence read must keep the typed refusal even without a code in the message.
        message: platformPresence
          ? 'A system prompt is open on the device.'
          : 'IOS_OWNER_PROMPT_PRESENT: a system prompt is open on the device.',
        mutation: 'none',
      },
    });
  });
  t.after(() => {
    _setFastRunnerStateForTest(null);
    _setFetchForTest(fetch);
    resetActiveSessionInMemoryForTest();
  });
  return sends;
}

test('a phone prompt latched during a cut Wait stops the walk on the presence read', async (t) => {
  // A walk module owns one terminal stop, so independent walks need separate module instances.
  const walk = await import(new URL('../../../dist/qa/walk.js?latched', import.meta.url).href);
  const advance = ownClock(t);
  const bind = physicalHandler([], [], iosPhysical.appPid);
  const snapshot = createDeviceSnapshotHandler();
  let admitted = false;
  const session = await startPhysical(
    (args) => (admitted && args.action === 'snapshot' ? snapshot(args) : bind(args)),
    'com.example.synthetic',
    { policy: 'navigation-only', targets: ['tab-home'] },
    walk.openSession,
  );
  t.after(() => session.close());
  admitted = true;
  const sends = promptRunner(t);
  const waiting = walkBlock(parsePlan('1. Wait for "Start"').blocks![0], {
    ...session.deps,
    walkDeadlineMs: 60_000,
  });
  await advance(0);
  await advance(14_999);
  assert.deepEqual(sends, ['snapshot']);
  await Promise.all([assert.rejects(waiting, { code: 'IOS_OWNER_PROMPT_PRESENT' }), advance(1)]);
  assert.equal(walk.stop.signal.reason.code, 'IOS_OWNER_PROMPT_PRESENT');
  assert.equal((await session.deps.scroll('down', new QaDispatchContext(10, () => 1))).ok, false);
  assert.deepEqual(sends, ['snapshot', 'snapshot:presence']);
});

test('a prompt that answers a phone gesture stops the walk with its own refusal', async (t) => {
  const session = await startPhysical(
    physicalHandler([], [], iosPhysical.appPid),
    'com.example.synthetic',
    { policy: 'navigation-only', targets: ['tab-home'] },
  );
  const sends = promptRunner(t);
  try {
    const scroll = () => session.deps.scroll('down', new QaDispatchContext(10, () => 1));
    await assert.rejects(scroll(), (error: { code?: string }) => {
      assert.equal(error.code, 'IOS_OWNER_PROMPT_PRESENT');
      return true;
    });
    assert.deepEqual(sends, ['drag']);
    assert.equal((await scroll()).ok, false);
    assert.deepEqual(sends, ['drag'], 'nothing was sent after the prompt');
  } finally {
    await session.close();
  }
});

for (const [name, pid] of [
  ['another process', 41],
  ['no process id', undefined],
] as const)
  test(`a physical iPhone refuses a first read of ${name} as a runner ownership mismatch`, async () => {
    const calls: string[] = [];
    await assert.rejects(
      startPhysical(physicalHandler(calls, [], pid)),
      refusal('RUNNER_OWNERSHIP_MISMATCH', /did not read the app process the run proved/),
    );
    assert.deepEqual(calls, ['open', bindCall, 'close']);
  });

test("a physical iPhone refuses to test its own team's runner apps", async () => {
  for (const appId of [
    iosPhysical.runnerBundleId,
    `${iosPhysical.runnerBundleId}.uitests.xctrunner`,
  ])
    await assert.rejects(
      startPhysical(physicalHandler([], []), appId),
      refusal('CORE_REFUSED', /own runner apps/),
    );
});

for (const [code, message] of [
  ['RUNNER_OWNERSHIP_MISMATCH', /did not read the app process the run proved/],
  ['IOS_OWNER_PROMPT_PRESENT', /only the iPhone's owner may answer/],
] as const)
  test(`a phone runner's ${code} at bind keeps its own code`, async () => {
    const calls: string[] = [];
    const handler = (async (args: Record<string, unknown>) => {
      calls.push(args.action === 'snapshot' ? `bind:${args.leakRecovery}` : String(args.action));
      return args.action === 'snapshot' ? failResult('private diagnostic', code) : okResult({});
    }) as unknown as SnapshotHandler;
    await assert.rejects(startPhysical(handler), refusal(code, message));
    assert.deepEqual(calls, ['open', bindCall, 'close']);
  });

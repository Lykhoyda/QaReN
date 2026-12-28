import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { admit, type AdmissionSteps } from '../../../dist/qa/admission.js';
import { createStop } from '../../../dist/qa/stop.js';
import { openSession } from '../../../dist/qa/walk.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { parsePlan, preparePlan } from '../../../dist/qa/plan.js';
import { okResult } from '../../../dist/utils.js';
import type { WireRequest } from '../../../dist/qa/wire.js';

// AI-523: the open carries the deadline it must finish by, so the iOS runner start can be fitted
// inside it and a slow start refuses with its own facts instead of an attach timeout.

const PROVEN = {
  ok: true,
  scriptURL: 'http://127.0.0.1:8081/index.bundle',
  appModules: 3,
} as const;

test('A1 admission hands the session open the attach deadline it runs under', async () => {
  let seen: unknown;
  const before = performance.now();
  const steps: AdmissionSteps = {
    metroPort: 8081,
    readinessMs: 30_000,
    attachBudgetMs: 120_000,
    remainingMs: () => 90_000,
    attach: async () => undefined,
    foreignDriver: async () => undefined,
    open: async (deadline) => {
      seen = deadline;
    },
    prove: async () => PROVEN,
    close: async () => {},
    load: () => 1,
  };
  assert.deepEqual(await admit(steps, createStop()), PROVEN);
  assert.equal(typeof seen, 'number', String(seen));
  assert.ok((seen as number) > before, 'a deadline in the future');
  assert.ok((seen as number) <= performance.now() + 90_000, 'never past the walk budget');
});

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

test('W1 the installed-app start opens the session with its start deadline', async (t) => {
  // Longer than a slow computer needs to start, and half the walk's budget, so the two cannot be mistaken.
  const attachBudgetMs = 600_000;
  const opened: Record<string, unknown>[] = [];
  let openedAt = 0;
  const handler = async (args: Record<string, unknown>) => {
    if (args.action === 'open') {
      openedAt = performance.now();
      opened.push(args);
    }
    return okResult(
      { appProcessIdentifier: 41, nodes, truncated: false, normalizationDroppedNodes: 0 },
      {
        meta: {
          snapshotVerdict: {
            state: 'ok',
            nodeCount: nodes.length,
            refMapUpdated: true,
            reasons: [],
          },
        },
      },
    );
  };
  const plan = '1. Tap "Start"';
  const request: WireRequest = {
    runId: 'synthetic-open-deadline',
    t0: Date.now(),
    walkBudgetMs: 2 * attachBudgetMs,
    attachBudgetMs,
    plan,
    prepared: preparePlan(plan, parsePlan(plan).blocks!),
    platform: 'ios',
    appId: 'com.example.synthetic',
    appRoot: root,
    runDir: root,
    lease: 'synthetic-open-deadline:0123456789abcdef0123456789abcdef',
    target: {
      deviceId: '00000000-0000-0000-0000-000000000000',
      deviceName: 'Synthetic iPhone',
      metroPort: 65535,
      metroUrlForDevice: 'http://127.0.0.1:65535',
      worktree: root,
    },
    appSource: 'installed',
  };
  let close: (() => Promise<void>) | undefined;
  t.after(() => close?.());
  const before = performance.now();
  await openSession(
    request,
    () => undefined,
    () => undefined,
    (onClose) => {
      close = onClose;
    },
    new ObservedPrivacy(),
    undefined,
    () => undefined,
    undefined,
    undefined,
    () => handler as never,
    async () => ({ active: false, warning: null, fromCache: false, scanMs: 0 }),
    async () => 41,
  );
  assert.equal(opened.length, 1);
  const deadline = opened[0]!.openDeadline;
  assert.equal(typeof deadline, 'number', String(deadline));
  assert.ok((deadline as number) >= before + attachBudgetMs, 'the whole attach budget');
  assert.ok((deadline as number) <= openedAt + attachBudgetMs, 'and no more than it');
});

// QaReN's own Android runner build runs before the attach clock, after the cheap refusals.
type Prepare = NonNullable<Parameters<typeof openSession>[14]>;
type PrepareArgs = Parameters<Prepare>[0];
type StartTextReader = NonNullable<Parameters<typeof openSession>[15]>;

function sessionRequest(options: {
  platform: 'ios' | 'android';
  installed: boolean;
  walkBudgetMs?: number;
  attachBudgetMs?: number;
}): WireRequest {
  const plan = '1. Tap "Start"';
  const android = options.platform === 'android';
  return {
    runId: 'synthetic-runner-prepare',
    t0: Date.now(),
    walkBudgetMs: options.walkBudgetMs ?? 10_000,
    attachBudgetMs: options.attachBudgetMs ?? 2000,
    plan,
    prepared: preparePlan(plan, parsePlan(plan).blocks!),
    platform: options.platform,
    appId: 'com.example.synthetic',
    appRoot: root,
    runDir: root,
    lease: 'synthetic-runner-prepare:0123456789abcdef0123456789abcdef',
    target: {
      deviceId: android ? 'emulator-5554' : '00000000-0000-0000-0000-000000000000',
      deviceName: android ? 'Synthetic_AVD' : 'Synthetic iPhone',
      metroPort: 65535,
      metroUrlForDevice: 'http://127.0.0.1:65535',
      worktree: root,
    },
    ...(options.installed ? { appSource: 'installed' as const } : {}),
  };
}

async function startWith(
  t: { after: (fn: () => unknown) => void },
  request: WireRequest,
  prepare: Prepare,
  events: string[],
  driver: string | undefined = undefined,
  startTextReader: StartTextReader | undefined = undefined,
) {
  let close: (() => Promise<void>) | undefined;
  t.after(() => close?.());
  const opened: number[] = [];
  const handler = async (args: Record<string, unknown>) => {
    if (args.action === 'open') {
      events.push('open');
      opened.push(args.openDeadline as number);
    }
    return okResult(
      {
        ...(request.platform === 'ios' ? { appProcessIdentifier: 41 } : {}),
        nodes,
        truncated: false,
        normalizationDroppedNodes: 0,
      },
      {
        meta: {
          snapshotVerdict: {
            state: 'ok',
            nodeCount: nodes.length,
            refMapUpdated: true,
            reasons: [],
          },
        },
      },
    );
  };
  const session = openSession(
    request,
    () => undefined,
    () => undefined,
    (onClose) => {
      close = onClose;
    },
    new ObservedPrivacy(),
    undefined,
    () => undefined,
    undefined,
    undefined,
    () => handler as never,
    async () => ({ active: false, warning: null, fromCache: false, scanMs: 0 }),
    async () => 41,
    async () => driver,
    prepare,
    startTextReader,
  );
  return { session, opened, close: () => close?.() };
}

test('B1a an Android installed open builds the runner first, then opens on a fresh deadline', async (t) => {
  const events: string[] = [];
  let preparedAt = 0;
  const { session, opened } = await startWith(
    t,
    sessionRequest({
      platform: 'android',
      installed: true,
      walkBudgetMs: 10_000,
      attachBudgetMs: 2000,
    }),
    async () => {
      events.push('prepare');
      await new Promise((resolve) => setTimeout(resolve, 3000));
      preparedAt = performance.now();
      return { status: 'built', ms: 3000 };
    },
    events,
  );
  await session;
  assert.deepEqual(events, ['prepare', 'open']);
  assert.ok(opened[0]! > preparedAt, 'the open deadline starts after the runner build');
  assert.ok(opened[0]! >= preparedAt + 2000 - 50, 'the open keeps its whole 2 s attach budget');
  assert.ok(opened[0]! <= preparedAt + 2000 + 50, 'and no more than its 2 s attach budget');
});

test('B1d an iOS open never builds the Android runner', async (t) => {
  const events: string[] = [];
  const { session } = await startWith(
    t,
    sessionRequest({ platform: 'ios', installed: true }),
    async () => {
      events.push('prepare');
      return { status: 'built', ms: 0 };
    },
    events,
  );
  await session;
  assert.deepEqual(events, ['open']);
});

for (const installed of [false, true])
  test(`B1e a foreign driver refuses before any runner build (${installed ? 'installed' : 'dev'} path)`, async (t) => {
    const events: string[] = [];
    const stderr: string[] = [];
    t.mock.method(process.stderr, 'write', (chunk: unknown) => {
      stderr.push(String(chunk));
      return true;
    });
    const { session } = await startWith(
      t,
      sessionRequest({ platform: 'android', installed }),
      async ({ beforeBuild }: PrepareArgs) => {
        await beforeBuild?.();
        events.push('build');
        return { status: 'built', ms: 0 };
      },
      events,
      'a UIAutomator driver holds the device',
    );
    await assert.rejects(session, (error: Error & { code?: string }) => {
      assert.equal(error.code, 'BUSY_FOREIGN_FLOW');
      assert.equal(error.message, 'a UIAutomator driver holds the device');
      return true;
    });
    assert.deepEqual(events, []);
    assert.ok(!stderr.some((line) => line.includes('driver check allowed')), stderr.join(''));
  });

// Intent: the approved drawn-text plan, row G2.9. The reader lives exactly as long as the session that
// may use it, and only an iOS session of a build QaReN made may use it.
for (const { platform, installed, expected } of [
  { platform: 'ios', installed: false, expected: ['reader started', 'reader stopped'] },
  { platform: 'ios', installed: true, expected: [] },
  { platform: 'android', installed: false, expected: [] },
] as const)
  test(`the text reader on ${platform} (${installed ? 'installed' : 'dev'} path) lives with its session`, async (t) => {
    const reader: string[] = [];
    const { session, close } = await startWith(
      t,
      sessionRequest({ platform, installed }),
      async ({ beforeBuild }: PrepareArgs) => {
        await beforeBuild?.();
        return { status: 'built', ms: 0 };
      },
      [],
      platform === 'android' ? 'a UIAutomator driver holds the device' : undefined,
      () => {
        reader.push('reader started');
        return {
          state: () => 'warming',
          ready: async () => false,
          read: async () => 'timeout',
          stop: () => {
            reader.push('reader stopped');
          },
        };
      },
    );
    // Neither dev session gets an app: no Metro listens here, and the Android device has a foreign driver.
    if (installed) await session;
    else await assert.rejects(session);
    await close();
    assert.deepEqual(reader, expected);
  });

test('B3d a short walk keeps half its remaining time for attaching the app', async (t) => {
  const seen: (PrepareArgs & { start: number })[] = [];
  const record =
    (status: 'built' | 'embedded'): Prepare =>
    async (args) => {
      seen.push({ ...args, start: performance.now() });
      return { status, ms: 0 };
    };
  const short = await startWith(
    t,
    sessionRequest({
      platform: 'android',
      installed: true,
      walkBudgetMs: 10_000,
      attachBudgetMs: 9500,
    }),
    record('built'),
    [],
  );
  await short.session;
  const [first] = seen;
  // The walk deadline is 1 s before the budget's end, so 9 s are left when the build starts: half
  // of them (4.5 s, under the 9.5 s attach budget) for the build and half kept for attaching.
  const buildMs = first.limitAt - first.start;
  assert.ok(buildMs >= 4500 - 50 && buildMs <= 4500 + 50, String(buildMs));
  assert.equal(first.bound.kind, 'walk-reserve');
  assert.ok(
    first.bound.kind === 'walk-reserve' && Math.abs(first.bound.reserveMs - 4500) <= 50,
    JSON.stringify(first.bound),
  );
  // Run-relative start (under 1 s) + the 600 s ceiling + the 9.5 s attach budget, rounded up, + 1 s.
  assert.ok(first.bound.kind === 'walk-reserve' && first.bound.suggestedWalkSeconds === 611);

  const spent = await startWith(
    t,
    sessionRequest({
      platform: 'android',
      installed: true,
      walkBudgetMs: 1000,
      attachBudgetMs: 9500,
    }),
    record('built'),
    [],
  );
  await spent.session.catch(() => undefined);
  assert.ok(Math.abs(seen[1].limitAt - seen[1].start) < 5, 'a spent walk leaves the build no time');
  assert.ok(seen[1].bound.kind === 'walk-reserve' && seen[1].bound.reserveMs === 0);

  const events: string[] = [];
  const embedded = await startWith(
    t,
    sessionRequest({ platform: 'android', installed: true }),
    record('embedded'),
    events,
  );
  await embedded.session;
  assert.deepEqual(events, ['open']);
});

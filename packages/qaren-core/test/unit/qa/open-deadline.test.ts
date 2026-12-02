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
  const opened: Record<string, unknown>[] = [];
  const handler = async (args: Record<string, unknown>) => {
    if (args.action === 'open') opened.push(args);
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
    walkBudgetMs: 6000,
    attachBudgetMs: 2000,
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
  assert.ok((deadline as number) > before, 'a deadline in the future');
  assert.ok((deadline as number) <= before + 2000 + 50, 'inside the 2 s attach budget');
});

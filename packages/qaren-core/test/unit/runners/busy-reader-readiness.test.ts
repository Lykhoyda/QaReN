import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { withDeadline } from '../../../dist/domain/cancellation.js';
import {
  resetActiveSessionInMemoryForTest,
  setActiveSessionInMemoryForTest,
} from '../../../dist/agent-device-wrapper.js';
import { createDeviceSnapshotHandler } from '../../../dist/handlers/device-session.js';
import { unwrap } from '../../../dist/qa/adapt.js';
import { boundedCapture, captureScreen, type NativeObservation } from '../../../dist/qa/capture.js';
import type { Ledger } from '../../../dist/qa/ledger.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { CAPTURE_BUDGET_MS, WAIT_BUDGET_MS } from '../../../dist/qa/timing.js';
import { runPlan } from '../../../dist/qa/walker.js';
import {
  _setFastRunnerStateForTest,
  finishCutCommand,
  getFastRunnerState,
  probeFastRunnerLivenessDetailed,
  recoverDownFastRunner,
  type LivenessProbeDeps,
} from '../../../dist/runners/qaren-ios-runner-client.js';
import {
  getPluginVersion,
  REQUIRED_IOS_COMMANDS,
  REQUIRED_IOS_FEATURES,
} from '../../../dist/runners/protocol.js';
import { scriptedJudge, walker } from '../qa/judgment-fixtures.ts';
import { nativeCapture } from '../qa/platform-presence-fixtures.ts';

const CUT_AFTER_MS = 1_000;
const WORK_LEFT_MS = 4_000;
const ORDINARY_HEALTH_MS = 2_000;
const appId = 'com.test';
const deviceId = 'fixture-ios';

const snapshot = createDeviceSnapshotHandler();

async function read(presenceBudgetMs?: number): Promise<NativeObservation> {
  const { data, meta } = unwrap<NativeObservation>(
    await snapshot({
      action: 'snapshot',
      qaReadOnly: true,
      ...(presenceBudgetMs === undefined ? {} : { platformPresence: true, presenceBudgetMs }),
    }),
  );
  return { ...data, snapshotVerdict: meta?.snapshotVerdict };
}

type Reader = { served: string[]; stop: () => void };

// The iOS reader answers one request at a time and finishes a reading whose caller has hung up, so
// a health question waits behind it.
async function serialReader(
  t: TestContext,
  reading: () => { ms: number; prompt?: boolean },
): Promise<Reader> {
  const served: string[] = [];
  let queue = Promise.resolve();
  const answer = async (request: IncomingMessage, response: ServerResponse) => {
    const { platformPresence } = request.url === '/command' ? await json(request) : {};
    let reply: unknown = {
      ok: true,
      protocolVersion: 2,
      runnerVersion: getPluginVersion(),
      commands: REQUIRED_IOS_COMMANDS,
      capabilities: [...REQUIRED_IOS_FEATURES, 'QA_READ_ONLY_V1', 'PLATFORM_PRESENCE_V2'],
    };
    if (request.url === '/health') served.push('health');
    else {
      const { ms, prompt } = reading();
      await delay(ms);
      served.push('snapshot');
      const { presenceCapture, ...data } = nativeCapture();
      if (prompt) data.nodes[0].type = 'Alert';
      reply = {
        ok: true,
        v: 2,
        data: platformPresence ? { ...data, presenceCapture } : data,
      };
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(reply));
  };
  const server = createServer((request, response) => {
    queue = queue.then(() => answer(request, response));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  _setFastRunnerStateForTest({
    schemaVersion: 1,
    pid: process.pid,
    port: (server.address() as AddressInfo).port,
    deviceId,
    bundleId: appId,
    startedAt: 'now',
    capability: 'fixture-capability',
  });
  setActiveSessionInMemoryForTest({ name: 'qa', platform: 'ios', appId, deviceId });
  const stop = () => {
    server.close();
    server.closeAllConnections();
  };
  t.after(() => {
    _setFastRunnerStateForTest(null);
    resetActiveSessionInMemoryForTest();
    stop();
  });
  return { served, stop };
}

async function cutReading() {
  const limit = new Error('the line reached its limit');
  await assert.rejects(
    withDeadline(performance.now() + CUT_AFTER_MS, limit, () => read()),
    (error) => error === limit,
  );
}

async function healthLimit(deps: LivenessProbeDeps = {}) {
  const asked = { ms: NaN, endsAt: NaN };
  await probeFastRunnerLivenessDetailed({
    ...deps,
    httpProbe: async (_port, ms) => {
      asked.ms = ms;
      asked.endsAt = performance.now() + ms;
      return { ok: false, status: 503 };
    },
  });
  return asked;
}

test('a read after a reading cut 1 s in waits for the 4 s the reader still needs', async (t) => {
  const readings = [CUT_AFTER_MS + WORK_LEFT_MS, 0];
  const { served } = await serialReader(t, () => ({ ms: readings.shift()! }));
  const runner = getFastRunnerState();
  await cutReading();

  await read();

  assert.deepEqual(served, ['health', 'snapshot', 'health', 'snapshot']);
  assert.equal(getFastRunnerState(), runner);
});

test('after a cut reading the health limit ends 22 s after its send, until its own reader answers', async (t) => {
  let ms = 0;
  await serialReader(t, () => ({ ms }));
  await read();
  assert.equal((await healthLimit()).ms, ORDINARY_HEALTH_MS, 'an answered reading adds nothing');

  ms = CUT_AFTER_MS + WORK_LEFT_MS;
  const from = performance.now();
  await cutReading();
  const first = await healthLimit();
  const sentAt = first.endsAt - CAPTURE_BUDGET_MS;
  assert.ok(sentAt >= from && sentAt <= from + CUT_AFTER_MS, `sent ${sentAt - from} ms in`);
  await delay(500);
  const later = await healthLimit();
  assert.ok(Math.abs(later.endsAt - first.endsAt) < 100, 'a later question ends at the same time');
  assert.equal((await healthLimit({ timeoutMs: 500 })).ms, 500, 'an explicit limit stands');

  const other = { ...getFastRunnerState()! };
  assert.equal((await healthLimit({ getState: () => other })).ms, ORDINARY_HEALTH_MS);
  assert.equal(await recoverDownFastRunner(deviceId, appId, true), 'alive', 'it is not restarted');
  assert.equal((await healthLimit()).ms, ORDINARY_HEALTH_MS, 'its answer ends the longer limit');
});

function assertRefused(ledger: Ledger, code: string) {
  assert.equal(ledger.verdict, 'REFUSED', JSON.stringify(ledger));
  if (ledger.verdict === 'REFUSED') assert.equal(ledger.code, code);
}

// The Wait's clock skips its pauses and `nextReadMs`, so only the reading that its limit cuts takes real time.
async function endWait(
  t: TestContext,
  { phone = false, nextReadMs = 0, readerDies = false } = {},
): Promise<{ ledger: Ledger; sinceDeathMs: number }> {
  let skipped = 0;
  const now = () => performance.now() + skipped;
  const started = now();
  let cut = false;
  let diedAt = NaN;
  const reader = await serialReader(t, () => {
    if (cut) {
      skipped += nextReadMs;
      return { ms: 0, prompt: phone };
    }
    if (now() - started < WAIT_BUDGET_MS - CUT_AFTER_MS) return { ms: 0 };
    cut = true;
    if (readerDies)
      setTimeout(
        () => {
          diedAt = performance.now();
          reader.stop();
        },
        CUT_AFTER_MS + WORK_LEFT_MS / 2,
      );
    return { ms: CUT_AFTER_MS + WORK_LEFT_MS };
  });
  const { deps } = walker(
    [],
    scriptedJudge(() => assert.fail('unexpected Jev call')),
  );
  const runner = getFastRunnerState();
  const ledger = await runPlan(parsePlan('1. Wait for "Settings"').blocks!, {
    ...deps,
    now,
    sleep: async (ms) => {
      skipped += ms;
    },
    hideDevMenu: async () => ({ ok: false, proven: false, executed: false }),
    ...(phone ? { readOnly: true as const } : {}),
    finishCutRead: () => finishCutCommand(),
    captureScreen: (options) =>
      boundedCapture(options?.budgetMs, () =>
        captureScreen({
          appId,
          requirePrivateInputs: true,
          releaseApp: phone,
          platformPresence: options?.platformPresence,
          budgetMs: options?.budgetMs,
          now,
          native: (presenceBudgetMs) =>
            read(options?.platformPresence ? presenceBudgetMs : undefined),
          react: async () => ({}),
        }),
      ),
  });
  assert.ok(cut, 'the limit cut a reading');
  assert.equal(getFastRunnerState(), runner);
  return { ledger, sinceDeathMs: performance.now() - diedAt };
}

test('a Wait whose limit cut a slow reading ends with its own failure', async (t) => {
  const { ledger } = await endWait(t);
  assert.equal(ledger.verdict, 'FAIL', JSON.stringify(ledger));
  assert.match(ledger.failure!.seen, /^"Settings" did not appear within 15s/);
});

test('a question open on a phone is named although the cut and the next reading take over 22 s', async (t) => {
  const nextReadMs = CAPTURE_BUDGET_MS - WORK_LEFT_MS + CUT_AFTER_MS;
  const { ledger } = await endWait(t, { phone: true, nextReadMs });
  assertRefused(ledger, 'IOS_OWNER_PROMPT_PRESENT');
});

test('a Wait notices at once that the reader died during the reading it cut', async (t) => {
  const { ledger, sinceDeathMs } = await endWait(t, { readerDies: true });
  assertRefused(ledger, 'NATIVE_CAPTURE_UNAVAILABLE');
  assert.ok(sinceDeathMs < ORDINARY_HEALTH_MS, `${sinceDeathMs} ms after the reader died`);
});

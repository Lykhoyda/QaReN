import '../helpers/no-adb.ts';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import * as android from '../../dist/runners/qaren-android-runner-client.js';
import * as dispatch from '../../dist/domain/qa-dispatch.js';
import * as front from '../../dist/domain/front-window.js';
import * as prompt from '../../dist/domain/play-protect-prompt.js';
import * as guard from '../../dist/runners/play-protect-guard.js';
import {
  REQUIRED_ANDROID_COMMANDS as requiredCommands,
  REQUIRED_ANDROID_FEATURES as requiredFeatures,
  getPluginVersion,
} from '../../dist/runners/protocol.js';
import * as transport from '../../dist/runners/transport-recovery.js';
import { inMock, mockWorld } from './qa/judgment-fixtures.ts';

// Red-first: the module is absent on the base.
const operations: Record<string, any> =
  await import('../../dist/domain/android-front-operation.js').catch(() => ({}));

const deviceId = 'fake-serial';
const appId = 'dev.qaren.testfixture';
const state = {
  schemaVersion: 1,
  hostPort: 28889,
  devicePort: 22089,
  pid: 1,
  protocolVersion: 2,
  startedAt: '',
  deviceId,
  bundleId: appId,
  runnerVersion: getPluginVersion(),
  instanceId: 'runner-a',
  sessionId: 'session-a',
  claimEpoch: 1,
  capability: 'test-capability'.repeat(3),
};

afterEach(() => {
  android._setAndroidRunnerStateForTest(null);
  android._setFetchForTest(globalThis.fetch);
  android._resetCapabilitiesForTest();
  prompt.clearPlayProtectWindowsForTest?.();
});

const Operation = (operations as { AndroidFrontOperation?: new (...args: unknown[]) => any })
  .AndroidFrontOperation;

function operation(deadline = 100) {
  assert.ok(Operation, 'AndroidFrontOperation exists');
  return new Operation(deadline, () => 1);
}

function context(op: any, planned = true, generation = op.readGeneration) {
  return new dispatch.QaDispatchContext(
    100,
    () => 1,
    () => false,
    1,
    {
      operation: op,
      generation,
      planned,
    },
  );
}

test('S1: one no-delivery continuation invalidates the old attempt and authorizes one new send', () => {
  const op = operation();
  const oldGeneration = op.readGeneration;
  const old = context(op);
  old.authorize();
  assert.throws(() => old.refuseFrontEdge('none'), /ACTION_CONTEXT_CHANGED/);
  assert.equal(old.refusedBeforeMutation, true);
  assert.equal(op.frontStopped, true);
  assert.equal(op.cutForRecovery(), 'restartable');
  assert.throws(() => context(op).authorize(), /ACTION_CONTEXT_CHANGED/);
  const permit = op.restored();
  assert.ok(permit);
  assert.equal(op.restart(permit), true);
  assert.equal(op.restart(permit), false);
  assert.throws(() => context(op, true, oldGeneration).authorize(), /ACTION_CONTEXT_CHANGED/);
  assert.throws(() => context(op, false).authorize(), /ACTION_CONTEXT_CHANGED/);
  const fresh = context(op);
  fresh.authorize();
  fresh.settleSend('completed');
  assert.throws(() => context(op).authorize(), /ACTION_CONTEXT_CHANGED/);
});

test('S2: cutting off a pending send stays verify-only after its late none', () => {
  const op = operation();
  const pending = context(op);
  pending.authorize();
  assert.equal(op.cutForRecovery(), 'verify-only');
  pending.settleSend('none');
  assert.equal(op.restored(), undefined);
  assert.equal(op.restart(undefined), false);
  assert.throws(() => context(op).authorize(), /ACTION_CONTEXT_CHANGED/);
});

test('S3: an earlier nested login send closes the parent when the later native send refused none', () => {
  const op = operation();
  const login = context(op, false);
  login.authorize();
  login.settleSend('completed');
  const press = context(op);
  press.authorize();
  assert.throws(() => press.refuseFrontEdge('none'), /ACTION_CONTEXT_CHANGED/);
  assert.equal(op.cutForRecovery(), 'verify-only');
});

test('S4: a send left unsettled by its transport counts as possible, never as zero delivery', () => {
  const op = operation();
  const sibling = context(op);
  sibling.authorize();
  sibling.releaseSends();
  assert.equal(op.cutForRecovery(), 'verify-only');
  const fresh = operation();
  const refused = context(fresh);
  refused.authorize();
  assert.throws(() => refused.refuseFrontEdge('possible'), /ACTION_CONTEXT_CHANGED/);
  assert.equal(refused.refusedBeforeMutation, false);
  assert.equal(fresh.cutForRecovery(), 'verify-only');
});

test('S5: a second front stop seals a still-unused renewed send', () => {
  const op = operation();
  assert.equal(op.cutForRecovery(), 'restartable');
  assert.equal(op.restart(op.restored()), true);
  assert.equal(op.cutForRecovery(), undefined);
  assert.throws(() => context(op).authorize(), /ACTION_CONTEXT_CHANGED/);
});

test('S6: a recorded front stop refuses any later send before it can leave', () => {
  const op = operation();
  operations.androidFrontScope?.(op, async () => operations.markAndroidFrontStop?.());
  assert.equal(op.frontStopped, true);
  assert.throws(() => context(op).authorize(), /ACTION_CONTEXT_CHANGED/);
  assert.equal(op.cutForRecovery(), 'restartable');
});

test('H1: full launcher component rejects a same-package namesake and rechecks at launch', async () => {
  const home = 'dev.qa.home/dev.qa.home.actual.Launcher';
  let launches = 0;
  let reads = 0;
  const authorize = async (focus: string) =>
    (await front.confirmRestoredAndroidHome?.(
      home,
      async () => {
        reads++;
        return focus;
      },
      async () => {
        launches++;
        return true;
      },
    )) ?? false;
  assert.equal(
    await authorize('mCurrentFocus=Window{f01 u0 dev.qa.home/dev.qa.home.different.Launcher}'),
    false,
  );
  assert.equal(await authorize('mCurrentFocus=Window{f02 u0 dev.qa.home/.actual.Launcher}'), true);
  assert.equal(reads, 2);
  assert.equal(launches, 1);
});

const endpoint = () => ({
  v: 2,
  ok: true,
  protocolVersion: 2,
  runnerVersion: getPluginVersion(),
  commands: [...requiredCommands, 'playProtectDecline'],
  capabilities: [...requiredFeatures, 'QA_READ_ONLY_V1', 'PLAY_PROTECT_DECLINE_V1'],
  instanceId: state.instanceId,
  sessionId: state.sessionId,
  claimEpoch: state.claimEpoch,
  deviceId,
  appId,
});

async function decline(
  hook: (url: string, init?: RequestInit) => Response | Promise<Response>,
  budget = 1000,
) {
  android._setAndroidRunnerStateForTest(state);
  android._setFetchForTest(async (url, init) => hook(String(url), init));
  return android.sendActiveAndroidPlayProtectDecline?.(
    deviceId,
    appId,
    android.getAndroidRunnerState(),
    'f01',
    budget,
  );
}

test('T1: authenticated command to exact app once, with no hierarchy arguments', async () => {
  let posts = 0;
  const result = await decline((url, init) => {
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + state.capability);
    if (url.endsWith('/health')) {
      assert.equal(url, `http://127.0.0.1:${state.hostPort}/health`);
      assert.notEqual(init?.method, 'POST');
      return Response.json(endpoint());
    }
    assert.equal(url, `http://127.0.0.1:${state.hostPort}/command`);
    assert.equal(init?.method, 'POST');
    posts++;
    const parsed = JSON.parse(String(init?.body));
    assert.deepEqual(Object.keys(parsed).sort(), [
      'appBundleId',
      'budgetMs',
      'command',
      'commandId',
      'token',
    ]);
    assert.equal(parsed.appBundleId, appId);
    assert.equal(parsed.command, 'playProtectDecline');
    assert.equal(parsed.token, 'f01');
    assert.match(parsed.commandId, /^c-/);
    assert.ok(parsed.budgetMs > 0 && parsed.budgetMs <= 1000);
    return Response.json({ v: 2, ok: true, data: { status: 'closed' } });
  });
  assert.equal(posts, 1);
  assert.equal(result, 'closed');
});

test('T2: compatible old health issues no decline, mismatched claim and split advertisement refuse', async () => {
  let posts = 0;
  async function check(body: Record<string, unknown>, expected: string) {
    assert.equal(
      await decline((url) => {
        if (url.endsWith('/health')) return Response.json(body);
        posts++;
        return Response.json({ v: 2, ok: true, data: { status: 'closed' } });
      }),
      expected,
    );
  }
  const old = {
    ...endpoint(),
    commands: requiredCommands,
    capabilities: [...requiredFeatures, 'QA_READ_ONLY_V1'],
  };
  await check(old, 'runner-stale');
  await check({ ...old, claimEpoch: 2 }, 'authority-changed');
  await check({ ...old, instanceId: undefined }, 'authority-changed');
  await check({ ...endpoint(), commands: requiredCommands }, 'press-refused');
  assert.equal(posts, 0);
});

test('T3: closed parser refuses strings, extra keys, unknown errors and wrong protocol', async () => {
  for (const body of [
    { v: 2, ok: 'true', data: { status: 'closed' } },
    { v: 2, ok: true, data: { status: 'closed', title: 'FIXTURE_PRIVATE_TITLE' } },
    { v: 2, ok: false, error: { code: 'PLAY_PROTECT_NOT_CLOSED', title: 'FIXTURE_PRIVATE_TITLE' } },
    { v: 2, ok: false, error: { code: 'FIXTURE_PRIVATE_TITLE' } },
    { v: 1, ok: true, data: { status: 'closed' } },
  ]) {
    assert.equal(
      await decline((url) => Response.json(url.endsWith('/health') ? endpoint() : body)),
      'press-refused',
    );
  }
  assert.equal(
    await decline((url) =>
      Response.json(
        url.endsWith('/health')
          ? endpoint()
          : { v: 2, ok: false, error: { code: 'PLAY_PROTECT_NOT_CLOSED' } },
      ),
    ),
    'not-closed',
  );
});

test('T4: a lost or unbounded response body never triggers a second POST or status request', async () => {
  let posts = 0;
  assert.equal(transport.isMutatingCommand('playProtectDecline'), true);
  const result = await decline((url) => {
    if (url.endsWith('/health')) return Response.json(endpoint());
    posts++;
    return new Response(new ReadableStream({ start() {} }));
  }, 400);
  assert.equal(result, 'press-refused');
  assert.equal(posts, 1);
});

test('T4: both authenticated decline legs reject redirects without following', async () => {
  for (const redirectAt of ['/health', '/command']) {
    const legs: Array<{ path: string; redirect?: RequestRedirect }> = [];
    const result = await decline((url, init) => {
      const { pathname: path, origin } = new URL(url);
      legs.push({ path, redirect: init?.redirect });
      if (path === redirectAt) {
        if (init?.redirect === 'error') throw new TypeError('redirect rejected');
        legs.push({ path: '/unexpected-target', redirect: init?.redirect });
        return Response.redirect(origin + '/unexpected-target', 307);
      }
      return Response.json(endpoint());
    });
    assert.equal(result, 'press-refused');
    assert.deepEqual(
      legs,
      (redirectAt === '/health' ? ['/health'] : ['/health', '/command']).map((path) => ({
        path,
        redirect: 'error',
      })),
    );
  }
});

test('T5: malformed health never grants or poisons capabilities and HTTP 401 keeps ownership', async () => {
  let posts = 0;
  const cached = android.getAndroidRunnerCapabilities();
  const malformed = await decline((url) => {
    if (url.endsWith('/health'))
      return Response.json({ ...endpoint(), capabilities: [...endpoint().capabilities, false] });
    posts++;
    throw new Error('unexpected POST');
  });
  assert.equal(malformed, 'press-refused');
  assert.deepEqual(android.getAndroidRunnerCapabilities(), cached);
  assert.equal(posts, 0);
  assert.equal(await decline(() => new Response(null, { status: 401 })), 'authority-changed');
  assert.deepEqual(android.getAndroidRunnerState(), state);
  android._setFetchForTest(async () => {
    throw new Error('no second request');
  });
  assert.equal(
    await decline((url) =>
      url.endsWith('/health') ? Response.json(endpoint()) : new Response(null, { status: 401 }),
    ),
    'authority-changed',
  );
  assert.deepEqual(android.getAndroidRunnerState(), state);
});

function runner(
  reply: (body: Record<string, unknown>) => unknown,
  health: Record<string, unknown> = endpoint(),
) {
  android._setAndroidRunnerStateForTest(state);
  const bodies: Record<string, unknown>[] = [];
  android._setFetchForTest(async (url, init) => {
    if (String(url).endsWith('/health')) return Response.json(health);
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    return Response.json(reply(body));
  });
  return bodies;
}

test('E1: a guarded Android walk send carries the edge flag; an unscoped send does not', async () => {
  const bodies = runner(() => ({ ok: true, data: { tapped: true } }));
  const op = operation();
  await operations.androidFrontScope?.(op, () =>
    android.runAndroid({
      command: 'tap',
      x: 1,
      y: 2,
      bundleId: appId,
      deviceId,
      qaContext: context(op),
    }),
  );
  await android.runAndroid({
    command: 'tap',
    x: 1,
    y: 2,
    bundleId: appId,
    deviceId,
    qaContext: new dispatch.QaDispatchContext(100, () => 1),
  });
  assert.deepEqual(
    bodies.map((body) => body.qaFrontEdge),
    [true, undefined],
  );
});

test('E2: a matched runner without the edge check holds guarded input but keeps its reads', async () => {
  const bodies = runner(() => ({ ok: true, data: { nodes: [] } }), {
    ...endpoint(),
    commands: requiredCommands,
    capabilities: [...requiredFeatures, 'QA_READ_ONLY_V1'],
  });
  for (const args of [{ command: 'back' }, { command: 'tap', x: 1, y: 2 }]) {
    const op = operation();
    const ctx = context(op);
    const result = await operations.androidFrontScope?.(op, () =>
      android.runAndroid({ ...args, bundleId: appId, deviceId, qaContext: ctx }),
    );
    assert.equal(ctx.authorizations, 0);
    assert.equal(result?.isError, true);
    assert.match(String(result?.content?.[0]?.text), /RUNNER_COMMANDS_STALE/);
    assert.equal(op.runnerStale, true);
  }
  assert.equal(bodies.length, 0);
  const op = operation();
  await operations.androidFrontScope?.(op, () =>
    android
      .runAndroid({ command: 'snapshot', bundleId: appId, deviceId, qaReadOnly: true })
      .catch(() => undefined),
  );
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].qaFrontEdge, undefined);
});

test('E5: a zero-input reply that arrives after the runner claim changed cannot reopen the step', async () => {
  android._setAndroidRunnerStateForTest(state);
  android._setFetchForTest(async (url) => {
    if (String(url).endsWith('/health')) return Response.json(endpoint());
    android._setAndroidRunnerStateForTest({ ...state, claimEpoch: 2 });
    return Response.json({
      v: 2,
      ok: false,
      error: { code: 'QA_FRONT_BLOCKED', message: 'QA_FRONT_BLOCKED', mutation: 'none' },
    });
  });
  const op = operation();
  const ctx = context(op);
  await assert.rejects(
    operations.androidFrontScope!(op, () =>
      android.runAndroid({ command: 'tap', x: 1, y: 2, bundleId: appId, qaContext: ctx }),
    ),
  );
  assert.equal(ctx.refusedBeforeMutation, false);
  assert.equal(op.cutForRecovery(), 'verify-only');
});

for (const [mutation, cut] of [
  ['none', 'restartable'],
  ['possible', 'verify-only'],
] as const) {
  test(`E3: a ${mutation} front-edge refusal settles the send and records the stop`, async () => {
    runner(() => ({
      v: 2,
      ok: false,
      error: { code: 'QA_FRONT_BLOCKED', message: 'QA_FRONT_BLOCKED', mutation },
    }));
    const op = operation();
    const ctx = context(op);
    await assert.rejects(
      operations.androidFrontScope!(op, () =>
        android.runAndroid({ command: 'tap', x: 1, y: 2, bundleId: appId, qaContext: ctx }),
      ),
      /ACTION_CONTEXT_CHANGED/,
    );
    assert.equal(ctx.refusedBeforeMutation, mutation === 'none');
    assert.equal(op.frontStopped, true);
    assert.equal(op.cutForRecovery(), cut);
  });
}

test('E4: a guarded read refused for a foreign front records the stop without any send', async () => {
  const bodies = runner(() => ({
    v: 2,
    ok: false,
    error: { code: 'ACTION_CONTEXT_CHANGED', message: 'fixed', reason: 'foreign-front' },
  }));
  const op = operation();
  await operations.androidFrontScope?.(op, () =>
    android
      .runAndroid({ command: 'snapshot', bundleId: appId, deviceId, qaReadOnly: true })
      .catch(() => undefined),
  );
  assert.equal(bodies[0]?.qaFrontEdge, true);
  assert.equal(op.frontStopped, true);
  assert.equal(op.cutForRecovery(), 'restartable');
});

test('W7: the install guard and the walk share one per-run window budget per device', () => {
  assert.ok(prompt.enterPlayProtectWindow, 'shared registry exists');
  const first = prompt.enterPlayProtectWindow(deviceId, 'a1');
  prompt.reservePlayProtectPress(first);
  assert.throws(() => prompt.enterPlayProtectWindow(deviceId, 'a1'), /prompt/);
  for (const token of ['a2', 'a3', 'a4']) prompt.enterPlayProtectWindow(deviceId, token);
  assert.throws(
    () => prompt.enterPlayProtectWindow(deviceId, 'a5'),
    (error: unknown) => {
      return (error as { reason?: string }).reason === 'repeated';
    },
  );
  assert.doesNotThrow(() => prompt.enterPlayProtectWindow('other-serial', 'a5'));
  guard._resetPlayProtectForTest();
  assert.doesNotThrow(() => prompt.enterPlayProtectWindow(deviceId, 'a1'));
});

test('W7: four tokens over two appearances and a restart exhaust at the fifth without another action', () => {
  // Two appearances with two replacement tokens each, then a fifth after restart.
  const actions: string[] = [];
  for (const token of ['b1', 'b2', 'b3', 'b4']) {
    const window = prompt.enterPlayProtectWindow!(deviceId, token);
    prompt.reservePlayProtectPress!(window);
    actions.push(token);
  }
  assert.throws(() => prompt.enterPlayProtectWindow!(deviceId, 'b5'), /prompts came in one run/);
  assert.deepEqual(actions, ['b1', 'b2', 'b3', 'b4']);
});

test("K13: the walk decline accepts Google's label spellings and rejects near-misses", () => {
  const owner = 'com.android.vending';
  const decline = { left: 10, top: 70, right: 50, bottom: 95 };
  const tree = (declineText: string, sendText: string) => [
    { index: 0, text: '', packageName: owner, clickable: false, enabled: true },
    {
      index: 1,
      parent: 0,
      text: sendText,
      packageName: owner,
      clickable: true,
      enabled: true,
      bounds: { left: 10, top: 20, right: 50, bottom: 60 },
    },
    {
      index: 2,
      parent: 0,
      text: declineText,
      packageName: owner,
      clickable: true,
      enabled: true,
      bounds: decline,
    },
  ];
  for (const declineText of ["Don't send", 'Don’t send', "DON'T SEND", 'DON’T SEND'])
    for (const sendText of [
      'Send',
      'SEND',
      'Send this time',
      'SEND THIS TIME',
      'Always send unknown apps',
      'ALWAYS SEND UNKNOWN APPS',
    ])
      assert.deepEqual(prompt.declineTarget(tree(declineText, sendText)), {
        kind: 'press',
        x: 30,
        y: 82,
        label: decline,
      });
  for (const declineText of ['Dont send', "Don't send ", 'Do not send', 'Cancel'])
    assert.deepEqual(prompt.declineTarget(tree(declineText, 'Send')), {
      kind: 'unproven',
      reason: 'no-decline',
    });
  for (const sendText of ['Send now', 'Sent', 'Scan app', 'Install anyway'])
    assert.deepEqual(prompt.declineTarget(tree("Don't send", sendText)), {
      kind: 'unproven',
      reason: 'no-send',
    });
});

const promptFocus = (token: string) =>
  `mCurrentFocus=Window{${token} u0 com.android.vending/com.google.android.finsky.verifier.impl.PlayProtectDialogsActivity}`;
const appFocus = `mCurrentFocus=Window{a0 u0 ${appId}/${appId}.MainActivity}`;

async function recover(
  focuses: string[],
  replies: string[] = ['closed'],
  request: Partial<{ marker: boolean; stale: boolean; budgetMs: number }> = {},
) {
  const { recoverAndroidFront } = await import('../../dist/qa/android-front.js');
  const declines: string[] = [];
  const cuts: number[] = [];
  let reads = 0;
  const result = await recoverAndroidFront(
    deviceId,
    appId,
    {
      marker: false,
      stale: false,
      budgetMs: 4_000,
      ...request,
      cut: () => {
        cuts.push(reads);
        return 'restartable';
      },
    },
    {
      shell: async () => focuses[Math.min(reads++, focuses.length - 1)],
      process: async () => true,
      log: () => undefined,
      decline: async (_serial: string, _app: string, token: string) => {
        declines.push(token);
        return replies[declines.length - 1] ?? 'closed';
      },
    },
  );
  return { result, declines, cuts };
}

test('R1: the exact prompt is cut first, declined once and proven gone on a fresh read', async () => {
  const first = await recover([promptFocus('c1'), appFocus]);
  assert.deepEqual(first.result, { kind: 'restored', declined: true });
  assert.deepEqual(first.declines, ['c1']);
  assert.deepEqual(first.cuts, [1]);
  const again = await recover([promptFocus('c1')]);
  assert.equal(again.result.kind, 'held');
  assert.equal(again.result.reason, 'not-closed');
  assert.deepEqual(again.declines, []);
  assert.equal(again.result.front.refusal.code, 'ANDROID_WALK_PLAY_PROTECT_IN_FRONT');
});

test('R2: a front stop with the app already in front spends the recovery without a decline', async () => {
  assert.deepEqual((await recover([appFocus], [], { marker: true })).result, {
    kind: 'restored',
    declined: false,
  });
  assert.deepEqual((await recover([appFocus])).result, { kind: 'not-applicable' });
  assert.deepEqual((await recover(['garbage'], [], { marker: true })).result, {
    kind: 'not-applicable',
  });
});

test('R3: a stale runner, a moved prompt and a refused press hold without a second decline', async () => {
  const stale = await recover([promptFocus('d1')], [], { marker: true, stale: true });
  assert.equal(stale.result.reason, 'runner-stale');
  assert.deepEqual(stale.declines, []);
  const moved = await recover([promptFocus('d2'), appFocus], ['moved']);
  assert.deepEqual(moved.result, { kind: 'restored', declined: false });
  const refused = await recover([promptFocus('d3'), promptFocus('d3')], ['press-refused']);
  assert.equal(refused.result.reason, 'press-refused');
  const repeat = await recover([promptFocus('d3')]);
  assert.equal(repeat.result.reason, 'press-refused');
  assert.equal(repeat.declines.length, 0);
  const lost = await recover([promptFocus('d4'), promptFocus('d4')], ['closed']);
  assert.equal(lost.result.reason, 'app-not-restored');
  const unproven = await recover([promptFocus('d5')], ['authority-changed']);
  assert.equal(unproven.result.reason, 'unproven');
});

test('S7: a renewed send cannot be followed by more input, a stale runner gets no restart, NaN admits nothing', () => {
  const op = operation();
  op.cutForRecovery();
  op.restart(op.restored());
  const renewed = context(op);
  renewed.authorize();
  renewed.settleSend('possible');
  assert.throws(() => renewed.authorize(), /ACTION_CONTEXT_CHANGED/);
  const stale = operation();
  operations.androidFrontScope?.(stale, () => operations.markAndroidRunnerStale?.());
  assert.equal(stale.cutForRecovery(), 'restartable');
  assert.equal(stale.restored(), undefined);
  assert.throws(
    () => context(new Operation!(Number.NaN, () => 1)).authorize(),
    /ACTION_CONTEXT_CHANGED/,
  );
});

async function openWith(recovery: Record<string, unknown>, attachOnly = false) {
  const { createDeviceSnapshotHandler } = await import('../../dist/handlers/device-session.js');
  const { clearActiveSession } = await import('../../dist/agent-device-wrapper.js');
  const { okResult } = await import('../../dist/utils.js');
  const calls: string[] = [];
  const lines: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const handler = createDeviceSnapshotHandler({
      startAndroidRunner: async () => void calls.push('runner'),
      admitAndroidOpen: async (
        _serial: string,
        _app: string,
        _budget: number,
        launch: (() => Promise<void>) | undefined,
      ) => {
        calls.push(launch ? 'recover' : 'recover without a launch');
        if (recovery.launched === true) await launch!();
        return recovery;
      },
      isAppRunning: async () => true,
      launchAndroidApp: async () => void calls.push('launch'),
      probeAndroidUi: async () => okResult({ nodes: [] }),
      reapAndroidRunner: async () => void calls.push('reap'),
    });
    const result = await handler({
      action: 'open',
      appId,
      deviceId,
      platform: 'android',
      attachOnly,
      openDeadline: performance.now() + 30_000,
    });
    return { result: JSON.parse(result.content[0].text), calls, lines: lines.join('') };
  } finally {
    process.stderr.write = write;
    clearActiveSession();
  }
}

test('O1: a QA open checks before its one launch; a restored app skips it; a HOME restore launches once', async () => {
  const quiet = await openWith({ kind: 'not-applicable' });
  assert.deepEqual(quiet.calls, ['runner', 'recover', 'launch']);
  for (const line of ['android-open runner=ready', 'launch=sent', 'readiness=app'])
    assert.ok(quiet.lines.includes(`qaren-core: ${line}\n`), quiet.lines);
  assert.doesNotMatch(quiet.lines, /play-protect-recovery/);
  const restored = await openWith({ kind: 'restored', launched: false });
  assert.deepEqual(restored.calls, ['runner', 'recover']);
  assert.match(restored.lines, /play-protect-recovery scope=open cut=admission result=restored\n/);
  assert.match(restored.lines, /qaren-core: launch=skipped\n/);
  const home = await openWith({ kind: 'restored', launched: true });
  assert.deepEqual(home.calls, ['runner', 'recover', 'launch']);
  assert.match(home.lines, /qaren-core: launch=sent\n/);
});

test('O2: a held opening launches nothing and carries its fixed hold to the refusal', async () => {
  const held = await openWith({ kind: 'held', reason: 'not-closed' });
  assert.equal(held.calls.includes('launch'), false);
  assert.equal(held.result.ok, false);
  assert.equal(held.result.meta.androidUiReadRefused, true);
  assert.equal(held.result.meta.androidFrontHold, 'not-closed');
  assert.match(held.lines, /play-protect-recovery scope=open cut=admission result=held\n/);
});

async function admitOpen(
  focuses: string[],
  home: string,
  budgetMs = 4_000,
  replies = ['closed'],
  mayLaunch = true,
) {
  const { admitAndroidOpen, HOME_COMMAND } = await import('../../dist/qa/android-front.js');
  const launches: number[] = [];
  let reads = 0;
  const result = await admitAndroidOpen(
    `open-${focuses.join('|').length}-${home.length}-${budgetMs}`,
    appId,
    budgetMs,
    mayLaunch ? async () => void launches.push(reads) : undefined,
    {
      shell: async (_serial: string, command: string) =>
        command === HOME_COMMAND ? home : focuses[Math.min(reads++, focuses.length - 1)],
      process: async () => true,
      log: () => undefined,
      decline: async () => replies.shift() ?? 'closed',
    },
  );
  return { result, launches };
}

const launcherFocus = 'mCurrentFocus=Window{b0 u0 com.example.launcher/com.example.launcher.Home}';

test('O3: a decline that leaves the exact home activity gets one launch at that edge; anything else none', async () => {
  const exact = await admitOpen(
    [promptFocus('e1'), launcherFocus, launcherFocus],
    'priority=0\ncom.example.launcher/.Home',
  );
  assert.deepEqual(exact.result, { kind: 'restored', launched: true });
  assert.equal(exact.launches.length, 1);
  const app = await admitOpen([promptFocus('e2'), appFocus], 'com.example.launcher/.Home');
  assert.deepEqual(app.result, { kind: 'restored', launched: false });
  assert.equal(app.launches.length, 0);
  for (const [focuses, home] of [
    [[promptFocus('e3'), launcherFocus, launcherFocus], 'com.example.launcher/.Other'],
    [[promptFocus('e4'), launcherFocus, promptFocus('e9')], 'com.example.launcher/.Home'],
    [[promptFocus('e5'), launcherFocus, launcherFocus], ''],
  ] as const) {
    const held = await admitOpen([...focuses], home);
    assert.deepEqual(held.result, { kind: 'held', reason: 'app-not-restored' }, home);
    assert.equal(held.launches.length, 0, home);
  }
  const notClosed = await admitOpen([promptFocus('e6'), promptFocus('e6')], 'x/.y', 4_000, [
    'not-closed',
  ]);
  assert.deepEqual(notClosed.result, { kind: 'held', reason: 'not-closed' });
  assert.equal(notClosed.launches.length, 0);
});

test("O4: a named mock walk's open answers the prompt but never launches the app, which would drop its scenario", async () => {
  const open = await inMock(() => openWith({ kind: 'not-applicable' }, true));
  assert.deepEqual(open.calls, ['runner', 'recover without a launch']);
  assert.match(open.lines, /qaren-core: launch=skipped\n/);
  const home = await admitOpen(
    [promptFocus('f1'), launcherFocus, launcherFocus],
    'priority=0\ncom.example.launcher/.Home',
    4_000,
    ['closed'],
    false,
  );
  assert.deepEqual(home, { result: { kind: 'held', reason: 'app-not-restored' }, launches: [] });
});

test('R4: a mock app gone by the time the runner answers gets no decline, and none is reported as sent', async () => {
  const { recoverAndroidFront } = await import('../../dist/qa/android-front.js');
  const world = mockWorld();
  let posts = 0;
  const answer = (url: string) => {
    if (!url.endsWith('/health')) posts++;
    world.alive = false;
    return Response.json(endpoint());
  };
  const recovery = () =>
    recoverAndroidFront(
      deviceId,
      appId,
      { marker: false, stale: false, budgetMs: 4_000, cut: () => 'restartable' },
      {
        shell: async () => promptFocus('f01'),
        process: async () => true,
        log: () => undefined,
        decline: () => decline(answer),
      },
    );
  await assert.rejects(inMock(recovery, world), { code: 'MOCK_SCENARIO_LOST' });
  assert.equal(posts, 0);
  assert.equal(prompt.summarizePlayProtect(deviceId).pressed, 0);
});

// A QA Back on Android leaves only with the bound app and the runner's input-edge check, and its
// guard receipt is logged with fixed words and numbers only.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import * as android from '../../dist/runners/qaren-android-runner-client.js';
import * as dispatch from '../../dist/domain/qa-dispatch.js';
import {
  AndroidFrontOperation,
  androidFrontScope,
} from '../../dist/domain/android-front-operation.js';
import {
  REQUIRED_ANDROID_COMMANDS as requiredCommands,
  REQUIRED_ANDROID_FEATURES as requiredFeatures,
  getPluginVersion,
} from '../../dist/runners/protocol.js';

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
const health = {
  v: 2,
  ok: true,
  protocolVersion: 2,
  runnerVersion: getPluginVersion(),
  commands: [...requiredCommands, 'playProtectDecline'],
  capabilities: [
    ...requiredFeatures,
    'QA_READ_ONLY_V1',
    'PLAY_PROTECT_DECLINE_V1',
    'QA_BACK_GUARD_V1',
  ],
  instanceId: state.instanceId,
  sessionId: state.sessionId,
  claimEpoch: state.claimEpoch,
  deviceId,
  appId,
};

afterEach(() => {
  android._setAndroidRunnerStateForTest(null);
  android._setFetchForTest(globalThis.fetch);
  android._resetCapabilitiesForTest();
});

function runner(reply: (body: Record<string, unknown>) => unknown) {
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

function scoped() {
  const op = new AndroidFrontOperation(100, () => 1);
  const ctx = new dispatch.QaDispatchContext(
    100,
    () => 1,
    () => false,
    1,
    {
      operation: op,
      generation: op.readGeneration,
      planned: true,
    },
  );
  return { op, ctx };
}

async function logged(run: () => Promise<unknown>): Promise<{ lines: string[]; error?: unknown }> {
  const lines: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    await run();
    return { lines };
  } catch (error) {
    return { lines, error };
  } finally {
    process.stderr.write = write;
  }
}

const guardLines = (lines: string[]) => lines.filter((line) => line.includes('android-back-guard'));

test('G1 a QA Back outside the input-edge scope is refused before anything is sent', async () => {
  const bodies = runner(() => ({ ok: true, data: { pressed: true } }));
  const ctx = new dispatch.QaDispatchContext(100, () => 1);
  const result = await android.runAndroid({
    command: 'back',
    bundleId: appId,
    deviceId,
    qaContext: ctx,
  });
  assert.equal(bodies.length, 0);
  assert.equal(ctx.authorizations, 0);
  assert.equal(result.isError, true);
  assert.match(String(result.content?.[0]?.text), /QA_BACK_UNSCOPED/);
});

test('G2 a scoped QA Back without the bound app is refused before anything is sent', async () => {
  const bodies = runner(() => ({ ok: true, data: { pressed: true } }));
  const { op, ctx } = scoped();
  const result = await androidFrontScope(op, () =>
    android.runAndroid({ command: 'back', deviceId, qaContext: ctx }),
  );
  assert.equal(bodies.length, 0);
  assert.equal(ctx.authorizations, 0);
  assert.match(String(result.content?.[0]?.text), /QA_BACK_UNSCOPED/);
});

test('G3 a scoped QA Back carries the edge flag and the bound app, and logs the guard receipt', async () => {
  const bodies = runner(() => ({
    ok: true,
    data: {
      pressed: true,
      backGuard: {
        v: 1,
        scoped: true,
        sampledAtMs: 5100,
        accessibility: 'app',
        windowManager: 'app',
        keyAtMs: 5130,
      },
    },
  }));
  const { op, ctx } = scoped();
  const { lines, error } = await logged(() =>
    androidFrontScope(op, () =>
      android.runAndroid({ command: 'back', bundleId: appId, deviceId, qaContext: ctx }),
    ),
  );
  assert.equal(error, undefined);
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].qaFrontEdge, true);
  assert.equal(bodies[0].appBundleId, appId);
  assert.deepEqual(guardLines(lines), [
    'qaren-core: android-back-guard v=1 scoped=true sampledAtMs=5100 accessibility=app windowManager=app key=5130\n',
  ]);
});

test('G4 a zero-input edge refusal logs who held the focus and attests no delivery', async () => {
  runner(() => ({
    ok: false,
    error: {
      code: 'QA_FRONT_BLOCKED',
      message: 'QA_FRONT_BLOCKED',
      mutation: 'none',
      backGuard: {
        v: 1,
        scoped: true,
        sampledAtMs: 7000,
        accessibility: 'app',
        windowManager: 'foreign',
      },
    },
  }));
  const { op, ctx } = scoped();
  const { lines, error } = await logged(() =>
    androidFrontScope(op, () =>
      android.runAndroid({ command: 'back', bundleId: appId, deviceId, qaContext: ctx }),
    ),
  );
  assert.match(String(error), /ACTION_CONTEXT_CHANGED/);
  assert.equal(ctx.refusedBeforeMutation, true);
  assert.equal(op.frontStopped, true);
  assert.deepEqual(guardLines(lines), [
    'qaren-core: android-back-guard v=1 scoped=true sampledAtMs=7000 accessibility=app windowManager=foreign key=none\n',
  ]);
});

test('G5 an absent or malformed guard receipt is logged with fixed words only', async () => {
  for (const [backGuard, expected] of [
    [undefined, 'qaren-core: android-back-guard v=1 guard=absent\n'],
    [
      {
        v: 1,
        scoped: 'yes',
        sampledAtMs: -1,
        accessibility: 'com.secret.app',
        windowManager: 'app',
        keyAtMs: 1.5,
      },
      'qaren-core: android-back-guard v=1 scoped=invalid sampledAtMs=invalid accessibility=invalid windowManager=app key=invalid\n',
    ],
  ] as const) {
    runner(() => ({ ok: true, data: { pressed: true, ...(backGuard ? { backGuard } : {}) } }));
    const { op, ctx } = scoped();
    const { lines } = await logged(() =>
      androidFrontScope(op, () =>
        android.runAndroid({ command: 'back', bundleId: appId, deviceId, qaContext: ctx }),
      ),
    );
    assert.deepEqual(guardLines(lines), [expected]);
    assert.ok(!lines.join('').includes('com.secret.app'));
  }
});

test('G6 an edge-checking runner without the Back guard holds the QA Back with nothing sent', async () => {
  android._setAndroidRunnerStateForTest(state);
  const bodies: unknown[] = [];
  android._setFetchForTest(async (url, init) => {
    if (String(url).endsWith('/health'))
      return Response.json({
        ...health,
        capabilities: health.capabilities.filter((name) => name !== 'QA_BACK_GUARD_V1'),
      });
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true, data: { pressed: true } });
  });
  const { op, ctx } = scoped();
  const result = await androidFrontScope(op, () =>
    android.runAndroid({ command: 'back', bundleId: appId, deviceId, qaContext: ctx }),
  );
  assert.equal(bodies.length, 0);
  assert.equal(ctx.authorizations, 0);
  assert.match(String(result.content?.[0]?.text), /RUNNER_COMMANDS_STALE/);
  assert.equal(op.runnerStale, true);
});

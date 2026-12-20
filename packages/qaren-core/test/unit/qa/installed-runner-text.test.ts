// Source: the report that a failed check of an installed production app put on-screen text in the terminal, the
// receipt and the run folder. A runner's own error may quote the screen. Every name and number is made up. A check
// that continues one which saw private text keeps none of the screen either, on iOS and Android alike.
import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import {
  clearActiveSession,
  resetActiveSessionInMemoryForTest,
  setActiveSessionInMemoryForTest,
} from '../../../dist/agent-device-wrapper.js';
import { QaDispatchContext } from '../../../dist/domain/qa-dispatch.js';
import { clearRefMap, updateRefMapFromFlat } from '../../../dist/fast-runner-ref-map.js';
import {
  bindExactFillTarget,
  createDevicePressHandler,
} from '../../../dist/handlers/device-interact.js';
import { createDeviceSnapshotHandler } from '../../../dist/handlers/device-session.js';
import { describeError, unwrap } from '../../../dist/qa/adapt.js';
import { RunInputs, withInputs } from '../../../dist/qa/inputs.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { runnerStartOutput } from '../../../dist/runners/runner-text.js';
import {
  _setAndroidRunnerStateForTest,
  _setFetchForTest as setAndroidFetch,
} from '../../../dist/runners/qaren-android-runner-client.js';
import {
  _setFastRunnerStateForTest,
  _setFetchForTest as setIosFetch,
  runIOS,
} from '../../../dist/runners/qaren-ios-runner-client.js';
import {
  REQUIRED_ANDROID_COMMANDS,
  REQUIRED_ANDROID_FEATURES,
  RUNNER_PROTOCOL_VERSION,
  getPluginVersion,
} from '../../../dist/runners/protocol.js';

const APP = 'com.example.synthetic';
const DEVICE = 'emulator-5990';
const RAW = 'no node for "Hello Erika Mustermann", balance 1.284,50';
const WITHHELD = "[runner message withheld: this run does not keep text from the app's screen]";
const CONTINUED_WITHHELD =
  '[runner message withheld: the check this run continues saw private text]';

type RunnerError = { message: string; code?: string };
type Policy = 'show' | 'hide-text' | 'continued-private';

function scoped<T>(policy: Policy, operation: () => T): T {
  const privacy = new ObservedPrivacy();
  if (policy === 'hide-text') privacy.withholdScreens({ cause: 'run-policy', pictures: false });
  if (policy === 'continued-private') privacy.inheritHistory();
  return withInputs(new RunInputs({}, [], privacy), operation);
}

const envelope = (result: { content: { text: string }[] }) =>
  JSON.parse(result.content[0].text) as { ok: boolean; code?: string; error: string; meta?: any };

// A live runner that answers its health read and refuses every command with one scripted error.
function refusingRunner(error: RunnerError): typeof fetch {
  return (async (url: unknown) =>
    Response.json(
      String(url).endsWith('/health')
        ? {
            ok: true,
            protocolVersion: RUNNER_PROTOCOL_VERSION,
            runnerVersion: getPluginVersion(),
            commands: REQUIRED_ANDROID_COMMANDS,
            capabilities: [...REQUIRED_ANDROID_FEATURES, 'QA_READ_ONLY_V1'],
          }
        : { ok: false, v: RUNNER_PROTOCOL_VERSION, error },
    )) as never;
}

const runner = {
  schemaVersion: 1,
  pid: process.pid,
  deviceId: DEVICE,
  bundleId: APP,
  startedAt: new Date(0).toISOString(),
  protocolVersion: RUNNER_PROTOCOL_VERSION,
};

const reset = (): void => {
  setAndroidFetch(null as never);
  setIosFetch(null as never);
  _setAndroidRunnerStateForTest(null as never);
  _setFastRunnerStateForTest(null as never);
  resetActiveSessionInMemoryForTest();
  clearRefMap();
};
beforeEach(reset);
after(() => {
  reset();
  clearActiveSession();
});

function androidPress(policy: Policy, error: RunnerError) {
  setActiveSessionInMemoryForTest({
    name: 'qa',
    platform: 'android',
    appId: APP,
    deviceId: DEVICE,
  } as never);
  _setAndroidRunnerStateForTest({ ...runner, hostPort: 12345, devicePort: 12345 } as never);
  updateRefMapFromFlat(
    [
      {
        ref: '@e3',
        type: 'android.widget.Button',
        identifier: 'policy-HV-4471',
        packageName: APP,
        rect: { x: 20, y: 700, width: 300, height: 44 },
      },
    ] as never,
    { snapshotGeneration: 3, keyboardVisible: false },
  );
  setAndroidFetch(refusingRunner(error));
  return scoped(policy, async () =>
    envelope(
      (await createDevicePressHandler((() => ({ isConnected: false })) as never)({
        ref: '@e3',
        qaContext: new QaDispatchContext(Number.MAX_SAFE_INTEGER, () => 1),
      } as never)) as never,
    ),
  );
}

for (const code of ['RUNNER_ERROR', undefined]) {
  const named = code ?? 'no code';
  test(`an Android runner error with ${named} reaches a Tap's refusal without its text`, async () => {
    assert.match((await androidPress('show', { message: RAW, code })).error, /Mustermann/);
    reset();
    const refused = await androidPress('hide-text', { message: RAW, code });
    assert.equal(refused.ok, false);
    assert.doesNotMatch(JSON.stringify(refused), /Mustermann|1\.284,50/);
    assert.match(refused.error, /runner message withheld/);
  });
  test(`an Android runner error with ${named} in a check continuing private history is withheld`, async () => {
    const refused = await androidPress('continued-private', { message: RAW, code });
    assert.equal(refused.ok, false);
    assert.doesNotMatch(JSON.stringify(refused), /Mustermann|1\.284,50/);
    assert.match(refused.error, /the check this run continues saw private text/);
  });
}

async function iosSnapshot(policy: Policy, error: RunnerError) {
  _setFastRunnerStateForTest({ ...runner, port: 22657 } as never);
  setIosFetch(refusingRunner(error));
  return scoped(policy, async () =>
    envelope((await runIOS({ command: 'uptime', bundleId: APP } as never)) as never),
  );
}

test('an iOS runner error without a code is withheld, and a typed one keeps its sentence', async () => {
  assert.equal((await iosSnapshot('show', { message: RAW })).error, RAW);
  assert.equal((await iosSnapshot('hide-text', { message: RAW })).error, WITHHELD);
  assert.equal((await iosSnapshot('continued-private', { message: RAW })).error, CONTINUED_WITHHELD);
  const typed = { code: 'APP_NOT_RUNNING', message: 'the app under test is not running' };
  assert.equal((await iosSnapshot('hide-text', typed)).error, typed.message);
});

async function androidOpen(error: RunnerError) {
  _setAndroidRunnerStateForTest({ ...runner, hostPort: 12345, devicePort: 12345 } as never);
  setAndroidFetch(refusingRunner(error));
  const handler = createDeviceSnapshotHandler({
    startAndroidRunner: async () => undefined,
    launchAndroidApp: async () => undefined,
    probeReactNativeUi: async () => true,
    reapAndroidRunner: async () => undefined,
  });
  return scoped('hide-text', async () =>
    envelope(
      (await handler({
        action: 'open',
        platform: 'android',
        deviceId: DEVICE,
        appId: APP,
      })) as never,
    ),
  );
}

test('the open still knows the sentence for an app that never came to the front', async () => {
  const foreground = await androidOpen({
    code: 'RUNNER_ERROR',
    message: `Package ${APP} did not foreground within 10000ms`,
  });
  assert.equal(foreground.meta?.androidUiReadRefused, true, JSON.stringify(foreground));
  assert.match(foreground.error, /did not foreground within 10000ms/);
  clearActiveSession();
  const raw = await androidOpen({ code: 'RUNNER_ERROR', message: RAW });
  assert.doesNotMatch(JSON.stringify(raw), /Mustermann|1\.284,50/);
  assert.match(raw.error, /runner message withheld/);
});

test('a fill that cannot bind its wrapper names no testID from the screen', () => {
  const rect = { x: 0, y: 0, width: 300, height: 44 };
  const wrapper = {
    ref: '@e1',
    index: 0,
    type: 'Other',
    identifier: 'policy-HV-4471-pressable',
    rect,
  };
  const inner = (ref: string, index: number) => ({
    ref,
    index,
    type: 'Other',
    identifier: 'policy-HV-4471',
    rect,
  });
  for (const nodes of [[wrapper], [wrapper, inner('@e2', 1), inner('@e3', 2)]]) {
    const bind = (policy: Policy) =>
      scoped(policy, () =>
        bindExactFillTarget(nodes as never, 'policy-HV-4471-pressable', undefined as never),
      ) as { ok: boolean; detail: string };
    assert.match(bind('show').detail, /HV-4471/);
    const hidden = bind('hide-text');
    assert.equal(hidden.ok, false);
    assert.doesNotMatch(hidden.detail, /HV-4471/);
    assert.match(hidden.detail, /^a wrapper /);
  }
});

test('an unexpected exception loses its message; a sentence QaReN wrote keeps it', () => {
  const unexpected = new TypeError(RAW);
  assert.equal(scoped('show', () => describeError(unexpected)).message, RAW);
  assert.deepEqual(
    scoped('hide-text', () => describeError(unexpected)),
    {
      code: 'UNEXPECTED_ERROR',
      message: "[error text withheld: this run does not keep text from the app's screen]",
    },
  );
  assert.deepEqual(
    scoped('continued-private', () => describeError(unexpected)),
    {
      code: 'UNEXPECTED_ERROR',
      message: '[error text withheld: the check this run continues saw private text]',
    },
  );
  const refusal = {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: false,
          code: 'INSTALLED_APP_OPEN_TIMEOUT',
          error: 'the installed-app start did not finish within 20 s; it stopped in stage open',
        }),
      },
    ],
    isError: true,
  };
  scoped('hide-text', () =>
    assert.throws(
      () => unwrap(refusal as never),
      (error: unknown) =>
        describeError(error).message ===
        'the installed-app start did not finish within 20 s; it stopped in stage open',
    ),
  );
});

test('the runner start output keeps its tail only in a run that keeps screen text', () => {
  const printed = `INSTRUMENTATION_RESULT: shortMsg=${RAW}\n`;
  assert.equal(
    scoped('show', () => runnerStartOutput('', printed)),
    printed,
  );
  for (const policy of ['hide-text', 'continued-private'] as const)
    assert.equal(
      scoped(policy, () => runnerStartOutput('', printed)),
      '[private output withheld]',
      policy,
    );
});

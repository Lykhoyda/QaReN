// The Android runner may take a screenshot to find a sheet over the target of a Tap or Fill. A run that withholds
// screenshots for privacy must never give it leave: these tests read the request the runner receives.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { parsePlan } from '../../../dist/qa/plan.js';
import { runPlan } from '../../../dist/qa/walker.js';
import type { ActResult, WalkerDeps } from '../../../dist/qa/walker.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { NativeSnapshotIncomplete } from '../../../dist/qa/private-input.js';
import { RunInputs, withInputs } from '../../../dist/qa/inputs.js';
import { join } from '../../../dist/qa/screen.js';
import type { NativeNode, Screen } from '../../../dist/qa/screen.js';
import {
  _setAndroidRunnerStateForTest,
  _setFetchForTest,
  classifyAndroidHealth,
} from '../../../dist/runners/qaren-android-runner-client.js';
import {
  REQUIRED_ANDROID_COMMANDS,
  REQUIRED_ANDROID_FEATURES,
  RUNNER_PROTOCOL_VERSION,
  getPluginVersion,
} from '../../../dist/runners/protocol.js';
import {
  createDeviceFillHandler,
  createDevicePressHandler,
} from '../../../dist/handlers/device-interact.js';
import {
  resetActiveSessionInMemoryForTest,
  setActiveSessionInMemoryForTest,
} from '../../../dist/agent-device-wrapper.js';
import { clearRefMap, updateRefMapFromFlat } from '../../../dist/fast-runner-ref-map.js';
import { scriptedJudge, walker } from './judgment-fixtures.ts';

const FIELD = { x: 20, y: 100, width: 320, height: 44 };
const SAVE = { x: 20, y: 200, width: 320, height: 44 };
const SAVED = { x: 20, y: 300, width: 320, height: 44 };
const SECRET = 'canary 4821';

afterEach(() => {
  _setAndroidRunnerStateForTest(null);
  _setFetchForTest(globalThis.fetch);
  resetActiveSessionInMemoryForTest();
  clearRefMap();
});

// One screen's nodes, as the runner lists them, the handlers hold them and the walk reads them.
function app(saved: boolean): NativeNode[] {
  const nodes = [
    { type: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 400, height: 800 } },
    { type: 'android.widget.EditText', identifier: 'note', rect: FIELD },
    { type: 'android.widget.Button', identifier: 'save', label: 'Save', rect: SAVE },
    ...(saved ? [{ type: 'android.widget.TextView', label: 'Saved', rect: SAVED }] : []),
  ].map((node, index) => ({
    ...node,
    ref: `@e${index}`,
    index,
    depth: index ? 1 : 0,
    ...(index ? { parentIndex: 0 } : {}),
    enabled: true,
    hittable: true,
  }));
  updateRefMapFromFlat(nodes as never, { snapshotGeneration: 1, keyboardVisible: false });
  return nodes;
}

// The real walk, handlers and client; only the runner's replies and the screens are scripted.
async function requests(
  plan: string,
  options: {
    privacy?: ObservedPrivacy;
    value?: string;
    policy?: WalkerDeps['videoPolicy'];
    inputs?: RunInputs;
    incompleteFirst?: boolean;
  } = {},
) {
  let value = options.value ?? '';
  let saved = false;
  let reads = 0;
  const received: Record<string, unknown>[] = [];
  setActiveSessionInMemoryForTest({
    name: 'qa',
    platform: 'android',
    appId: 'qa.app',
    deviceId: 'qa-device',
  });
  _setAndroidRunnerStateForTest({
    schemaVersion: 1,
    hostPort: 12345,
    devicePort: 12345,
    pid: process.pid,
    deviceId: 'qa-device',
    bundleId: 'qa.app',
    startedAt: '',
    protocolVersion: RUNNER_PROTOCOL_VERSION,
  } as never);
  _setFetchForTest(async (url, init) => {
    if (String(url).endsWith('/health'))
      return Response.json({
        ok: true,
        protocolVersion: RUNNER_PROTOCOL_VERSION,
        runnerVersion: getPluginVersion(),
        commands: REQUIRED_ANDROID_COMMANDS,
        capabilities: [...REQUIRED_ANDROID_FEATURES, 'QA_READ_ONLY_V1'],
      });
    const body = JSON.parse(String(init?.body));
    if (body.command === 'snapshot')
      return Response.json({
        ok: true,
        data: { nodes: app(saved), snapshotGeneration: 2, keyboardVisible: false },
      });
    if (body.command === 'isWindowUpdating')
      return Response.json({ ok: true, data: { updating: false } });
    if (body.command === 'verifyInput')
      return Response.json({
        ok: true,
        data: { verifyVerdict: value === body.text ? 'exact' : 'mismatch', verifyStable: true },
      });
    received.push(body);
    if (body.command === 'tap') saved = true;
    else value = body.text;
    return Response.json({
      ok: true,
      data:
        body.command === 'tap'
          ? { tapped: true, method: 'accessibility-action', identifier: body.exactIdentifier }
          : { typed: true, focusTap: 'performed', verifyVerdict: 'exact', verifyStable: true },
    });
  });
  const shown = (): Screen => ({
    ...join(app(saved), [
      {
        role: 'textinput',
        testID: 'note',
        value,
        capabilities: { press: false, fill: true },
      },
    ]),
    coverage: { native: 'complete', react: 'complete' },
  });
  const f = walker(
    [],
    scriptedJudge(() => assert.fail('a quoted plan asks no model')),
  );
  const act = async (result: Promise<{ content: { text: string }[] }>): Promise<ActResult> => {
    const envelope = JSON.parse((await result).content[0].text);
    return envelope.ok
      ? { ok: true, proven: true }
      : { ok: false, proven: false, error: envelope.error };
  };
  const press = createDevicePressHandler((() => ({ isConnected: false })) as never);
  const fill = createDeviceFillHandler(() => null as never);
  Object.assign(f.deps, {
    platform: 'android',
    privacy: options.privacy,
    videoPolicy: options.policy,
    captureScreen: async () => {
      if (options.incompleteFirst && reads++ === 0) throw new NativeSnapshotIncomplete(1, []);
      return shown();
    },
    press: (ref: string, qaContext: unknown) => act(press({ ref, qaContext } as never) as never),
    fill: (
      ref: string,
      text: string,
      qaContext: unknown,
      privateValue: boolean,
      onPrivateInput: () => void,
    ) => act(fill({ ref, text, qaContext, privateValue, onPrivateInput } as never) as never),
  } satisfies Partial<WalkerDeps>);
  const run = () => runPlan(parsePlan(plan).blocks!, f.deps);
  const ledger = options.inputs ? await withInputs(options.inputs, run) : await run();
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger));
  return { received, withheld: ledger.mediaWithheld?.screenshots?.reason };
}

const TAP = '1. Tap "save"\n✓ "Saved"';
const FILL_THEN_TAP = `1. Fill "note" with "${SECRET}"\n2. Tap "save"\n✓ "Saved"`;

test('an ordinary Tap and Fill let the runner look for a cover', async () => {
  const { received, withheld } = await requests(FILL_THEN_TAP, { policy: 'non-strict' });
  assert.deepEqual(
    received.map((body) => [body.command, body.coverScreenshot]),
    [
      ['type', true],
      ['tap', true],
    ],
  );
  assert.equal(withheld, undefined);
  const strict = await requests(TAP);
  assert.deepEqual(
    strict.received.map((body) => [body.command, body.coverScreenshot]),
    [['tap', true]],
  );
  assert.equal(strict.withheld, undefined);
});

const continued = () => {
  const privacy = new ObservedPrivacy();
  privacy.inheritHistory();
  return privacy;
};
const policy = (pictures: boolean) => {
  const privacy = new ObservedPrivacy();
  privacy.withholdScreens({ cause: 'run-policy', pictures });
  return privacy;
};

for (const [name, reason, options] of [
  ['a field shows private text', 'echo', { value: SECRET }],
  ['the check continues one that saw private text', 'continued-private', { privacy: continued() }],
  ['the run hides all screen content', 'run-policy', { privacy: policy(true) }],
  [
    'a run that may publish test data holds a protected input',
    undefined,
    { inputs: new RunInputs({ FIXTURE: SECRET }, ['FIXTURE']), policy: 'non-strict' },
  ],
] as const) {
  test(`a Tap never lets the runner take a screenshot once ${name}`, async () => {
    const { received, withheld } = await requests(TAP, options);
    assert.deepEqual(
      received.map((body) => [body.command, body.exactIdentifier]),
      [['tap', 'save']],
    );
    assert.equal('coverScreenshot' in received[0], false, JSON.stringify(received[0]));
    if (reason) assert.equal(withheld, reason);
  });
}

test('a Tap never lets the runner take a screenshot once a screen could not be read whole', async () => {
  const { received } = await requests('1. Wait for "Save" to appear\n2. Tap "save"\n✓ "Saved"', {
    incompleteFirst: true,
  });
  assert.deepEqual(
    received.map((body) => [body.command, 'coverScreenshot' in body]),
    [['tap', false]],
  );
});

// Strict rules withhold screenshots from an Android Fill on, before its text goes out.
test('neither a private Fill nor a Tap after it lets the runner take a screenshot', async () => {
  const { received, withheld } = await requests(FILL_THEN_TAP);
  assert.deepEqual(
    received.map((body) => [body.command, 'coverScreenshot' in body]),
    [
      ['type', false],
      ['tap', false],
    ],
  );
  assert.equal(withheld, 'concealed-fill');
});

test('a Fill on a screen that already shows private text never lets the runner take a screenshot', async () => {
  const { received } = await requests(`1. Fill "note" with "next"`, { value: SECRET });
  assert.deepEqual(
    received.map((body) => body.command),
    ['type'],
  );
  assert.equal('coverScreenshot' in received[0], false);
});

for (const [name, options] of [
  ['screen text alone is hidden', { privacy: policy(false) }],
  ['a field shows text the run may publish', { value: SECRET, policy: 'non-strict' }],
] as const) {
  test(`a Tap keeps the full cover check while ${name}`, async () => {
    const { received, withheld } = await requests(TAP, options);
    assert.deepEqual(
      received.map((body) => body.coverScreenshot),
      [true],
    );
    assert.equal(withheld, undefined);
  });
}

test('an Android runner that takes the screenshot without being asked is rebuilt', () => {
  const capabilities = [...REQUIRED_ANDROID_FEATURES];
  const health = { protocolVersion: RUNNER_PROTOCOL_VERSION, commands: REQUIRED_ANDROID_COMMANDS };
  assert.deepEqual(classifyAndroidHealth({ ...health, capabilities } as never), {
    compatible: true,
  });
  assert.deepEqual(
    classifyAndroidHealth({
      ...health,
      capabilities: capabilities.filter((name) => name !== 'COVER_SCREENSHOT_OPT_IN_V1'),
    } as never),
    { compatible: false, reason: 'missing-features', missing: ['COVER_SCREENSHOT_OPT_IN_V1'] },
  );
});

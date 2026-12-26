import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { QaDispatchContext } from '../../../dist/domain/qa-dispatch.js';
import {
  createDeviceAcceptSystemDialogHandler,
  createDeviceDismissSystemDialogHandler,
  createDeviceTapSystemDialogButtonHandler,
  _setFetchSnapshotNodesForTest,
  _resetFetchSnapshotNodesForTest,
  _setTapSystemAlertForTest,
  _resetTapSystemAlertForTest,
  _setDialogRunnerForTest,
  _resetDialogRunnerForTest,
} from '../../../dist/handlers/device-system-dialog.js';
import { failResult, okResult } from '../../../dist/utils.js';

afterEach(() => {
  _resetFetchSnapshotNodesForTest();
  _resetTapSystemAlertForTest();
  _resetDialogRunnerForTest();
});

function dialog() {
  _setDialogRunnerForTest('ios');
  _setFetchSnapshotNodesForTest(async (_allowCache, context) => {
    assert.ok(context, 'QA snapshot must carry the operation context');
    return {
      ok: true,
      nodes: [
        { ref: '@e0', type: 'Alert', label: 'Permission' },
        { ref: '@e1', type: 'Button', label: 'Allow' },
        { ref: '@e2', type: 'Button', label: 'OK' },
      ],
      provenance: { source: 'fresh', originAuthority: 'not-proven' },
    };
  });
}

const reasonOf = (context: QaDispatchContext) =>
  (context.refusal as { uncertainReason?: string } | undefined)?.uncertainReason;

test('QA dialog does not probe another label after an erroring press', async () => {
  dialog();
  let presses = 0;
  _setTapSystemAlertForTest(async (_label, context) => {
    context!.authorize();
    presses++;
    return failResult('unknown press outcome', 'SYSTEM_ALERT_TAP_FAILED', { mutation: 'possible' });
  });
  const context = new QaDispatchContext(10, () => 1);
  await assert.rejects(
    createDeviceAcceptSystemDialogHandler()({ platform: 'ios', qaContext: context }),
    /ACTION_OUTCOME_UNCERTAIN/,
  );
  assert.equal(presses, 1);
  assert.equal(context.authorizations, 1);
  assert.equal(reasonOf(context), 'dispatch-unconfirmed');
});

test('QA dialog notices a guard swallowed into a successful result', async () => {
  dialog();
  let now = 1;
  _setTapSystemAlertForTest(async (_label, context) => {
    now = 10;
    try {
      context!.authorize();
    } catch {
      /* Simulate a legacy handler swallowing the guard. */
    }
    return okResult({ tapped: true });
  });
  const context = new QaDispatchContext(10, () => now);
  await assert.rejects(
    createDeviceAcceptSystemDialogHandler()({ platform: 'ios', qaContext: context }),
    /EVIDENCE_EXPIRED/,
  );
  assert.equal(context.authorizations, 0);
});

test('an expired QA dialog step is refused before the screen is read', async () => {
  dialog();
  let reads = 0;
  _setFetchSnapshotNodesForTest(async () => {
    reads++;
    return { ok: false, reason: 'fetch-failed' };
  });
  await assert.rejects(
    createDeviceAcceptSystemDialogHandler()({
      platform: 'ios',
      qaContext: new QaDispatchContext(10, () => 10),
    }),
    /EVIDENCE_EXPIRED/,
  );
  assert.equal(reads, 0);
});

test('QA dialog cannot use unknown snapshot as authority to press', async () => {
  dialog();
  _setFetchSnapshotNodesForTest(async () => ({ ok: false, reason: 'fetch-failed' }));
  _setTapSystemAlertForTest(async () => {
    assert.fail('no snapshot, no press');
  });
  const context = new QaDispatchContext(10, () => 1);
  await assert.rejects(
    createDeviceAcceptSystemDialogHandler()({ platform: 'ios', qaContext: context }),
    /ACTION_CONTEXT_CHANGED/,
  );
  assert.equal(context.authorizations, 0);
});

function permissionPrompt() {
  _setDialogRunnerForTest('ios');
  _setFetchSnapshotNodesForTest(async () => ({
    ok: true,
    nodes: [
      { ref: '@e0', type: 'Alert', label: 'Allow notifications?' },
      { ref: '@e1', type: 'Button', label: 'Don\u2019t Allow' },
      { ref: '@e2', type: 'Button', label: 'Allow' },
    ],
    provenance: { source: 'fresh', originAuthority: 'not-proven' },
  }));
}

const RECT = { x: 57, y: 494, width: 140, height: 48 };

async function dismissWith(
  outcome: (label: string) => ReturnType<typeof okResult>,
): Promise<{ env: any; tapped: string[] }> {
  permissionPrompt();
  const tapped: string[] = [];
  _setTapSystemAlertForTest(async (label, context) => {
    context!.authorize();
    tapped.push(label);
    return outcome(label);
  });
  const result = await createDeviceDismissSystemDialogHandler()({
    platform: 'ios',
    qaContext: new QaDispatchContext(10, () => 1),
  });
  return { env: JSON.parse(result.content[0].text), tapped };
}

test('dismissing taps the SpringBoard button by its exact label and proves it with the closed alert', async () => {
  const { env, tapped } = await dismissWith((label) =>
    okResult({ tappedLabel: label, tappedRect: RECT, alertClosed: true }),
  );
  assert.deepEqual(tapped, ['Don\u2019t Allow']);
  assert.equal(env.ok, true, JSON.stringify(env));
  assert.equal(env.meta?.verify, 'exact');
  assert.equal(env.data.tappedLabel, 'Don\u2019t Allow');
  assert.deepEqual(env.data.tappedRect, RECT);
});

test('an alert still open after the tap refuses as unproven', async () => {
  const { env, tapped } = await dismissWith((label) =>
    okResult({ tappedLabel: label, tappedRect: RECT, alertClosed: false }),
  );
  assert.equal(tapped.length, 1);
  assert.equal(env.ok, false);
  assert.equal(env.code, 'DIALOG_TAP_UNPROVEN');
  assert.match(env.error, /stayed open/);
  assert.equal(env.meta?.mutation, 'observed');
});

test('a tapped label other than the chosen one refuses as unproven', async () => {
  const { env } = await dismissWith(() =>
    okResult({ tappedLabel: 'Allow', tappedRect: RECT, alertClosed: true }),
  );
  assert.equal(env.ok, false);
  assert.equal(env.code, 'DIALOG_TAP_UNPROVEN');
  assert.equal(env.meta?.mutation, 'observed');
});

test('a result without the runner proof fields refuses as unproven', async () => {
  const { env } = await dismissWith(() => okResult({ message: 'tapped' }));
  assert.equal(env.ok, false);
  assert.equal(env.code, 'DIALOG_TAP_UNPROVEN');
});

test('a runner refusal before tapping keeps its code and probes no other label', async () => {
  const { env, tapped } = await dismissWith(() =>
    failResult(
      'SYSTEM_ALERT_BUTTON_NOT_FOUND: no such button; nothing was tapped',
      'SYSTEM_ALERT_BUTTON_NOT_FOUND',
      {
        mutation: 'none',
      },
    ),
  );
  assert.equal(tapped.length, 1);
  assert.equal(env.ok, false);
  assert.equal(env.code, 'SYSTEM_ALERT_BUTTON_NOT_FOUND');
  assert.equal(env.meta?.mutation, 'none');
});

// AI-643: a Tap names a button it read on the prompt, so the label is screen text and no message repeats it.
async function tapNamed(outcome: ReturnType<typeof okResult>) {
  _setDialogRunnerForTest('ios');
  _setFetchSnapshotNodesForTest(async () => assert.fail('the Tap has already read the prompt'));
  const tapped: string[] = [];
  _setTapSystemAlertForTest(async (label, context) => {
    context!.authorize();
    tapped.push(label);
    return outcome;
  });
  const result = await createDeviceTapSystemDialogButtonHandler()({
    platform: 'ios',
    qaContext: new QaDispatchContext(10, () => 1),
    button: 'Allow Once',
  });
  assert.deepEqual(tapped, ['Allow Once']);
  return JSON.parse(result.content[0].text);
}

test('a named button is tapped once and proven by its label, frame and the closed alert', async () => {
  const env = await tapNamed(
    okResult({ tappedLabel: 'Allow Once', tappedRect: RECT, alertClosed: true }),
  );
  assert.equal(env.ok, true, JSON.stringify(env));
  assert.equal(env.meta?.verify, 'exact');
  assert.equal(env.data.tappedLabel, 'Allow Once');
  assert.deepEqual(env.data.tappedRect, RECT);
});

for (const [name, reply, reason] of [
  [
    'another label',
    { tappedLabel: 'Allow', tappedRect: RECT, alertClosed: true },
    /did not prove it tapped the named button/,
  ],
  [
    'no frame',
    { tappedLabel: 'Allow Once', alertClosed: true },
    /did not prove it tapped the named button/,
  ],
  [
    'a prompt still open',
    { tappedLabel: 'Allow Once', tappedRect: RECT, alertClosed: false },
    /the prompt stayed open/,
  ],
] as const) {
  test(`a named button with ${name} refuses as unproven and never repeats the label`, async () => {
    const env = await tapNamed(okResult(reply));
    assert.equal(env.ok, false);
    assert.equal(env.code, 'DIALOG_TAP_UNPROVEN');
    assert.equal(env.meta?.mutation, 'observed');
    assert.match(env.error, reason);
    assert.doesNotMatch(JSON.stringify(env), /Allow/);
  });
}

test('a named button is not tapped once another runner owns the device', async () => {
  _setDialogRunnerForTest(null);
  _setTapSystemAlertForTest(async () => assert.fail('no runner of this platform, no tap'));
  const context = new QaDispatchContext(10, () => 1);
  await createDeviceTapSystemDialogButtonHandler()({
    platform: 'ios',
    qaContext: context,
    button: 'Allow Once',
  }).then(
    (result) => assert.equal(JSON.parse(result.content[0].text).ok, false),
    () => {},
  );
  assert.equal(context.authorizations, 0);
});

test('a button matching a known label only by identifier is never tapped, so recorded labels stay constants', async () => {
  _setDialogRunnerForTest('ios');
  _setFetchSnapshotNodesForTest(async () => ({
    ok: true,
    nodes: [
      { ref: '@e0', type: 'Alert', label: 'Prompt' },
      { ref: '@e1', type: 'Button', label: 'Typed by the user', identifier: 'Cancel' },
    ],
    provenance: { source: 'fresh', originAuthority: 'not-proven' },
  }));
  _setTapSystemAlertForTest(async () => assert.fail('no exact-label match, no tap'));
  const result = await createDeviceDismissSystemDialogHandler()({
    platform: 'ios',
    qaContext: new QaDispatchContext(10, () => 1),
  });
  const env = JSON.parse(result.content[0].text);
  assert.equal(env.data.tapped, false);
  assert.equal(env.meta?.code, 'DIALOG_BUTTON_NOT_FOUND', JSON.stringify(env));
});

test('dialog context refusal records its first failed stage without authorizing a tap', async () => {
  permissionPrompt();
  _setFetchSnapshotNodesForTest(async () => ({ ok: false, reason: 'empty-capture' }));
  const logs: string[] = [];
  const context = new QaDispatchContext(10, () => 1);
  await assert.rejects(
    createDeviceAcceptSystemDialogHandler()({
      platform: 'ios',
      qaContext: context,
      note: (line) => logs.push(line),
    }),
    /ACTION_CONTEXT_CHANGED/,
  );
  assert.deepEqual(logs, ['system-dialog-stage=empty-capture']);
  assert.equal(context.authorizations, 0);
});

test('a proven dialog tap emits no failed-stage diagnostic', async () => {
  permissionPrompt();
  const logs: string[] = [];
  _setTapSystemAlertForTest(async (label, context) => {
    context!.authorize();
    return okResult({ tappedLabel: label, tappedRect: RECT, alertClosed: true });
  });
  const result = await createDeviceAcceptSystemDialogHandler()({
    platform: 'ios',
    qaContext: new QaDispatchContext(10, () => 1),
    note: (line) => logs.push(line),
  });
  assert.equal(JSON.parse(result.content[0].text).ok, true);
  assert.deepEqual(logs, []);
});

for (const [stage, setup] of [
  ['session', () => _setDialogRunnerForTest(null)],
  [
    'snapshot-failed',
    () =>
      _setFetchSnapshotNodesForTest(async () => {
        throw new Error('private payload');
      }),
  ],
  [
    'root-not-alert',
    () =>
      _setFetchSnapshotNodesForTest(async () => ({
        ok: true,
        nodes: [],
        provenance: { source: 'fresh', originAuthority: 'not-proven' },
      })),
  ],
  [
    'recovered-tier',
    () =>
      _setFetchSnapshotNodesForTest(async () => ({
        ok: true,
        nodes: [{ ref: '@private', type: 'Alert' }],
        provenance: { source: 'fresh', originAuthority: 'not-proven' },
        recoveredTier: 'reacquire',
      })),
  ],
] as const) {
  test(`dialog refusal records ${stage} once and preserves the context guard`, async () => {
    permissionPrompt();
    setup();
    const logs: string[] = [];
    const context = new QaDispatchContext(10, () => 1);
    await assert.rejects(
      createDeviceAcceptSystemDialogHandler()({
        platform: 'ios',
        qaContext: context,
        note: (line) => logs.push(line),
      }),
      /ACTION_CONTEXT_CHANGED/,
    );
    assert.deepEqual(logs, [`system-dialog-stage=${stage}`]);
    assert.equal(context.authorizations, 0);
    permissionPrompt();
    setup();
    await assert.rejects(
      createDeviceAcceptSystemDialogHandler()({
        platform: 'ios',
        qaContext: new QaDispatchContext(10, () => 1),
        note: () => {
          throw new Error('sink error');
        },
      }),
      /ACTION_CONTEXT_CHANGED/,
    );
  });
}

test('a non-alert root records the local stage while leaving its existing null result unchanged', async () => {
  const { tapSystemDialogViaRunner } =
    await import('../../../dist/handlers/device-system-dialog.js');
  permissionPrompt();
  _setFetchSnapshotNodesForTest(async () => ({
    ok: true,
    nodes: [{ ref: '@private', type: 'Other', label: 'private label' }],
    provenance: { source: 'fresh', originAuthority: 'not-proven' },
  }));
  const context = new QaDispatchContext(10, () => 1);
  const logs: string[] = [];
  assert.equal(
    await tapSystemDialogViaRunner(['Allow'], context, 'ios', (line) => logs.push(line)),
    null,
  );
  assert.deepEqual(logs, ['system-dialog-stage=root-not-alert']);
  assert.equal(context.refusal, undefined);
  assert.equal(context.authorizations, 0);
});

// Android: the runner taps one labelled button in a system dialog window above the app.
function androidPermissionPrompt(dismissLabel: string) {
  _setDialogRunnerForTest('android');
  _setFetchSnapshotNodesForTest(async () => ({
    ok: true,
    nodes: [
      { ref: '@e0', type: 'Alert', label: '' },
      {
        ref: '@e1',
        type: 'android.widget.TextView',
        label: 'Allow Test App to send you notifications?',
      },
      { ref: '@e2', type: 'android.widget.Button', label: 'Allow' },
      { ref: '@e3', type: 'android.widget.Button', label: dismissLabel },
    ],
    provenance: { source: 'fresh', originAuthority: 'not-proven' },
  }));
}

for (const alertClosed of [true, false]) {
  test(`an Android QA session's dialog step passes only with alertClosed (${alertClosed})`, async () => {
    androidPermissionPrompt('Don’t allow');
    const tapped: string[] = [];
    _setTapSystemAlertForTest(async (label, context) => {
      context!.authorize();
      tapped.push(label);
      return okResult({ tappedLabel: label, tappedRect: RECT, alertClosed });
    });
    const result = await createDeviceDismissSystemDialogHandler()({
      platform: 'android',
      qaContext: new QaDispatchContext(10, () => 1),
    });
    const env = JSON.parse(result.content[0].text);
    assert.deepEqual(tapped, ['Don’t allow']);
    if (alertClosed) {
      assert.equal(env.ok, true, JSON.stringify(env));
      assert.equal(env.meta?.verify, 'exact');
      assert.equal(env.data.tappedLabel, 'Don’t allow');
      assert.deepEqual(env.data.tappedRect, RECT);
      assert.equal(env.data.via, 'qaren-android-runner');
    } else {
      assert.equal(env.ok, false);
      assert.equal(env.code, 'DIALOG_TAP_UNPROVEN');
      assert.equal(env.meta?.mutation, 'observed');
    }
  });
}

test('the Android dismiss labels include the ASCII apostrophe spelling', async () => {
  androidPermissionPrompt("Don't allow");
  const tapped: string[] = [];
  _setTapSystemAlertForTest(async (label, context) => {
    context!.authorize();
    tapped.push(label);
    return okResult({ tappedLabel: label, tappedRect: RECT, alertClosed: true });
  });
  const result = await createDeviceDismissSystemDialogHandler()({
    platform: 'android',
    qaContext: new QaDispatchContext(10, () => 1),
  });
  assert.equal(JSON.parse(result.content[0].text).ok, true);
  assert.deepEqual(tapped, ["Don't allow"]);
});

test('an Android QA dialog step with no system dialog in front taps nothing', async () => {
  _setDialogRunnerForTest('android');
  _setFetchSnapshotNodesForTest(async () => ({
    ok: true,
    nodes: [
      { ref: '@e0', type: 'Application', label: '' },
      { ref: '@e1', type: 'android.widget.Button', label: 'Allow' },
    ],
    provenance: { source: 'fresh', originAuthority: 'not-proven' },
  }));
  _setTapSystemAlertForTest(async () => assert.fail('no system dialog, no tap'));
  const context = new QaDispatchContext(10, () => 1);
  const result = await createDeviceAcceptSystemDialogHandler()({
    platform: 'android',
    qaContext: context,
  });
  const env = JSON.parse(result.content[0].text);
  assert.equal(env.ok, false);
  assert.equal(env.code, 'NO_SYSTEM_DIALOG');
  assert.equal(env.meta?.mutation, 'none');
  assert.equal(context.authorizations, 0);
});

test('an iOS QA dialog step with an app alert but no system dialog taps nothing', async () => {
  _setDialogRunnerForTest('ios');
  _setFetchSnapshotNodesForTest(async () => ({
    ok: true,
    nodes: [
      { ref: '@e0', type: 'Application', label: 'Test app' },
      { ref: '@e1', type: 'Element(7)', label: 'Error' },
      { ref: '@e2', type: 'Button', label: 'Cancel' },
      { ref: '@e3', type: 'Button', label: 'Delete' },
    ],
    provenance: { source: 'fresh', originAuthority: 'not-proven' },
  }));
  _setTapSystemAlertForTest(async () => assert.fail('no system dialog, no tap'));
  const context = new QaDispatchContext(10, () => 1);
  const result = await createDeviceDismissSystemDialogHandler()({
    platform: 'ios',
    qaContext: context,
  });
  const env = JSON.parse(result.content[0].text);
  assert.equal(env.ok, false);
  assert.equal(env.code, 'NO_SYSTEM_DIALOG');
  assert.equal(env.meta?.mutation, 'none');
  assert.equal(context.authorizations, 0);
});

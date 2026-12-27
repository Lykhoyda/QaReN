// SYSTEM_ALERT_TAP_V1: a SpringBoard alert button is tapped by its label in the runner, never by an older runner.
// SYSTEM_ALERT_TITLE_V1: a tap meant for one question never reaches a runner that would tap any alert.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  _setCapabilitiesForTest,
  _setFastRunnerStateForTest,
  _setFetchForTest,
  runIOS,
} from '../../dist/runners/qaren-ios-runner-client.js';
import { buildRunIOSArgs } from '../../dist/agent-device-wrapper.js';
import {
  classifyRunnerCompatibility,
  REQUIRED_IOS_COMMANDS,
  REQUIRED_IOS_FEATURES,
} from '../../dist/runners/protocol.js';

const state = {
  schemaVersion: 1,
  pid: process.pid,
  port: 22658,
  deviceId: 'system-alert-device',
  bundleId: 'dev.fixture',
  startedAt: new Date(0).toISOString(),
  protocolVersion: 2,
} as never;

test('the system alert verb carries the exact chosen label to the runner command', () => {
  assert.deepEqual(buildRunIOSArgs(['system-alert-tap', 'Don’t Allow'], 'dev.fixture'), {
    command: 'systemAlertTap',
    text: 'Don’t Allow',
    bundleId: 'dev.fixture',
  });
});

// Intent: a source checkout that still holds an older build of the runner gets a new one, not a wrong refusal.
for (const feature of ['SYSTEM_ALERT_TAP_V1', 'SYSTEM_ALERT_TITLE_V1']) {
  test(`an iOS runner without ${feature} classifies for rebuild`, () => {
    const health = {
      protocolVersion: 2,
      commands: [...REQUIRED_IOS_COMMANDS],
      capabilities: REQUIRED_IOS_FEATURES.filter((required) => required !== feature),
    };
    assert.deepEqual(
      classifyRunnerCompatibility(health, null, REQUIRED_IOS_COMMANDS, REQUIRED_IOS_FEATURES),
      { compatible: false, reason: 'missing-features', missing: [feature] },
    );
  });
}

test('the title of the one alert to tap goes with the label', () => {
  assert.deepEqual(
    buildRunIOSArgs(['system-alert-tap', 'Open', 'Open in “Shop”?'], 'dev.fixture'),
    {
      command: 'systemAlertTap',
      text: 'Open',
      alertTitle: 'Open in “Shop”?',
      bundleId: 'dev.fixture',
    },
  );
});

const LABEL = { command: 'systemAlertTap', text: 'Allow' };
const TITLED = {
  command: 'systemAlertTap',
  text: 'Open',
  alertTitle: 'Open in “Shop”?',
};
for (const [args, capabilities, missing] of [
  [LABEL, [], 'SYSTEM_ALERT_TAP_V1'],
  [LABEL, ['SYSTEM_ALERT_TAP_V1'], undefined],
  [TITLED, ['SYSTEM_ALERT_TAP_V1'], 'SYSTEM_ALERT_TITLE_V1'],
  [TITLED, ['SYSTEM_ALERT_TAP_V1', 'SYSTEM_ALERT_TITLE_V1'], undefined],
] as const) {
  test(`${args.command} "${args.text}" ${
    missing
      ? `never reaches a runner without ${missing}`
      : `reaches a runner with ${capabilities.join(' and ')}`
  }`, async () => {
    _setFastRunnerStateForTest(state);
    _setCapabilitiesForTest(['EXACT_KEYBOARD_TARGET_GUARD', ...capabilities]);
    const bodies: Record<string, unknown>[] = [];
    _setFetchForTest(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ ok: true, v: 2, data: { message: 'tapped' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    try {
      const result = await runIOS(args as never);
      if (missing) {
        const envelope = JSON.parse(result.content[0]!.text);
        assert.equal(envelope.code, 'RN_FAST_RUNNER_STALE');
        assert.equal(envelope.meta.mutation, 'none');
        assert.deepEqual(envelope.meta.missingFeatures, [missing]);
        assert.deepEqual(bodies, []);
        return;
      }
      assert.equal(bodies.length, 1);
      const { command, text, alertTitle } = bodies[0];
      assert.deepEqual({ command, text, alertTitle }, { alertTitle: undefined, ...args });
    } finally {
      _setFetchForTest(globalThis.fetch);
      _setFastRunnerStateForTest(null);
      _setCapabilitiesForTest([]);
    }
  });
}

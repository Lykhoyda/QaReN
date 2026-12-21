// Source: the report that a failed check of an installed production app put on-screen text in the terminal, the
// receipt and the run folder. These cases pin the setting's way into the core. Every name and number is made up.
import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parsePlan, preparePlan } from '../../../dist/qa/plan.js';
import { parseInputPreflight } from '../../../dist/qa/input-preflight.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { openSession } from '../../../dist/qa/walk.js';
import { parsePublicRequest, type WireRequest } from '../../../dist/qa/wire.js';
import { okResult } from '../../../dist/utils.js';
import { scriptedJudge } from './judgment-fixtures.ts';

const root = mkdtempSync(join(tmpdir(), 'qaren-screen-policy-'));
const lease = 'synthetic-screen-policy:0123456789abcdef0123456789abcdef';
const iosPhysical = {
  hardwareUdid: '00008130-0000000000000001',
  coredeviceId: '11111111-2222-3333-4444-555555555555',
  tunnelAddress: 'fd00::1',
  teamId: 'ABCDE12345',
  runnerBundleId: 'dev.qaren.runner.abcde12345',
  appPid: 36623,
};
const DEVICES = {
  'physical iPhone': { platform: 'ios', deviceId: iosPhysical.hardwareUdid, iosPhysical },
  'iOS simulator': { platform: 'ios', deviceId: '0A1B2C3D-0000-4000-8000-000000000001' },
  'Android emulator': { platform: 'android', deviceId: 'emulator-5990' },
} as const;
type Device = keyof typeof DEVICES;

function request(device: Device, extra: object = {}) {
  const plan = '✓ "Documents"';
  const parsed = parsePlan(plan);
  assert.ok(parsed.blocks);
  const { platform, ...target } = DEVICES[device];
  return {
    runId: 'synthetic-screen-policy',
    t0: Date.now(),
    walkBudgetMs: 8000,
    attachBudgetMs: 2000,
    plan,
    prepared: preparePlan(plan, parsed.blocks),
    platform,
    appId: 'com.example.synthetic',
    appRoot: root,
    runDir: root,
    lease,
    target: {
      deviceName: 'Synthetic device',
      metroPort: 65535,
      metroUrlForDevice: 'http://127.0.0.1:65535',
      worktree: root,
      ...target,
    },
    appSource: 'installed',
    ...extra,
  };
}

const CUSTOMER = ['Hello Erika Mustermann', 'Balance 1.284,50 EUR'];

// The real session on a scripted device, up to the first read the walk would make.
async function firstScreen(device: Device, extra: object = {}) {
  const body = request(device, extra);
  const ios = body.platform === 'ios';
  const rect = { x: 0, y: 0, width: 402, height: 874 };
  const node = (index: number, type: string, label?: string) => ({
    ref: `e${index}`,
    index,
    parentIndex: index ? 0 : -1,
    depth: index ? 1 : 0,
    type,
    packageName: body.appId,
    rect: index ? { x: 16, y: 80 * index, width: 370, height: 48 } : rect,
    ...(label ? { label } : {}),
  });
  const nodes = [
    node(0, ios ? 'Application' : 'android.widget.FrameLayout'),
    ...CUSTOMER.map((label, i) =>
      node(i + 1, ios ? 'StaticText' : 'android.widget.TextView', label),
    ),
  ];
  const handler = async (args: { action: string }) =>
    args.action !== 'snapshot'
      ? okResult({})
      : okResult(
          {
            appProcessIdentifier: iosPhysical.appPid,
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
  const privacy = new ObservedPrivacy();
  const session = await openSession(
    body as unknown as WireRequest,
    () => undefined,
    () => undefined,
    () => undefined,
    privacy,
    undefined,
    () => undefined,
    undefined,
    undefined,
    (() => handler) as never,
    async () => ({ active: false, warning: null, fromCache: false, scanMs: 0 }),
    async () => iosPhysical.appPid,
    async () => undefined,
    // QaReN's own runner build is not under test here; it stands in as not built.
    async () => ({ status: 'deferred', ms: 0 }),
  );
  try {
    const screen = await session.deps.captureScreen();
    privacy.observe(screen);
    return { text: privacy.screenText(screen).join('\n'), pictures: privacy.canScreenshot() };
  } finally {
    await session.close();
  }
}

for (const device of Object.keys(DEVICES) as Device[])
  test(`${device}: a request that names no setting hides the screen text and keeps pictures`, async () => {
    const { text, pictures } = await firstScreen(device);
    assert.equal(text, "[screen text withheld: this run does not keep text from the app's screen]");
    assert.equal(pictures, true);
  });

test('a request that says show keeps the screen text, and hide-all withholds pictures too', async () => {
  const shown = await firstScreen('iOS simulator', { screenContent: 'show' });
  for (const text of CUSTOMER) assert.ok(shown.text.includes(text), shown.text);
  assert.equal(shown.pictures, true);
  assert.equal((await firstScreen('iOS simulator', { screenContent: 'hide-all' })).pictures, false);
});

test('the wire takes a known setting for an installed app only', () => {
  const parse = (extra: object) =>
    parsePublicRequest(
      JSON.stringify({
        v: 1,
        runId: 'synthetic-screen-policy',
        seq: 1,
        type: 'request',
        payload: request('iOS simulator', extra),
      }),
    );
  for (const screenContent of ['show', 'hide-text', 'hide-all'])
    assert.equal(parse({ screenContent }).screenContent, screenContent);
  for (const extra of [
    { screenContent: 'hide' },
    { screenContent: true },
    { screenContent: 'hide-text', appSource: undefined },
  ])
    assert.throws(() => parse(extra), /missing required fields/, JSON.stringify(extra));
});

const preflight = (plan: string, extra: object = {}) =>
  parseInputPreflight(
    {
      v: 1,
      phase: 'plan-preflight',
      plan,
      platform: 'ios',
      appId: 'com.example.app',
      inputProtocol: 1,
      inputs: {},
      quotedOnly: true,
      physicalIphone: false,
      ...extra,
    },
    scriptedJudge(() => assert.fail('a quoted-only plan asks no model')),
  ) as Promise<Record<string, unknown>>;

test('the plan preflight repeats the setting only when asked and only for a plan it accepts', async () => {
  for (const screenContent of ['hide-text', 'hide-all']) {
    const accepted = await preflight('✓ "Welcome"', { screenContent });
    assert.equal(accepted.ok, true);
    assert.equal(accepted.screenContent, screenContent);
  }
  // An older CLI rejects a reply key it does not know.
  assert.ok(!('screenContent' in (await preflight('✓ "Welcome"'))));

  const refused = await preflight('1. Tap "Start"', {
    screenContent: 'hide-text',
    physicalIphone: true,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'INSTALLED_APP_UNSUPPORTED');
  assert.ok(!('screenContent' in refused));

  await assert.rejects(async () => preflight('✓ "Welcome"', { screenContent: 'hide' }));
});

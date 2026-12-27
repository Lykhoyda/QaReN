import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { parsePlan, preparePlan, type Block } from '../../../dist/qa/plan.js';
import { parseInputPreflight } from '../../../dist/qa/input-preflight.js';
import { physicalPlanRefusal } from '../../../dist/qa/physical-read-only.js';
import { recover } from '../../../dist/qa/recover.js';
import { runPlan } from '../../../dist/qa/walker.js';
import type { Screen } from '../../../dist/qa/screen.js';
import { element, screen, scriptedJudge, walker } from './judgment-fixtures.ts';

const noJev = () => scriptedJudge(() => assert.fail('unexpected Jev call'));

function blocks(markdown: string): Block[] {
  const parsed = parsePlan(markdown);
  assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
  return parsed.blocks;
}

test('a phone plan keeps checks and waits and refuses every line that acts', () => {
  assert.equal(
    physicalPlanRefusal(
      blocks('1. Wait for "Welcome"\n✓ "Welcome"\n2. Wait for "Signed in" within 5 seconds'),
    ),
    undefined,
  );
  for (const [line, plan] of [
    [1, '1. Tap "Start"'],
    [2, '✓ "Welcome"\n2. Fill "Email" with "private@example.com"'],
    [1, '1. Scroll down'],
    [1, '1. Go back'],
    [1, '1. Allow the permission prompt'],
    [1, '1. Hide the keyboard'],
    [1, '1. Keyboard Done'],
    [1, '1. Open link "rndatest://private?token=abc123"'],
  ] as const) {
    const refusal = physicalPlanRefusal(blocks(plan));
    assert.equal(refusal?.code, 'INSTALLED_APP_UNSUPPORTED', plan);
    assert.match(refusal.message, new RegExp(`^plan line ${line} would act on the app`), plan);
    assert.match(
      refusal.message,
      /keep only quoted checks, waits and person steps in the plan$/,
      plan,
    );
    assert.doesNotMatch(refusal.message, /Start|Email|private@example\.com|rndatest|abc123/, plan);
  }
});

const promo = () => screen([element('@close', 'Close')]);
const dialog = (): Screen => ({ ...screen([element('@allow', 'Allow')]), front: 'dialog' });

test('recovery on a phone sends nothing and ends at a system dialog with the owner-prompt refusal', async () => {
  const deps = {
    readOnly: true,
    dialog: async () => assert.fail('a phone answered a system dialog'),
    hideDevMenu: async () => assert.fail('a phone hid a dev menu'),
    replayLogin: async () => assert.fail('a phone replayed a login'),
    dismiss: async () => assert.fail('a phone tapped an in-app decline'),
  };
  assert.deepEqual(await recover(dialog(), deps), {
    refuse: {
      code: 'IOS_OWNER_PROMPT_PRESENT',
      message:
        "a system prompt only the iPhone's owner may answer is open; QaReN left it for the owner",
    },
  });
  const wall = screen([element('@close', 'Close'), element('@login', 'Log in')]);
  assert.equal(await recover(promo(), deps, { text: 'Log in' }), undefined);
  assert.equal(await recover(wall, deps, { text: 'Log in' }), undefined);
});

function phone(screens: Screen[], readOnly: boolean) {
  const fixture = walker(screens, noJev());
  // Recovery runs only when the walk has a dev-menu dependency, as every real session does.
  fixture.deps.hideDevMenu = async () => ({ ok: false, proven: false, executed: false });
  if (readOnly) fixture.deps.readOnly = true;
  return fixture;
}

for (const plan of ['1. Wait for "Settings"', '✓ "Settings"'])
  test(`a phone's ${plan.startsWith('✓') ? 'check' : 'wait'} behind an app screen never taps its decline`, async () => {
    const simulator = phone([promo()], false);
    await runPlan(blocks(plan), simulator.deps);
    assert.deepEqual(
      simulator.actions,
      ['press @close'],
      'recovery taps the decline on a simulator',
    );

    const device = phone([promo()], true);
    const result = await runPlan(blocks(plan), device.deps);
    assert.notEqual(result.verdict, 'PASS');
    assert.deepEqual(device.actions, []);
  });

test("a system dialog in front of a phone's check ends the walk with IOS_OWNER_PROMPT_PRESENT", async () => {
  const device = phone([dialog()], true);
  const result = await runPlan(blocks('✓ "Settings"\n✓ "Done"'), device.deps);
  assert.equal(result.verdict, 'REFUSED');
  if (result.verdict === 'REFUSED') assert.equal(result.code, 'IOS_OWNER_PROMPT_PRESENT');
  assert.deepEqual(device.actions, []);
  assert.ok(!result.steps.some((row) => row.line === 2), 'the walk stopped at the first check');
  assert.ok(!result.steps.some((row) => row.outcome === 'retry'));
});

const root = fileURLToPath(new URL('../../../../../', import.meta.url));
const walkUrl = new URL('../../../dist/qa/walk.js', import.meta.url).href;
const privacyUrl = new URL('../../../dist/qa/privacy.js', import.meta.url).href;
const utilsUrl = new URL('../../../dist/utils.js', import.meta.url).href;
const iosPhysical = {
  hardwareUdid: '00008130-0000000000000001',
  coredeviceId: '11111111-2222-3333-4444-555555555555',
  tunnelAddress: 'fd00::1',
  teamId: 'ABCDE12345',
  runnerBundleId: 'dev.qaren.runner.abcde12345',
  appPid: 36623,
};

function phoneRequest(plan: string) {
  return {
    runId: 'synthetic-physical-read-only',
    t0: Date.now(),
    walkBudgetMs: 8000,
    attachBudgetMs: 2000,
    plan,
    prepared: preparePlan(plan, blocks(plan)),
    platform: 'ios',
    appId: 'com.example.synthetic',
    appRoot: root,
    runDir: root,
    lease: 'synthetic-physical-read-only:0123456789abcdef0123456789abcdef',
    target: {
      deviceId: iosPhysical.hardwareUdid,
      deviceName: 'Synthetic iPhone',
      metroPort: 65535,
      metroUrlForDevice: 'http://127.0.0.1:65535',
      worktree: root,
      iosPhysical,
    },
    appSource: 'installed',
  };
}

// The walk entry exits the process, so each run gets its own child.
function walkEntry(request: ReturnType<typeof phoneRequest>, open: string) {
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
      import { mainRequest, openSession } from ${JSON.stringify(walkUrl)};
      import { ObservedPrivacy } from ${JSON.stringify(privacyUrl)};
      import { failResult, okResult } from ${JSON.stringify(utilsUrl)};
      const request = ${JSON.stringify(request)};
      ${open}
      await mainRequest(request, new ObservedPrivacy(), process.ppid, undefined, open);
    `,
    ],
    {
      encoding: 'utf8',
      timeout: 20000,
      env: { ...process.env, QAREN_DEVICE_LEASE: request.lease, TYPESAFE_API_KEY: '' },
    },
  );
  const envelopes = child.stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { type: string; payload: Record<string, unknown> });
  return { child, result: envelopes.find(({ type }) => type === 'result')?.payload };
}

test('a phone plan with a tap is refused before the session opens, so no runner starts', () => {
  const { child, result } = walkEntry(
    phoneRequest('1. Wait for "Start"\n2. Tap "Start"'),
    `const open = () => { console.error('session opened'); process.exit(99); };`,
  );
  assert.equal(child.status, 4, child.stdout + child.stderr);
  assert.doesNotMatch(child.stderr, /session opened/);
  assert.equal(result?.verdict, 'REFUSED');
  assert.equal(result?.code, 'INSTALLED_APP_UNSUPPORTED');
  assert.match(String(result?.message), /^plan line 2 would act on the app/);
});

test('a phone plan of checks and waits reaches the session', () => {
  const { child } = walkEntry(
    phoneRequest('1. Wait for "Start"\n✓ "Start"'),
    `const open = () => { console.error('session opened'); process.exit(98); };`,
  );
  assert.equal(child.status, 98, child.stdout + child.stderr);
});

test('an owner prompt answered mid-walk ends the run with IOS_OWNER_PROMPT_PRESENT, never retried', () => {
  // The session opens and proves the process; every walk read after that meets the latched prompt.
  const open = `
    const RECT = { x: 0, y: 0, width: 402, height: 874 };
    const nodes = [
      { ref: 'e0', index: 0, parentIndex: -1, depth: 0, type: 'Application', rect: RECT },
      { ref: 'e1', index: 1, parentIndex: 0, depth: 1, type: 'Button', label: 'Start',
        rect: { x: 16, y: 780, width: 370, height: 48 } },
    ];
    const tree = () => okResult(
      { appProcessIdentifier: ${iosPhysical.appPid}, nodes, truncated: false, normalizationDroppedNodes: 0 },
      { meta: { snapshotVerdict: { state: 'ok', nodeCount: nodes.length, refMapUpdated: true, reasons: [] } } },
    );
    let snapshots = 0;
    const handler = async (args) => {
      console.error('call ' + (args.action === 'snapshot' ? 'snapshot' : args.action));
      if (args.action !== 'snapshot') return okResult({});
      return ++snapshots <= 2
        ? tree()
        : failResult('IOS_OWNER_PROMPT_PRESENT: a system prompt is open on the device', 'IOS_OWNER_PROMPT_PRESENT');
    };
    const fail = async () => { throw new Error('a simulator read ran for a phone'); };
    const open = (request, emitRow, emitStart, onClose, privacy, login, diagnostic, apiKey) =>
      openSession(request, emitRow, emitStart, onClose, privacy, login, diagnostic, apiKey,
        undefined, () => handler, fail, fail);
  `;
  const { child, result } = walkEntry(phoneRequest('1. Wait for "Start"\n✓ "Start"'), open);
  assert.equal(child.status, 4, child.stdout + child.stderr);
  assert.equal(result?.verdict, 'REFUSED');
  assert.equal(result?.code, 'IOS_OWNER_PROMPT_PRESENT');
  const calls = child.stderr.match(/^call \w+$/gm) ?? [];
  assert.deepEqual(calls, [
    'call open',
    'call snapshot',
    'call snapshot',
    'call snapshot',
    'call close',
  ]);
});

function phonePreflight(plan: string, physicalIphone: boolean) {
  return {
    v: 1,
    phase: 'plan-preflight',
    plan,
    platform: 'ios',
    appId: 'com.example.app',
    inputProtocol: 1,
    inputs: {},
    quotedOnly: true,
    physicalIphone,
  };
}

test('the plan preflight refuses a phone plan that acts, naming the line only', async () => {
  const refused = await parseInputPreflight(
    phonePreflight('✓ "Welcome"\n1. Fill "Email" with "private@example.com"', true),
    noJev(),
  );
  assert.equal((refused as { ok: boolean }).ok, false);
  assert.equal((refused as { code: string }).code, 'INSTALLED_APP_UNSUPPORTED');
  assert.match((refused as { message: string }).message, /plan line 2 /);
  assert.doesNotMatch(JSON.stringify(refused), /private@example\.com/);

  const allowed = await parseInputPreflight(
    phonePreflight('1. Wait for "Welcome"\n✓ "Welcome"', true),
    noJev(),
  );
  assert.equal((allowed as { ok: boolean }).ok, true);

  const simulator = await parseInputPreflight(phonePreflight('1. Tap "Start"', false), noJev());
  assert.equal((simulator as { ok: boolean }).ok, true);
});

import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { navigationOnly } from '../../../dist/qa/interaction-policy.js';
import { parsePlan, preparePlan, type Block } from '../../../dist/qa/plan.js';
import { renderReason } from '../../../dist/qa/untrusted.js';
import { runPlan, type BlockStore } from '../../../dist/qa/walker.js';
import type { WalkerDeps } from '../../../dist/qa/walker.js';
import type { Element, Screen } from '../../../dist/qa/screen.js';
import { hiddenCard } from './ios-hidden-card-captures.ts';
import { element, screen, scriptedJudge, walker } from './judgment-fixtures.ts';

// Intent: on a production app QaReN taps listed testIDs, scrolls and goes back, and sends nothing else.
type Options = Parameters<WalkerDeps['press']>[2];

const blocks = (markdown: string): Block[] => {
  const parsed = parsePlan(markdown);
  assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
  return parsed.blocks;
};
const home = element('@home', 'Home', { testID: 'tab-home' });
const tasks = element('@tasks', 'Tasks', { testID: 'tab-tasks' });
const header = element('@header', 'Tasks (3)', { kind: 'text', testID: 'task-header' });
const homeScreen = () => screen([home, tasks]);
const tasksScreen = () => screen([home, tasks, header]);
const prompt = (): Screen => ({
  ...screen([element('@allow', 'Allow'), element('@deny', 'Don’t Allow')]),
  front: 'dialog',
});

function walk(screens: Screen[], targets = ['tab-home', 'tab-tasks']) {
  const f = walker(
    screens,
    scriptedJudge(() => assert.fail('the model was asked')),
    { ok: true, proven: false },
  );
  const presses: [string, Options][] = [];
  const press = f.deps.press;
  f.deps.press = async (ref, context, options) => {
    presses.push([ref, options]);
    return press(ref, context, options);
  };
  f.deps.platform = 'ios';
  f.deps.interaction = navigationOnly(targets);
  f.deps.hideDevMenu = async () => ({ ok: false, proven: false, executed: false });
  f.deps.dismissKeyboard = async () => assert.fail('no keyboard was open');
  return { ...f, presses };
}

// The screen a press leads to, so a Tap passes on what changed and not on a timer.
function leadsTo(f: ReturnType<typeof walk>, before: Screen, after: Screen) {
  let current = before;
  f.deps.captureScreen = async () => current;
  const press = f.deps.press;
  f.deps.press = async (...args) => {
    const result = await press(...args);
    current = after;
    return result;
  };
}

test('a system dialog in front of a Tap stops the run and is not answered', async () => {
  const f = walk([prompt()]);
  const result = await runPlan(blocks('1. Tap "tab-tasks"\n2. Tap "tab-home"'), f.deps);
  assert.deepEqual(f.actions, []);
  assert.equal(result.verdict, 'REFUSED');
  if (result.verdict !== 'REFUSED') return;
  assert.equal(result.code, 'NAVIGATION_ONLY_DIALOG');
  assert.equal(
    result.message,
    'a system dialog is in front; navigation-only mode answers no dialog; nothing was sent to it',
  );
  assert.ok(!f.rows.some((row) => row.line === 2), 'the walk stopped at the first Tap');
});

for (const plan of ['1. Scroll down', '1. Go back', '1. Wait for "Tasks"', '✓ "Tasks"'])
  test(`a system dialog in front of ${plan} is not answered either`, async () => {
    const f = walk([prompt()]);
    const result = await runPlan(blocks(plan), f.deps);
    assert.deepEqual(f.actions, []);
    assert.equal(result.verdict, 'REFUSED');
    if (result.verdict === 'REFUSED') assert.equal(result.code, 'NAVIGATION_ONLY_DIALOG');
  });

// AI-643: a prompt's button is not one of the app's own listed targets, whatever its testID.
test('a listed testID that matches a button of a system dialog is not tapped', async () => {
  const f = walk([
    { ...screen([element('@allow', 'Allow', { testID: 'tab-tasks' })]), front: 'dialog' },
  ]);
  const result = await runPlan(blocks('1. Tap "tab-tasks"'), f.deps);
  assert.deepEqual(f.actions, []);
  assert.equal(result.verdict, 'REFUSED');
  if (result.verdict !== 'REFUSED') return;
  assert.equal(result.code, 'NAVIGATION_ONLY_DIALOG');
});

test('a prompt on a phone keeps the owner-prompt refusal and is not answered', async () => {
  const f = walk([prompt()]);
  f.deps.readOnly = true;
  const result = await runPlan(blocks('1. Tap "tab-tasks"'), f.deps);
  assert.deepEqual(f.actions, []);
  assert.equal(result.verdict, 'REFUSED');
  if (result.verdict === 'REFUSED') assert.equal(result.code, 'IOS_OWNER_PROMPT_PRESENT');
});

test("an app's own pop-up is not closed for a missing target", async () => {
  const promo = () => screen([element('@later', 'Not now')]);
  const f = walk([promo()]);
  const result = await runPlan(blocks('1. Tap "tab-tasks"'), f.deps);
  assert.equal(result.verdict, 'FAIL');
  assert.deepEqual(f.actions, []);

  const full = walk([promo()]);
  full.deps.interaction = undefined;
  await runPlan(blocks('1. Tap "tab-tasks"'), full.deps);
  assert.deepEqual(full.actions, ['press @later'], 'full mode still closes it');
});

test('a step the plan check should have refused is stopped before it is sent', async () => {
  const field = element('@field', 'task-input', { kind: 'input', testID: 'task-input' });
  for (const line of ['Type "milk" into "task-input"', 'Tap "tab-home"']) {
    const f = walk([screen([field, home])], ['tab-tasks']);
    const result = await runPlan(blocks(`1. ${line}`), f.deps);
    assert.deepEqual(f.actions, [], line);
    assert.notEqual(result.verdict, 'PASS', line);
  }
  const f = walk([screen([field, home])], ['tab-tasks']);
  const result = await runPlan(blocks('1. Type "milk" into "task-input"'), f.deps);
  assert.equal(result.verdict, 'REFUSED');
  if (result.verdict !== 'REFUSED') return;
  assert.equal(result.code, 'INTERACTION_POLICY_VIOLATION');
  assert.match(result.message, /^navigation-only mode refused a \w+ dispatch; nothing was sent$/);
});

test('a listed name that only matches a label is not tapped', async () => {
  const f = walk([screen([element('@buy', 'Continue', { testID: 'buy-now' })])], ['Continue']);
  const result = await runPlan(blocks('1. Tap "Continue"'), f.deps);
  assert.deepEqual(f.actions, []);
  assert.equal(result.verdict, 'FAIL');
  if (result.verdict === 'REFUSED') return;
  assert.match(
    renderReason(result.failure!.seen, (text) => text),
    /as its label, not as its testID/,
  );
  assert.match(result.failure!.suggestion ?? '', /ask the app's owner for the control's testID/);
});

const backOf = (read: Screen): Element | undefined =>
  read.elements.find((e) => e.testID === 'BackButton');

test('Go back on iOS taps the one navigation bar back button, proven hittable', async () => {
  const card = hiddenCard('p1-obs21-ordinary');
  const f = walk([]);
  leadsTo(f, card, homeScreen());
  const result = await runPlan(blocks('1. Go back'), f.deps);
  assert.equal(result.verdict, 'PASS', JSON.stringify(f.rows));
  assert.deepEqual(f.presses, [[backOf(card)!.ref, { requireLiveHit: true }]]);
  assert.deepEqual(f.actions, [`press ${backOf(card)!.ref}`]);
});

test('Go back sends nothing when no back button is on screen', async () => {
  const card = hiddenCard('p1-obs21-ordinary', ({ nodes }) => {
    for (const node of nodes) if (node.identifier === 'BackButton') node.identifier = 'close-card';
  });
  const f = walk([card]);
  const result = await runPlan(blocks('1. Go back'), f.deps);
  assert.deepEqual(f.actions, []);
  assert.equal(result.verdict, 'FAIL');
  if (result.verdict === 'REFUSED') return;
  assert.match(
    renderReason(result.failure!.seen, (text) => text),
    /no single back control is on screen; nothing was sent/,
  );
});

test('every Tap asks the runner to prove its target hittable, and an unproven one is not sent again', async () => {
  const f = walk([]);
  leadsTo(f, homeScreen(), tasksScreen());
  const passed = await runPlan(blocks('1. Tap "tab-tasks"\n✓ "Tasks ("'), f.deps);
  assert.equal(passed.verdict, 'PASS', JSON.stringify(f.rows));
  assert.deepEqual(f.presses, [['@tasks', { requireLiveHit: true, deferKeyboardDismissal: true }]]);

  const covered = walk([homeScreen()]);
  const press = covered.deps.press;
  covered.deps.press = async (...args) => ({
    ...(await press(...args)),
    ok: false,
    executed: false,
    mutation: 'none',
    error: 'LIVE_HIT_UNPROVEN: not-hittable; no tap was performed.',
  });
  const failed = await runPlan(blocks('1. Tap "tab-tasks"'), covered.deps);
  assert.equal(failed.verdict, 'FAIL');
  assert.ok(covered.presses.every(([, options]) => options?.requireLiveHit === true));
  assert.deepEqual(covered.actions, ['press @tasks']);
});

// A phone's live check once ran out of time and the report blamed a Tap with no effect.
for (const [plan, name, start] of [
  ['1. Tap "tab-tasks"', '"tab-tasks"', homeScreen()],
  ['1. Go back', 'the back button', hiddenCard('p1-obs21-ordinary')],
] as const)
  test(`${plan} that the runner could not prove names the live check and sends nothing more`, async () => {
    const f = walk([start]);
    const press = f.deps.press;
    f.deps.press = async (...args) => ({
      ...(await press(...args)),
      ok: false,
      executed: false,
      mutation: 'none',
      error: 'LIVE_HIT_UNPROVEN: unavailable; no tap was performed.',
    });
    const result = await runPlan(blocks(plan), f.deps);
    assert.equal(result.verdict, 'FAIL');
    if (result.verdict === 'REFUSED') return;
    assert.ok(
      renderReason(result.failure!.seen, (text) => text).startsWith(
        `the live hit read did not prove ${name} hittable (unavailable); no tap was performed;`,
      ),
      renderReason(result.failure!.seen, (text) => text),
    );
    assert.equal(f.presses.length, 1);
  });

test('a prompt the last Tap raises is left open and the plan still passes', async () => {
  const f = walk([]);
  leadsTo(f, homeScreen(), prompt());
  const result = await runPlan(blocks('1. Tap "tab-tasks"'), f.deps);
  assert.equal(result.verdict, 'PASS', JSON.stringify(f.rows));
  assert.deepEqual(f.actions, ['press @tasks']);
});

test('a late target is waited for without any recovery action', async () => {
  const f = walk([]);
  let reads = 0;
  let pressed = false;
  f.deps.captureScreen = async () =>
    pressed ? tasksScreen() : reads++ === 0 ? screen([home]) : homeScreen();
  const press = f.deps.press;
  f.deps.press = async (...args) => {
    pressed = true;
    return press(...args);
  };
  const result = await runPlan(blocks('1. Tap "tab-tasks"'), f.deps);
  assert.equal(result.verdict, 'PASS', JSON.stringify(f.rows));
  assert.deepEqual(f.actions, ['press @tasks']);
  assert.ok(!result.recoveries);
});

test('a saved block is neither replayed nor rewritten', async (t) => {
  const appRoot = mkdtempSync(join(tmpdir(), 'qaren-navigation-'));
  t.after(() => rmSync(appRoot, { recursive: true, force: true }));
  mkdirSync(join(appRoot, '.qaren'));
  const store: BlockStore = { appRoot, platform: 'ios', appId: 'com.rndevagent.testapp' };
  const plan = '### Tasks\n1. Tap "tab-tasks"\n✓ "Tasks ("';
  // Saved where the tab had no testID: the stored step presses whatever carries the text.
  const recorded = walk([]);
  recorded.deps.interaction = undefined;
  leadsTo(
    recorded,
    screen([element('@old', 'tab-tasks')]),
    screen([element('@old', 'tab-tasks'), header]),
  );
  const first = await runPlan(blocks(plan), recorded.deps, [], store);
  assert.equal(first.verdict, 'PASS', JSON.stringify(recorded.rows));
  const actions = join(appRoot, '.qaren', 'actions');
  const [file] = readdirSync(actions).filter((name) => name.endsWith('.yaml'));
  const saved = readFileSync(join(actions, file), 'utf8');

  const f = walk([]);
  leadsTo(f, homeScreen(), tasksScreen());
  const result = await runPlan(blocks(plan), f.deps, [], store);
  assert.equal(result.verdict, 'PASS', JSON.stringify(f.rows));
  if (result.verdict === 'REFUSED') return;
  assert.equal(result.path, 'walk');
  assert.equal(result.blocks[0].source, 'discovered');
  assert.deepEqual(result.blocksWritten ?? [], []);
  assert.deepEqual(f.actions, ['press @tasks']);
  assert.equal(readFileSync(join(actions, file), 'utf8'), saved);
});

const root = fileURLToPath(new URL('../../../../../', import.meta.url));
const walkUrl = new URL('../../../dist/qa/walk.js', import.meta.url).href;
const privacyUrl = new URL('../../../dist/qa/privacy.js', import.meta.url).href;
const iosPhysical = {
  hardwareUdid: '00008130-0000000000000001',
  coredeviceId: '11111111-2222-3333-4444-555555555555',
  tunnelAddress: 'fd00::1',
  teamId: 'ABCDE12345',
  runnerBundleId: 'dev.qaren.runner.abcde12345',
  appPid: 36623,
};

// The walk entry exits the process, so each run gets its own child; 98 means the session opened.
function walkEntry(
  plan: string,
  targets: string[],
  extra: Record<string, unknown> = {},
  physical = false,
) {
  const request = {
    runId: 'synthetic-navigation-only',
    t0: Date.now(),
    walkBudgetMs: 8000,
    attachBudgetMs: 2000,
    plan,
    prepared: preparePlan(plan, blocks(plan)),
    platform: 'ios',
    appId: 'com.example.synthetic',
    appRoot: root,
    runDir: root,
    lease: 'synthetic-navigation-only:0123456789abcdef0123456789abcdef',
    target: {
      deviceId: iosPhysical.hardwareUdid,
      deviceName: 'Synthetic iPhone',
      metroPort: 65535,
      metroUrlForDevice: 'http://127.0.0.1:65535',
      worktree: root,
      ...(physical ? { iosPhysical } : {}),
    },
    appSource: 'installed',
    interaction: { policy: 'navigation-only', targets },
    ...extra,
  };
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
      import { mainRequest } from ${JSON.stringify(walkUrl)};
      import { ObservedPrivacy } from ${JSON.stringify(privacyUrl)};
      const open = () => process.exit(98);
      await mainRequest(${JSON.stringify(request)}, new ObservedPrivacy(), process.ppid, undefined, open);
    `,
    ],
    {
      encoding: 'utf8',
      timeout: 20000,
      env: { ...process.env, QAREN_DEVICE_LEASE: request.lease, TYPESAFE_API_KEY: '' },
    },
  );
  const result = child.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { type: string; payload: Record<string, unknown> })
    .find(({ type }) => type === 'result')?.payload;
  return { status: child.status, result };
}

test('the walk judges the plan again before it opens a session', () => {
  const refused = walkEntry('1. Tap "Save"', ['tab-home']);
  assert.equal(refused.status, 4);
  assert.equal(refused.result?.code, 'PLAN_NOT_NAVIGATION_ONLY');
  const android = walkEntry('1. Tap "tab-home"', ['tab-home'], { platform: 'android' });
  assert.equal(android.status, 4);
  assert.equal(android.result?.code, 'CORE_REFUSED');
  assert.match(String(android.result?.message), /not available on Android/);
  assert.equal(walkEntry('1. Tap "tab-home"', ['tab-home']).status, 98);
});

// Intent: handing a tap to a person stays available outside the mode, on a phone that is only read.
test('a person step opens a phone in full mode and is refused in navigation-only mode', () => {
  const plan =
    '1. Ask the person to "open the Orders tab" and wait for "Order history"\n✓ "Order history"';
  assert.equal(walkEntry(plan, [], { interaction: undefined }, true).status, 98);
  for (const targets of [[], ['tab-home']]) {
    const refused = walkEntry(plan, targets, {}, true);
    assert.equal(refused.status, 4);
    assert.equal(refused.result?.code, 'PLAN_NOT_NAVIGATION_ONLY');
  }
});

test('a phone opens only for a navigation-only plan with a listed testID', () => {
  const listed = walkEntry('1. Tap "tab-home"\n2. Scroll down', ['tab-home'], {}, true);
  assert.equal(listed.status, 98);
  for (const plan of ['1. Scroll down', '1. Go back']) {
    const empty = walkEntry(plan, [], {}, true);
    assert.equal(empty.status, 4, plan);
    assert.equal(empty.result?.code, 'INSTALLED_APP_UNSUPPORTED', plan);
  }
  const full = walkEntry('1. Tap "tab-home"', [], { interaction: undefined }, true);
  assert.equal(full.status, 4);
  assert.equal(full.result?.code, 'INSTALLED_APP_UNSUPPORTED');
});

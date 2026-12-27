import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { parseInputPreflight } from '../../../dist/qa/input-preflight.js';
import {
  admitDispatch,
  FULL_INTERACTION,
  navigationOnly,
} from '../../../dist/qa/interaction-policy.js';
import { DISPATCH_ACTIONS } from '../../../dist/qa/diagnostics.js';
import { parsePlan, type Item } from '../../../dist/qa/plan.js';
import { preflightPlan } from '../../../dist/qa/preflight.js';
import { scriptedJudge } from './judgment-fixtures.ts';

// Intent: an app that talks to production gets navigation only - no typing, no answers, no unlisted Tap.
const plan = (name: string) =>
  readFileSync(new URL(`../../fixtures/plans/${name}.md`, import.meta.url), 'utf8');
const tour = plan('navigation-only');
const refused = plan('navigation-only-refused');
const noJudge = () => scriptedJudge(() => assert.fail('the model was asked'));
const check = (markdown: string, targets: string[]) =>
  preflightPlan(markdown, noJudge(), { quotedOnly: true, navigationOnly: { targets } });

const ASK_OWNER =
  "ask the app's owner whether this control only navigates; if it does, they add its testID to installedApp.navigationTargets in the config";

test('an unlisted Tap, typing and a dialog answer are each refused with their own line and repair', async () => {
  const result = await check(refused, ['tab-tasks']);
  assert.ok(!result.ok);
  assert.equal(result.code, 'PLAN_NOT_NAVIGATION_ONLY');
  assert.equal(result.message, 'the plan has lines navigation-only mode does not run');
  assert.deepEqual(result.refused, [
    {
      line: 10,
      reason: 'this Tap target is not a listed navigation target',
      nextAction: ASK_OWNER,
    },
    {
      line: 11,
      reason: 'navigation-only mode types nothing',
      nextAction: 'remove the step; navigation-only mode cannot type',
    },
    {
      line: 12,
      reason: 'navigation-only mode answers no dialog',
      nextAction: 'remove the step and answer the dialog on the device by hand before the run',
    },
  ]);
});

test('a tour runs when every Tap is listed, and refuses each Tap that is not', async () => {
  assert.equal((await check(tour, ['tab-tasks', 'tab-home'])).ok, true);
  const unlisted = await check(tour, []);
  assert.ok(!unlisted.ok);
  assert.deepEqual(
    unlisted.refused?.map(({ line }) => line),
    [10, 13],
  );
  const near = await check(tour, ['tab-tasks', 'tab-hom']);
  assert.ok(!near.ok);
  assert.deepEqual(
    near.refused?.map(({ line }) => line),
    [13],
  );
});

for (const [line, reason] of [
  ['Double tap "tab-home"', 'navigation-only mode sends no double tap'],
  ['Keyboard Enter', 'navigation-only mode runs no keyboard step'],
  ['Hide the keyboard', 'navigation-only mode runs no keyboard step'],
  ['Accept the dialog', 'navigation-only mode answers no dialog'],
  ['Sign "tab-home"', 'navigation-only mode does not run this kind of step'],
  // A link reaches the app outside the listed targets.
  ['Open link "rndatest://deeplink"', 'navigation-only mode does not run this kind of step'],
  [
    'Ask the person to "open the Orders tab" and wait for "Order history"',
    'navigation-only mode asks no person to act',
  ],
  ['Tap "Continue"', 'this Tap target is not a listed navigation target'],
] as const)
  test(`navigation-only mode refuses ${line}`, async () => {
    const result = await check(`1. ${line}`, ['tab-home']);
    assert.ok(!result.ok);
    assert.deepEqual(
      result.refused?.map((entry) => entry.reason),
      [reason],
    );
  });

const request = (markdown: string, extra: Record<string, unknown> = {}) => ({
  v: 1,
  phase: 'plan-preflight',
  plan: markdown,
  platform: 'ios',
  appId: 'com.rndevagent.testapp',
  inputProtocol: 1,
  inputs: {},
  quotedOnly: true,
  navigationOnly: { targets: ['tab-tasks', 'tab-home'] },
  ...extra,
});

test('the preflight child refuses on the wire, and confirms the mode when it admits the plan', () => {
  const run = (value: unknown) => {
    const child = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('../../../dist/qa/walk.js', import.meta.url)), '--preflight-stdin'],
      {
        input: `${JSON.stringify(value)}\n`,
        encoding: 'utf8',
        env: { PATH: process.env.PATH, QAREN_HOME: process.env.QAREN_HOME },
      },
    );
    return { status: child.status, reply: JSON.parse(child.stdout) };
  };
  const no = run(request(refused));
  assert.equal(no.status, 4);
  assert.equal(no.reply.code, 'PLAN_NOT_NAVIGATION_ONLY');
  assert.equal(no.reply.refused.length, 3);
  const yes = run(request(tour));
  assert.equal(yes.status, 0);
  assert.equal(yes.reply.navigationOnly, true);
  const full = run(request(tour, { navigationOnly: undefined }));
  assert.equal(full.status, 0);
  assert.ok(!('navigationOnly' in full.reply), 'a full-mode reply must not claim the mode');
});

test('the preflight refuses the mode on Android and any malformed list', async () => {
  assert.deepEqual(await parseInputPreflight(request(tour, { platform: 'android' }), noJudge()), {
    ok: false,
    code: 'CORE_REFUSED',
    message: 'navigation-only mode is not available on Android in this version',
  });
  for (const extra of [
    { navigationOnly: 'tab-home' },
    { navigationOnly: { targets: 'tab-home' } },
    { navigationOnly: { targets: ['tab-home', ' '] } },
    { navigationOnly: { targets: ['tab-home'], mode: 'full' } },
    { quotedOnly: false },
  ])
    await assert.rejects(
      parseInputPreflight(request(tour, extra), noJudge()),
      /runtime input preflight refused/,
      JSON.stringify(extra),
    );
});

const items = (markdown: string): Item[] => parsePlan(markdown).blocks![0].items;
const [tap, unlisted, scroll, back, wait, literal, fill, link] = items(
  '1. Tap "tab-home"\n2. Tap "Save"\n3. Scroll down\n4. Go back\n5. Wait for "Tasks"\n✓ "Tasks"\n6. Type "milk" into "task-input"\n7. Open link "rndatest://deeplink"',
);
const replayed: Item = { ...tap, declared: { quoted: 'tab-home', phrase: 'tab-home' } };

// Every dispatch kind a step may send, per item. Anything not written here must be refused.
const ADMITTED: [string, Item, string[]][] = [
  ['a listed Tap', tap, ['press', 'scroll', 'dismiss-keyboard']],
  ['an unlisted Tap', unlisted, []],
  ['a replayed Tap', replayed, []],
  ['a scroll', scroll, ['scroll', 'dismiss-keyboard']],
  ['Go back', back, ['press', 'dismiss-keyboard']],
  ['a wait', wait, ['dismiss-keyboard']],
  ['a check', literal, ['dismiss-keyboard']],
  ['typing', fill, []],
  ['a link', link, []],
];

for (const [name, item, admitted] of ADMITTED)
  test(`${name} may send ${admitted.join(', ') || 'nothing'}, and recovery sends nothing for it`, () => {
    const policy = navigationOnly(['tab-home']);
    assert.deepEqual(
      DISPATCH_ACTIONS.filter((kind) => admitDispatch(policy, item, kind, 'step', 'ios')),
      DISPATCH_ACTIONS.filter((kind) => admitted.includes(kind)),
    );
    assert.deepEqual(
      DISPATCH_ACTIONS.filter((kind) => admitDispatch(policy, item, kind, 'recovery', 'ios')),
      [],
    );
    assert.ok(
      DISPATCH_ACTIONS.every((kind) =>
        admitDispatch(FULL_INTERACTION, item, kind, 'recovery', 'ios'),
      ),
      'full mode keeps every dispatch',
    );
  });

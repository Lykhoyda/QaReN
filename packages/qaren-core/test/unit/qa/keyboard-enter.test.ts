import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readBlock, serializeBlock, storedFits, storedMatches } from '../../../dist/qa/blocks.js';
import { eligibleLogin, parseInputPreflight } from '../../../dist/qa/input-preflight.js';
import {
  type Block,
  parsePlan,
  planHash,
  preparePlan,
  readPreparedPlan,
} from '../../../dist/qa/plan.js';
import { preflightPlan } from '../../../dist/qa/preflight.js';
import { loginBlock, runPlan } from '../../../dist/qa/walker.js';
import { scriptedJudge, walker } from './judgment-fixtures.ts';

const android = { appId: 'com.example.fixture', platform: 'android' as const };
const ios = { ...android, platform: 'ios' as const };
const marker = '# qaren: keyboard-enter';
const noJev = () => scriptedJudge(() => assert.fail('unexpected Jev call'));

function parsed(markdown: string): Block[] {
  const plan = parsePlan(markdown);
  assert.ok(plan.blocks, JSON.stringify(plan.refused));
  return plan.blocks;
}

test('only numbered authored aliases produce a targetless Keyboard item', async () => {
  const plan =
    '  1) kEyBoArD   dOnE  \n2. Keyboard Enter\n3. Tap "Done"\n4. Press "Enter"\n5. Fill "Field" with "value"';
  const result = await preflightPlan(plan, noJev(), { quotedOnly: true });
  assert.ok(result.ok, JSON.stringify(result));
  const [block] = result.prepared.blocks;
  assert.deepEqual(block.items.slice(0, 2), [
    { kind: 'keyboard-enter', source: 'grammar', raw: '1) kEyBoArD   dOnE', line: 1 },
    { kind: 'keyboard-enter', source: 'grammar', raw: '2. Keyboard Enter', line: 2 },
  ]);
  assert.deepEqual(
    block.items.slice(2).map((item) => item.kind),
    ['press', 'press', 'fill'],
  );
  assert.equal(parsed('1. Press Enter')[0].items[0].kind, 'press');
  assert.ok(parsePlan('Keyboard Done').refused);
  const clone = structuredClone(result.prepared);
  assert.deepEqual(readPreparedPlan(plan, clone), [block]);
  clone.blocks[0].items[0].source = 'jev';
  assert.equal(readPreparedPlan(plan, clone), undefined);
  clone.blocks[0].items[0].source = 'grammar';
  Object.assign(clone.blocks[0].items[0], { target: { phrase: 'Done' } });
  assert.equal(readPreparedPlan(plan, clone), undefined);
  const unknown = '1. Please send Enter';
  clone.blocks[0].items = [{ kind: 'keyboard-enter', source: 'jev', line: 1, raw: unknown }];
  clone.blocks[0].planHash = planHash(clone.blocks[0].items);
  assert.equal(readPreparedPlan(unknown, preparePlan(unknown, clone.blocks)), undefined);
});

test('reserved Keyboard variants refuse with fixed repair before input parsing or Jev', async () => {
  for (const body of [
    'Keyboard',
    'Keyboard "Done"',
    'Keyboard Enter with input PIN',
    'Keyboard Done twice',
    'Keyboard Enter and tap "Next"',
    'Keyboard Enter if ready',
  ]) {
    const result = await preflightPlan(`1. ${body}`, noJev());
    assert.ok(!result.ok, body);
    assert.equal(result.code, 'PLAN_UNPARSEABLE');
    assert.deepEqual(result.refused, [
      {
        line: 1,
        reason: 'keyboard action needs one explicit Enter or Done',
        nextAction: 'use Keyboard Enter or Keyboard Done',
      },
    ]);
  }
});

test('only the canonical Android comment and matching authored raw line decode', () => {
  const block = parsed('### Submit\n1) KeYbOaRd Done')[0];
  const encoded = serializeBlock(block, [], android);
  assert.ok('yaml' in encoded);
  const rawComment = '# 1) KeYbOaRd Done';
  assert.ok(encoded.yaml.endsWith(`\n${rawComment}\n${marker}\n`));
  assert.ok('unsavable' in serializeBlock(block, [], ios));
  const stored = readBlock(encoded.yaml);
  assert.ok(!('invalid' in stored));
  assert.deepEqual(stored.steps, [{ raw: '1) KeYbOaRd Done', kind: 'keyboard-enter' }]);
  assert.ok(storedMatches(block, stored));
  assert.ok(storedFits(block, stored, encoded.yaml, android));
  assert.equal(storedMatches(parsed('### Submit\n1) Keyboard Enter')[0], stored), false);
  assert.equal(storedFits(block, stored, encoded.yaml, ios), false);
  assert.equal(storedFits(block, stored, encoded.yaml, { ...android, appId: 'other' }), false);
  assert.equal(storedFits({ ...block, planHash: 'other' }, stored, encoded.yaml, android), false);

  for (const corrupt of [
    encoded.yaml.replace(`${marker}\n`, ''),
    encoded.yaml.replace(`${rawComment}\n`, ''),
    encoded.yaml.replace(marker, `${marker}\n${marker}`),
    encoded.yaml.replace(marker, '- "#keyboard-enter"'),
    encoded.yaml.replace(marker, '- "# qaren: keyboard-enter"'),
    encoded.yaml.replace(marker, '# qaren: keyboard-return'),
    encoded.yaml.replace(marker, `${marker}\n- back`),
    encoded.yaml.replace(rawComment, '# 1) Keyboard Done twice'),
    encoded.yaml.replace(rawComment, '# Keyboard Done'),
    encoded.yaml.replace(rawComment, '# ✓ "Done"'),
    encoded.yaml.replace('# platform: android', '# platform: ios'),
    encoded.yaml.replace('# platform: android', `# platform: android\n${marker}`),
  ]) {
    assert.ok('invalid' in readBlock(corrupt), corrupt);
  }
});

test('login enrollment and direct construction reject a keyboard block before the prefix', () => {
  const ordinary = serializeBlock(parsed('### Sign in\n1. Go back')[0], [], android);
  assert.ok('yaml' in ordinary);
  const content = `${ordinary.yaml}# 2. Keyboard Done\n${marker}\n`;
  assert.deepEqual(eligibleLogin('sign-in', ordinary.yaml, android.appId, 'android'), {
    slug: 'sign-in',
    content: ordinary.yaml,
  });
  assert.deepEqual(eligibleLogin('sign-in', content, android.appId, 'android'), {
    slug: 'sign-in',
    content: null,
  });
  const stored = readBlock(content);
  assert.ok(!('invalid' in stored));
  Object.defineProperty(stored.steps[0], 'raw', {
    get: () => assert.fail('constructed the prefix before checking the whole login block'),
  });
  assert.throws(() => loginBlock('sign-in', stored), /keyboard action/i);
});

test('runPlan replay refuses the keyboard line without a selector miss, rewalk or send', async (t) => {
  const appRoot = mkdtempSync(join(tmpdir(), 'qaren-keyboard-replay-'));
  t.after(() => rmSync(appRoot, { recursive: true, force: true }));
  const actions = join(appRoot, '.qaren', 'actions');
  mkdirSync(actions, { recursive: true });
  const plan = parsed('### Submit\n1. Keyboard Done\n2. Go back');
  const encoded = serializeBlock(plan[0], [], android);
  assert.ok('yaml' in encoded);
  writeFileSync(join(actions, 'submit.yaml'), encoded.yaml);
  const fake = walker([], noJev());
  fake.deps.platform = 'android';
  fake.deps.targetMiss = () => assert.fail('keyboard line became a selector miss');
  const starts: number[] = [];
  fake.deps.start = ({ line }) => starts.push(line);
  const result = await runPlan(plan, fake.deps, [], { ...android, appRoot });
  assert.equal(result.verdict, 'REFUSED');
  if (result.verdict === 'REFUSED') assert.equal(result.code, 'KEYBOARD_ENTER_UNAVAILABLE');
  assert.equal(result.path, 'replay');
  assert.deepEqual(starts, [2]);
  assert.deepEqual(
    result.steps.map(({ line, outcome }) => [line, outcome]),
    [[2, 'fail']],
  );
  assert.deepEqual(fake.actions, []);
  assert.equal(fake.captures(), 0);
  assert.deepEqual(result.blocksWritten, []);
});

const walkUrl = new URL('../../../dist/qa/walk.js', import.meta.url).href;
const privacyUrl = new URL('../../../dist/qa/privacy.js', import.meta.url).href;

for (const [platform, expected] of [
  ['android', 'KEYBOARD_ENTER_UNAVAILABLE'],
  ['ios', 'KEYBOARD_PLATFORM_UNSUPPORTED'],
  ['invalid-plan', 'PLAN_UNPARSEABLE'],
  ['invalid-lease', 'LEASE_MISMATCH'],
  ['owner-gone', 'RUN_CANCELLED'],
]) {
  test(`walk entry: ${platform} refuses before opening a session or running the prefix`, () => {
    const plan = '### First\n1. Go back\n### Submit\n1. Keyboard Enter';
    const request = {
      runId: 'keyboard-fixture',
      t0: Date.now(),
      walkBudgetMs: 10000,
      plan,
      prepared: platform === 'invalid-plan' ? undefined : preparePlan(plan, parsed(plan)),
      platform: platform === 'ios' ? 'ios' : 'android',
      lease: 'synthetic-lease',
    };
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import { mainRequest } from ${JSON.stringify(walkUrl)};
      import { ObservedPrivacy } from ${JSON.stringify(privacyUrl)};
      const called = () => { console.error('unexpected session or capture'); process.exit(99); };
      await mainRequest(${JSON.stringify(request)}, new ObservedPrivacy(), ${platform === 'owner-gone' ? '-1' : 'process.ppid'}, undefined, called, called);
    `,
      ],
      {
        encoding: 'utf8',
        timeout: 10000,
        env: {
          ...process.env,
          QAREN_DEVICE_LEASE: platform === 'invalid-lease' ? 'wrong' : request.lease,
          TYPESAFE_API_KEY: '',
        },
      },
    );
    assert.equal(child.status, 4, child.stdout + child.stderr);
    const envelopes = child.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      envelopes.map(({ type }) => type),
      ['row', 'result'],
    );
    assert.equal(envelopes[0].payload.line, 0);
    const result = envelopes.at(-1).payload;
    assert.equal(result.verdict, 'REFUSED');
    assert.equal(result.code, expected);
    assert.equal(result.videoPublication, 'unknown');
    if (expected.startsWith('KEYBOARD_')) {
      assert.match(result.message, /Tap the app's own submit control\./);
    }
  });
}

const refusals = {
  android: 'KEYBOARD_ENTER_UNAVAILABLE',
  ios: 'KEYBOARD_PLATFORM_UNSUPPORTED',
} as const;
const refusalMessage =
  "Keyboard Enter and Keyboard Done are unavailable. Tap the app's own submit control.";

function planPreflight(plan: string, platform: 'android' | 'ios', extra: object = {}) {
  return {
    v: 1,
    phase: 'plan-preflight',
    plan,
    platform,
    appId: android.appId,
    inputProtocol: 1,
    inputs: {},
    ...extra,
  };
}

for (const platform of ['android', 'ios'] as const) {
  for (const spelling of ['Keyboard Enter', 'Keyboard Done']) {
    test(`plan preflight: ${platform} ${spelling} refuses the whole plan before any device work`, async () => {
      for (const [plan, extra] of [
        [`1. ${spelling}`, {}],
        [`### First\n1. Go back\n2. Tap "Next"\n### Submit\n1. ${spelling}`, {}],
        [`1. Tap "Next"\n2. ${spelling}\n3. Go back`, { quotedOnly: true }],
      ] as const) {
        const result = await parseInputPreflight(planPreflight(plan, platform, extra), noJev());
        assert.deepEqual(result, {
          ok: false,
          code: refusals[platform],
          message: refusalMessage,
          jev: { calls: 0, medianMs: 0, inputTokens: 0, callDetails: [] },
        });
      }
    });
  }
}

test('plan preflight keeps the Jev accounting of a refused plan that needed the model', async () => {
  const judge = scriptedJudge(() => ({ preflight: { type: 'noul', noul: 0.99 } }));
  const result = (await parseInputPreflight(
    planPreflight('1. Keyboard Done\n✓ the header shows the name', 'android'),
    judge,
  )) as { ok: boolean; code: string; jev: { calls: number; callDetails: { scope: string }[] } };
  assert.equal(result.ok, false);
  assert.equal(result.code, 'KEYBOARD_ENTER_UNAVAILABLE');
  assert.equal(result.jev.calls, judge.calls.length);
  assert.equal(result.jev.callDetails[0].scope, 'preflight');
});

test('plan preflight: malformed, strict-input and model-only refusals keep their precedence', async () => {
  const unparseable = await parseInputPreflight(
    planPreflight('1. Keyboard Done\n2. Keyboard Done twice', 'android'),
    noJev(),
  );
  assert.equal((unparseable as { code: string }).code, 'PLAN_UNPARSEABLE');
  const modelOnly = await parseInputPreflight(
    planPreflight('1. Keyboard Enter\n2. Visit profile', 'ios', { quotedOnly: true }),
    noJev(),
  );
  assert.equal((modelOnly as { code: string }).code, 'PLAN_UNPARSEABLE');
  await assert.rejects(
    parseInputPreflight(
      planPreflight('1. Fill "pin" with input PIN\n2. Keyboard Done', 'android'),
      noJev(),
    ),
    /runtime inputs are invalid/,
  );
  await assert.rejects(
    parseInputPreflight(
      { ...planPreflight('1. Keyboard Done', 'ios'), platform: ['ios'] },
      noJev(),
    ),
    /runtime input preflight refused/,
  );
  const ordinary = (await parseInputPreflight(
    planPreflight('1. Fill "pin" with input PIN\n2. Press "Enter"', 'android', {
      inputs: { PIN: 'ordinary-pin-value' },
    }),
    noJev(),
  )) as { ok: boolean };
  assert.equal(ordinary.ok, true);
});

test('stock private preflight exits 4 with the typed refusal and no prepared plan', () => {
  for (const platform of ['android', 'ios'] as const) {
    const child = spawnSync(
      process.execPath,
      [new URL('../../../dist/qa/walk.js', import.meta.url).pathname, '--preflight-stdin'],
      {
        input: `${JSON.stringify(planPreflight('1. Go back\n2. Keyboard Done', platform))}\n`,
        encoding: 'utf8',
        env: { PATH: process.env.PATH },
      },
    );
    assert.equal(child.status, 4, child.stderr);
    const value = JSON.parse(child.stdout);
    assert.equal(value.code, refusals[platform]);
    assert.equal(value.message, refusalMessage);
    assert.ok(!('prepared' in value));
  }
});

const hideRefusal = {
  ok: false,
  code: 'KEYBOARD_PLATFORM_UNSUPPORTED',
  message: 'Hide the keyboard is not available on iOS; nothing was sent.',
};
const hidePlans = [
  ['1. Hide the keyboard', {}],
  ['1. Tap "Name"\n2. Hide the keyboard\n3. Tap "Next"', {}],
  ['### Open\n1. Go back\n### Close\n1. Tap "Name"\n2. Hide the keyboard', { quotedOnly: true }],
  ['1. Fill "pin" with input PIN\n2. Hide the keyboard', { inputs: { PIN: 'ordinary-pin-value' } }],
] as const;

test('plan preflight: an iOS Hide the keyboard plan refuses before any device work', async () => {
  for (const [plan, extra] of hidePlans) {
    const result = await parseInputPreflight(planPreflight(plan, 'ios', extra), noJev());
    assert.deepEqual(result, {
      ...hideRefusal,
      jev: { calls: 0, medianMs: 0, inputTokens: 0, callDetails: [] },
    });
  }
});

test('plan preflight: an iOS plan with Hide and Keyboard Done keeps the submit advice', async () => {
  for (const plan of [
    '1. Hide the keyboard\n2. Keyboard Done',
    '### Close\n1. Hide the keyboard\n### Submit\n1. Keyboard Enter',
  ]) {
    const result = await parseInputPreflight(planPreflight(plan, 'ios'), noJev());
    assert.deepEqual(result, {
      ok: false,
      code: 'KEYBOARD_PLATFORM_UNSUPPORTED',
      message: refusalMessage,
      jev: { calls: 0, medianMs: 0, inputTokens: 0, callDetails: [] },
    });
  }
});

test('plan preflight: an iOS tap on a control labelled Hide the keyboard still passes', async () => {
  const result = (await parseInputPreflight(
    planPreflight('1. Tap "Hide the keyboard"', 'ios'),
    noJev(),
  )) as { ok: boolean; code?: string };
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.code, undefined);
});

test('plan preflight: an Android Hide the keyboard plan still passes', async () => {
  for (const [plan, extra] of hidePlans.filter(([, extra]) => !('quotedOnly' in extra))) {
    const result = (await parseInputPreflight(planPreflight(plan, 'android', extra), noJev())) as {
      ok: boolean;
      code?: string;
      prepared?: { blocks: Block[] };
    };
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.code, undefined);
    assert.ok(
      result.prepared?.blocks.some((block) =>
        block.items.some((item) => item.kind === 'keyboard-hide'),
      ),
    );
  }
});

test('plan preflight: an Android installed-app Hide the keyboard plan refuses its Hide lines', async () => {
  for (const [plan, extra] of hidePlans) {
    const result = await parseInputPreflight(
      planPreflight(plan, 'android', { ...extra, quotedOnly: true }),
      noJev(),
    );
    const line = plan.split('\n').findIndex((text) => text.endsWith('Hide the keyboard')) + 1;
    assert.deepEqual(result, {
      ok: false,
      code: 'PLAN_UNPARSEABLE',
      message: 'the plan has lines installed-app mode cannot run',
      refused: [
        {
          line,
          reason:
            'Hide the keyboard needs the debugger connection, which installed-app mode on Android never opens',
          nextAction:
            'tap a control in the app that closes the keyboard instead; or run without --installed-app',
        },
      ],
      jev: { calls: 0, medianMs: 0, inputTokens: 0, callDetails: [] },
    });
  }
});

test('plan preflight keeps the Jev accounting of a refused iOS Hide plan that needed the model', async () => {
  const judge = scriptedJudge(() => ({ preflight: { type: 'noul', noul: 0.99 } }));
  const result = (await parseInputPreflight(
    planPreflight('1. Hide the keyboard\n✓ the header shows the name', 'ios'),
    judge,
  )) as { ok: boolean; code: string; message: string; jev: { calls: number } };
  assert.equal(result.ok, false);
  assert.equal(result.code, hideRefusal.code);
  assert.equal(result.message, hideRefusal.message);
  assert.equal(result.jev.calls, judge.calls.length);
});

test('stock private preflight exits 4 for an iOS Hide plan and passes the Android plan', () => {
  for (const platform of ['android', 'ios'] as const) {
    const child = spawnSync(
      process.execPath,
      [new URL('../../../dist/qa/walk.js', import.meta.url).pathname, '--preflight-stdin'],
      {
        input: `${JSON.stringify(planPreflight('1. Tap "Name"\n2. Hide the keyboard', platform))}\n`,
        encoding: 'utf8',
        env: { PATH: process.env.PATH },
      },
    );
    const value = JSON.parse(child.stdout);
    if (platform === 'ios') {
      assert.equal(child.status, 4, child.stderr);
      assert.equal(value.code, hideRefusal.code);
      assert.equal(value.message, hideRefusal.message);
      assert.ok(!('prepared' in value));
    } else {
      assert.equal(child.status, 0, child.stderr);
      assert.equal(value.ok, true);
    }
  }
});

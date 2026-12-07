import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readBlock, serializeBlock, storedFits, storedMatches } from '../../../dist/qa/blocks.js';
import { eligibleLogin } from '../../../dist/qa/input-preflight.js';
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

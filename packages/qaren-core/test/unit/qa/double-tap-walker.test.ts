import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LedgerRow } from '../../../dist/qa/ledger.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { join } from '../../../dist/qa/screen.js';
import type { NativeNode, Screen } from '../../../dist/qa/screen.js';
import { walkBlock } from '../../../dist/qa/walker.js';
import type { ActResult, WalkerDeps } from '../../../dist/qa/walker.js';

function screen(count: number): Screen {
  const nodes: NativeNode[] = [
    {
      ref: '@app',
      index: 0,
      type: 'Application',
      rect: { x: 0, y: 0, width: 400, height: 800 },
    },
    {
      ref: '@unique',
      index: 1,
      parentIndex: 0,
      type: 'Button',
      label: `Unique: ${count}`,
      identifier: 'qa-pg-unique',
      hittable: true,
      rect: { x: 20, y: 100, width: 200, height: 44 },
    },
  ];
  return {
    ...join(nodes, []),
    front: 'app',
    coverage: { native: 'complete', react: 'complete' },
  };
}

// A counter that adds one per tap the fake runner says it sent.
function counter(answer: (options: { doubleTap?: true } | undefined) => ActResult) {
  let count = 0;
  let clock = 0;
  const presses: Array<{
    ref: string;
    options: { doubleTap?: true } | undefined;
  }> = [];
  const rows: LedgerRow[] = [];
  const deps: WalkerDeps = {
    captureScreen: async () => screen(count),
    async press(ref, _context, options) {
      presses.push({ ref, options });
      const result = answer(options);
      if (result.mutation !== 'none') count += options?.doubleTap ? 2 : 1;
      return result;
    },
    fill: async () => ({ ok: true, proven: true }),
    scroll: async () => ({ ok: true, proven: false }),
    back: async () => ({ ok: true, proven: false }),
    dialog: async () => ({ ok: true, proven: true }),
    screenshot: async (name) => name,
    now: () => (clock += 10),
    async sleep(ms) {
      clock += ms;
    },
    row: (row) => void rows.push(row),
  };
  return { deps, presses, rows };
}

test('a Double tap line dispatches one double-tap gesture and its row carries the read-back', async () => {
  const fake = counter(() => ({ ok: true, proven: true, taps: 2 }));
  const plan = parsePlan('1. Double tap "qa-pg-unique"\n✓ "Unique: 2"\n');
  const outcome = await walkBlock(plan.blocks![0], fake.deps);
  assert.equal(outcome.block.outcome, 'pass', JSON.stringify(outcome.failure));
  assert.deepEqual(fake.presses, [{ ref: '@unique', options: { doubleTap: true } }]);
  const pressRows = fake.rows.filter((row) => row.line === 1);
  assert.equal(pressRows.length, 1);
  assert.equal(pressRows[0].taps, 2);
  assert.equal(pressRows[0].outcome, 'pass');
});

test('a plain Tap line asks for no double tap and its row carries no tap count', async () => {
  const fake = counter(() => ({ ok: true, proven: true }));
  const plan = parsePlan('1. Tap "qa-pg-unique"\n✓ "Unique: 1"\n');
  const outcome = await walkBlock(plan.blocks![0], fake.deps);
  assert.equal(outcome.block.outcome, 'pass', JSON.stringify(outcome.failure));
  assert.deepEqual(fake.presses, [{ ref: '@unique', options: undefined }]);
  assert.equal(fake.rows.find((row) => row.line === 1 && row.outcome === 'pass')?.taps, undefined);
});

// Each case leaves the counter as a tap would, so only the read-back can tell one tap from two.
const unconfirmed: Array<[string, ActResult, string]> = [
  [
    'a reply that may have tapped',
    {
      ok: false,
      proven: false,
      mutation: 'possible',
      error: 'RUNNER_TIMEOUT: the runner did not answer the tap',
    },
    'DOUBLE_TAP_UNCONFIRMED',
  ],
  // README "Double tap": a line without the two-tap read-back refuses (exit 4), so a prompt between the
  // two taps must not read as an app failure.
  [
    'a system prompt that opened between its taps',
    {
      ok: false,
      proven: false,
      mutation: 'possible',
      error: 'SYSTEM_ALERT_INTERRUPTION: a system prompt opened before the touch',
    },
    'DOUBLE_TAP_UNCONFIRMED',
  ],
  [
    'a clean reply without the two-tap read-back',
    { ok: true, proven: true },
    'DOUBLE_TAP_UNCONFIRMED',
  ],
  [
    'a refusal before any tap',
    {
      ok: false,
      proven: false,
      mutation: 'none',
      error: 'DOUBLE_TAP_UNSUPPORTED: a double tap is supported on iOS only; nothing was tapped.',
    },
    'DOUBLE_TAP_UNSUPPORTED',
  ],
  [
    'a runner without the double-tap capability',
    {
      ok: false,
      proven: false,
      mutation: 'none',
      error:
        'RN_FAST_RUNNER_STALE: the active iOS runner cannot send a double tap; nothing was tapped.',
    },
    'RN_FAST_RUNNER_STALE',
  ],
];

for (const [name, answer, code] of unconfirmed)
  test(`a Double tap refuses its line with ${code} on ${name} and never sends it again`, async () => {
    const fake = counter(() => answer);
    const plan = parsePlan('1. Double tap "qa-pg-unique"\n✓ "Unique: 2"\n');
    const outcome = await walkBlock(plan.blocks![0], fake.deps);
    assert.equal(outcome.block.outcome, 'fail');
    assert.equal(outcome.failure?.step, 1);
    assert.equal(outcome.refusal?.code, code);
    assert.match(String(outcome.failure?.seen), new RegExp(`^${code}: `));
    assert.equal(fake.presses.length, 1);
    assert.equal(fake.rows.find((row) => row.line === 1)?.taps, undefined);
  });

const preflightCases = [
  ['android', false],
  ['android', true],
  ['ios', false],
] as const;

for (const [platform, installed] of preflightCases)
  test(`plan preflight: a Double tap line ${platform === 'android' ? `refuses on Android${installed ? ' in installed-app mode' : ''} before any device work` : 'passes on iOS'}`, async () => {
    const { parseInputPreflight } = await import('../../../dist/qa/input-preflight.js');
    const { scriptedJudge } = await import('./judgment-fixtures.ts');
    const result = (await parseInputPreflight(
      {
        v: 1,
        phase: 'plan-preflight',
        plan: '### Save\n1. Tap "Next"\n2. Double tap "qa-dt-save-guarded"\n✓ "Guarded saves: 1"',
        platform,
        appId: 'com.example.fixture',
        inputProtocol: 1,
        inputs: {},
        ...(installed ? { quotedOnly: true } : {}),
      },
      scriptedJudge(() => assert.fail('a quoted plan needs no Jev call')),
    )) as {
      ok: boolean;
      code?: string;
      message?: string;
      prepared?: unknown;
      jev?: { calls: number };
    };
    if (platform === 'android')
      assert.deepEqual(
        {
          ok: result.ok,
          code: result.code,
          message: result.message,
          prepared: result.prepared,
          jevCalls: result.jev?.calls,
        },
        {
          ok: false,
          code: 'DOUBLE_TAP_UNSUPPORTED',
          message: 'Double tap is available on iOS only; nothing was sent.',
          prepared: undefined,
          jevCalls: 0,
        },
      );
    else assert.equal(result.ok, true);
  });

test('plan preflight: an Android installed-app plan with Hide the keyboard and a Double tap refuses its Hide line first', async () => {
  const { parseInputPreflight } = await import('../../../dist/qa/input-preflight.js');
  const { scriptedJudge } = await import('./judgment-fixtures.ts');
  const result = (await parseInputPreflight(
    {
      v: 1,
      phase: 'plan-preflight',
      plan: '### Save\n1. Tap "Name"\n2. Hide the keyboard\n3. Double tap "qa-dt-save-guarded"\n✓ "Guarded saves: 1"',
      platform: 'android',
      appId: 'com.example.fixture',
      inputProtocol: 1,
      inputs: {},
      quotedOnly: true,
    },
    scriptedJudge(() => assert.fail('a quoted plan needs no Jev call')),
  )) as { ok: boolean; code?: string; refused?: { line: number }[]; prepared?: unknown };
  assert.equal(result.ok, false);
  assert.equal(result.code, 'PLAN_UNPARSEABLE');
  assert.deepEqual(
    result.refused?.map((row) => row.line),
    [3],
  );
  assert.equal(result.prepared, undefined);
});

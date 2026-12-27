// Intent: an installed-app run can hand one tap to a person. The plan line carries the words and the
// time limit, a late tap still passes, and nobody is asked twice. Ordinary quoted Waits keep their 15 s cap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parsePlan, parseStep, planDiagnostics } from '../../../dist/qa/plan.js';
import type { Block } from '../../../dist/qa/plan.js';
import {
  loginStepsAllowed,
  readBlock,
  serializeBlock,
  writeBlock,
} from '../../../dist/qa/blocks.js';
import { FULL_INTERACTION } from '../../../dist/qa/interaction-policy.js';
import { NativeCaptureError } from '../../../dist/qa/capture.js';
import { preflightPlan } from '../../../dist/qa/preflight.js';
import { replayBlock, runPlan } from '../../../dist/qa/walker.js';
import type { LedgerRow, StepStart } from '../../../dist/qa/ledger.js';
import { element, screen, scriptedJudge, walker } from './judgment-fixtures.ts';

const LINE = 'Ask the person to "open the Orders tab" and wait for "Order history"';
const history = { quoted: 'Order history', phrase: 'Order history' };
const FORM =
  'a person step must be written as Ask the person to "<action>" and wait for "<text>" within N s';
const RANGE = 'a person step needs a time limit from 5 s to 120 s';
const ONLY_INSTALLED = 'a person step needs --installed-app';

const noModel = () =>
  scriptedJudge(() => {
    throw new Error('a person step never asks the model');
  });

const home = screen([element('@home', 'Home', { kind: 'text' })]);
const overview = screen([element('@orders', 'Order history', { kind: 'text' })]);

// The screen changes when the person taps, at `tapAt` on the walk's own clock.
function phone(tapAt: number) {
  const f = walker([home], noModel());
  const starts: StepStart[] = [];
  f.deps.platform = 'ios';
  f.deps.interaction = FULL_INTERACTION;
  f.deps.captureScreen = async () => (f.deps.now() >= tapAt ? overview : home);
  f.deps.start = (start) => {
    starts.push(start);
  };
  return { ...f, starts };
}

const plan = (line: string): Block[] => {
  const parsed = parsePlan(`### Orders\n1. ${line}\n`);
  assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
  return parsed.blocks;
};

// Intent: the README promise that QaReN's output hides a value of an Open link line. The request is shown live.
test('the request to a person does not repeat a link value', () => {
  const parsed = parsePlan(
    '1. Open link "myapp://orders?token=abc123"\n2. Ask the person to "open the abc123 card" and wait for "Order"',
  );
  const step = parsed.blocks?.[0].items[1];
  assert.equal(step?.kind === 'wait' && step.person, 'open the ••• card');
});

test('a person step keeps its words, its target and its own limit', () => {
  const cases: [string, number][] = [
    [LINE, 60_000],
    [`${LINE}.`, 60_000],
    [`${LINE} within 90 s`, 90_000],
    [`${LINE} within 5 s`, 5_000],
    [`${LINE} within 120 seconds`, 120_000],
    [`${LINE} within 7500 ms`, 7_500],
    ['Ask the person to “open the Orders tab” and wait for “Order history” within 90 s', 90_000],
  ];
  for (const [line, timeoutMs] of cases)
    assert.deepEqual(
      parseStep(line),
      { kind: 'wait', target: history, person: 'open the Orders tab', timeoutMs },
      line,
    );
});

test('the words of another step inside the quotes do not change what a person step is', () => {
  for (const words of [
    'accept the permission dialog',
    'fill the form with input NAME',
    'scroll down until the end',
  ]) {
    const step = parseStep(`Ask the person to "${words}" and wait for "Order history"`);
    assert.ok(step && 'kind' in step && step.kind === 'wait', words);
    assert.equal(step.person, words);
  }
});

test('a person step outside 5 to 120 s, or in another form, is refused with the line to write', () => {
  for (const limit of ['4.9 s', '121 s', '120001 ms', '0 s'])
    assert.deepEqual(parseStep(`${LINE} within ${limit}`), { refuse: RANGE }, limit);
  for (const line of [
    'Ask the person to open the Orders tab and wait for "Order history"',
    'Ask the person to "open the Orders tab"',
    'Ask the person to "open the Orders tab" and wait for the overview',
    'Ask the person to " " and wait for "Order history"',
    `${LINE} within 2 minutes`,
    `${LINE} for 90 s`,
  ]) {
    assert.deepEqual(parseStep(line), { refuse: FORM }, line);
    const [diagnostic] = planDiagnostics(parsePlan(`1. ${line}`).refused!);
    assert.deepEqual(diagnostic, {
      line: 1,
      reason: FORM,
      nextAction:
        'quote both parts, such as Ask the person to "open the Orders tab" and wait for "Order history" within 90 s',
    });
  }
});

test('an ordinary quoted Wait still refuses more than 15 s', () => {
  const step = parseStep('Wait for "Order history" within 60 s');
  assert.ok(step && 'refuse' in step);
  assert.match(step.refuse, /15 s for a quoted target$/);
});

test('a tap 70 s into a 90 s limit passes', async () => {
  const f = phone(70_000);
  const ledger = await runPlan(plan(`${LINE} within 90 s`), f.deps);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.steps));
  assert.deepEqual(
    f.starts.map(({ operationId, line, kind }) => ({ operationId, line, kind })),
    [{ operationId: 1, line: 2, kind: 'step' }],
  );
  assert.ok(f.deps.now() >= 70_000 && f.deps.now() < 72_000, `${f.deps.now()}`);
  assert.equal(ledger.steps.at(-1)!.reason, undefined);
  assert.deepEqual(f.actions, []);
});

test('nobody tapping fails the step at its own limit', async () => {
  const f = phone(Infinity);
  const ledger = await runPlan(plan(`${LINE} within 90 s`), f.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.match(ledger.steps.at(-1)!.reason ?? '', /did not appear within 90s/);
  assert.ok(f.deps.now() >= 90_000 && f.deps.now() < 95_000, `${f.deps.now()}`);
});

for (const opens of [20_000, 89_000])
  test(`a system prompt opened ${opens / 1000} s in is left to the person and adds no time`, async () => {
    const f = phone(Infinity);
    const prompt = {
      ...screen([element('@allow', 'Allow'), element('@deny', "Don't Allow")]),
      front: 'dialog' as const,
    };
    f.deps.captureScreen = async () => (f.deps.now() >= opens ? prompt : home);
    f.deps.hideDevMenu = async () => {
      throw new Error('no dev menu is open');
    };
    const ledger = await runPlan(plan(`${LINE} within 90 s`), f.deps);
    assert.equal(ledger.verdict, 'FAIL', JSON.stringify(ledger.steps));
    assert.match(
      ledger.steps.at(-1)!.reason ?? '',
      /the 90 s limit on line 2 ended.*; a system prompt was in front when the time ran out, and QaReN left it for the person/,
    );
    assert.deepEqual(f.actions, []);
    assert.equal(f.starts.length, 1);
    assert.ok(f.deps.now() >= 90_000 && f.deps.now() < 95_000, `${f.deps.now()}`);
  });

test("a system prompt the person's tap opens on a phone ends the run and stays for its owner", async () => {
  const f = phone(Infinity);
  const prompt = { ...screen([element('@allow', 'Allow')]), front: 'dialog' as const };
  f.deps.captureScreen = async () => (f.deps.now() >= 20_000 ? prompt : home);
  f.deps.hideDevMenu = async () => ({ ok: true, proven: true });
  f.deps.readOnly = true;
  const ledger = await runPlan(plan(`${LINE} within 90 s`), f.deps);
  assert.equal(ledger.verdict, 'REFUSED', JSON.stringify(ledger));
  if (ledger.verdict === 'REFUSED') assert.equal(ledger.code, 'IOS_OWNER_PROMPT_PRESENT');
  assert.deepEqual(f.actions, []);
});

test('a request never repeats a value the plan types, in any digit spacing', () => {
  const parsed = parsePlan(
    '1. Ask the person to "call 415 555 0100 for Ada Example" and wait for "Order history"\n' +
      '2. Type "4155550100" into "Phone"\n3. Type "Ada Example" into "Name"\n',
  );
  const [item] = parsed.blocks![0].items;
  assert.equal(item.kind === 'wait' && item.person, 'call ••• for •••');
});

test('a target already on screen at the first read passes and the row says so', async () => {
  const f = phone(0);
  const ledger = await runPlan(plan(LINE), f.deps);
  assert.equal(ledger.verdict, 'PASS');
  assert.equal(
    ledger.steps.at(-1)!.reason,
    'the target was already on screen when this step began, so this run does not show that the person acted',
  );
});

test('a target first seen after QaReN restarted its own runner is not called already on screen', async () => {
  const f = phone(0);
  const capture = f.deps.captureScreen;
  let reads = 0;
  f.deps.captureScreen = async (options) => {
    if (reads++ === 0) throw new NativeCaptureError();
    return capture(options);
  };
  f.deps.recoverRunner = async () => 'relaunched';
  const ledger = await runPlan(plan(LINE), f.deps);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.steps));
  assert.deepEqual(
    f.starts.map((start) => start.operationId),
    [1, 1],
  );
  assert.equal(ledger.steps.at(-1)!.outcome, 'pass');
  assert.equal(ledger.steps.at(-1)!.reason, undefined);
});

const ios = { appId: 'com.example.app', platform: 'ios' as const };

function saved(block: Block) {
  const rows: LedgerRow[] = block.items.map((item) => ({
    block: block.slug,
    line: item.line,
    text: item.raw,
    attempt: 1,
    kind: 'step',
    resolvedBy: 'exact',
    t: 1,
    outcome: 'pass',
    selector: { id: 'orders-header' },
  }));
  const serialized = serializeBlock(block, rows, ios);
  assert.ok('yaml' in serialized, JSON.stringify(serialized));
  const stored = readBlock(serialized.yaml);
  assert.ok(!('invalid' in stored), JSON.stringify(stored));
  return { yaml: serialized.yaml, stored };
}

test('replaying a saved block asks the person once, for the words they were given, within one limit', async (t) => {
  const [block] = plan(`${LINE} within 90 s`);
  const { yaml, stored } = saved(block);
  const appRoot = mkdtempSync(join(tmpdir(), 'qaren-person-step-'));
  t.after(() => rmSync(appRoot, { recursive: true, force: true }));
  mkdirSync(join(appRoot, '.qaren'));
  writeBlock(appRoot, block.slug, yaml);
  assert.match(
    yaml,
    /- extendedWaitUntil: \{ visible: \{ id: "orders-header" \}, timeout: 90000 \}/,
  );
  assert.deepEqual(replayBlock(block, stored).items, block.items);

  const f = phone(Infinity);
  const ledger = await runPlan([block], f.deps, [], { ...ios, appRoot });
  assert.equal(ledger.blocks[0].source, 'replayed');
  assert.equal(ledger.verdict, 'FAIL');
  assert.equal(f.starts.length, 1);
  assert.ok(f.deps.now() < 95_000, `${f.deps.now()}`);
});

test('a block with a person step is not used to sign in, where no cue is shown', () => {
  const { stored } = saved(plan(LINE)[0]);
  assert.equal(loginStepsAllowed(stored.steps), false);
});

test('a person step is refused before any model call unless the run is installed-app', async () => {
  const markdown = `1. Tap the orders tab\n2. ${LINE}\n`;
  const judge = noModel();
  const refused = await preflightPlan(markdown, judge);
  assert.ok(!refused.ok && refused.code === 'PLAN_UNPARSEABLE', JSON.stringify(refused));
  assert.deepEqual(refused.refused, [
    {
      line: 2,
      reason: ONLY_INSTALLED,
      nextAction:
        'run with --installed-app, or let QaReN act itself: write Tap "<control>" and then Wait for "<text>"',
    },
  ]);
  assert.equal(judge.calls.length, 0);

  const accepted = await preflightPlan(`1. ${LINE}\n`, noModel(), { quotedOnly: true });
  assert.ok(accepted.ok, JSON.stringify(accepted));
  const [item] = accepted.prepared.blocks[0].items;
  assert.equal(item.kind === 'wait' && item.person, 'open the Orders tab');
  assert.equal(item.kind === 'wait' && item.timeoutMs, 60_000);
});

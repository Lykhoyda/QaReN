import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePlan, parsePlanWithJev, parseStep, planDiagnostics } from '../../../dist/qa/plan.js';
import type { Block } from '../../../dist/qa/plan.js';
import type { LedgerRow } from '../../../dist/qa/ledger.js';
import { readBlock, serializeBlock, storedFits } from '../../../dist/qa/blocks.js';
import { loginBlock, replayBlock } from '../../../dist/qa/walker.js';
import { choice, scriptedJudge } from './judgment-fixtures.ts';

const ios = { appId: 'com.example.app', platform: 'ios' as const };

test('a Wait line ending in within N s or N ms carries that limit and keeps its target', () => {
  const welcome = { quoted: 'Welcome', phrase: 'Welcome' };
  const cases: [string, number][] = [
    ['Wait for "Welcome" to appear within 8s', 8_000],
    ['Wait for "Welcome" to appear within 8 s', 8_000],
    ['Wait for "Welcome" within 8 seconds', 8_000],
    ['Wait until "Welcome" appears within 2.5 sec', 2_500],
    ['Wait until "Welcome" is visible within 1500ms', 1_500],
    ['Wait for "Welcome" to appear within 15s.', 15_000],
    ['Wait for "Welcome" to appear within 1 s', 1_000],
    ['Wait for "Welcome" to appear within 2.01 s', 2_010],
    ['Wait for "Welcome" to appear within 8.05 s', 8_050],
    ['Wait for "Welcome" to appear within 1.001 s', 1_001],
  ];
  for (const [line, timeoutMs] of cases)
    assert.deepEqual(parseStep(line), { kind: 'wait', target: welcome, timeoutMs }, line);
  assert.deepEqual(parseStep('Wait for the welcome text to appear within 40 s'), {
    kind: 'wait',
    target: { quoted: undefined, phrase: 'the welcome text' },
    timeoutMs: 40_000,
  });
  for (const [line, timeoutMs] of [
    ['Wait for the welcome text to appear within 16.1 s', 16_100],
    ['Wait for the welcome text to appear within 32.2 s', 32_200],
  ] as const) {
    const step = parseStep(line);
    assert.equal(step && 'kind' in step && step.kind === 'wait' && step.timeoutMs, timeoutMs, line);
  }
  assert.deepEqual(parseStep('Wait for "Welcome" to appear'), { kind: 'wait', target: welcome });
});

test('a Wait limit above its default allowance or below 1 s is refused with the allowed range', () => {
  for (const [line, most] of [
    ['Wait for "Welcome" to appear within 16s', 15],
    ['Wait for "Welcome" to appear within 0.5s', 15],
    ['Wait for "Welcome" to appear within 999 ms', 15],
    ['Wait for the welcome text to appear within 66 s', 65],
  ] as const) {
    const step = parseStep(line);
    assert.ok(step && 'refuse' in step, line);
    assert.match(step.refuse, /^a Wait time limit must lie between 1 s and the default allowance/);
    assert.match(step.refuse, new RegExp(`, ${most} s for a`), line);
  }
});

test('a Wait time limit written another way is refused instead of read as part of the target', () => {
  for (const line of [
    'Wait for "Welcome" to appear in 8s',
    'Wait for "Welcome" to appear within 1 minute',
    'Wait for "Welcome" (timeout 8s)',
    'Wait up to 8s for "Welcome"',
    'Wait for "Welcome" to appear after 3 seconds',
  ]) {
    const parsed = parsePlan(`## QA\n1. ${line}\n`);
    assert.ok(parsed.refused, line);
    const [diagnostic] = planDiagnostics(parsed.refused);
    if (line.startsWith('Wait up to')) {
      // Not a Wait-for line at all: the grammar refuses the verb, as before.
      assert.equal(
        diagnostic.reason,
        'no verb the grammar knows (tap, type, scroll, wait, back, accept or dismiss the dialog)',
      );
      continue;
    }
    assert.equal(
      diagnostic.reason,
      'a Wait time limit must be written as Wait for <target> within N s',
      line,
    );
    assert.match(diagnostic.nextAction, /within 8 s/);
  }
  // A quoted value that holds a duration is the target, not a limit.
  assert.deepEqual(parseStep('Wait for "Ready in 5 s"'), {
    kind: 'wait',
    target: { quoted: 'Ready in 5 s', phrase: 'Ready in 5 s' },
  });
});

test('a model-classified Wait that states a time limit is refused rather than run with the default', async () => {
  const judge = scriptedJudge((questions) => ({ verb_1: choice(questions.verb_1, 'wait') }));
  const parsed = await parsePlanWithJev('1. Make sure the banner shows within 8 seconds\n', judge);
  assert.ok(parsed.refused);
  assert.equal(
    parsed.refused[0].reason,
    'a Wait time limit must be written as Wait for <target> within N s',
  );
});

function passRows(block: Block): LedgerRow[] {
  return block.items.map((item) => ({
    block: block.slug,
    line: item.line,
    text: item.raw,
    attempt: 1,
    kind: item.kind === 'check' ? 'check' : 'step',
    resolvedBy: 'exact',
    t: 1,
    outcome: 'pass',
    selector: { id: 'welcome-header' },
  }));
}

test('a saved block stores the Wait limit and replays it, including as a login block', () => {
  const parsed = parsePlan('### Welcome\n1. Wait for "welcome-header" to appear within 8s\n');
  assert.ok(parsed.blocks);
  const block = parsed.blocks[0];
  const serialized = serializeBlock(block, passRows(block), ios);
  assert.ok('yaml' in serialized);
  assert.match(
    serialized.yaml,
    /- extendedWaitUntil: \{ visible: \{ id: "welcome-header" \}, timeout: 8000 \}/,
  );
  const stored = readBlock(serialized.yaml);
  assert.ok(!('invalid' in stored), JSON.stringify(stored));
  assert.equal(stored.steps[0].timeoutMs, 8_000);
  assert.ok(storedFits(block, stored, serialized.yaml, ios));
  assert.equal(replayBlock(block, stored).items[0].kind, 'wait');
  const replayed = replayBlock(block, stored).items[0];
  assert.equal(replayed.kind === 'wait' && replayed.timeoutMs, 8_000);
  const login = loginBlock('login', stored).items[0];
  assert.equal(login.kind === 'wait' && login.timeoutMs, 8_000);

  // A block saved under the default allowance no longer fits a line that states its own limit.
  const legacy = serialized.yaml.replace('timeout: 8000', 'timeout: 15000');
  assert.ok('invalid' in readBlock(legacy));
});

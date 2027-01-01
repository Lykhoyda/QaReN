// A list whose words are all links must be readable by its words on Android, where React Native reports a Text with
// the link role as android.view.View: a quoted check and Scroll until failed on words that were on screen.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { literalEvidence } from '../../../dist/qa/evidence.js';
import { exactIdentities } from '../../../dist/qa/identity.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { prepareTarget } from '../../../dist/qa/resolve.js';
import { join, type NativeNode, type Screen } from '../../../dist/qa/screen.js';
import { runPlan } from '../../../dist/qa/walker.js';
import { scriptedJudge, walker } from './judgment-fixtures.ts';

const reading = JSON.parse(
  readFileSync(new URL('../../fixtures/android-presence/link-rows.json', import.meta.url), 'utf8'),
) as { top: NativeNode[]; scrolled: NativeNode[] };

// A release build has no React reading.
const read = (nodes: NativeNode[]): Screen =>
  join(nodes, [], 'app', { native: 'complete', react: 'incomplete' });
const noJev = () => scriptedJudge(() => assert.fail('a quoted line must never ask the model'));

async function run(line: string, screens: { top: NativeNode[]; scrolled?: NativeNode[] }) {
  const parsed = parsePlan(`## QA\n\n### Links\n${line}\n`);
  assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
  const f = walker([], noJev());
  let drags = 0;
  f.deps.scroll = async () => {
    drags += 1;
    return { ok: true, proven: true };
  };
  f.deps.captureScreen = async () =>
    read(drags && screens.scrolled ? screens.scrolled : screens.top);
  const result = await runPlan(parsed.blocks, f.deps);
  assert.notEqual(result.verdict, 'REFUSED', JSON.stringify(result));
  return { verdict: result.verdict, drags };
}

test('a link row on screen passes a quoted check and a quoted wait', async () => {
  assert.deepEqual(literalEvidence(read(reading.top), 'Row 3', 'contains'), { verdict: 'pass' });
  for (const line of ['✓ "Row 3"', '1. Wait for "Row 3"'])
    assert.deepEqual(await run(line, reading), { verdict: 'PASS', drags: 0 }, line);
});

test('Scroll until stops at the first reading that shows the link row', async () => {
  assert.deepEqual(await run('1. Scroll down until "Row 23"', reading), {
    verdict: 'PASS',
    drags: 1,
  });
});

test('words on a link row below the screen or under the keyboard do not pass and are not called another kind', () => {
  const below = reading.top.map((node) =>
    node.label === 'Row 7' ? { ...node, visibleToUser: false, hittable: false } : node,
  );
  assert.deepEqual(literalEvidence(read(below), 'Row 7', 'contains'), {
    verdict: 'fail',
    nearMiss: 'not-visible',
  });
  const keyboard: NativeNode = {
    ref: '@keyboard',
    index: reading.top.length,
    parentIndex: 0,
    type: 'Keyboard',
    rect: { x: 0, y: 1500, width: 1080, height: 840 },
  };
  assert.deepEqual(literalEvidence(read([...reading.top, keyboard]), 'Row 7', 'contains'), {
    verdict: 'fail',
  });
});

test('a Tap finds a link row by its words or by one comma-separated part of them', () => {
  const nodes = reading.top.map((node) =>
    node.label === 'Row 5' ? { ...node, label: 'Terms, Privacy' } : node,
  );
  const screen = read(nodes);
  for (const [quoted, label] of [
    ['Row 3', 'Row 3'],
    ['Privacy', 'Terms, Privacy'],
  ]) {
    const target = { quoted, phrase: quoted };
    assert.equal(exactIdentities(screen, target, 'press').length, 1, quoted);
    const resolved = prepareTarget({ kind: 'press', target }, screen);
    assert.ok('ref' in resolved, JSON.stringify(resolved));
    assert.equal(resolved.ref, nodes.find((node) => node.label === label)!.ref);
  }
});

test('the receipt lists link words in reading order', () => {
  const screen = read(reading.top);
  assert.deepEqual(new ObservedPrivacy().screenText(screen).slice(0, 4), [
    'Row 0',
    'Row 1',
    'Row 2',
    'Row 3',
  ]);
});

// A web view sends the name a screen reader says, such as an aria-label, as the text of a plain view.
test('the spoken name of a web page section is not words on the screen', () => {
  const web = reading.top.map((node) =>
    node.label === 'Row 3' ? { ...node, label: 'Order summary', drawingOrder: 0 } : node,
  );
  const screen = read(web);
  assert.deepEqual(literalEvidence(screen, 'Order summary', 'contains'), {
    verdict: 'fail',
    nearMiss: 'not-literal-kind',
  });
  assert.ok(!new ObservedPrivacy().screenText(screen).includes('Order summary'));
});

// A report lists link words under the privacy rules for ordinary text, so a case that runs with both reads the same.
const LINK = 'android.view.View';
const TEXT = 'android.widget.TextView';
function lastSeen(boxes: Partial<NativeNode>[], typed: string | undefined) {
  const link = reading.top.find((node) => node.label === 'Row 3')!;
  const screen = read([
    ...reading.top.slice(0, 2),
    ...boxes.map((box, i) => ({
      ...link,
      ref: `@box${i}`,
      index: 2 + i,
      parentIndex: 1,
      drawingOrder: i + 1,
      rect: { x: 100 + i * 88, y: 600, width: 48, height: 60 },
      ...box,
    })),
  ]);
  const privacy = new ObservedPrivacy(typed === undefined ? [] : [typed]);
  if (typed !== undefined) privacy.didFill(typed);
  privacy.observe(screen);
  return { text: privacy.screenText(screen), pictures: privacy.canScreenshot() };
}
const row = (labels: string[], type: string) => labels.map((label) => ({ label, type }));

test('a code drawn as one link per digit is hidden once something was typed', () => {
  for (const type of [LINK, TEXT])
    assert.deepEqual(
      lastSeen(row(['4', '8', '2', '1', '9', '3'], type), 'Anna Example'),
      { text: ['[code]'], pictures: false },
      type,
    );
});

test('a code in two links of three digits is listed until it is the typed value', () => {
  for (const type of [LINK, TEXT]) {
    const halves = row(['482', '193'], type);
    assert.deepEqual(lastSeen(halves, 'Anna Example').text, ['482', '193'], type);
    assert.deepEqual(lastSeen(halves, '482193').text, ['•••', '•••'], type);
  }
});

test('three one-character page links are hidden once something was typed, two are listed', () => {
  for (const type of [LINK, TEXT]) {
    const pages = row(['1', '2', '3'], type);
    assert.deepEqual(lastSeen(pages, undefined), { text: ['1', '2', '3'], pictures: true }, type);
    assert.deepEqual(lastSeen(pages, 'Anna Example'), { text: ['[code]'], pictures: false }, type);
    assert.deepEqual(
      lastSeen(pages.slice(0, 2), 'Anna Example'),
      { text: ['1', '2'], pictures: true },
      type,
    );
  }
});

// The digits and the button of a code field drawn as links, 12 apart, so the button stands within reach of the digits.
const partly = (type: string): Partial<NativeNode>[] =>
  [
    { type, label: '4' },
    { type, label: '8' },
    { type, label: undefined, ownText: undefined },
    { type: 'android.widget.Button', label: '+' },
  ].map((box, i) => ({ ...box, rect: { x: 100 + i * 60, y: 600, width: 48, height: 60 } }));

test('a code with one digit missing stays hidden, also when it is the typed value', () => {
  for (const type of [LINK, TEXT])
    for (const typed of ['48', 'Anna Example'])
      assert.deepEqual(
        lastSeen(partly(type), typed),
        { text: ['[code]', '+'], pictures: false },
        `${type} ${typed}`,
      );
});

test('narrow links in the same line do not uncover the digits of ordinary text', () => {
  const digits = [48, 156, 264].map((x, i) => ({ type: TEXT, label: '482'[i], x, width: 48 }));
  const letters = [400, 472, 544, 616].map((x, i) => ({ label: 'abcd'[i], x, width: 20 }));
  const boxes = [...digits, ...letters.map((box) => ({ type: LINK, ...box }))].map(
    ({ x, width, ...box }) => ({ ...box, rect: { x, y: 600, width, height: 60 } }),
  );
  assert.deepEqual(lastSeen(boxes, 'Anna Example'), {
    text: ['[code]', 'a', 'b', 'c', 'd'],
    pictures: false,
  });
});

test('an empty view behind each link of a code does not uncover it', () => {
  const boxes = ['4', '8', '2'].flatMap((label, i) => {
    const rect = { x: 100 + i * 60, y: 600, width: 48, height: 60 };
    return [
      { type: LINK, label: undefined, ownText: undefined, rect },
      { type: LINK, label, rect },
    ];
  });
  assert.deepEqual(lastSeen(boxes, 'Anna Example'), { text: ['[code]'], pictures: false });
});

test('a button that repeats the digits of its links is hidden with them', () => {
  const button = { type: 'android.widget.Button', label: '4 8 2', ownText: undefined };
  const digits = row(['4', '8', '2'], LINK).map((box) => ({ ...box, parentIndex: 2 }));
  assert.deepEqual(lastSeen([button, ...digits], 'Anna Example').text, ['[code]']);
});

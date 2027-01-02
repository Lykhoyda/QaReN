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

// A report lists link words, and hides them wherever the privacy rules for ordinary text would. A one-character link can be
// a digit of a code, so after a Fill it also hides the other one-character words of its screen.
const LINK = 'android.view.View';
const TEXT = 'android.widget.TextView';
function withBoxes(boxes: Partial<NativeNode>[]) {
  const link = reading.top.find((node) => node.label === 'Row 3')!;
  return read([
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
}
function lastSeen(boxes: Partial<NativeNode>[], ...typed: string[]) {
  const screen = withBoxes(boxes);
  const privacy = new ObservedPrivacy(typed);
  typed.forEach((value) => privacy.didFill(value));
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

test('one-character links are listed until something was typed', () => {
  const pages = row(['1', '2'], LINK);
  assert.deepEqual(lastSeen(pages), { text: ['1', '2'], pictures: true });
  assert.deepEqual(lastSeen(pages, 'Anna Example'), { text: ['[code]'], pictures: false });
});

test('a one-character link hides the one-character texts of its screen, and a button only if it was typed', () => {
  const boxes = [
    { label: '×', type: LINK },
    { label: '+', type: 'android.widget.Button' },
    { label: '3', type: TEXT, rect: { x: 100, y: 1200, width: 48, height: 60 } },
    { label: 'Total 12', type: TEXT, rect: { x: 100, y: 1400, width: 400, height: 60 } },
  ];
  assert.deepEqual(lastSeen(boxes, 'Anna Example'), {
    text: ['[code]', '+', 'Total 12'],
    pictures: false,
  });
  assert.deepEqual(lastSeen(boxes, '1+1').text, ['[code]', 'Total 12']);
});

test('a screen without link words reads the same with empty views beside its digits', () => {
  const digits = row(['4', '8'], TEXT);
  const empty = { type: LINK, label: undefined, ownText: undefined };
  const listed = { text: ['4', '8'], pictures: true };
  assert.deepEqual(lastSeen(digits, 'Anna Example'), listed);
  assert.deepEqual(lastSeen([...digits, empty, empty], 'Anna Example'), listed);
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

test('a short code typed at a login stays out of later pictures and video, in links as in ordinary text', () => {
  for (const type of [LINK, TEXT]) {
    const privacy = new ObservedPrivacy(['48']);
    privacy.didFill('48');
    privacy.observe(withBoxes(partly(type)));
    privacy.observe(withBoxes([{ type: TEXT, label: 'Welcome' }]));
    privacy.startWindow();
    assert.equal(privacy.secretWindowLatched(), undefined, type);
    assert.equal(privacy.screenshotLatch('non-strict'), undefined, type);
    privacy.observe(withBoxes([{ type: TEXT, label: 'Code 48' }]));
    const echo = { reason: 'echo', source: 'code' };
    assert.deepEqual(privacy.secretWindowLatched(), echo, type);
    assert.deepEqual(privacy.screenshotLatch('non-strict'), echo, type);
  }
});

test('after a page with one-character links, pictures and video of later harmless pages stay back in every mode', () => {
  const privacy = new ObservedPrivacy(['Anna Example']);
  privacy.didFill('Anna Example');
  privacy.observe(withBoxes([{ type: TEXT, label: 'Welcome' }]));
  assert.equal(privacy.screenshotLatch('non-strict'), undefined);
  privacy.observe(withBoxes(row(['1', '2'], LINK)));
  privacy.observe(withBoxes([{ type: TEXT, label: 'Welcome' }]));
  assert.equal(privacy.canScreenshot(), false);
  assert.deepEqual(privacy.screenshotLatch('non-strict'), { reason: 'code-row' });
  assert.deepEqual(privacy.secretWindowLatched(), { reason: 'code-row' });
});

test('a clean page after a saved login has pictures and video again outside strict mode, in links as in ordinary text', () => {
  for (const type of [LINK, TEXT]) {
    const privacy = new ObservedPrivacy(['12']);
    privacy.didFill('12');
    privacy.observe(withBoxes(row(['1', '2'], type)));
    assert.deepEqual(privacy.screenshotLatch('non-strict'), { reason: 'code-row' }, type);
    privacy.observe(withBoxes([{ type: TEXT, label: 'Welcome' }]));
    privacy.startWindow();
    privacy.observe(withBoxes([{ type: TEXT, label: 'Step 1 of 2' }]));
    assert.equal(privacy.screenshotLatch('non-strict'), undefined, type);
    assert.equal(privacy.secretWindowLatched(), undefined, type);
    assert.equal(privacy.canScreenshot(), false, type);
  }
});

const at = (x: number, width: number) => ({ rect: { x, y: 600, width, height: 60 } });
const narrow = (box: Partial<NativeNode>) =>
  [400, 472, 544, 616].map((x, i) => ({ type: LINK, label: 'abcd'[i], ...box, ...at(x, 20) }));
const wide = (type: string) =>
  [48, 156, 264].map((x, i) => ({ type, label: '482'[i], ...at(x, 48) }));

test('narrow links in the same line do not uncover the digits of ordinary text', () => {
  assert.deepEqual(lastSeen([...wide(TEXT), ...narrow({})], 'Anna Example'), {
    text: ['[code]'],
    pictures: false,
  });
});

test('narrow views with only a spoken name do not uncover the digits beside them', () => {
  for (const type of [LINK, TEXT])
    assert.deepEqual(
      lastSeen([...wide(type), ...narrow({ ownText: undefined })], 'Anna Example'),
      { text: ['[code]'], pictures: false },
      type,
    );
});

test('an empty view behind the boxes of a code does not uncover it', () => {
  const empty = { type: LINK, label: undefined, ownText: undefined };
  const boxes = (labels: string[], behind: number[]) =>
    labels.flatMap((label, i) => [
      ...(behind.includes(i) ? [{ ...empty, ...at(100 + i * 60, 48) }] : []),
      { ...(label ? { type: LINK, label } : empty), ...at(100 + i * 60, 48) },
    ]);
  for (const [labels, behind] of [
    [
      ['4', '8', '2'],
      [0, 1, 2],
    ],
    [['4', '', '2'], [1]],
    [
      ['4', '8', ''],
      [0, 1, 2],
    ],
  ] as const)
    assert.deepEqual(
      lastSeen(boxes([...labels], [...behind]), 'Anna Example'),
      { text: ['[code]'], pictures: false },
      labels.join(),
    );
});

test('links that spell a short typed value uncover nothing beside it', () => {
  const both = { type: TEXT, label: '48-Anna-4824' };
  const under = ['4', '8'].map((label, i) => ({
    type: LINK,
    label,
    rect: { x: 100, y: 800 + i * 90, width: 48, height: 60 },
  }));
  assert.deepEqual(lastSeen([both], '4824', '48').text, ['••••••']);
  assert.deepEqual(lastSeen([both, ...under], '4824', '48').text, ['••••••', '[code]']);
  for (const ownText of [true, undefined]) {
    const boxes = [{ type: TEXT, label: 'Code 48' }, { ...under[0], ownText }, under[1]];
    assert.deepEqual(lastSeen(boxes, '48').text, ['Code •••', '[code]'], `${ownText}`);
  }
});

test('a button that repeats the digits of its links is hidden with them, in any order', () => {
  const digits = row(['4', '8', '2', '×'], LINK).map((box) => ({ ...box, parentIndex: 2 }));
  for (const label of ['4 8 2', '2 8 4', '484']) {
    const button = { type: 'android.widget.Button', label, ownText: undefined };
    assert.deepEqual(lastSeen([button, ...digits], 'Anna Example').text, ['[code]'], label);
  }
});

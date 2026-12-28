import '../../helpers/private-tmp.ts';
// A Wait on what an app's own bar shows while the bar is docked on the open iOS keyboard. A Wait for such a word failed
// after its whole limit as present but unavailable, with the word in plain view, while a check for the same word passed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePlan } from '../../../dist/qa/plan.js';
import { fieldView, scrollUntilEvidence } from '../../../dist/qa/resolve.js';
import { dockedBarOf } from '../../../dist/qa/screen.js';
import { runPlan } from '../../../dist/qa/walker.js';
import { barReading, recordedBar, type BarRow, type BarScreen } from './docked-bar-fixtures.ts';
import { scriptedJudge, walker } from './judgment-fixtures.ts';
import type { Frame } from './paint-cover-fixtures.ts';

// Runs one plan line on a screen that stays as it is, and lists the readings the line took.
async function run(line: string, bar: BarScreen, withReact = true) {
  const { deps, rows } = walker(
    [],
    scriptedJudge(() => assert.fail('a quoted line is model-free')),
  );
  const screens = {
    short: await barReading(bar, 'short'),
    everyView: await barReading(bar, 'everyView', withReact),
  };
  const readings: string[] = [];
  deps.platform = 'ios';
  deps.hideDevMenu = async () => assert.fail('the developer menu was asked to hide');
  deps.captureScreen = async (options) => {
    const read = options?.everyView ? 'everyView' : 'short';
    readings.push(read);
    await deps.sleep(100);
    return screens[read];
  };
  const result = await runPlan(parsePlan(line).blocks!, deps);
  const seen = JSON.stringify(result.failure?.seen ?? '');
  return { verdict: result.verdict, seen, readings, note: rows.at(-1)?.coverUnproven };
}
const wait = (quoted: string, bar: BarScreen, withReact?: boolean) =>
  run(`1. Wait for "${quoted}" to appear`, bar, withReact);

async function passes(quoted: string, bar: BarScreen, note?: 'suspect') {
  const got = await wait(quoted, bar);
  assert.equal(got.verdict, 'PASS', `${quoted}: ${got.seen}`);
  // One more reading, which lists every view, and none after it.
  assert.deepEqual(got.readings, ['short', 'everyView'], quoted);
  assert.equal(got.note, note, quoted);
}
async function fails(quoted: string, bar: BarScreen, withReact?: boolean) {
  const { verdict } = await wait(quoted, bar, withReact);
  assert.equal(verdict, 'FAIL', quoted);
}

for (const phone of ['iphone-17', 'iphone-se'] as const) {
  test(`a Wait passes on the text and the buttons of a docked bar: ${phone}`, async () => {
    const tools = recordedBar('tools', phone);
    for (const quoted of ['Previous', 'bar-previous', 'Field 3 of 6', 'Finish', 'bar-finish'])
      await passes(quoted, tools);
  });

  test(`a Wait keeps failing on a word another view of the bar hides: ${phone}`, async () => {
    const cover = recordedBar('cover', phone);
    await fails('Hidden word', cover);
    for (const quoted of ['Left word', 'Right word']) await passes(quoted, cover);
  });

  test(`a Wait keeps failing on the app's words behind the bar and the keyboard: ${phone}`, async () => {
    const tools = recordedBar('tools', phone);
    for (const quoted of ['Behind the bar', 'Behind the edge']) await fails(quoted, tools);
  });
}

test('a Wait passes on the one word of a narrow bar, which the reading takes for a developer button', async () => {
  const word = recordedBar('word');
  assert.equal((await barReading(word, 'short')).front, 'dev-fab');
  await passes('Done', word);
});

test('a Wait and an Expect field pass on the field of a docked bar', async () => {
  const note = recordedBar('note');
  await passes('bar-note-input', note);
  const { verdict, seen } = await run('1. Expect field "bar-note-input" on screen', note);
  assert.equal(verdict, 'PASS', seen);
  const { carriers } = fieldView(await barReading(note, 'everyView'), 'bar-note-input', 'ios');
  assert.deepEqual(
    carriers.map(({ cover }) => cover),
    ['none'],
  );
});

test('a Wait keeps failing on a bar under a panel that a library puts in the window of the keyboard', async () => {
  // OverKeyboardView of react-native-keyboard-controller 1.22.6, over the whole bar and the keys.
  await fails('Under words', recordedBar('panel'));
});

// None of the screens below was recorded: each changes one view of a recorded one. The bar's corner is at [0, 529].
const withLid = (frame: Frame, pointerEvents?: 'none'): BarScreen => {
  const bar = recordedBar('cover');
  const [x, y, width, height] = frame;
  for (const row of [...bar.short, ...bar.everyView])
    if (row[2] === 'bar-lid') row[4] = [x, y + 529, width, height];
  for (const host of bar.hosts)
    if (host[2] === 'bar-lid') {
      host[3] = frame;
      if (pointerEvents) host[4] = { ...host[4], pointerEvents };
    }
  return bar;
};

test("a Wait keeps failing on the bar's first word under a view, though iOS repeats that word on the views around it", async () => {
  await fails('Left word', withLid([0, 0, 100, 44]));
  await passes('Hidden word', withLid([0, 0, 100, 44]));
});

test('a Wait passes with a note on a word under a view that lets touches through', async () => {
  // Nothing in the readings tells whether such a view paints anything.
  await passes('Hidden word', withLid([130, 0, 142, 44], 'none'), 'suspect');
  await passes('Hidden word', withLid([0, 0, 402, 44], 'none'), 'suspect');
});

test('a Wait keeps failing on a bar where a view of a higher window lies over the word', async () => {
  const tools = recordedBar('tools');
  const top = tools.everyView.findLastIndex(([, type]) => type === 'Window');
  tools.everyView.push([top, 'Other', 'toast', 'Saved', [300, 535, 90, 30], true]);
  await fails('Finish', tools);
  await passes('Previous', tools);
});

test("a Wait keeps failing on a bar under an app's banner in a window of its own", async () => {
  const tools = recordedBar('tools');
  const window = tools.everyView.push([0, 'Window', null, null, [0, 0, 402, 874], true]) - 1;
  tools.everyView.push([window, 'Other', null, 'No connection', [0, 500, 402, 100], true]);
  await fails('Finish', tools);
});

test("a Wait keeps failing on a bar's button under a view of a higher window with the button's own frame", async () => {
  const tools = recordedBar('tools');
  const [, , , , frame] = tools.everyView.find(([, , testID]) => testID === 'bar-finish')!;
  const top = tools.everyView.findLastIndex(([, type]) => type === 'Window');
  tools.everyView.push([top, 'Other', null, 'Saved', [...frame], true]);
  await fails('Finish', tools);
});

test("a Wait keeps failing under an app's view that lies exactly over the bar in the keyboard's window", async () => {
  // iOS lists one see-through view of its own there, without a name and beside the keyboard. Nothing tells a second one
  // from it.
  const { everyView } = recordedBar('tools');
  const over: Frame = [0, 529, 402, 44];
  const own = everyView.findLastIndex(
    ([, type, testID, label, frame]) =>
      type === 'Other' && !testID && !label && `${frame}` === `${over}`,
  );
  const [beside] = everyView[own];
  const window = everyView.findLastIndex(([, type]) => type === 'Window');
  const second = recordedBar('tools');
  second.everyView.push([beside, 'Other', null, null, over, true]);
  await fails('Finish', second);
  // The app's view alone is not taken for iOS's either when it has a name or hangs from the window itself.
  const alone: BarRow[] = [
    [window, 'Other', null, null, over, true],
    [beside, 'Other', 'app-panel', null, over, true],
    [beside, 'Other', null, 'Panel', over, true],
  ];
  for (const row of alone) {
    const covered = recordedBar('tools');
    covered.everyView[own] = row;
    await fails('Finish', covered);
  }
});

test("a Wait passes on a docked bar with an app's own view named inputView behind the keyboard", async () => {
  // iOS's layer of that name starts at y 573 and the keyboard at 590. A view as high as either is a natural spacer.
  for (const top of [563, 573, 574, 589]) {
    const tools = recordedBar('tools');
    for (const row of [...tools.short, ...tools.everyView])
      if (row[2] === 'proof-row-behind') {
        row[2] = 'inputView';
        row[4] = [0, top, 402, 874 - top];
      }
    await passes('Finish', tools);
  }
});

test("a Wait passes on the bar's words over an app's row that starts behind them", async () => {
  // Recorded, the row behind the bar is as high as the words. Here its top edge cuts through them.
  const tools = recordedBar('tools');
  for (const row of [...tools.short, ...tools.everyView])
    if (row[2] === 'proof-row-behind') row[4] = [16, 548, 370, 38];
  for (const quoted of ['Previous', 'Field 3 of 6', 'bar-finish']) await passes(quoted, tools);
});

test('a Wait keeps failing on a bar under a view as large as the bar that only iOS lists', async () => {
  const tools = recordedBar('tools');
  const [holder] = tools.everyView.find(([, , testID]) => testID === 'bar-finish')!;
  tools.everyView.push([holder, 'Other', 'native-cover', null, [0, 529, 402, 44], true]);
  await fails('Finish', tools);
});

test('a Wait passes on a word whose place iOS adds up in another order than React', async () => {
  // Such sums differ in their last digit when a word stands in views at fractional heights.
  const tools = recordedBar('tools');
  for (const row of tools.everyView)
    if (row[1] === 'StaticText' && row[3] === 'Field 3 of 6') row[4][1] += 2 ** -43;
  await passes('Field 3 of 6', tools);
});

test('a Wait keeps failing on a bar React does not tell about', async () => {
  await fails('Finish', recordedBar('tools'), false);
});

test('a reading tells what stands on the docked bar from the app behind it and the keyboard under it', async () => {
  // A Tap is judged by this too, so a key or a row of the app must not count as part of the bar.
  for (const phone of ['iphone-17', 'iphone-se'] as const) {
    const { elements } = await barReading(recordedBar('tools', phone), 'everyView');
    const onBar = new Set(elements.filter(dockedBarOf).flatMap((e) => e.testID ?? []));
    assert.deepEqual(onBar, new Set(['bar-previous', 'bar-finish']), phone);
    for (const element of elements.filter((e) => onBar.has(e.testID ?? '')))
      assert.equal(dockedBarOf(element)?.height, 44, phone);
  }
});

test("a scroll still does not take a bar's word for reached", async () => {
  const screen = await barReading(recordedBar('tools'), 'everyView');
  for (const quoted of ['Finish', 'bar-finish'])
    assert.notEqual(scrollUntilEvidence({ quoted, phrase: quoted }, screen), 'pass');
});

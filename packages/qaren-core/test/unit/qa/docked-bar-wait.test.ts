import '../../helpers/private-tmp.ts';
// A Wait on what an app's own bar shows while the bar is docked on the open iOS keyboard. A Wait for such a word failed
// after its whole limit as present but unavailable, with the word in plain view, while a check for the same word passed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePlan } from '../../../dist/qa/plan.js';
import { fieldView, scrollUntilEvidence } from '../../../dist/qa/resolve.js';
import { dockedBarOf } from '../../../dist/qa/screen.js';
import { runPlan } from '../../../dist/qa/walker.js';
import {
  barReading,
  recordedBar,
  textFacts,
  unheld,
  type BarRow,
  type BarScreen,
} from './docked-bar-fixtures.ts';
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

// The asked rule: the failure says only what one read showed, so a whole label that only the read listing every
// view held, behind the bar, makes no claim of it false.
test('a Wait says a read showed its words inside a longer text, whatever the every-view read held', async () => {
  const quoted = 'bar-previous';
  const relabel = (rows: BarRow[], from: string, to: string): BarRow[] =>
    rows.map(([on, type, testID, label, ...rest]) => [
      on,
      type,
      testID,
      label === from ? to : label,
      ...rest,
    ]);
  const first = recordedBar('tools');
  // The button loses the testID that the ordinary read matched, and a text behind the bar holds the words whole.
  first.everyView = relabel(first.everyView, 'Behind the bar', quoted).map(
    ([on, type, testID, ...rest]) => [on, type, testID === quoted ? null : testID, ...rest],
  );
  const later = recordedBar('tools');
  later.short = relabel(later.short, 'Well above', `${quoted} item`).map(
    ([on, type, testID, ...rest]) => [on, type, testID === quoted ? null : testID, ...rest],
  );
  const screens = {
    short: await barReading(first, 'short'),
    everyView: await barReading(first, 'everyView'),
    later: await barReading(later, 'short'),
  };
  assert.ok(screens.everyView.elements.some((element) => element.label === quoted));
  const { deps } = walker(
    [],
    scriptedJudge(() => assert.fail('a quoted line is model-free')),
  );
  const readings: string[] = [];
  deps.platform = 'ios';
  deps.hideDevMenu = async () => assert.fail('the developer menu was asked to hide');
  deps.captureScreen = async (options) => {
    const read = options?.everyView ? 'everyView' : readings.length ? 'later' : 'short';
    readings.push(read);
    await deps.sleep(100);
    return screens[read];
  };
  const result = await runPlan(parsePlan(`1. Wait for "${quoted}" to appear`).blocks!, deps);
  assert.equal(result.verdict, 'FAIL');
  assert.deepEqual(readings.slice(0, 3), ['short', 'everyView', 'later']);
  const failed = result.steps.filter((row) => row.outcome === 'fail');
  assert.equal(failed.length, 1);
  for (const text of [String(failed[0].reason), result.failure!.seen])
    assert.match(text, /a read showed the quoted words inside a longer text/);
});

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

test('a Wait passes on the one word of a narrow bar, which the reading does not take for a developer button', async () => {
  const word = recordedBar('word');
  assert.equal((await barReading(word, 'short')).front, 'app');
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

test('a Wait keeps failing on a word of the bar that a box around it cuts off', async () => {
  // A box 100 wide with `overflow: 'hidden'`, whose text starts 130 from its left edge.
  await fails('Boxed word', recordedBar('box'));
  await passes('Tail', recordedBar('box'));
});

// The recorded word is at 140 to 230 across the bar.
const boxed = (frame: Frame | null): BarScreen => {
  const bar = recordedBar('box');
  bar.hosts.find(([, , , , facts], i) => facts.clips && bar.hosts.some(([on]) => on === i))![3] =
    frame;
  return bar;
};

test('a Wait counts a word of the bar that a box cuts by the middle of the word', async () => {
  await passes('Boxed word', boxed([10, 0, 220, 44]));
  await passes('Boxed word', boxed([10, 12, 176, 20]));
  await fails('Boxed word', boxed([10, 12, 174, 20]));
  // Nothing tells where a box without a measured frame cuts.
  await fails('Boxed word', boxed(null));
});

test('a Wait passes on the words in view in a scrolling row of the bar, and fails on those the row cuts off', async () => {
  // The strip of the row's scroll indicator lies over the middle of each word.
  const row = recordedBar('row');
  for (const quoted of ['Near chip', 'Next chip']) await passes(quoted, row);
  for (const quoted of ['Cut chip', 'Far chip']) await fails(quoted, row);
});

// The recorded row, moved along by a drag.
const scrolled = (by: number): BarScreen => {
  const row = recordedBar('row');
  const content = row.hosts.findIndex(([, type]) => type === 'RCTScrollContentView');
  // Each view is listed after the one it lies in.
  const moving = new Set([content]);
  row.hosts.forEach(([on], i) => on !== null && moving.has(on) && moving.add(i));
  for (const i of moving) row.hosts[i][3]![0] -= by;
  for (const [, type, , label, frame] of [...row.short, ...row.everyView])
    if (label?.endsWith(' chip') && (type === 'Button' || frame[2] === 380)) frame[0] -= by;
  return row;
};

test('a Wait fails on a word scrolled out of a row of the bar, though the views around the row keep its name', async () => {
  // Device QA saw such a Wait pass on the first word of a row that stood scrolled along by 190.
  const buttons = scrolled(190);
  const labels = scrolled(190);
  for (const row of [...labels.short, ...labels.everyView])
    if (row[1] === 'Button' && row[3]?.endsWith(' chip')) row[1] = 'Other';
  labels.controls = [];
  for (const row of [buttons, labels]) {
    for (const quoted of ['Near chip', 'Next chip']) await fails(quoted, row);
    for (const quoted of ['Cut chip', 'Far chip']) await passes(quoted, row);
  }
});

test('a Wait counts a word that a row of the bar scrolls past the edge of the screen by its middle', async () => {
  await passes('Near chip', scrolled(44));
  await fails('Near chip', scrolled(46));
});

test('a Wait passes on a bar whose holder the ordinary reading leaves out', async () => {
  for (const phone of ['iphone-17', 'iphone-se'] as const) {
    const tools = recordedBar('tools', phone);
    tools.short = unheld(tools.short);
    for (const quoted of ['Finish', 'bar-finish']) await passes(quoted, tools);
    const cover = recordedBar('cover', phone);
    cover.short = unheld(cover.short);
    await fails('Hidden word', cover);
  }
});

test('a Wait keeps failing when a reading of every view does not list what holds the bar either', async () => {
  // With the views around it left out up to its window, nothing tells the bar from a page of the app that ends there.
  const tools = recordedBar('tools');
  tools.everyView = unheld(unheld(tools.everyView));
  await fails('Finish', tools);
});

test('a Wait takes no other view over a scrolling row for its scroll indicator', async () => {
  const STRIP: Frame = [0, 548, 190, 22];
  // The recorded strips as [change] leaves them, each with its thumb.
  const strips = (change: (strip: BarRow, thumb: BarRow, rows: BarRow[]) => void): BarScreen => {
    const bar = recordedBar('row');
    const rows = bar.everyView;
    for (const [i, strip] of rows.entries())
      if (`${strip[4]}` === `${STRIP}`) change(strip, rows.find(([on]) => on === i)!, rows);
    return bar;
  };
  await passes(
    'Near chip',
    strips(() => {}),
  );
  const covers: Record<string, BarScreen> = {
    'named by a testID': strips((strip) => (strip[2] = 'row-cover')),
    'without a thumb': strips((strip, thumb) => (thumb[0] = strip[0])),
    'with a thumb of its own name': strips((_, thumb) => (thumb[2] = 'row-line')),
    'with a line along its inner edge': strips((_, thumb) => (thumb[4] = [3, 548, 92, 3])),
    'with a thicker line': strips((_, thumb) => (thumb[4] = [3, 566, 92, 4])),
    'holding more than a line': strips((strip, thumb, rows) => {
      rows.push([rows.indexOf(strip), 'Other', null, null, [3, 556, 92, 5], true]);
    }),
    'thicker than an indicator': strips((strip) => (strip[4] = [0, 539, 190, 31])),
    'beside the row': strips((strip, _, rows) => (strip[0] = rows[strip[0]!][0])),
  };
  for (const [name, bar] of Object.entries(covers)) {
    const { verdict } = await wait('Near chip', bar);
    assert.equal(verdict, 'FAIL', name);
  }
});

test("a Wait keeps failing under an app's view that looks like the row's scroll indicator", async () => {
  // React lists the app's view, and never the indicator.
  const row = recordedBar('row');
  const list = row.hosts.findIndex(([, type]) => type === 'RCTScrollView');
  row.hosts.push([row.hosts[list][0], 'RCTView', null, [0, 19, 190, 22], { order: 1 }]);
  await fails('Near chip', row);
});

test('a Wait passes on a bar that the app keeps in a list of its page', async () => {
  // Such a list cuts off what it holds, but iOS shows the bar outside it.
  const tools = recordedBar('tools');
  tools.hosts.find(([, , testID]) => testID === 'proof-screen')![1] = 'RCTScrollView';
  await passes('Finish', tools);
});

test("a Wait takes no view of the page for one of the bar's, not even under the same testID", async () => {
  // Counted from the bar's corner, the page's button would stand on the bar's, under a view as large as the bar.
  const tools = recordedBar('tools');
  const [, , , at] = tools.hosts.find(([, , testID]) => testID === 'bar-finish')!;
  const page = tools.hosts.findIndex(([, , testID]) => testID === 'proof-screen');
  tools.hosts.push([page, 'RCTView', 'bar-finish', at, { ownLayer: true, order: 50 }]);
  tools.hosts.push([page, 'RCTImageView', null, [0, 0, 402, 44], { ownLayer: true, order: 51 }]);
  for (const quoted of ['Finish', 'bar-finish']) await passes(quoted, tools);
});

// "Field 3 of 6" on the docked bar, and in its frame a text of another bar of the app under a view as large as that bar.
// [other] is what React says of that text.
const besideCovered = (other: ReturnType<typeof textFacts>, testID?: string): BarScreen => {
  const tools = recordedBar('tools');
  const { hosts } = tools;
  const textBeside = (id: string, order: number) => {
    const [bar] = hosts.find(([, , named]) => named === id)!;
    return hosts.findIndex(
      ([on, type, , , facts]) => on === bar && type === 'RCTText' && facts.order === order,
    );
  };
  const [word, covered] = [textBeside('bar-finish', 2), textBeside('bar-lid', 1)];
  hosts[covered][3] = hosts[word][3];
  hosts.find(([, , named]) => named === 'bar-lid')![3] = [0, 0, 402, 44];
  tools.words = { [word]: textFacts('Field 3 of 6'), [covered]: other };
  if (testID) {
    for (const host of [word, covered]) hosts[host][2] = testID;
    // iOS lists a text again inside its own row, there without the testID.
    for (const rows of [tools.short, tools.everyView])
      rows.find(([, , , label]) => label === 'Field 3 of 6')![2] = testID;
  }
  return tools;
};

test('a Wait passes on a word of the bar though another bar hides a different word in its frame', async () => {
  // Seen on an iPhone SE, where "West word" and "Sunk word" are both 68.5 pt wide.
  await passes('Field 3 of 6', besideCovered(textFacts('Hidden word')));
  // Words that React and iOS spell differently tell nothing.
  const tools = recordedBar('tools');
  const text = tools.hosts.findIndex(
    ([, type, , , { order }]) => type === 'RCTText' && order === 2,
  );
  tools.words = { [text]: textFacts('Field 3\u00a0of 6') };
  await passes('Field 3 of 6', tools);
});

test('a Wait keeps failing on a word or testID that another bar hides in the same frame', async () => {
  for (const same of ['Field 3 of 6', 'Field 3 of 6 '])
    await fails('Field 3 of 6', besideCovered(textFacts(same)));
  await fails('bar-status', besideCovered(textFacts('Hidden word'), 'bar-status'));
});

test('a Wait keeps failing on a word of the bar beside a hidden text that may be the same', async () => {
  // Nothing tells the words of the first, and an app's label can name the others as it likes.
  await fails('Field 3 of 6', besideCovered(textFacts()));
  for (const label of ['present', 'unknown'])
    await fails('Field 3 of 6', besideCovered(textFacts('Hidden word', label)));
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

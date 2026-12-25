// A view that Android lists before a list can lie over it or under it, and neither the place in the read nor the
// drawing order tells which. Every cover drawn over the list has to stop Scroll until and fail quoted Waits and
// checks for a row under it, on release builds and for raised lists too, and a screen with nothing over its list
// has to go on passing. The list's own words decide: a view that hides all it holds is a cover, and in every other
// case the answers stay as they were.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { CaptureDeadline } from '../../../dist/qa/capture.js';
import { RunInputs, withInputs } from '../../../dist/qa/inputs.js';
import { parsePlan, parseStep } from '../../../dist/qa/plan.js';
import { scrollTargetCovered, scrollUntilBand } from '../../../dist/qa/resolve.js';
import { join, type NativeNode, type Screen } from '../../../dist/qa/screen.js';
import { walkBlock } from '../../../dist/qa/walker.js';
import {
  REQUIRED_ANDROID_COMMANDS,
  REQUIRED_ANDROID_FEATURES,
  RUNNER_PROTOCOL_VERSION,
} from '../../../dist/runners/protocol.js';
import { classifyAndroidHealth } from '../../../dist/runners/qaren-android-runner-client.js';
import { scriptedJudge, walker } from './judgment-fixtures.ts';

type Rect = [x: number, y: number, width: number, height: number];
type Saved = [
  parent: number,
  type: string,
  testID: string,
  rect: Rect,
  drawingOrder: number,
  flags: string,
  text?: string,
];
const saved: { screens: Record<string, Saved[]> } = JSON.parse(
  readFileSync(
    new URL('../../fixtures/android-presence/painted-cover-captures.json', import.meta.url),
    'utf8',
  ),
);
const HEIGHT = 2340;
const FULL = { x: 0, y: 0, width: 1080, height: HEIGHT };
const MARGIN = 4 * 2.75;

type Paint = 'measured' | 'none' | 'shown';
type Page = string | Saved[];

// A saved screen as the runner sends it: with each word's paint as measured in its picture, without any, or with
// every word painted, which is what the same tree is when its full-screen view shows the list through.
function screen(page: Page, paint: Paint = 'measured'): Screen {
  const nodes = [
    { type: 'Application', rect: FULL },
    { type: 'Window', rect: FULL, parentIndex: 0 },
    ...(typeof page === 'string' ? saved.screens[page] : page).map(
      ([parent, type, identifier, rect, drawingOrder, flags, text]) => {
        const judged = /[pm]/.test(flags);
        const shown = rect[2] > 0 && rect[3] > 0 && !flags.includes('h');
        return {
          type: type.startsWith('androidx.') ? type : `android.${type}`,
          identifier,
          label: text ?? '',
          rect: { x: rect[0], y: rect[1], width: rect[2], height: rect[3] },
          visibleToUser: shown,
          hittable: shown && !flags.includes('d'),
          enabled: !flags.includes('d'),
          clickable: flags.includes('c'),
          scrollable: flags.includes('s'),
          ...(flags.includes('x') ? { secure: true } : {}),
          drawingOrder,
          parentIndex: parent + 2,
          ...(judged && paint !== 'none'
            ? { textPainted: paint === 'shown' || flags.includes('p') }
            : {}),
        };
      },
    ),
  ].map((node, index) => ({ hittable: false, ...node, ref: `@e${index}`, index }) as NativeNode);
  return {
    ...join(nodes, [], 'app', { native: 'complete', react: 'complete' }),
    pointScale: 2.75,
    statusBarBottom: 142,
    keyboardVisible: false,
  };
}

const until = (id: string) => {
  const step = parseStep(`Scroll down until "${id}"`);
  assert.ok(step && !('refuse' in step) && step.kind === 'scroll' && step.until);
  return step.until;
};
const band = (on: Screen, id = 'row-59') => scrollUntilBand(until(id), on)!;
// The row a page's list shows at a height of the screen.
const rowAt = (page: Page, y: number) => {
  const row = (typeof page === 'string' ? saved.screens[page] : page).find(
    ([, , id, rect]) => /^row-\d+$/.test(id) && rect[1] <= y && y < rect[1] + rect[3],
  )!;
  return { id: row[2], text: `Row ${row[2].slice('row-'.length)}` };
};
const covered = (page: Page, on: Screen, y: number) =>
  scrollTargetCovered(on.elements.find(({ testID }) => testID === rowAt(page, y).id)!, on);

const COVERS = [
  'release cover',
  'cover, layer first',
  'raised list',
  'raised wrapper',
  'raised in its wrapper',
];
const OPEN = ['plain', 'background'];

// A release build's list with other views in place of those listed before it. `before` views take their place, a
// `parent` naming the view of `before` it lies in; `after` views follow the list. A word is missing from the
// picture where a rect of `hidden` holds it.
interface Over {
  before?: { rect: Rect; type?: string; parent?: number }[];
  after?: Rect[];
  hidden?: Rect[];
}
const holds = (outer: Rect, inner: Rect) =>
  outer[1] <= inner[1] && inner[1] + inner[3] <= outer[1] + outer[3];
function release(
  { before = [], after = [], hidden = [] }: Over,
  name: 'release cover' | 'sideways list' = 'release cover',
): Saved[] {
  const page = saved.screens[name];
  const list = page.findIndex(([, , id]) => id === 'lab-list');
  const host = page[list][0];
  const first = host + 1;
  const at = (index: number) => (index < first ? index : index - list + first + before.length);
  return [
    ...page.slice(0, first),
    ...before.map(
      ({ rect, type = 'view.ViewGroup', parent }, index): Saved => [
        parent === undefined ? host : first + parent,
        type,
        '',
        rect,
        index + 2,
        '',
      ],
    ),
    ...page.slice(list).map(([parent, type, id, rect, order, flags, text]): Saved => {
      const judged = /[pm]/.test(flags);
      const paint = hidden.some((over) => holds(over, rect)) ? 'm' : 'p';
      const node: Saved = [at(parent), type, id, rect, order, flags];
      if (judged) node[5] = flags.replace(/[pm]/, paint);
      if (text !== undefined) node.push(text);
      return node;
    }),
    ...after.map((rect, index): Saved => [host, 'view.ViewGroup', '', rect, index + 20, '']),
  ];
}
const WHOLE: Rect = [0, 0, 1080, HEIGHT];
const UPPER: Rect = [0, 0, 1080, 1123];
const LOWER: Rect = [0, 1217, 1080, HEIGHT - 1217];
const COMPOSE = 'androidx.compose.ui.platform.ComposeView';

test('a full-screen view that hides the words of the list takes all of its room', () => {
  for (const name of COVERS) {
    const on = screen(name);
    assert.equal(band(on).height, 0, `${name}: a row to scroll to`);
    assert.equal(band(on, rowAt(name, 1170).id).height, 0, `${name}: a row under it`);
    assert.equal(covered(name, on, 1170), true, name);
  }
});

test('a full-screen view takes none of the room while the words of the list show', () => {
  for (const name of OPEN) {
    const on = screen(name);
    assert.equal(band(on).height, HEIGHT, name);
    assert.equal(covered(name, on, 1170), false, name);
  }
  // An empty container that a bottom sheet keeps over the page is the same tree as a cover without children.
  for (const name of ['release cover', 'cover, layer first', 'raised list', 'raised wrapper']) {
    const on = screen(name, 'shown');
    assert.equal(band(on).height, HEIGHT, `${name}, shown through`);
    assert.equal(covered(name, on, 1170), false, `${name}, shown through`);
  }
});

test('words that show change no answer the drawing order already gives', () => {
  for (const name of ['raised background', 'raised in its wrapper', 'see-through view'])
    for (const paint of ['shown', 'none'] as const)
      assert.equal(band(screen(name, paint)).height, 0, `${name}, ${paint}`);
});

test('a view over a part of the list covers only the rows it hides', () => {
  const on = screen('upper cover');
  assert.equal(covered('upper cover', on, 700), true);
  assert.equal(covered('upper cover', on, 1700), false);
  const { y, height } = band(on);
  assert.deepEqual([y, height], [1053 + MARGIN, HEIGHT - 1053 - MARGIN]);
});

test('without a picture the answers stay as they were, so no open list is refused on a guess', () => {
  for (const [name, height] of [
    ['plain', HEIGHT],
    ['background', HEIGHT],
    ['release cover', HEIGHT],
    ['cover, layer first', HEIGHT],
  ] as const)
    assert.equal(band(screen(name, 'none')).height, height, name);
});

for (const type of ['view.ViewGroup', COMPOSE]) {
  test(`a page background is not blamed for the words two covers in front of it hide (${type})`, () => {
    const on = screen(
      release({ before: [{ rect: WHOLE, type }], after: [UPPER, LOWER], hidden: [UPPER, LOWER] }),
    );
    const { y, height } = band(on);
    assert.deepEqual([y, height], [1123 + MARGIN, 1217 - 1123 - 2 * MARGIN]);
  });

  test(`two equal full-screen views both count (${type})`, () => {
    const page = release({ before: [{ rect: WHOLE, type }, { rect: WHOLE }], hidden: [WHOLE] });
    assert.equal(band(screen(page)).height, 0);
    assert.equal(covered(page, screen(page), 1170), true);
  });
}

test('a cover with a header and a body counts whole', () => {
  const header: Rect = [0, 0, 1080, 430];
  const body: Rect = [0, 430, 1080, HEIGHT - 430];
  const inner = [
    { rect: header, parent: 0 },
    { rect: body, parent: 0 },
  ];
  const page = release({ before: [{ rect: WHOLE }, ...inner], hidden: [WHOLE] });
  assert.equal(band(screen(page)).height, 0);
  for (const y of [300, 1170]) assert.equal(covered(page, screen(page), y), true, `at ${y}`);
  const open = screen(release({ before: [{ rect: WHOLE }, ...inner] }));
  assert.equal(band(open).height, HEIGHT);
});

test('the free half stays free beside a half-open sheet listed before the list', () => {
  const sheet: Rect = [0, 1287, 1080, HEIGHT - 1287];
  const page = release({ before: [{ rect: WHOLE }, { rect: sheet, parent: 0 }], hidden: [sheet] });
  const on = screen(page);
  const { y, height } = band(on);
  assert.deepEqual([y, height], [0, 1287 - MARGIN]);
  assert.equal(covered(page, on, 500), false);
  assert.equal(covered(page, on, 1700), true);
});

test('one missing word does not make a cover', () => {
  const row: Rect = [0, 946, 1080, 264];
  assert.equal(band(screen(release({ before: [{ rect: row }], hidden: [row] }))).height, HEIGHT);
  const two: Rect = [0, 946, 1080, 528];
  assert.ok(band(screen(release({ before: [{ rect: two }], hidden: [two] }))).height < HEIGHT);
});

// A header the list keeps at its top hides rows of its own list, and the page behind the list is not to blame.
test('words under the sticky header of the list are not charged to a page background', async () => {
  const pinned: Rect = [0, 0, 1080, 660];
  const page = release({ before: [{ rect: WHOLE }], hidden: [pinned] });
  const content = page.findIndex(([, , id]) => id === 'lab-list') + 1;
  // Below the header are pictures only, so the two hidden words are all there is to judge.
  const pictures = page.map((node): Saved => {
    if (!node[6] || holds(pinned, node[3])) return node;
    const [parent, , id, rect, order] = node;
    return [parent, 'widget.ImageView', id, rect, order, ''];
  });
  const header: Saved = [content, 'view.ViewGroup', 'lab-pinned', pinned, 40, ''];
  const under = [...pictures, header];
  assert.equal(band(screen(under)).height, HEIGHT);
  assert.equal(covered(under, screen(under), 1700), false);
  const plan = `1. Wait for "${rowAt(under, 1700).id}" to appear\n`;
  const open = await walked(under, plan);
  assert.equal(open.outcome, 'pass', open.failure);
  // The same two words without the header: only the full-screen view can hide them.
  assert.equal(band(screen(pictures)).height, 0);
  assert.equal((await walked(pictures, plan)).outcome, 'fail');
});

interface Walk {
  shown?: 'shown';
  // The page from a time after the start on.
  later?: [at: number, page: Page][];
  // How long each read with paint takes; the last one stands for all that follow.
  costs?: number[];
  // Why the runner judged no word on a read with paint.
  missed?: 'picture-failed' | 'moved' | 'bar-place-unknown';
  // Paint on every read, also on one that did not ask for it.
  always?: boolean;
  // A runtime input the run holds.
  inputs?: RunInputs;
  policy?: 'strict' | 'non-strict';
  // The page a read with paint finds, when another one appeared meanwhile.
  meanwhile?: Page;
}

// Walks one plan over a saved screen. Words carry their paint only on a read that asked for it.
async function walked(page: Page, plan: string, options: Walk = {}) {
  const f = walker(
    [],
    scriptedJudge(() => assert.fail('unexpected model call')),
  );
  const { costs = [100], later = [], missed } = options;
  const draggedAt: number[] = [];
  const bands: { y: number; height: number }[] = [];
  let asked = 0;
  const notes: string[] = [];
  f.deps.platform = 'android';
  // A check reads again only in a run that can recover.
  f.deps.hideDevMenu = async () => ({ ok: true, proven: true });
  f.deps.videoPolicy = options.policy;
  f.deps.note = (line) => notes.push(line);
  f.deps.captureScreen = async (read) => {
    const { textPaint, budgetMs = Infinity } = (read ?? {}) as {
      textPaint?: boolean;
      budgetMs?: number;
    };
    const cost = textPaint ? costs[Math.min(asked++, costs.length - 1)] : 100;
    await f.deps.sleep(Math.min(cost, budgetMs));
    if (cost > budgetMs) throw new CaptureDeadline();
    const now = f.deps.now();
    const at = later.findLast(([from]) => from <= now)?.[1] ?? page;
    if (textPaint && missed) return { ...screen(at, 'none'), paintMissed: missed };
    const paint = textPaint || options.always ? (options.shown ?? 'measured') : 'none';
    return screen(textPaint && options.meanwhile ? options.meanwhile : at, paint);
  };
  f.deps.scroll = async (_direction, context, _clearance, within) => {
    if (!within || within.height < 48)
      return {
        ok: false,
        mutation: 'none',
        error: `SCROLL_BAND_TOO_SMALL: the ${within?.height}px band cannot host a 48px drag`,
      } as never;
    context!.authorize();
    draggedAt.push(f.deps.now());
    bands.push({ y: within.y, height: within.height });
    return { ok: true, proven: true };
  };
  const run = () => walkBlock(parsePlan(plan).blocks![0], f.deps);
  const { block, failure } = await (options.inputs ? withInputs(options.inputs, run) : run());
  return {
    outcome: block.outcome,
    failure: JSON.stringify(failure ?? ''),
    drags: draggedAt.length,
    bands,
    draggedAt,
    asked,
    elapsed: f.deps.now(),
    hidden: notes
      .filter((line) => line.startsWith('cover-hidden '))
      .map((line) => JSON.parse(line.slice('cover-hidden '.length))),
    unjudged: notes.filter((line) => line.startsWith('cover-unjudged ')),
  };
}

const PLANS = ({ id, text }: { id: string; text: string }) =>
  [
    ['Scroll until', `1. Scroll down until "${id}"\n`],
    ['Wait', `1. Wait for "${text}" to appear\n`],
    ['check', `✓ "${text}"\n`],
  ] as const;

test('a Scroll until neither drags on a hidden list nor passes on a row under the cover', async () => {
  for (const name of COVERS)
    for (const id of ['row-59', rowAt(name, 1170).id]) {
      const { outcome, failure, drags } = await walked(name, `1. Scroll down until "${id}"\n`);
      assert.equal(outcome, 'fail', `${name}, ${id}`);
      assert.match(failure, /SCROLL_BAND_TOO_SMALL: the 0px band/, `${name}, ${id}`);
      assert.equal(drags, 0, `${name}, ${id}`);
    }
});

// Android names the page's list last on these screens, and of the sheet's long list only the options on screen. The drag
// on the page's list lands on the sheet's own and scrolls it, which is the only way to a later option.
const SHEETS: [name: string, top: number][] = [
  ['picker', 440],
  ['sheet at 90 %', 234],
  ['sheet at 55 %', 1287],
];
const PAGE_LIST = { y: 330, height: 1320 };

// A sheet once its list has moved ten options on.
const scrolled = (name: string) =>
  saved.screens[name].map(
    (node) =>
      node.map((part) =>
        typeof part === 'string' ? part.replace(/^(lab-opt-|Option )(?=\d$)/, '$11') : part,
      ) as Saved,
  );
// An option beside the frame of the page's list, where a Scroll until ends.
const optionBeside = (page: Saved[]) =>
  page.find(([, , , [, y], , , text]) => text?.startsWith('Option 1') && y > 1650 && y < 2200)![6]!;

test('a long list in a sheet over the page keeps the drag that scrolls it', async () => {
  for (const [name] of SHEETS) {
    const later = scrolled(name);
    const option = optionBeside(later);
    const { outcome, failure, bands, hidden } = await walked(
      name,
      `1. Scroll down until "${option}"\n`,
      { later: [[1_100, later]] },
    );
    assert.equal(outcome, 'pass', `${name}, ${option}: ${failure}`);
    assert.deepEqual(bands, [PAGE_LIST, PAGE_LIST], name);
    assert.deepEqual(hidden, [], name);
  }
  const sheet = saved.screens['sheet at 90 %'];
  const listed = (nodes: Saved[], rect: Rect) =>
    nodes.map((node) => Object.assign([...node], node[2] === 'lab-over' && { 3: rect }) as Saved);
  // A button of the sheet over the last rows of its list. The drag starts above it.
  const page = sheet.findIndex(([, , , , , , text]) => text === 'Header') - 1;
  const footer: Rect = [0, 1600, 1080, 740];
  const footed = sheet.map(([parent, type, id, rect, order, flags, text]): Saved => {
    const hidden = text?.startsWith('Option') && holds(footer, rect);
    return [parent + (parent >= page ? 1 : 0), type, id, rect, order, hidden ? 'tm' : flags, text];
  });
  const host = sheet[sheet.findIndex(([, , id]) => id === 'lab-over')][0];
  footed.splice(page, 0, [host, 'view.ViewGroup', '', footer, 2, '']);
  const others: [what: string, on: Saved[]][] = [
    ['its list hides one word, the view around it the others', listed(sheet, [0, 1500, 1080, 840])],
    [
      'only an upward drag starts on its list, above a button',
      listed(saved.screens.picker, [0, 440, 1080, 900]),
    ],
    ['a button lies over the last rows of its list', footed],
  ];
  for (const [what, on] of others) {
    const { y, height } = band(screen(on), 'lab-opt-30');
    assert.deepEqual({ y, height }, PAGE_LIST, what);
  }
});

// Android also names rows below the lower edge of the page's list. Where the sheet leaves that list no room for a drag,
// such a row cannot be what the step looks for: only an option of the sheet with the same words can still come up.
test('a page row out of view does not keep the drag from an option with the same words', async () => {
  const name = 'sheet at 90 %';
  const later = scrolled(name);
  const word = optionBeside(later);
  const named = (page: Saved[], row: string) =>
    page.map((node) => (node[6] === row ? ([...node.slice(0, 6), word] as Saved) : node));
  const plan = `1. Scroll down until "${word}"\n`;
  const { outcome, failure, bands } = await walked(named(saved.screens[name], 'Row 7'), plan, {
    later: [[1_100, named(later, 'Row 7')]],
  });
  assert.equal(outcome, 'pass', failure);
  assert.deepEqual(bands, [PAGE_LIST, PAGE_LIST]);
  // The page's list shows this row, under the sheet.
  const under = await walked(named(saved.screens[name], 'Row 4'), plan);
  assert.equal(under.outcome, 'fail');
  assert.match(under.failure, /a view over the list hides its words/);
  assert.equal(under.drags, 0);
});

test('a page row out of view is still brought by drags beside a half-open sheet', async () => {
  const { bands } = await walked('sheet at 55 %', '1. Scroll down until "Row 7"\n');
  assert.equal(bands.length, 6);
  for (const { y, height } of bands) assert.ok(y + height <= 1287, `${y}+${height}`);
});

test('a row of the page is still under a sheet with a long list', async () => {
  for (const [name, top] of SHEETS) {
    const { outcome, bands } = await walked(name, '1. Scroll down until "Row 4"\n');
    assert.equal(outcome, 'fail', name);
    for (const { y, height } of bands) assert.ok(y + height <= top, `${name}: ${y}+${height}`);
    const wait = await walked(name, '1. Wait for "Row 4" to appear\n');
    assert.match(wait.failure, /is under a view that hides it/, name);
  }
});

// Android names the page's list last on these screens too.
test('a cover keeps its room when the drag on the page would scroll no list of its own', () => {
  const picker = (change: (node: Saved) => Partial<Record<1 | 3 | 5, unknown>> | false) =>
    saved.screens.picker.map((node) => Object.assign([...node], change(node)) as Saved);
  const options = (part: Partial<Record<1 | 3, unknown>>) =>
    picker(([, , id]) => id === 'lab-over' && part);
  const beside = release({
    before: [
      { rect: UPPER },
      { rect: [0, 1900, 1080, 440], type: 'widget.ScrollView' },
      { rect: [0, 1900, 1080, 440], parent: 1 },
    ],
    hidden: [UPPER],
  });
  const pages: [what: string, page: Page, free: [top: number, bottom: number]][] = [
    ['three rows', 'cover with a header', [330, 440]],
    ['three rows under a tall header', 'cover with a tall header', [330, 330]],
    ['two options in a sheet', 'sheet with two options', [330, 1287]],
    ['a button where the drag starts', 'sheet over a high button', [330, 1287]],
    ['a sideways list', options({ 1: 'widget.HorizontalScrollView' }), [330, 440]],
    ['a list beside the drag', options({ 3: [0, 440, 400, 1900] }), [330, 440]],
    ['a list that is not on the cover', beside, [1123, HEIGHT]],
    [
      'a view over the list of the cover too',
      picker(([, , , [, y, , height], , , text]) =>
        text?.startsWith('Option') ? { 5: 'tm' } : y === 0 && height === 440 && { 3: WHOLE },
      ),
      [330, 440],
    ],
  ];
  for (const [what, page, [top, bottom]] of pages) {
    const { y, height } = band(screen(page), 'lab-opt-30');
    assert.ok(y >= top && y + height <= bottom, `${what}: ${y}+${height}`);
    const bare = band(screen(page, 'none'), 'lab-opt-30');
    assert.ok(bare.y <= 330 && bare.height >= PAGE_LIST.height, `${what}, no picture`);
  }
});

// A sideways drag moves a list of its own inside the page's list.
test('a Scroll right until neither drags on a hidden list nor passes on a chip under the cover', async () => {
  const chips: Rect = [0, 900, 1080, 420];
  for (const rect of [WHOLE, chips])
    for (const id of ['chip-12', 'chip-8']) {
      const under = release({ before: [{ rect }], hidden: [rect] }, 'sideways list');
      const plan = `1. Scroll right until "${id}"\n`;
      const at = `${id} under ${rect}`;
      const { outcome, failure, drags } = await walked(under, plan);
      assert.equal(outcome, 'fail', at);
      assert.match(failure, /is covered/, at);
      assert.match(failure, /a view over the list hides its words/, at);
      assert.equal(drags, 0, at);
      const open = await walked(under, plan, { shown: 'shown' });
      assert.equal(open.outcome, id === 'chip-8' ? 'pass' : 'fail', `${at}: ${open.failure}`);
      assert.equal(open.drags, id === 'chip-8' ? 0 : 6, at);
    }
});

test('a Scroll right until goes on once the cover is gone', async () => {
  const under = release({ before: [{ rect: WHOLE }], hidden: [WHOLE] }, 'sideways list');
  const { outcome, failure, drags, elapsed } = await walked(
    under,
    '1. Scroll right until "chip-8"\n',
    { later: [[3_000, release({}, 'sideways list')]] },
  );
  assert.deepEqual([outcome, drags], ['pass', 0], failure);
  assert.ok(elapsed >= 3_000, `passed after ${elapsed} ms, under the cover`);
});

test('a quoted Wait and a check fail for a row under a cover and pass for one that shows', async () => {
  for (const name of [...COVERS, ...OPEN]) {
    const { text } = rowAt(name, 1170);
    const expected = COVERS.includes(name) ? 'fail' : 'pass';
    const wait = await walked(name, `1. Wait for "${text}" to appear\n`);
    assert.equal(wait.outcome, expected, `Wait, ${name}: ${wait.failure}`);
    const check = await walked(name, `✓ "${text}"\n`);
    assert.equal(check.outcome, expected, `check, ${name}: ${check.failure}`);
  }
});

test('a Wait and a check fail for a row under a cover listed after the list', async () => {
  const page = release({ after: [WHOLE], hidden: [WHOLE] });
  const [, ...quoted] = PLANS(rowAt(page, 1170));
  for (const [line, plan] of quoted) {
    const { outcome, failure } = await walked(page, plan);
    assert.equal(outcome, 'fail', line);
    assert.match(failure, /is under a view that hides it/, line);
    const open = await walked(page, plan, { shown: 'shown' });
    assert.equal(open.outcome, 'pass', `${line}, shown through: ${open.failure}`);
    const unread = await walked(page, plan, { missed: 'picture-failed' });
    assert.equal(unread.outcome, 'pass', `${line}, without paint: ${unread.failure}`);
  }
});

// The other ways a quoted Wait finds its target: by testID, by an input Android reports as not visible in place, and by
// a card longer than the screen, whose middle is not in view.
test('a quoted Wait fails under a cover whichever way it finds its target', async () => {
  const name = 'release cover';
  const { id } = rowAt(name, 1170);
  const page = saved.screens[name];
  const row = page.findIndex(([, , testID]) => testID === id);
  const input: Saved = [page[row][0], 'widget.EditText', 'code', page[row][3], 30, 'h'];
  const sheet: Rect = [0, 1200, 1080, HEIGHT - 1200];
  const under = release({ before: [{ rect: sheet }], hidden: [sheet] });
  const content = under.findIndex(([, , testID]) => testID === 'lab-list') + 1;
  const card: Saved = [content, 'view.ViewGroup', 'card', [0, 900, 1080, 3100], 1, ''];
  for (const [way, on, target] of [
    ['testID', page, id],
    ['hidden input', [...page, input], 'code'],
    ['long card', [...under, card], 'card'],
  ] as const) {
    const plan = `1. Wait for "${target}" to appear\n`;
    const open = await walked([...on], plan, { shown: 'shown' });
    assert.equal(open.outcome, 'pass', `${way}, shown through: ${open.failure}`);
    assert.equal((await walked([...on], plan)).outcome, 'fail', way);
  }
});

test('a row that shows through an empty container passes a quoted Wait and a check', async () => {
  const { text } = rowAt('release cover', 1170);
  for (const plan of [`1. Wait for "${text}" to appear\n`, `✓ "${text}"\n`]) {
    const { outcome, failure } = await walked('release cover', plan, { shown: 'shown' });
    assert.equal(outcome, 'pass', failure);
  }
});

// A row under a cover is still there: its absence must not be read from the picture.
test('a check that a row is not on screen fails under a cover with and without its paint', async () => {
  const { text } = rowAt('release cover', 1170);
  const plan = `1. Wait for "lab-list"\n✓ "${text}" is not on screen\n`;
  for (const always of [false, true]) {
    const { outcome, failure } = await walked('release cover', plan, { always });
    assert.equal(outcome, 'fail', failure);
    assert.match(failure, /"step":2/);
  }
});

const UNCOVERED = release({});

test('a cover that leaves within the time of the line passes it, with no drag on the cover', async () => {
  for (const [line, plan] of PLANS(rowAt('release cover', 1170))) {
    const { outcome, failure, drags, elapsed, hidden } = await walked('release cover', plan, {
      later: [[3_000, UNCOVERED]],
    });
    assert.equal(outcome, 'pass', `${line}: ${failure}`);
    assert.equal(drags, 0, line);
    assert.ok(elapsed >= 3_000, `${line} answered after ${elapsed} ms, under the cover`);
    assert.equal(hidden.length, 1, line);
  }
});

test('a cover that stays fails the line once its 15 seconds are over', async () => {
  for (const [line, plan] of PLANS(rowAt('release cover', 1170))) {
    const { outcome, drags, elapsed, hidden } = await walked('release cover', plan);
    assert.equal(outcome, 'fail', line);
    assert.equal(drags, 0, line);
    assert.ok(elapsed >= 14_000 && elapsed < 17_000, `${line} took ${elapsed} ms`);
    assert.equal(hidden.length, 1, line);
    assert.equal(hidden[0].line, 1, line);
    assert.ok(hidden[0].reads > 10 && hidden[0].reads <= 30, `${line}: ${hidden[0].reads} reads`);
    assert.ok(hidden[0].ms > 13_000 && hidden[0].ms <= elapsed, `${line}: ${hidden[0].ms} ms`);
  }
});

test('waiting for a cover to leave uses none of the drags', async () => {
  const { draggedAt } = await walked('release cover', '1. Scroll down until "row-59"\n', {
    later: [[3_000, UNCOVERED]],
  });
  assert.equal(draggedAt.length, 6);
  assert.ok(draggedAt[0] >= 3_000, `a drag after ${draggedAt[0]} ms, on the cover`);
});

test('the 15 seconds are the total of a step, also when a cover comes back', async () => {
  const { outcome, elapsed } = await walked('release cover', '1. Scroll down until "row-59"\n', {
    later: [
      [8_000, UNCOVERED],
      [8_700, 'release cover'],
    ],
  });
  assert.equal(outcome, 'fail');
  assert.ok(elapsed >= 15_000 && elapsed < 20_000, `took ${elapsed} ms`);
});

test('the failure names the view over the list', async () => {
  const [scroll, wait, check] = PLANS(rowAt('release cover', 1170));
  assert.match(
    (await walked('release cover', scroll[1])).failure,
    /a view over the list hides its words/,
  );
  for (const [line, plan] of [wait, check])
    assert.match(
      (await walked('release cover', plan)).failure,
      /is under a view that hides it/,
      line,
    );
});

test('a strict run with a runtime input asks for no picture, answers as today and says so once', async () => {
  for (const [line, plan] of PLANS(rowAt('release cover', 1170))) {
    const inputs = new RunInputs({ FIXTURE: 'canary 4821' }, ['FIXTURE']);
    const got = await walked('release cover', plan, { inputs, policy: 'strict' });
    assert.equal(got.outcome, 'pass', `${line}: ${got.failure}`);
    assert.equal(got.asked, 0, line);
    assert.deepEqual(got.unjudged, ['cover-unjudged {"line":1,"reason":"runtime-input"}'], line);
  }
});

const withPin = (page: Page): Saved[] => {
  const nodes = typeof page === 'string' ? saved.screens[page] : page;
  const host = nodes.find(([, , id]) => id === 'lab-list')![0];
  return [...nodes, [host, 'widget.EditText', 'pin', [66, 60, 948, 90], 30, 'x']];
};

test('paint is dropped when the read that brought it shows a secure field', async () => {
  for (const [line, plan] of PLANS(rowAt('release cover', 1170))) {
    const got = await walked('release cover', plan, { meanwhile: withPin('release cover') });
    assert.equal(got.outcome, 'pass', `${line}: ${got.failure}`);
    assert.equal(got.asked, 1, line);
  }
});

test('pictures withheld during the step keep the hidden answer while the view is listed', async () => {
  for (const [line, plan] of PLANS(rowAt('release cover', 1170))) {
    const kept = await walked('release cover', plan, {
      later: [[1_500, withPin('release cover')]],
    });
    assert.equal(kept.outcome, 'fail', line);
    assert.ok(kept.asked >= 2 && kept.asked <= 4, `${line} asked ${kept.asked} times`);
    const gone = await walked('release cover', plan, {
      later: [
        [1_500, withPin('release cover')],
        [4_000, withPin(UNCOVERED)],
      ],
    });
    assert.equal(gone.outcome, 'pass', `${line}: ${gone.failure}`);
    assert.ok(gone.elapsed >= 4_000, `${line} answered after ${gone.elapsed} ms, under the cover`);
  }
});

test('a screen without a view in doubt is never asked for its paint', async () => {
  const oneWord: Rect = [0, 946, 1080, 264];
  const otherRows: Rect = [0, 1474, 1080, 528];
  for (const [line, plan] of PLANS(rowAt('plain', 1170))) {
    const { outcome, failure, asked } = await walked('plain', plan);
    assert.equal(outcome, 'pass', failure);
    assert.equal(asked, 0, line);
  }
  for (const [line, plan] of PLANS(rowAt(UNCOVERED, 1170))) {
    const small = await walked(release({ before: [{ rect: oneWord }] }), plan);
    assert.deepEqual([small.outcome, small.asked], ['pass', 0], `${line}, a view over one word`);
    if (line === 'Scroll until') continue;
    const beside = await walked(release({ before: [{ rect: otherRows }] }), plan);
    assert.deepEqual(
      [beside.outcome, beside.asked],
      ['pass', 0],
      `${line}, a view over other rows`,
    );
  }
});

// The runner gives no answer for a word in the last 48 dp, where the navigation handle paints over the app without a
// window of its own. Row 30 of the plain page lies there, Row 29 above it.
test('a word in the bottom strip never puts a view in doubt', async () => {
  const from = (top: number): Saved[] => [
    ...saved.screens.plain,
    [
      saved.screens.plain.find(([, , id]) => id === 'lab-list')![0],
      'view.ViewGroup',
      '',
      [0, top, 1080, HEIGHT - top],
      30,
      '',
    ],
  ];
  const plan = '1. Wait for "Row 29" to appear\n';
  const one = await walked(from(1_850), plan);
  assert.deepEqual([one.outcome, one.asked], ['pass', 0], one.failure);
  const two = await walked(from(1_586), plan);
  assert.equal(two.outcome, 'pass', two.failure);
  assert.ok(two.asked > 0, 'a view over two words above the strip was not looked at');
});

test('a row in the bottom strip is judged by the view over it', async () => {
  for (const [name, row, expected] of [
    ['cover, layer first', 'Row 8', 'fail'],
    ['background', 'Row 29', 'pass'],
    ['plain', 'Row 30', 'pass'],
  ] as const)
    for (const plan of [`1. Wait for "${row}" to appear\n`, `✓ "${row}"\n`]) {
      const { outcome, failure } = await walked(name, plan);
      assert.equal(outcome, expected, `${name}, ${row}: ${failure}`);
    }
});

test('a painted word in the bottom strip clears the view over it, and its own row passes', async () => {
  const low = (last: 'p' | ''): Saved[] => {
    const paint: Record<string, string> = { 'Row 28': 'tm', 'Row 29': 'tm', 'Row 30': `t${last}` };
    const page = saved.screens.plain.map((node): Saved => {
      const paints = paint[node[6] ?? ''];
      return paints ? (node.with(5, paints) as Saved) : node;
    });
    const host = page.find(([, , id]) => id === 'lab-list')![0];
    return [...page, [host, 'view.ViewGroup', '', [0, 1_586, 1080, HEIGHT - 1_586], 30, '']];
  };
  for (const row of ['Row 28', 'Row 30'])
    for (const plan of [`1. Wait for "${row}" to appear\n`, `✓ "${row}"\n`]) {
      const clear = await walked(low('p'), plan);
      assert.equal(clear.outcome, 'pass', `${row}: ${clear.failure}`);
      assert.ok(clear.asked > 0, `${row}: the view was not looked at`);
      const unread = await walked(low(''), plan);
      assert.equal(unread.outcome, 'fail', `${row}, with no answer for the strip`);
    }
});

test('two reads that bring no paint end the asking, and the answer is as it was', async () => {
  for (const [reason, options] of [
    ['time', { costs: [20_000] }],
    ['picture-failed', { missed: 'picture-failed' }],
    ['moved', { missed: 'moved' }],
    ['bar-place-unknown', { missed: 'bar-place-unknown' }],
  ] as const) {
    for (const [line, plan] of PLANS(rowAt('release cover', 1170))) {
      const got = await walked('release cover', plan, options as Walk);
      assert.equal(got.outcome, 'pass', `${line}, ${reason}: ${got.failure}`);
      assert.equal(got.asked, 2, `${line}, ${reason}`);
      assert.ok(got.elapsed < 8_000, `${line}, ${reason} took ${got.elapsed} ms`);
      assert.deepEqual(got.unjudged, [`cover-unjudged {"line":1,"reason":"${reason}"}`], line);
    }
    const far = await walked(
      'cover, layer first',
      '1. Scroll down until "row-59"\n',
      options as Walk,
    );
    assert.deepEqual([far.outcome, far.drags, far.asked], ['fail', 6, 2], reason);
  }
});

test('a cut read does not end a Wait for a visible row', async () => {
  const { text } = rowAt('release cover', 1170);
  const short = await walked('release cover', `1. Wait for "${text}" within 2 s\n`, {
    shown: 'shown',
    costs: [20_000],
  });
  assert.equal(short.outcome, 'pass', short.failure);
  assert.equal(short.asked, 1);
  const second = await walked('release cover', `1. Wait for "${text}" to appear\n`, {
    shown: 'shown',
    costs: [20_000, 100],
  });
  assert.deepEqual([second.outcome, second.asked, second.unjudged], ['pass', 2, []]);
});

test('a Wait whose last read is cut keeps the hidden answer', async () => {
  const { text } = rowAt('release cover', 1170);
  const { outcome, failure, asked } = await walked(
    'release cover',
    `1. Wait for "${text}" to appear\n`,
    { costs: [100, 100, 20_000] },
  );
  assert.equal(outcome, 'fail');
  assert.match(failure, /is under a view that hides it/);
  assert.equal(asked, 4);
});

test('one judged read never fails a step', async () => {
  const { text } = rowAt('release cover', 1170);
  const plan = `1. Wait for "${text}" within 1 s\n`;
  const single = await walked('release cover', plan, { costs: [850, 20_000] });
  assert.equal(single.outcome, 'pass', single.failure);
  assert.equal(single.asked, 2);
  assert.deepEqual(single.unjudged, ['cover-unjudged {"line":1,"reason":"time"}']);
  assert.ok(single.elapsed <= 4_500, `took ${single.elapsed} ms`);
  const agreed = await walked('release cover', plan, { costs: [850, 100] });
  assert.equal(agreed.outcome, 'fail');
  assert.equal(agreed.asked, 2);
  assert.ok(agreed.elapsed >= 1_500, `the second look came after ${agreed.elapsed - 1_000} ms`);
  const left = await walked('release cover', plan, {
    costs: [850, 100],
    later: [[1_200, UNCOVERED]],
  });
  assert.equal(left.outcome, 'pass', left.failure);
});

test('a runner that cannot read the paint of a list is rebuilt before it reads a screen', () => {
  assert.deepEqual(
    classifyAndroidHealth({
      protocolVersion: RUNNER_PROTOCOL_VERSION,
      commands: [...REQUIRED_ANDROID_COMMANDS],
      capabilities: REQUIRED_ANDROID_FEATURES.filter((name) => name !== 'QA_TEXT_PAINT_V1'),
    }),
    { compatible: false, reason: 'missing-features', missing: ['QA_TEXT_PAINT_V1'] },
  );
});

import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CaptureDeadline } from '../../../dist/qa/capture.js';
import type { Ledger, LedgerRow } from '../../../dist/qa/ledger.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import {
  NativeSnapshotIncomplete,
  PrivateInputCaptureError,
} from '../../../dist/qa/private-input.js';
import type { Screen } from '../../../dist/qa/screen.js';
import type { PixelCrop } from '../../../dist/qa/tap-pixels.js';
import type { ReadLine } from '../../../dist/qa/text-reader.js';
import { runPlan, type WalkerDeps } from '../../../dist/qa/walker.js';
import {
  drawnCapture,
  drawnScreenshot,
  recordedRead,
  underTheDots,
  withKeyboard,
  type DrawnCapture,
  type JoinArgs,
} from './drawn-text-captures.ts';
import { scriptedJudge } from './judgment-fixtures.ts';

// Intent: the approved drawn-text plan. On iOS a literal check that passed on the accessibility tree fails when
// its screenshot, read twice more, draws the text cut off with an ellipsis. Every other outcome keeps the pass
// and names one fixed cause, and what was read is never written anywhere.

const POLICY = 'Add your policy number';
const WHOLE = 'Save your policy number';
const CUT_REASON =
  'TEXT_CUT: "Add your policy number" is on screen but drawn cut off: 14 of its 19 characters are drawn, ending in an ellipsis';

interface Shown {
  capture: DrawnCapture;
  edit?: (args: JoinArgs) => void;
}

interface App {
  deps: WalkerDeps;
  captures: { typography: boolean }[];
  crops: PixelCrop[];
  shots: string[];
  decoded: string[];
  waits: number[];
  rows: LedgerRow[];
  notes: string[];
}

// Read n shows `shown[n]`, the last one from then on; a screenshot shows the newest read.
function app(
  shown: Shown[],
  options: {
    read?: (crop: PixelCrop) => Promise<ReadLine[] | 'timeout' | 'failed'>;
    ready?: boolean;
    state?: 'ready' | 'unavailable';
    onCapture?: (index: number) => void;
    extra?: Partial<WalkerDeps>;
  } = {},
): App {
  const captures: App['captures'] = [];
  const crops: PixelCrop[] = [];
  const shots: string[] = [];
  const decoded: string[] = [];
  const waits: number[] = [];
  const rows: LedgerRow[] = [];
  const notes: string[] = [];
  const pictures = new Map<string, DrawnCapture>();
  let time = 0;
  let current: Shown = shown[0];
  const unused = async (): Promise<never> => assert.fail('a check sends nothing');
  const deps: WalkerDeps = {
    platform: 'ios',
    judge: scriptedJudge(() => assert.fail('a literal check never asks Jev')),
    async captureScreen(request): Promise<Screen> {
      time += 100;
      const index = captures.length;
      captures.push({ typography: request?.typography === true });
      current = shown[Math.min(index, shown.length - 1)];
      options.onCapture?.(index);
      return drawnCapture(current.capture, current.edit);
    },
    press: unused,
    fill: unused,
    scroll: unused,
    back: unused,
    dialog: unused,
    async screenshot(name) {
      shots.push(name);
      pictures.set(name, current.capture);
      return name;
    },
    drawnText: {
      reader: {
        state: () => options.state ?? 'ready',
        async ready(ms) {
          waits.push(ms);
          return options.ready ?? true;
        },
        async read(crop) {
          crops.push(crop as PixelCrop);
          return options.read ? options.read(crop as PixelCrop) : recordedRead(crop as PixelCrop);
        },
      },
      async stepShot(name) {
        decoded.push(name);
        return drawnScreenshot(pictures.get(name)!);
      },
    },
    note: (line) => notes.push(line),
    now: () => time,
    async sleep(ms) {
      time += ms;
    },
    row: (row) => rows.push(row),
    ...options.extra,
  };
  return { deps, captures, crops, shots, decoded, waits, rows, notes };
}

const check = async (literal: string, device: App): Promise<Ledger> =>
  (await runPlan(parsePlan(`✓ "${literal}"`).blocks!, device.deps)) as Ledger;

const typographyReads = (device: App): number =>
  device.captures.filter(({ typography }) => typography).length;

function assertCut(ledger: Ledger, device: App): void {
  assert.equal(ledger.verdict, 'FAIL');
  const row = ledger.steps.at(-1)!;
  assert.equal(row.outcome, 'fail');
  assert.equal(row.reason, CUT_REASON);
  assert.equal(row.drawnText, 'cut');
  assert.equal(ledger.failure?.kind, 'step');
  assert.equal(ledger.failure?.subreason, 'text-cut');
  assert.equal(
    ledger.failure?.suggestion,
    'If the app cuts this text on purpose, check the part it draws: ✓ "Add your policy n"',
  );
  assert.deepEqual(ledger.drawnText, { whole: 0, cut: 1, unread: 0, notRun: 0 });
  assert.equal(typographyReads(device), 2, 'a cut is confirmed by two more reads');
  assert.equal(device.shots.length, 3);
  assert.equal(ledger.failure?.screenshot, device.shots[2], 'the picture of the last read');
  assert.equal(device.rows.at(-1)?.drawnText, 'cut', 'the streamed row carries the outcome');
}

function assertPassed(ledger: Ledger, drawn: Pick<LedgerRow, 'drawnText' | 'drawnCause'>): void {
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  const row = ledger.steps.at(-1)!;
  assert.equal(row.outcome, 'pass');
  assert.deepEqual(
    { drawnText: row.drawnText, drawnCause: row.drawnCause },
    {
      drawnCause: undefined,
      ...drawn,
    },
  );
}

// R2.1 · fails on: a check that trusts the accessibility tree alone
test('a literal drawn with an ellipsis fails its check', async () => {
  const device = app([{ capture: 'narrow' }]);
  assertCut(await check(POLICY, device), device);
});

// Intent: AI-799 · fails on: a listed text that turns the check off, or a suggestion that quotes the drawn half of it.
test('a listed literal drawn cut off still fails, and its suggestion quotes nothing', async () => {
  const device = app([{ capture: 'narrow' }]);
  const privacy = new ObservedPrivacy();
  privacy.listTexts([POLICY]);
  device.deps.privacy = privacy;
  const ledger = await check(POLICY, device);
  assert.equal(ledger.verdict, 'FAIL');
  assert.equal(ledger.failure?.subreason, 'text-cut');
  assert.equal(ledger.steps.at(-1)?.drawnText, 'cut');
  assert.equal(
    ledger.failure?.suggestion,
    'If the app cuts this text on purpose, check a part the screen draws in full.',
  );
  assert.doesNotMatch(JSON.stringify(ledger), /add your policy/i);
});

// R2.13 · fails on: a tie to React's text that needs every Text on the screen measured
test('a Text measured at zero size elsewhere does not turn the check off', async () => {
  const device = app([{ capture: 'zero-size-text' }]);
  assertCut(await check(POLICY, device), device);
});

// R2.3 · fails on: a first read that looks for dots only at the end of the last line
for (const [shape, literal] of [
  [
    'a middle',
    'Alpha policy start and plenty of middle words that leave this row before omega policy end',
  ],
  [
    'a two-line',
    'Second line policy paragraph starts on the left and keeps writing across the full width so the second line cannot hold every remaining word and the unread tail stays off this row',
  ],
])
  test(`${shape} ellipsis fails its check`, async () => {
    const ledger = await check(literal, app([{ capture: 'narrow' }]));
    assert.equal(ledger.verdict, 'FAIL');
    assert.equal(ledger.failure?.subreason, 'text-cut');
    assert.equal(ledger.steps.at(-1)?.drawnText, 'cut');
  });

// R2.2, R2.6, R2.7, G2.1 · fails on: a pass that costs a confirming read, or whole or clipped text read as cut
for (const [what, literal, drawn] of [
  ['clipped without an ellipsis', 'Number', { drawnText: 'unread', drawnCause: 'not-read' }],
  ['drawn as letter tops', 'Letter tops', { drawnText: 'unread', drawnCause: 'not-read' }],
  [
    'an authored label longer than its text',
    'Continue to payment',
    { drawnText: 'unread', drawnCause: 'not-read' },
  ],
  ['drawn whole', WHOLE, { drawnText: 'whole' }],
  ['the drawn beginning of a cut text', 'Add your', { drawnText: 'whole' }],
  ['drawn in capitals', 'RENEWAL DRAFT', { drawnText: 'whole' }],
  ['whole with a symbol', 'Add to cart →', { drawnText: 'whole' }],
  ['whole with an authored ellipsis', 'Loading…', { drawnText: 'whole' }],
  [
    'whole with an emoji nobody reads',
    'Welcome back 👋',
    { drawnText: 'unread', drawnCause: 'not-read' },
  ],
] as const)
  test(`text ${what} keeps its pass at one read`, async () => {
    const device = app([{ capture: 'narrow' }]);
    const ledger = await check(literal, device);
    assertPassed(ledger, drawn);
    assert.equal(device.captures.length, 1, 'no confirming capture');
    assert.equal(typographyReads(device), 0);
    assert.equal(device.crops.length, 1);
    assert.deepEqual(device.decoded, [device.shots[0]], 'the screenshot is decoded once');
    assert.equal(ledger.steps.at(-1)?.screenshot, device.shots[0]);
  });

// Intent: while the iOS keyboard is open, a cut text above it fails and a whole one keeps its pass.
// fails on: a check that stops at the second window iOS lists for the keyboard
test('a literal cut off above the open keyboard fails its check', async () => {
  const device = app([{ capture: 'narrow', edit: withKeyboard }]);
  assertCut(await check(POLICY, device), device);
});

// fails on: a whole text above the keyboard that cannot be tied to its text block, or one early cut read failing it
test('a text the confirming read shows whole above the open keyboard passes', async () => {
  const device = app([
    { capture: 'narrow', edit: withKeyboard },
    { capture: 'wide', edit: withKeyboard },
  ]);
  assertPassed(await check(POLICY, device), { drawnText: 'whole' });
  assert.equal(typographyReads(device), 1);
});

// fails on: a menu icon's dots beside a whole text taken for the system's ellipsis above the keyboard
// A plan cannot quote the recorded text that holds a line break.
for (const { text, drawn, rect, lines } of underTheDots.filter(({ text }) => !text.includes('\n')))
  test(`above the open keyboard, beside dots, ${rect.height.toFixed()} high, drawn ${drawn}: ${JSON.stringify(text)}`, async () => {
    const place = { x: 16, y: 132, width: rect.width, height: rect.height };
    const edit = (args: JoinArgs) => {
      withKeyboard(args);
      const button = args.nodes.find(({ identifier }) => identifier === 'cut-text-ellipsis')!;
      Object.assign(button, { label: text, rect: place });
      const own = args.reactHostEvidence.typography!.nodes[46];
      Object.assign(own, { rect: { ...place }, text: { ...own.text, content: text } });
    };
    const device = app([{ capture: 'narrow', edit }], { read: async () => lines });
    const ledger = await check(text, device);
    assert.ok(typographyReads(device) > 0, 'the first read was not enough');
    if (drawn === 'cut') assert.equal(ledger.failure?.subreason, 'text-cut');
    else assertPassed(ledger, { drawnText: 'unread', drawnCause: 'not-a-cut' });
  });

// R2.5 · fails on: one cut read deciding the check
test('text cut in one read and whole in the next keeps its pass', async () => {
  const device = app([{ capture: 'narrow' }, { capture: 'narrow' }, { capture: 'wide' }]);
  const ledger = await check(POLICY, device);
  assertPassed(ledger, { drawnText: 'whole' });
  assert.equal(typographyReads(device), 2);
  assert.equal(ledger.steps.at(-1)?.screenshot, device.shots[0], 'the check keeps its picture');
});

const withCopy = ({ nodes }: JoinArgs) => {
  nodes.push({
    ...nodes[12],
    ref: '@copy',
    index: nodes.length,
    identifier: 'copy',
    rect: { x: 16, y: 700, width: 160, height: 24 },
  });
};

// R2.9 · fails on: one cut carrier speaking for another that nothing describes
test('a second carrier without its own text block keeps the pass', async () => {
  const ledger = await check(POLICY, app([{ capture: 'narrow', edit: withCopy }]));
  assertPassed(ledger, { drawnText: 'unread', drawnCause: 'no-text-facts' });
});

// R2.10 · fails on: a confirming read whose failure refuses or fails the check, or, by the privacy choice made in
// the change's review, screenshots or video kept after a read that could not rule out a private input
for (const [what, error, cause, privacyUnknown] of [
  ['runs out of time', () => new CaptureDeadline(), 'budget', false],
  ['is incomplete', () => new NativeSnapshotIncomplete(3, ['timeout']), 'screen-changed', true],
  ['cannot tell private inputs', () => new PrivateInputCaptureError(), 'screen-changed', true],
  ['throws', () => new Error('synthetic render failure'), 'screen-changed', false],
] as const)
  test(`a confirming capture that ${what} keeps the pass and the walk`, async () => {
    const device = app([{ capture: 'narrow' }], {
      onCapture: (index) => {
        if (index === 1) throw error();
      },
    });
    const ledger = (await runPlan(
      parsePlan(`✓ "${POLICY}"\n✓ "${WHOLE}"`).blocks!,
      device.deps,
    )) as Ledger;
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    assert.deepEqual(
      ledger.steps.map(({ drawnText, drawnCause }) => [drawnText, drawnCause]),
      [
        ['unread', cause],
        privacyUnknown ? ['not-run', 'screenshot-withheld'] : ['whole', undefined],
      ],
    );
    assert.deepEqual(ledger.drawnText, {
      whole: privacyUnknown ? 0 : 1,
      cut: 0,
      unread: 1,
      notRun: privacyUnknown ? 1 : 0,
      causes: { [cause]: 1, ...(privacyUnknown ? { 'screenshot-withheld': 1 } : {}) },
    });
    assert.equal(device.shots.length, privacyUnknown ? 1 : 2);
    assert.equal(ledger.videoPublication === 'unknown', privacyUnknown);
  });

// R2.11 · fails on: recognised text in a row, failure, note or streamed row
test('recognised text never leaves the walker', async () => {
  const marker = 'Zebra quartz';
  const read = async (crop: PixelCrop): Promise<ReadLine[]> => [
    ...recordedRead(crop),
    {
      text: `${marker}..`,
      confidence: 1,
      box: { x: 0.4, y: 0.4, width: 0.1, height: 0.1 },
    },
  ];
  for (const literal of [POLICY, WHOLE, 'Number']) {
    const device = app([{ capture: 'narrow' }], { read });
    const ledger = await check(literal, device);
    assert.ok(device.crops.length > 0, 'the reader returned the marker');
    const written = JSON.stringify({ ledger, rows: device.rows, notes: device.notes });
    assert.ok(!written.includes('Zebra') && !written.includes('quartz'), literal);
  }
});

// R2.14 · fails on: a cut judged without a measured rectangle for the literal's own Text
test('a literal whose own Text has no width keeps its pass', async () => {
  const edit = ({ reactHostEvidence }: JoinArgs) => {
    reactHostEvidence.typography!.nodes[46].rect!.width = 0;
  };
  const ledger = await check(POLICY, app([{ capture: 'narrow', edit }]));
  assertPassed(ledger, { drawnText: 'unread', drawnCause: 'no-text-facts' });
});

const secureField = ({ nodes }: JoinArgs) => {
  nodes.push({
    ...nodes[12],
    ref: '@secret',
    index: nodes.length,
    type: 'SecureTextField',
    label: 'Passcode',
    identifier: 'passcode',
    rect: { x: 16, y: 720, width: 160, height: 24 },
  });
};

// G2.4 · fails on: a reader that sees pixels the run withholds, on that check or a later one
for (const videoPolicy of ['strict', 'undeclared'] as const)
  test(`nothing is read once a ${videoPolicy} run withholds its screenshots`, async () => {
    const device = app([{ capture: 'narrow', edit: secureField }, { capture: 'narrow' }], {
      extra: { videoPolicy },
    });
    const ledger = (await runPlan(
      parsePlan(`✓ "${WHOLE}"\n✓ "${POLICY}"`).blocks!,
      device.deps,
    )) as Ledger;
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    for (const row of ledger.steps) {
      assert.equal(row.drawnText, 'not-run');
      assert.equal(row.drawnCause, 'screenshot-withheld');
      assert.equal(row.screenshotWithheld, 'secure-field');
    }
    assert.equal(device.crops.length, 0);
    assert.equal(device.decoded.length, 0);
  });

// G2.4b · fails on: a non-strict run that stays off after the login that hid its screenshots
test('a non-strict run reads drawn text again once its private window has closed', async () => {
  const extra = { videoPolicy: 'non-strict', privacy: new ObservedPrivacy() } as const;
  const wall = app([{ capture: 'narrow', edit: secureField }], { extra });
  assertPassed(await check(WHOLE, wall), {
    drawnText: 'not-run',
    drawnCause: 'screenshot-withheld',
  });
  assert.equal(wall.crops.length, 0);
  // What the walker does when a login has passed: observe the home screen, then start its media window.
  extra.privacy.observe(drawnCapture('narrow'));
  extra.privacy.startWindow();
  const home = app([{ capture: 'narrow' }], { extra });
  assertPassed(await check(WHOLE, home), { drawnText: 'whole' });
});

// G2.4c · fails on: a confirming screenshot of a screen that turned private
test('a private input in the confirming read stops the check before its screenshot', async () => {
  const device = app([{ capture: 'narrow' }, { capture: 'narrow', edit: secureField }], {
    extra: { videoPolicy: 'strict' },
  });
  const ledger = await check(POLICY, device);
  assertPassed(ledger, { drawnText: 'not-run', drawnCause: 'screenshot-withheld' });
  assert.equal(device.shots.length, 1);
  assert.equal(ledger.steps.at(-1)?.screenshot, device.shots[0]);
  assert.equal(ledger.steps.at(-1)?.screenshotWithheld, undefined);
});

// G2.5, G2.6 · fails on: a check that runs where the run has no reader
for (const [platform, off] of [
  ['ios', 'installed-app'],
  ['ios', 'reader-missing'],
  ['android', 'platform'],
] as const)
  test(`a run without a reader says ${off} and keeps its pass`, async () => {
    const device = app([{ capture: 'narrow' }], { extra: { platform, drawnText: { off } } });
    assertPassed(await check(POLICY, device), { drawnText: 'not-run', drawnCause: off });
    assert.equal(device.captures.length, 1);
  });

// G2.7 · fails on: a wait for the reader that outlasts the walk
test('a check waits for the reader within the walk and passes without it', async () => {
  const patient = app([{ capture: 'narrow' }], { ready: false });
  assertPassed(await check(POLICY, patient), {
    drawnText: 'not-run',
    drawnCause: 'reader-not-ready',
  });
  assert.deepEqual(patient.waits, [60_000]);
  const hurried = app([{ capture: 'narrow' }], { ready: false, extra: { walkDeadlineMs: 30_100 } });
  await check(POLICY, hurried);
  assert.deepEqual(hurried.waits, [30_000], 'the capture took the first 100 ms');
  const broken = app([{ capture: 'narrow' }], { state: 'unavailable' });
  assertPassed(await check(POLICY, broken), {
    drawnText: 'not-run',
    drawnCause: 'reader-unavailable',
  });
  assert.equal(broken.waits.length, 0);
});

for (const [read, cause] of [
  ['timeout', 'reader-timeout'],
  ['failed', 'reader-failed'],
] as const)
  test(`a read that ends as ${read} keeps the pass and is counted as ${cause}`, async () => {
    const device = app([{ capture: 'narrow' }], { read: async () => read });
    const ledger = await check(POLICY, device);
    assertPassed(ledger, { drawnText: 'unread', drawnCause: cause });
    assert.deepEqual(ledger.drawnText?.causes, { [cause]: 1 });
  });

// fails on: a reader failure hidden behind another element's cause, so the run does not say the text was not checked
test('a failed confirming read is the cause, whatever another element with the text says', async () => {
  const device: App = app([{ capture: 'narrow', edit: withCopy }], {
    read: async (crop) => (device.captures.length > 1 ? 'failed' : recordedRead(crop)),
  });
  const ledger = await check(POLICY, device);
  assertPassed(ledger, { drawnText: 'unread', drawnCause: 'reader-failed' });
});

// G2.8 · fails on: a read of pixels privacy would mask as text
for (const [what, typed, literal, cause] of [
  ['element', 'policy number', 'Add your', 'private-element'],
  ['literal', 'policy number', POLICY, 'private-literal'],
] as const)
  test(`a private ${what} is not read`, async () => {
    const device = app([{ capture: 'narrow' }], {
      extra: { videoPolicy: 'non-strict', privacy: new ObservedPrivacy([typed]) },
    });
    assertPassed(await check(literal, device), { drawnText: 'not-run', drawnCause: cause });
    assert.equal(device.crops.length, 0);
  });

const withInput = (value: string): App => {
  const privacy = new ObservedPrivacy();
  privacy.classifyInputs([value], []);
  return app([{ capture: 'narrow' }], { extra: { videoPolicy: 'non-strict', privacy } });
};

// Intent: output hides a part of a runtime input in any letter case; which texts are read stays as it was.
// Fails on: a cut text that passes because it shares letters in another case with an input, or a report that prints them
test('a text sharing letters in another case with a runtime input is read, and its failure hides them', async () => {
  const device = withInput('POLICY-4471');
  const ledger = await check(POLICY, device);
  assert.equal(ledger.verdict, 'FAIL');
  assert.equal(ledger.failure?.subreason, 'text-cut');
  assert.equal(
    ledger.steps.at(-1)?.reason,
    'TEXT_CUT: "Add your ••• number" is on screen but drawn cut off: 14 of its 19 characters are drawn, ending in an ellipsis',
  );
  assert.equal(
    ledger.failure?.suggestion,
    'If the app cuts this text on purpose, check the part it draws: ✓ "Add your ••• n"',
  );
  assert.doesNotMatch(JSON.stringify([ledger, device.rows, device.notes]), /\bpolicy\b/iu);
});

// Fails on: a read of a text holding a part as typed, or a whole runtime input in any letter case
for (const [what, value, literal, cause] of [
  ['a part as typed', 'policy-4471', POLICY, 'private-literal'],
  ['a part as typed beside it', 'policy-4471', 'Add your', 'private-element'],
  ['a whole input in another case', 'POLICY NUMBER', POLICY, 'private-literal'],
  ['a whole input in another case beside it', 'POLICY NUMBER', 'Add your', 'private-element'],
] as const)
  test(`a text with ${what} is not read`, async () => {
    const device = withInput(value);
    assertPassed(await check(literal, device), { drawnText: 'not-run', drawnCause: cause });
    assert.equal(device.crops.length, 0);
  });

// G2.9 · fails on: a cancel swallowed as one more unread check
test('a cancel during a read ends the run as cancelled', async () => {
  let cancelled = false;
  const device = app([{ capture: 'narrow' }], {
    read: async () => {
      cancelled = true;
      return 'failed';
    },
    extra: { cancelled: () => cancelled },
  });
  const result = await runPlan(parsePlan(`✓ "${POLICY}"`).blocks!, device.deps);
  const row = result.steps.at(-1)!;
  assert.equal(row.outcome, 'fail');
  assert.equal(row.reason, 'RUN_CANCELLED');
  assert.equal(row.drawnText, undefined);
  assert.equal(device.crops.length, 1, 'nothing is read after the cancel');
});

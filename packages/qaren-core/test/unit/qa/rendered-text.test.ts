import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  countedLines,
  cutWords,
  hostReads,
  judgeDrawn,
  literalCarriers,
  paddedRect,
  textHosts,
  type TextHost,
} from '../../../dist/qa/rendered-text.js';
import { applicationFrame, elementFrame, type Screen } from '../../../dist/qa/screen.js';
import { cropImage, decodePng } from '../../../dist/qa/tap-pixels.js';
import type { ReadLine } from '../../../dist/qa/text-reader.js';
import {
  drawnCapture,
  drawnScreenshot,
  ownDotsReads,
  recordedRead,
  underTheDots,
  withKeyboard,
  type DrawnCapture,
  type JoinArgs,
} from './drawn-text-captures.ts';

// Intent: the approved drawn-text plan. A literal check fails when its text is drawn cut off with an ellipsis;
// whole text, and text clipped without an ellipsis, never fails.

const POLICY = 'Add your policy number';
const TWO_LINES =
  'Second line policy paragraph starts on the left and keeps writing across the full width so the second line cannot hold every remaining word and the unread tail stays off this row';
const MIDDLE =
  'Alpha policy start and plenty of middle words that leave this row before omega policy end';
const WRAPPED =
  'Wrapped policy note stays fully drawn on three lines from its opening word through the closing word of this whole note today';

function hostsOf(screen: Screen, literal: string): TextHost[] {
  const carriers = literalCarriers(screen, literal);
  assert.equal(carriers.length, 1, 'the literal has one carrier');
  return textHosts(screen, carriers[0], literal);
}

const images = new Map<DrawnCapture, NonNullable<ReturnType<typeof decodePng>>>();
function linesOf(capture: DrawnCapture, screen: Screen, literal: string): ReadLine[] {
  if (!images.has(capture)) images.set(capture, decodePng(drawnScreenshot(capture))!);
  const frame = elementFrame(literalCarriers(screen, literal)[0])!;
  const crop = cropImage(images.get(capture)!, paddedRect(frame), applicationFrame(screen)!)!;
  return countedLines(recordedRead(crop), crop, frame);
}

function judged(literal: string, change: (lines: ReadLine[]) => ReadLine[] = (lines) => lines) {
  const screen = drawnCapture('narrow');
  const [host] = hostsOf(screen, literal);
  const lines = change(linesOf('narrow', screen, literal));
  assert.ok(lines.length > 0, 'the recording has lines to judge');
  return judgeDrawn({ content: host.content, literal, hostLines: lines, insideLines: lines });
}

// R2.3 · fails on: a rule that knows only one cut shape, or counts one line of a two-line text
test('middle and two-line ellipses are cuts with their own shapes', () => {
  assert.deepEqual(judged(MIDDLE), {
    outcome: 'cut',
    shape: 'ellipsis-middle',
    drawn: 45,
    of: 74,
    shown: 45,
  });
  assert.deepEqual(judged(TWO_LINES), {
    outcome: 'cut',
    shape: 'ellipsis-end',
    drawn: 95,
    of: 147,
    shown: 95,
  });
});

// R2.4 · fails on: a window origin taken only from the element's own parent path
test('a button without a testID is tied to its text block through the only window', () => {
  const screen = drawnCapture('narrow', (args) => {
    delete args.nodes[12].identifier;
    for (const entry of args.digest) if (entry.testID === 'cut-text-ellipsis') delete entry.testID;
    for (const host of args.reactHostEvidence.hosts)
      if (host.testID === 'cut-text-ellipsis') delete host.testID;
  });
  // Without its testID the button's label also names the container that repeats it; both hold the same text.
  const carriers = literalCarriers(screen, POLICY);
  assert.ok(carriers.some((carrier) => elementFrame(carrier)?.width === 160));
  for (const carrier of carriers) {
    assert.equal(carrier.testID, undefined);
    assert.deepEqual(textHosts(screen, carrier, POLICY), [
      { host: 46, content: POLICY, rect: { x: 16, y: 132, width: 160, height: 24 } },
    ]);
  }
});

// Intent: while the iOS keyboard is open, a cut text above it still fails its check.
// fails on: a window origin known only while iOS lists one window
test('a text above the open keyboard is tied to its text block', () => {
  assert.deepEqual(hostsOf(drawnCapture('narrow', withKeyboard), POLICY), [
    { host: 46, content: POLICY, rect: { x: 16, y: 132, width: 160, height: 24 } },
  ]);
});

// fails on: a rule that takes the frame iOS reports for the keyboard as all it draws
test('a text the drawn keyboard touches is covered', () => {
  // The keyboard is drawn from y 566 and reported from y 583.
  const readsAt = (y: number) => {
    const screen = drawnCapture('narrow', (args) => {
      withKeyboard(args);
      args.nodes.find(({ identifier }) => identifier === 'cut-text-ellipsis')!.rect!.y = y;
      args.reactHostEvidence.typography!.nodes[46].rect!.y = y;
    });
    const carrier = literalCarriers(screen, POLICY).find(
      ({ testID }) => testID === 'cut-text-ellipsis',
    )!;
    return hostReads(screen, carrier, textHosts(screen, carrier, POLICY)[0]);
  };
  const above = { x: 16, y: 542, width: 160, height: 24 };
  assert.deepEqual(readsAt(542), { whole: above, inside: above });
  assert.deepEqual(readsAt(543), { unread: 'covered' });
});

// R2.6 · fails on: a text block accepted without asking whether it holds the literal
test('an authored label longer than its text has no text block to judge', () => {
  assert.deepEqual(hostsOf(drawnCapture('narrow'), 'Continue to payment'), []);
});

test('a text block is moved into native points by its window origin', () => {
  const screen = drawnCapture('narrow', (args) => {
    const window = args.nodes[1];
    assert.equal(window.type, 'Window');
    window.rect = { x: 0, y: 10, width: 402, height: 864 };
  });
  assert.deepEqual(hostsOf(screen, POLICY)[0].rect, { x: 16, y: 142, width: 160, height: 24 });
});

// R2.8 · fails on: a cut shape without dots, or an unsure line that is ignored
test('a bare beginning and an unsure crop are never cuts', () => {
  assert.deepEqual(
    judged(WRAPPED, (lines) => lines.slice(0, 1)),
    { outcome: 'unread' },
  );
  assert.deepEqual(judged('Number'), { outcome: 'unread' });
  const [extra] = linesOf('narrow', drawnCapture('narrow'), 'Loading…');
  assert.deepEqual(
    judged(POLICY, (lines) => [...lines, { ...extra, confidence: 0.4 }]),
    { outcome: 'unread' },
  );
});

// R2.8b · fails on: a rule that asks for more than one undrawn letter
test('an ellipsis that drops one letter is a cut', () => {
  const screen = drawnCapture('narrow');
  const lines = linesOf('narrow', screen, POLICY);
  const content = 'Add your policy nu';
  assert.deepEqual(
    judgeDrawn({ content, literal: content, hostLines: lines, insideLines: lines }),
    { outcome: 'cut', shape: 'ellipsis-end', drawn: 14, of: 15, shown: 14 },
  );
});

const CUT_WITH_OWN_DOTS = 'Loading… your documents and all open invoices';
const judgedOwnDots = ({ text, lines }: (typeof ownDotsReads)[number]) =>
  judgeDrawn({ content: text, literal: text, hostLines: lines, insideLines: lines });

// fails on: a rule that takes the app's own dots, its bullets or a menu icon beside the text for the system's
// ellipsis when the reader misses an emoji, a thin letter or a short line beside them
for (const read of ownDotsReads.filter(({ text }) => text !== CUT_WITH_OWN_DOTS))
  test(`a whole text with dots of the app's is never a cut: ${JSON.stringify(read.text)}`, () => {
    assert.deepEqual(judgedOwnDots(read), { outcome: 'unread' });
  });

// fails on: a rule that lets every text with its own dots pass
test('a text cut away from its own ellipsis is still a cut', () => {
  const read = ownDotsReads.find(({ text }) => text === CUT_WITH_OWN_DOTS);
  assert.deepEqual(judgedOwnDots(read!), {
    outcome: 'cut',
    shape: 'ellipsis-end',
    drawn: 23,
    of: 39,
    shown: 25,
  });
});

// fails on: a rule that takes dots with another line of the text under them for the system's ellipsis, or one
// that takes blank room or a badge's corners under a cut for another line
for (const { text, drawn, rect, crop, lines } of underTheDots)
  test(`dots are the system's only on the text's last line: ${JSON.stringify(text)}, ${drawn}, ${rect.height.toFixed()} high`, () => {
    const counted = countedLines(lines, crop, rect);
    const { outcome } = judgeDrawn({
      content: text,
      literal: text,
      hostLines: counted,
      insideLines: counted,
    });
    assert.equal(outcome, drawn === 'cut' ? 'cut' : 'unread');
  });

test('a beginning the screen draws in full is whole beside an ellipsis', () => {
  const screen = drawnCapture('narrow');
  const lines = linesOf('narrow', screen, POLICY);
  assert.deepEqual(
    judgeDrawn({ content: POLICY, literal: 'Add your', hostLines: lines, insideLines: lines }),
    { outcome: 'whole' },
  );
});

// R2.12 · fails on: counts that include spaces, or a beginning cut at the wrong character
test('the failure names the counts and quotes the drawn beginning', () => {
  assert.deepEqual(
    cutWords(POLICY, { outcome: 'cut', shape: 'ellipsis-end', drawn: 14, of: 19, shown: 14 }),
    {
      reason:
        'TEXT_CUT: "Add your policy number" is on screen but drawn cut off: 14 of its 19 characters are drawn, ending in an ellipsis',
      suggestion:
        'If the app cuts this text on purpose, check the part it draws: ✓ "Add your policy n"',
    },
  );
  assert.deepEqual(
    cutWords('Alpha omega', {
      outcome: 'cut',
      shape: 'ellipsis-middle',
      drawn: 6,
      of: 10,
      shown: 6,
    }),
    {
      reason:
        'TEXT_CUT: "Alpha omega" is on screen but drawn cut off: 6 of its 10 characters are drawn',
      suggestion: 'If the app cuts this text on purpose, check a part the screen draws in full.',
    },
  );
});

// R2.14 · fails on: a text host taken from a read that could not measure the literal's own Text
const unusable: [string, (args: JoinArgs) => void][] = [
  [
    'its own Text has no width',
    (args) => {
      args.reactHostEvidence.typography!.nodes[46].rect!.width = 0;
    },
  ],
  [
    'the measuring pass ran to its limit',
    (args) => {
      args.reactHostEvidence.typography!.durationMs = 1000;
    },
  ],
  [
    'the host list is cut short',
    (args) => {
      args.reactHostEvidence.complete = false;
    },
  ],
  // fails on: any one of several windows taken for the app's
  [
    "one of the keyboard's windows starts elsewhere",
    (args) => {
      withKeyboard(args);
      args.nodes.findLast(({ type }) => type === 'Window')!.rect!.y = 10;
    },
  ],
  [
    "the app does not start where the keyboard's windows do",
    (args) => {
      withKeyboard(args);
      args.nodes[0].rect!.x = 10;
    },
  ],
];
for (const [why, edit] of unusable)
  test(`a literal has no text block to judge when ${why}`, () => {
    assert.deepEqual(hostsOf(drawnCapture('narrow', edit), POLICY), []);
  });

test('the off-screen hidden block that repeats a literal is not its text block', () => {
  const blocks = drawnCapture('narrow').reactHostEvidence!.typography!.nodes.filter(
    ({ text }) => text.kind === 'block' && text.content.includes('Number'),
  );
  assert.equal(blocks.length, 2, 'the recording holds the button text and a hidden one');
  assert.deepEqual(
    hostsOf(drawnCapture('narrow'), 'Number').map(({ host }) => host),
    [47],
  );
});

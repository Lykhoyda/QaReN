// The bug: on iOS, away from the keyboard, a Tap by testID, a Tap by hidden words and the tap of a Fill went to the
// middle of their target although a view raised with a zIndex lay over it, so the app got a press on that view instead.
import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CaptureDeadline } from '../../../dist/qa/capture.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { NativeSnapshotIncomplete } from '../../../dist/qa/private-input.js';
import type { NativeNode, ReactHostEvidence, Screen } from '../../../dist/qa/screen.js';
import { renderReason } from '../../../dist/qa/untrusted.js';
import { walkBlock, type WalkerDeps } from '../../../dist/qa/walker.js';
import { hiddenCard, type HiddenCardRead } from './ios-hidden-card-captures.ts';
import { scriptedJudge, walker } from './judgment-fixtures.ts';
import type { Frame, HostFact, Recorded, RowFact } from './paint-cover-fixtures.ts';
import {
  bannerReads,
  hostOf,
  listReads,
  overhang,
  place,
  programLayout,
  unlist,
  type Reads,
  type Shown,
} from './raised-cover-fixtures.ts';

type Screens = Pick<Reads, 'ordinary' | 'everyView' | 'presence'> & {
  layout?: ReactHostEvidence;
};

// Runs one line on an iPhone that shows [reads], and lists what it read and what it sent to the app.
async function run(
  line: string,
  reads: Screens | ((sent: number, looks: number, kind: string) => Screens),
  phone?: (actions: string[], deps: WalkerDeps) => Partial<WalkerDeps>,
) {
  const { deps, rows, actions } = walker(
    [],
    scriptedJudge(() => assert.fail('a quoted line is model-free')),
  );
  const taken: string[] = [];
  let newest: Screen | undefined;
  const looks = () => taken.filter((kind) => kind === 'everyView').length;
  const now = (kind: string) =>
    typeof reads === 'function' ? reads(actions.length, looks(), kind) : reads;
  deps.platform = 'ios';
  deps.hideDevMenu = async () => ({ ok: true, proven: true });
  deps.captureScreen = async (options) => {
    const kind = options?.everyView
      ? 'everyView'
      : options?.platformPresence
        ? 'presence'
        : 'ordinary';
    const shown = now(kind);
    taken.push(kind);
    assert.ok(taken.length < 60, 'the step ends');
    await deps.sleep(100);
    return (newest = shown[kind]);
  };
  deps.coverReads = {
    layout: async () => {
      taken.push('layout');
      return now('layout').layout;
    },
    everyView: async () => assert.fail('a Tap or a Fill reads the screen itself'),
    dragStart: () => assert.fail('a Tap or a Fill does not scroll'),
  };
  // As the Fill handler does: it finds its field by the ref the newest reading gave it, passes a value that is there
  // already, and sends nothing when its tap is withheld, unless the field is empty and has a point that may be tapped.
  const points: ({ x: number; y: number } | undefined)[] = [];
  const fill = deps.fill;
  deps.fill = async (...args) => {
    const [to, text, , , , , options] = args;
    const field = newest?.elements.find(({ ref }) => ref === to);
    const refused = (error: string) =>
      ({ ok: false, proven: false, mutation: 'none', error }) as const;
    if (field?.nativeKind !== 'input')
      return refused(`NO_TEXT_INPUT_TARGET: ${to} is ${field?.label ?? 'no view'}`);
    if (field.value === text)
      return { ok: true, proven: true, method: 'already-set', mutation: 'none' };
    if (options?.withheldTap && (field.value || !options.openPoint))
      return refused(`FOCUS_TARGET_OCCLUDED: ${options.withheldTap}`);
    points.push(options?.openPoint);
    return fill(...args);
  };
  deps.typeFocused = async () => {
    actions.push('type');
    return { ok: true, proven: true };
  };
  deps.reactFocused = async () => true;
  deps.blurFocusedInput = async () => true;
  Object.assign(deps, phone?.(actions, deps));
  // A line deep in a walk: walkBlock gives it no first-step launch allowance.
  const result = await walkBlock(parsePlan(line).blocks![0], deps);
  const seen = result.failure?.seen;
  return {
    outcome: result.block.outcome,
    reason:
      seen === undefined
        ? ''
        : renderReason(seen, (text) => text).split('; last observed on screen: ')[0],
    cover: rows.at(-1)?.coveredBy,
    actions,
    points,
    taken,
    looks: looks(),
  };
}

const unreadable = (
  { ordinary, presence, layout }: Reads,
  error: Error = new CaptureDeadline(),
): Screens => ({
  ordinary,
  presence,
  layout,
  get everyView(): never {
    throw error;
  },
});

// The runner's own answer when no part of the target takes a touch: it sends nothing.
const occluded = (sent: string[]): Partial<WalkerDeps> => ({
  press: async (to) => {
    sent.push(`press ${to}`);
    return {
      ok: false,
      proven: false,
      mutation: 'none',
      error: 'FOCUS_TARGET_OCCLUDED: the element is not hittable',
    };
  },
});

// The evidence of the first Fill after [sent] actions expires unsent, so the step reads the page again and tries once more.
const expiring = (sent = 0) => {
  const first = { expired: false };
  const phone = (actions: string[], { fill }: WalkerDeps): Partial<WalkerDeps> => ({
    fill: async (...args) => {
      if (!first.expired && actions.length >= sent) {
        first.expired = true;
        args[2].refuse('EVIDENCE_EXPIRED');
      }
      return fill(...args);
    },
  });
  return { first, phone };
};

const ref = ({ ordinary }: Reads, testID: string) =>
  ordinary.elements.find((element) => element.testID === testID)!.ref;

const TAP = '1. Tap "pay-now"';
const FILL = '1. Fill "lab-field" with "Milk"';
const overField = (shown: Shown) => place(shown, 'offer-cover', [82, 157, 240, 40]);

test('a Tap by testID sends no press while a raised view covers the middle of its button', async () => {
  const { outcome, reason, cover, actions } = await run(TAP, await bannerReads());
  assert.deepEqual(actions, []);
  assert.equal(outcome, 'fail');
  assert.match(reason, /; covered by other at 16,529,220,40$/);
  assert.deepEqual(cover?.frame, { x: 16, y: 529, width: 220, height: 40 });
});

// A recorded card whose words are hidden from accessibility and whose button has a testID, under a raised banner.
function coveredCard(name: HiddenCardRead): Screen {
  return hiddenCard(name, ({ nodes, nativePresence, reactHostEvidence: { hosts, typography } }) => {
    const at = nodes.findIndex(({ identifier }) => identifier === 'qa-hidden-card-b');
    const frame = { x: 60, y: 287, width: 240, height: 40 };
    const { presence, ...card } = nodes[at] as NativeNode & { presence?: object };
    const index = nodes.length;
    nodes.push({
      ...card,
      ref: '@cover',
      index,
      type: 'Other',
      identifier: 'offer-cover',
      rect: frame,
      ...(presence && { presence: { ...presence, nodeIndex: index } }),
    });
    nativePresence?.nodes.push({ ...nativePresence.nodes[at] });
    const under = hosts.findIndex(({ testID }) => testID === 'qa-hidden-card-b');
    const hostIndex = hosts.push({
      role: null,
      roleSource: 'none',
      capabilities: { press: true },
      testID: 'offer-cover',
      zIndex: 5,
      ownLayer: true,
      order: hosts.length,
    });
    typography?.nodes.push({
      ...typography.nodes[under],
      hostIndex: hostIndex - 1,
      hostType: 'RCTView',
      rect: frame,
    });
  });
}

test('a Tap by hidden words sends no press while a raised view covers the middle of its button', async () => {
  const presence = coveredCard('p5-obs22-presence');
  const { outcome, reason, actions } = await run('1. Tap "Bravo plan"', {
    ordinary: { ...coveredCard('p1-obs21-ordinary'), keyboardVisible: false },
    everyView: presence,
    presence,
    layout: presence.reactHostEvidence,
  });
  assert.deepEqual(actions, []);
  assert.equal(outcome, 'fail');
  assert.match(reason, /; covered by other at 60,287,240,40;/);
});

// A view without a testID is in no ordinary reading, so only a reading of every view shows whether iOS draws it.
const unnamed = (shown: Shown) => {
  delete shown.hosts[hostOf(shown, 'offer-cover')].testID;
  delete shown.nodes.find(({ identifier }) => identifier === 'offer-cover')!.identifier;
};

const faded = (shown: Shown) => {
  unlist(shown, 'offer-cover');
  const cover = shown.hosts[hostOf(shown, 'offer-cover')];
  cover.fade = 'out';
  delete cover.testID;
};

const unlistedChild = (shown: Shown, testID?: string) => {
  const parentHostIndex = hostOf(shown, 'offer-cover');
  const hostIndex = shown.hosts.length;
  shown.hosts.push({ role: null, roleSource: 'none', capabilities: {}, order: 0, testID });
  shown.layout.push({ ...shown.layout[parentHostIndex], parentHostIndex, hostIndex });
};

const FIELD_COVERS = [
  overField,
  (shown: Shown) => {
    overField(shown);
    unlistedChild(shown, 'offer-icon');
    unnamed(shown);
  },
];

test('a Fill sends no tap and types nothing while a raised view covers the middle of its field', async () => {
  for (const cover of FIELD_COVERS) {
    const { outcome, reason, actions } = await run(FILL, await bannerReads(cover));
    assert.deepEqual(actions, []);
    assert.equal(outcome, 'fail');
    assert.match(reason, /; covered by other at 82,157,240,40$/);
  }
});

// The bug: a covered field that held the text already was scrolled or refused, although such a Fill touches nothing.
test('a Fill passes without a scroll under a raised view when its field holds the text already', async () => {
  for (const cover of FIELD_COVERS) {
    const { outcome, reason, actions } = await run(
      '1. Fill "lab-field" with "quiet"',
      await bannerReads(cover),
    );
    assert.equal(outcome, 'pass', reason);
    assert.deepEqual(actions, []);
  }
});

// The bug: a raised view that one reading had found was forgotten when the next read told nothing, so its tap went out.
const noReact = ({ ordinary, ...reads }: Reads): Screens => ({
  ...reads,
  ordinary: { ...ordinary, reactHostEvidence: undefined },
});
const cutShort = ({ layout, ...reads }: Reads): Screens => ({
  ...reads,
  layout: { ...layout, typography: { ...layout.typography!, complete: false } },
});
const UNTOLD: Record<string, (reads: Reads) => Screens> = {
  'a reading has no React evidence': noReact,
  'React answers nothing at all': (reads) => ({ ...noReact(reads), layout: undefined }),
  'the layout is not read': (reads) => ({ ...reads, layout: undefined }),
  'the layout is incomplete': cutShort,
  'no other reading of every view comes back': unreadable,
};
for (const [reason, untold] of Object.entries(UNTOLD))
  test(`a raised view that was found gets no tap when after that ${reason}, once or for good`, async () => {
    for (const [line, cover, at] of [
      [FILL, FIELD_COVERS[1], '82,157,240,40'],
      [TAP, unnamed, '16,529,220,40'],
    ] as const) {
      const covered = await bannerReads(cover);
      for (const times of [1, Infinity]) {
        let left = times;
        const result = await run(line, (_, looks, kind) => {
          // Both reads of one pass: the ordinary reading and the layout read after it.
          const lost = looks > 0 && left > 0;
          if (lost && kind === 'layout') left -= 1;
          return lost ? untold(covered) : covered;
        });
        assert.deepEqual(result.actions, [], `${line}, ${times}`);
        assert.equal(result.outcome, 'fail');
        assert.match(result.reason, new RegExp(`; covered by other at ${at}$`));
      }
    }
  });

test('a tap goes out once when a read shows that the raised view found over its target is gone', async () => {
  for (const [line, cover, target] of [
    [FILL, FIELD_COVERS[1], 'lab-field'],
    [TAP, unnamed, 'pay-now'],
  ] as const) {
    const covered = await bannerReads(cover);
    const moved = (shown: Shown) => place(shown, 'offer-cover', [16, 480, 220, 40]);
    const lowered = (shown: Shown) => {
      delete shown.hosts[hostOf(shown, 'offer-cover')].zIndex;
      moved(shown);
    };
    for (const gone of [faded, moved, lowered]) {
      const clear = await bannerReads((shown) => {
        if (line === FILL) overField(shown);
        gone(shown);
      });
      const { actions, outcome, reason } = await run(line, (_, looks) => (looks ? clear : covered));
      assert.equal(actions.length, 1, `${line}, ${gone.name}: ${reason}`);
      assert.ok(actions[0].includes(ref(clear, target)), actions[0]);
      if (line === FILL) assert.equal(outcome, 'pass', reason);
    }
  }
});

// The bug: a cover held in a view with a testID and no height got the press on iOS, because such a view made the app
// call its whole layout read incomplete. The recorded banner's holder has no height; here it gets a testID too.
test('a press stays unsent under a cover held in a view with a testID and no height', async () => {
  let shown: Shown | undefined;
  const reads = await bannerReads((screen) => {
    const { parentHostIndex } = screen.layout[hostOf(screen, 'offer-cover')];
    screen.hosts[parentHostIndex!].testID = 'offer-holder';
    shown = screen;
  });
  const { outcome, reason, actions } = await run(TAP, {
    ...reads,
    layout: await programLayout(shown!),
  });
  assert.deepEqual(actions, []);
  assert.equal(outcome, 'fail');
  assert.match(reason, /; covered by button at 16,529,220,40$/);
});

test('a raised view without a testID stops the press too, and the refusal names it', async () => {
  const { outcome, reason, actions, taken } = await run(TAP, await bannerReads(unnamed));
  assert.deepEqual(actions, []);
  assert.equal(outcome, 'fail');
  assert.match(reason, /; covered by other at 16,529,220,40$/);
  assert.deepEqual(taken.slice(0, 3), ['ordinary', 'layout', 'everyView']);
});

test('a press goes out once on a new read when iOS draws no raised view over the target', async () => {
  const { actions, taken } = await run(TAP, await bannerReads(faded));
  assert.equal(actions.length, 1);
  assert.deepEqual(taken.slice(0, 5), ['ordinary', 'layout', 'everyView', 'ordinary', 'layout']);
});

// QaReN's reliability rule, recovery within bounds: a target that never rests must not be looked at until the walk ends.
test('a target that keeps moving gets one reading of every view, then its press', async () => {
  const moving = await Promise.all(
    [0, 1, 2, 3].map((by) =>
      bannerReads((shown) => {
        faded(shown);
        place(shown, 'pay-now', [16, 529 + by, 220, 40]);
      }),
    ),
  );
  const { actions, looks } = await run(TAP, (_, taken) => moving[Math.min(taken, 3)]);
  assert.equal(looks, 1);
  assert.deepEqual(actions, [`press ${ref(moving[1], 'pay-now')}`]);
});

test('a press or a fill goes out once when the raised view lies beside the target', async () => {
  const beside = await bannerReads((shown) => place(shown, 'offer-cover', [16, 480, 220, 40]));
  for (const line of [TAP, FILL]) assert.equal((await run(line, beside)).actions.length, 1, line);
});

test('a press goes out once when a read of the check fails, as before the check', async () => {
  const noLayout = { ...(await bannerReads()), layout: undefined };
  assert.equal((await run(TAP, noLayout)).actions.length, 1);
  // A reading that is late, or incomplete for another reason than too many views, says nothing about the page.
  for (const error of [
    new CaptureDeadline(),
    new NativeSnapshotIncomplete(40, ['read=ordinary', 'unattested']),
  ]) {
    const { actions, looks } = await run(TAP, unreadable(await bannerReads(unnamed), error));
    assert.deepEqual([looks, actions.length], [1, 1], error.name);
  }
});

// What the runner answers on a page with more views than it lists.
const CUT = new NativeSnapshotIncomplete(600, ['read=ordinary', 'truncated']);

// The bug: after that reading came back cut short, the run still took pictures, though nothing showed that no private
// input was on screen.
test('a press that goes out after a reading of every view cut short has no later picture', async () => {
  const shown = await bannerReads(faded);
  const pictures = async (error: Error) => {
    const shots: string[] = [];
    const { outcome, actions, looks } = await run(
      `${TAP}\n2. Wait for "pay-now" to appear`,
      unreadable(shown, error),
      () => ({
        // A strict run takes no picture of this screen: its field holds a text.
        videoPolicy: 'non-strict',
        screenshot: async (name) => {
          shots.push(name);
          return name;
        },
      }),
    );
    assert.deepEqual([outcome, looks, actions.length], ['pass', 1, 1]);
    return shots.length;
  };
  // One of the Tap, one of the Wait.
  assert.equal(await pictures(new CaptureDeadline()), 2);
  assert.equal(await pictures(CUT), 0);
});

// The view of a device run: it took the touch, but React knows no press action for it.
const touchOnly = (shown: Shown) => {
  shown.hosts[hostOf(shown, 'offer-cover')].capabilities = {};
  unnamed(shown);
};
// The bug: on a page with more views than iOS lists, a Tap passed although such a view took its touch.
for (const [line, view, edit] of [
  [TAP, 'touch-only', touchOnly],
  [TAP, 'pressable', unnamed],
  [
    FILL,
    'touch-only',
    (shown: Shown) => {
      overField(shown);
      touchOnly(shown);
    },
  ],
  [
    '1. Fill "note" with "Milk"',
    'touch-only',
    (shown: Shown) => {
      wrapped(shown);
      touchOnly(shown);
    },
  ],
] as const)
  test(`${line} sends nothing under an unnamed ${view} view when iOS cuts the list short`, async () => {
    const shots: string[] = [];
    const { outcome, reason, cover, actions, looks } = await run(
      line,
      unreadable(await bannerReads(edit), CUT),
      () => ({
        videoPolicy: 'non-strict',
        screenshot: async (name) => {
          shots.push(name);
          return name;
        },
      }),
    );
    assert.deepEqual([outcome, looks, actions, shots], ['fail', 1, [], []]);
    assert.match(
      reason,
      /FOCUS_TARGET_OCCLUDED: .* without a testID at (16,529,220|82,157,240),40, and iOS listed only part of this page, so QaReN could not check .*; give it a testID/,
    );
    assert.equal(cover, undefined);
  });

test('a cut list holds a field tap until the unnamed view is gone, and passes a field that has its text', async () => {
  const covered = await bannerReads((shown) => {
    overField(shown);
    touchOnly(shown);
  });
  const clear = await bannerReads((shown) => {
    overField(shown);
    faded(shown);
  });
  const then = (next: Screens) => (_: number, looks: number) =>
    looks ? next : unreadable(covered, CUT);
  const lost = await run(FILL, then(cutShort(covered)));
  assert.deepEqual([lost.outcome, lost.actions], ['fail', []]);
  const already = await run('1. Fill "lab-field" with "quiet"', then(covered));
  assert.deepEqual([already.outcome, already.actions], ['pass', []], already.reason);
  const open = await run(FILL, then(clear));
  assert.deepEqual(open.actions, [`fill ${ref(clear, 'lab-field')} Milk`], open.reason);
});

// The bug: a view that had faded when iOS cut the list short held nothing, and the read before the touch then showed it
// taking touches, but the tap went out. That read must hold the tap too, without another reading of every view.
const CUT_THEN: Record<string, { line: string; on?: (shown: Shown) => void; open?: true }> = {
  'a Tap': { line: TAP },
  'the tap of a Fill': { line: FILL, on: overField },
  'the tap on the button around a field': {
    line: '1. Fill "note" with "Milk"',
    on: (shown) => wrapped(shown),
  },
  'the second tap on that button': {
    line: '1. Fill "note" with "Milk"',
    on: (shown) => wrapped(shown),
    open: true,
  },
};
for (const [tap, { line, on, open }] of Object.entries(CUT_THEN))
  test(`${tap} stays unsent when a view comes back after iOS cut the list short, and goes out when it stays away`, async () => {
    const shown = (edit: (shown: Shown) => void) =>
      bannerReads((screen) => {
        on?.(screen);
        edit(screen);
      });
    const [away, back, beside] = [
      await shown(faded),
      await shown(touchOnly),
      await shown((screen) => place(screen, 'offer-cover', [16, 480, 220, 40])),
    ];
    const after = (next: Screens) =>
      run(line, (sent, looks) => (open && !sent ? beside : looks ? next : unreadable(away, CUT)));
    const held = await after(back);
    assert.deepEqual([held.outcome, held.looks], ['fail', 1]);
    assert.equal(held.actions.length, open ? 1 : 0, held.actions.join());
    assert.match(
      held.reason,
      /without a testID at (16,529,220|82,157,240),40, and iOS listed only part of this page/,
    );
    const gone = await after(unreadable(away, CUT));
    assert.ok(gone.actions.length > held.actions.length, gone.reason);
  });

// The same bug for a Fill that an unlisted button already held: once that button was gone, at once or after a try that
// expired unsent, the view beside it was not looked for.
test('a field tap held for an unlisted button stays unsent when only an unnamed view is left on a cut list', async () => {
  const button = (shown: Shown) => shown.hosts[hostOf(shown, 'offer-cover')];
  const reads = (edit: (shown: Shown) => void) =>
    bannerReads((shown) => {
      overField(shown);
      unlist(shown, 'offer-cover');
      unlistedChild(shown);
      edit(shown);
    });
  const held = await reads((shown) => (shown.hosts.at(-1)!.fade = 'out'));
  const left = await reads((shown) => (button(shown).capabilities = {}));
  for (const retried of [false, true]) {
    const { first, phone } = expiring();
    const { outcome, reason, actions, looks } = await run(
      FILL,
      (_, taken) => ((retried ? first.expired : taken) ? left : unreadable(held, CUT)),
      retried ? phone : undefined,
    );
    assert.deepEqual([first.expired, outcome, looks, actions], [retried, 'fail', 1, []], reason);
    assert.match(
      reason,
      /without a testID at 82,157,240,40, and iOS listed only part of this page/,
    );
  }
});

// The bug: a later Fill that an unlisted button held without a reading of every view took over the cut list of an earlier
// Tap when its first try expired unsent. It then refused or blamed a page that iOS lists in full.
test('a list that iOS cut short for one tap says nothing about the page of the next', async () => {
  const page = (edit?: (shown: Shown) => void) =>
    bannerReads((shown) => {
      overField(shown);
      unlist(shown, 'offer-cover');
      edit?.(shown);
    });
  const away = await bannerReads(faded);
  const button = await page();
  const both = await page((shown) => unlistedChild(shown));
  const viewOnly = await page((shown) => {
    shown.hosts[hostOf(shown, 'offer-cover')].capabilities = {};
    unlistedChild(shown);
  });
  for (const [refreshed, sent] of [
    [both, 1],
    [viewOnly, 2],
  ] as const)
    for (const error of [CUT, new CaptureDeadline()]) {
      const { first, phone } = expiring();
      const { reason, actions, looks } = await run(
        `${TAP}\n${FILL.replace('1.', '2.')}`,
        (taps) => (!taps ? unreadable(away, error) : first.expired ? refreshed : button),
        phone,
      );
      assert.deepEqual([looks, actions.length], [1, sent], `${error.name}: ${reason}`);
      if (sent === 1) assert.match(reason, /React shows a pressable view that iOS does not list/);
    }
});

test('a target in a list is scrolled out from under an unnamed raised view, then pressed once', async () => {
  const [covered, clear] = [
    await listReads(0, { unnamed: true }),
    await listReads(200, { unnamed: true }),
  ];
  // The view was found where the target lay before the scroll, so no failed check holds the press for it here.
  for (const after of [clear, { ...clear, layout: undefined }]) {
    const { actions, reason } = await run('1. Tap "profile-note-5"', (sent) =>
      sent ? after : covered,
    );
    assert.deepEqual(actions, ['scroll down', `press ${ref(clear, 'profile-note-5')}`], reason);
  }
});

test('a scrolled target is looked at again, so an unnamed raised view over its new place gets no press', async () => {
  const unread = unreadable(await listReads(0, { unnamed: true }));
  const [covered, after] = [
    await listReads(0),
    await listReads(200, { bar: [0, 542, 402, 49], unnamed: true }),
  ];
  const { actions, looks, reason } = await run('1. Tap "profile-note-5"', (sent, taken) =>
    sent ? after : taken ? covered : unread,
  );
  assert.deepEqual(actions, ['scroll down'], reason);
  assert.equal(looks, 2);
  assert.match(reason, /; covered by other at 0,542,402,49/);
});

// The bug: a Fill was refused under a raised bar over the middle of its empty field, although a tap on the strip the bar
// leaves free reaches the field. That tap may go out only where React's layout shows no view over the point it touches.
const NOTES = '1. Fill "profile-notes-input" with "Milk"';
const BAR: Frame = [0, 500, 402, 291];
const barReads = async (bar = BAR, edit?: (state: Recorded) => void): Promise<Reads> => {
  const { ordinary, ...reads } = await listReads(0, { bar, edit });
  return { ...reads, ordinary: { ...ordinary, nativeGeneration: 1 } };
};
const hittable = (): Partial<WalkerDeps> => ({ hitProbe: async () => 'hittable' });

test('a Fill taps the strip a named raised bar leaves of its empty field, and nothing is scrolled', async () => {
  const { outcome, reason, actions, points } = await run(NOTES, await barReads(), hittable);
  assert.equal(outcome, 'pass', reason);
  assert.equal(actions.length, 1);
  assert.match(actions[0], /^fill /);
  // The field lies at 17,490.67,300.33,31 and the bar from 500 down.
  assert.deepEqual(
    points.map((at) => at && [Math.round(at.x), Math.round(at.y * 10) / 10]),
    [[167, 495.3]],
  );
});

// A view over the strip alone, drawn after the bar.
const STRIP: Frame = [0, 480, 402, 20];
const over =
  (facts: HostFact[4], testID: string | null, at = STRIP) =>
  (state: Recorded) => {
    const isBar = ([, , id]: HostFact | RowFact) => id === 'quick-add-fab';
    const screen = state.hosts[state.hosts.find(isBar)![0]!][0];
    state.hosts.push([screen, 'RCTView', testID, at, { order: 9, ...facts }]);
    if (!facts.hidden) state.rows.push([state.rows.find(isBar)![0], 'Other', testID, at]);
  };

// The same bug inside one Fill: the cut list read before its scroll told about the place the field was scrolled to.
test('a list that iOS cut short before a scroll says nothing about the place after it', async () => {
  const [start, end]: Frame[] = [
    [0, 480, 402, 60],
    [0, 280, 402, 60],
  ];
  const page = (up: number, facts: HostFact[4], testID: string | null = null) =>
    listReads(up, {
      bar: [0, 120, 402, 20],
      edit: over({ zIndex: 200, ownLayer: true, ...facts }, testID, up ? end : start),
    });
  const away = await page(0, { fade: 'out' });
  const barred = await listReads(0, { bar: start });
  const button = await page(200, { hidden: true, capabilities: { press: true } }, 'offer');
  const viewOnly = await page(200, {});
  for (const error of [CUT, new CaptureDeadline()]) {
    const { first, phone } = expiring(1);
    const { actions, looks, reason } = await run(
      NOTES,
      (sent, looked) =>
        sent ? (first.expired ? viewOnly : button) : looked ? barred : unreadable(away, error),
      (...args) => ({ ...hittable(), ...phone(...args) }),
    );
    const filled = `fill ${ref(viewOnly, 'profile-notes-input')} Milk`;
    assert.deepEqual([looks, actions], [1, ['scroll down', filled]], `${error.name}: ${reason}`);
  }
});

const holding = (state: Recorded) => {
  state.rows.find(([, , testID]) => testID === 'profile-notes-input')![4] = 'bread';
};
const NO_POINT: Record<string, () => Promise<Reads>> = {
  'a second raised view without a testID lies over the strip': () =>
    barReads(BAR, over({ zIndex: 200 }, null)),
  'a second raised view with a testID lies over the strip': () =>
    barReads(BAR, over({ zIndex: 200 }, 'second-bar')),
  'a raised view without a testID lies over the whole list': () =>
    barReads(BAR, over({ zIndex: 200 }, null, [0, 116, 402, 675])),
  'a raised view hidden from accessibility lies over the strip': () =>
    barReads(BAR, over({ zIndex: 200, hidden: true }, null)),
  'a view that no zIndex raises lies over the strip': () => barReads(BAR, over({}, null)),
  'the field holds another text': () => barReads(BAR, holding),
  'the strip is thinner than four points': () => barReads([0, 494, 402, 297]),
  'the bar covers the whole field': () => barReads([0, 480, 402, 311]),
};
for (const [reason, reads] of Object.entries(NO_POINT))
  test(`that Fill sends nothing and names the bar when ${reason}`, async () => {
    const result = await run(NOTES, await reads(), hittable);
    assert.deepEqual(result.actions, []);
    assert.equal(result.outcome, 'fail');
    assert.match(result.reason, /; covered by \w+ at 0,(500|494|480),402,\d+/);
  });

test('that Fill sends nothing when the read for the point of its tap fails or is cut short', async () => {
  const covered = await barReads();
  for (const untold of [undefined, cutShort(covered).layout]) {
    let layouts = 0;
    const { outcome, actions } = await run(
      NOTES,
      (_, __, kind) =>
        kind === 'layout' && (layouts += 1) > 1 ? { ...covered, layout: untold } : covered,
      hittable,
    );
    assert.deepEqual(actions, []);
    assert.equal(outcome, 'fail');
  }
});

// A field that only React lists is focused by a tap on the button around it, so that tap has the same check.
const NOTE = '1. Fill "note" with "Milk"';
// The overhanging button intercepted both presses. Tap even passed, so check dispatch, not just the verdict.
function withheld(got: Awaited<ReturnType<typeof run>>, looks: number) {
  assert.deepEqual(got.actions, []);
  assert.equal(got.looks, looks);
  assert.equal(got.outcome, 'fail');
  assert.match(got.reason, /FOCUS_TARGET_OCCLUDED: .*iOS does not list/);
  assert.equal(got.cover, undefined);
}
for (const line of ['1. Tap "Save card"', NOTE])
  test(`${line} sends nothing under the unlisted overhang`, async () => {
    const unfocused = () => ({ reactFocused: async () => false });
    withheld(await run(line, overhang(line === NOTE), unfocused), 1);
  });

// A fully covered button may be refused by the runner. Even then the core must not ask it to press.
const omitted = (shown: Shown) => unlist(shown, 'offer-cover');
for (const mode of ['named', 'hidden', 'anonymous'])
  test(`an unlisted ${mode} button covering the whole target gets no press`, async () => {
    const reads = await bannerReads((shown) => {
      omitted(shown);
      const button = shown.hosts[hostOf(shown, 'offer-cover')];
      if (mode !== 'named') delete button.testID;
      if (mode === 'hidden') button.hidden = true;
    });
    withheld(await run(TAP, reads, occluded), mode === 'anonymous' ? 1 : 0);
  });

test('a failed lookup for an unnamed child cannot clear its unlisted button', async () => {
  const reads = await bannerReads((shown) => {
    omitted(shown);
    unlistedChild(shown);
  });
  withheld(await run(TAP, unreadable(reads)), 1);
});

test('an unlisted button holds a field tap through a lost layout but not after a fade', async () => {
  const field = (shown: Shown) => {
    overField(shown);
    omitted(shown);
    delete shown.hosts[hostOf(shown, 'offer-cover')].testID;
  };
  const covered = await bannerReads(field);
  const clear = await bannerReads((shown) => {
    overField(shown);
    faded(shown);
  });
  const lost = (_: number, looks: number) => (looks ? cutShort(covered) : covered);
  withheld(await run(FILL, lost), 1);
  const already = await run('1. Fill "lab-field" with "quiet"', lost);
  assert.equal(already.outcome, 'pass');
  assert.deepEqual(already.actions, []);
  const open = await run(FILL, (_, looks) => (looks ? clear : covered));
  assert.deepEqual(open.actions, [`fill ${ref(clear, 'lab-field')} Milk`], open.reason);
});

const wrapped = (shown: Shown) => {
  const button = hostOf(shown, 'pay-now');
  shown.hosts[button].testID = 'note-pressable';
  shown.nodes.find(({ identifier }) => identifier === 'pay-now')!.identifier = 'note-pressable';
  const field = shown.layout.findIndex(({ parentHostIndex }) => parentHostIndex === button);
  const entry = shown.digest.find(({ testID }) => testID === 'pay-now')!;
  Object.assign(entry, { testID: 'note-pressable', inputHostIndices: [field] });
  shown.hosts[field] = { ...shown.hosts[field], testID: 'note', capabilities: { fill: true } };
};
const wrappedBeside = (shown: Shown) => {
  wrapped(shown);
  place(shown, 'offer-cover', [16, 480, 220, 40]);
};

const wrappedUnnamed = (shown: Shown) => {
  wrapped(shown);
  unnamed(shown);
};
const wrappedFaded = (shown: Shown) => {
  wrapped(shown);
  faded(shown);
};
// iOS shows the keyboard once the field has its tap.
const typing = (open: Reads) => (sent: number) =>
  sent ? { ...open, ordinary: { ...open.ordinary, keyboardVisible: true } } : open;

test('a Fill that reaches its field through the button around it sends no tap under a raised view', async () => {
  for (const cover of [wrapped, wrappedUnnamed]) {
    const { outcome, reason, actions } = await run(NOTE, await bannerReads(cover));
    assert.deepEqual(actions, [], cover.name);
    assert.equal(outcome, 'fail');
    assert.match(reason, /; covered by (button|other) at 16,529,220,40; nothing was typed$/);
  }
});

test('a newly unlisted cover stops the second tap on the button around a field', async () => {
  const open = await bannerReads(wrappedBeside);
  const covered = await bannerReads((shown) => {
    wrapped(shown);
    omitted(shown);
  });
  const { actions, reason } = await run(NOTE, (sent) => (sent ? covered : open));
  assert.deepEqual(actions, [`press ${ref(open, 'note-pressable')}`]);
  assert.match(reason, /FOCUS_TARGET_OCCLUDED: .*iOS does not list/);
});

test('that Fill sends no second tap once a raised view has come up over the button', async () => {
  const open = await bannerReads(wrappedBeside);
  for (const cover of [wrapped, wrappedUnnamed]) {
    const covered = await bannerReads(cover);
    const { outcome, reason, actions } = await run(NOTE, (sent) => (sent ? covered : open));
    assert.deepEqual(actions, [`press ${ref(open, 'note-pressable')}`], cover.name);
    assert.equal(outcome, 'fail');
    assert.match(reason, /; covered by (button|other) at 16,529,220,40; nothing was typed$/);
  }
});

test('that Fill sends no tap after its scroll when a raised view then lies over the button', async () => {
  const open = await bannerReads(wrappedBeside);
  for (const cover of [wrapped, wrappedUnnamed]) {
    const covered = await bannerReads(cover);
    const { outcome, reason, actions } = await run(
      NOTE,
      (sent) => (sent ? covered : open),
      occluded,
    );
    assert.deepEqual(actions, [`press ${ref(open, 'note-pressable')}`, 'scroll down'], cover.name);
    assert.equal(outcome, 'fail');
    assert.match(
      reason,
      /; covered by (button|other) at 16,529,220,40; "note" stayed off screen after one scroll; nothing was typed$/,
    );
  }
});

test('that Fill taps an open button once, on one check of the read it taps from', async () => {
  for (const [free, taken] of [
    [wrappedBeside, ['ordinary', 'layout']],
    [wrappedFaded, ['ordinary', 'layout', 'everyView', 'ordinary', 'ordinary', 'layout']],
  ] as const) {
    const open = await bannerReads(free);
    const result = await run(NOTE, typing(open));
    assert.deepEqual(result.actions, [`press ${ref(open, 'note-pressable')}`, 'type'], free.name);
    assert.equal(result.outcome, 'pass');
    assert.deepEqual(result.taken.slice(0, taken.length + 1), [...taken, 'ordinary'], free.name);
  }
});

test('that Fill passes without a tap under a raised view when the field holds the text already', async () => {
  const { outcome, reason, actions } = await run(NOTE, await bannerReads(wrapped), () => ({
    fillAlreadySet: async () => true,
  }));
  assert.equal(outcome, 'pass', reason);
  assert.deepEqual(actions, []);
});

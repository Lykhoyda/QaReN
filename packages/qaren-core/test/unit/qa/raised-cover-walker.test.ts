// The bug: on iOS, away from the keyboard, a Tap by testID, a Tap by hidden words and the tap of a Fill went to the
// middle of their target although a view raised with a zIndex lay over it, so the app got a press on that view instead.
import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePlan } from '../../../dist/qa/plan.js';
import type { NativeNode, ReactHostEvidence, Screen } from '../../../dist/qa/screen.js';
import { renderReason } from '../../../dist/qa/untrusted.js';
import { walkBlock } from '../../../dist/qa/walker.js';
import { hiddenCard, type HiddenCardRead } from './ios-hidden-card-captures.ts';
import { scriptedJudge, walker } from './judgment-fixtures.ts';
import {
  bannerReads,
  hostOf,
  listReads,
  place,
  unlist,
  type Reads,
  type Shown,
} from './raised-cover-fixtures.ts';

type Screens = Pick<Reads, 'ordinary' | 'everyView' | 'presence'> & {
  layout?: ReactHostEvidence;
};

// Runs one line on an iPhone that shows [reads], and lists what it read and what it sent to the app.
async function run(line: string, reads: Screens | ((sent: number) => Screens)) {
  const { deps, rows, actions } = walker(
    [],
    scriptedJudge(() => assert.fail('a quoted line is model-free')),
  );
  const taken: string[] = [];
  const now = () => (typeof reads === 'function' ? reads(actions.length) : reads);
  deps.platform = 'ios';
  deps.hideDevMenu = async () => ({ ok: true, proven: true });
  deps.captureScreen = async (options) => {
    const kind = options?.everyView
      ? 'everyView'
      : options?.platformPresence
        ? 'presence'
        : 'ordinary';
    taken.push(kind);
    await deps.sleep(100);
    return now()[kind];
  };
  deps.coverReads = {
    layout: async () => {
      taken.push('layout');
      return now().layout;
    },
    everyView: async () => assert.fail('a Tap or a Fill reads the screen itself'),
  };
  deps.typeFocused = async () => {
    actions.push('type');
    return { ok: true, proven: true };
  };
  deps.reactFocused = async () => true;
  deps.blurFocusedInput = async () => true;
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
    taken,
  };
}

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

test('a Fill sends no tap and types nothing while a raised view covers the middle of its field', async () => {
  const { outcome, reason, actions } = await run(FILL, await bannerReads(overField));
  assert.deepEqual(actions, []);
  assert.equal(outcome, 'fail');
  assert.match(reason, /; covered by other at 82,157,240,40$/);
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

test('a raised view without a testID stops the press too, and the refusal names it', async () => {
  const { outcome, reason, actions, taken } = await run(TAP, await bannerReads(unnamed));
  assert.deepEqual(actions, []);
  assert.equal(outcome, 'fail');
  assert.match(reason, /; covered by other at 16,529,220,40$/);
  assert.deepEqual(taken.slice(0, 3), ['ordinary', 'layout', 'everyView']);
});

test('a press goes out once on a new read when iOS draws no raised view over the target', async () => {
  const faded = await bannerReads((shown) => {
    unlist(shown, 'offer-cover');
    delete shown.hosts[hostOf(shown, 'offer-cover')].testID;
  });
  const { actions, taken } = await run(TAP, faded);
  assert.equal(actions.length, 1);
  assert.deepEqual(taken.slice(0, 5), ['ordinary', 'layout', 'everyView', 'ordinary', 'layout']);
});

test('a press or a fill goes out once when the raised view lies beside the target', async () => {
  const beside = await bannerReads((shown) => place(shown, 'offer-cover', [16, 480, 220, 40]));
  for (const line of [TAP, FILL]) assert.equal((await run(line, beside)).actions.length, 1, line);
});

test('a press goes out once when React cannot tell its layout, as before the check', async () => {
  const { actions } = await run(TAP, { ...(await bannerReads()), layout: undefined });
  assert.equal(actions.length, 1);
});

test('a target in a list is scrolled out from under the raised view, then pressed once', async () => {
  const [covered, clear] = [await listReads(0), await listReads(200)];
  const { actions, reason } = await run('1. Tap "profile-note-5"', (sent) =>
    sent ? clear : covered,
  );
  assert.deepEqual(actions, ['scroll down', `press ${ref(clear, 'profile-note-5')}`], reason);
});

// A field that only React lists is focused by a tap on the button around it, so that tap has the same check.
const NOTE = '1. Fill "note" with "Milk"';
const wrapped = (shown: Shown) => {
  const button = hostOf(shown, 'pay-now');
  shown.hosts[button].testID = 'note-pressable';
  shown.nodes.find(({ identifier }) => identifier === 'pay-now')!.identifier = 'note-pressable';
  shown.digest.find(({ testID }) => testID === 'pay-now')!.testID = 'note-pressable';
  const field = shown.layout.findIndex(({ parentHostIndex }) => parentHostIndex === button);
  shown.hosts[field] = { ...shown.hosts[field], testID: 'note', capabilities: { fill: true } };
};
const wrappedBeside = (shown: Shown) => {
  wrapped(shown);
  place(shown, 'offer-cover', [16, 480, 220, 40]);
};

test('a Fill that reaches its field through the button around it sends no tap under a raised view', async () => {
  const { outcome, reason, actions } = await run(NOTE, await bannerReads(wrapped));
  assert.deepEqual(actions, []);
  assert.equal(outcome, 'fail');
  assert.match(reason, /; covered by button at 16,529,220,40; nothing was typed$/);
});

test('that Fill sends no second tap once a raised view has come up over the button', async () => {
  const [open, covered] = [await bannerReads(wrappedBeside), await bannerReads(wrapped)];
  const { outcome, reason, actions } = await run(NOTE, (sent) => (sent ? covered : open));
  assert.deepEqual(actions, [`press ${ref(open, 'note-pressable')}`]);
  assert.equal(outcome, 'fail');
  assert.match(reason, /; covered by button at 16,529,220,40; tapping "note" failed/);
});

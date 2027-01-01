// The bug: an iOS tap goes to the middle of its target even where a view raised with a zIndex lies over it. These are the
// rules for which view takes that tap; raised-cover-walker.test.ts owns what a Tap and a Fill then do.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { test } from 'node:test';
import { raisedCover } from '../../../dist/qa/resolve.js';
import { reading, recorded } from './paint-cover-fixtures.ts';
import { bannerReads, hostOf, place, unlist, type Shown } from './raised-cover-fixtures.ts';

// The testID of the raised view that takes a tap on [target], in the recorded screen with a banner over its button.
async function coverOf(
  edit?: (shown: Shown) => void,
  target = 'pay-now',
  recheck?: Parameters<typeof raisedCover>[4],
) {
  const { ordinary, layout } = await bannerReads(edit);
  const found = ordinary.elements.filter(({ testID }) => testID === target);
  assert.equal(found.length, 1);
  const cover = raisedCover(found[0], ordinary, layout, undefined, recheck);
  return typeof cover === 'object' && 'owner' in cover ? cover.owner.testID : cover;
}
const banner = (shown: Shown) => shown.hosts[hostOf(shown, 'offer-cover')];
// The view of a device run: it took the touch, but React knows no press action for it.
const touchOnly = (shown: Shown) => {
  banner(shown).capabilities = {};
  delete banner(shown).testID;
};
const holderAt = (shown: Shown, testID: string) =>
  shown.layout[hostOf(shown, testID)].parentHostIndex!;
const holder = (shown: Shown) => shown.hosts[holderAt(shown, 'offer-cover')];

test('the raised view over the middle of the target takes its tap, also outside the frame of what holds it', async () => {
  assert.equal(await coverOf(), 'offer-cover');
  assert.equal(await coverOf((shown) => (holder(shown).pointerEvents = 'box-none')), 'offer-cover');
});

const OPEN: Record<string, (shown: Shown) => void> = {
  'its holder cuts it off there': (shown) => (holder(shown).clips = true),
  'it lets touches through': (shown) => (banner(shown).pointerEvents = 'none'),
  'only its children take touches': (shown) => (banner(shown).pointerEvents = 'box-none'),
  // Such a holder keeps the banner's zIndex inside it, so it is the raised one here.
  'its raised holder lets touches through': (shown) =>
    Object.assign(holder(shown), { zIndex: 2, pointerEvents: 'none' }),
  'its raised holder keeps touches from its children': (shown) =>
    Object.assign(holder(shown), { zIndex: 2, pointerEvents: 'box-only' }),
  'nothing tells how its native type takes touches': (shown) =>
    (shown.layout[hostOf(shown, 'offer-cover')].hostType = 'RNSVGSvgView'),
  'the target is raised higher': (shown) => (shown.hosts[hostOf(shown, 'pay-now')].zIndex = 3),
  'it faded out': (shown) => {
    unlist(shown, 'offer-cover');
    banner(shown).fade = 'out';
  },
  'it ends above the middle of the target': (shown) =>
    place(shown, 'offer-cover', [16, 508, 220, 40]),
};
for (const [reason, edit] of Object.entries(OPEN))
  test(`a raised view takes no tap from the target when ${reason}`, async () => {
    assert.equal(await coverOf(edit), 'clear');
  });

// The missing row alone says neither that a view faded nor that it receives presses.
test('an unlisted child can take the tap for a button outside the point, but not through a faded holder', async () => {
  const outside = (press: 'named' | 'anonymous' | 'none', fade?: 'out' | 'unknown') =>
    coverOf((shown) => {
      if (press === 'named') {
        holder(shown).testID = 'offer-holder';
        const row = shown.nodes.find(({ identifier }) => identifier === 'offer-cover')!;
        row.identifier = 'offer-holder';
        place(shown, 'offer-holder', [16, 480, 220, 40]);
      } else unlist(shown, 'offer-cover');
      banner(shown).capabilities = {};
      if (press !== 'none') holder(shown).capabilities.press = true;
      if (fade) holder(shown).fade = fade;
    });
  assert.equal(await outside('anonymous'), 'unlisted');
  assert.equal(await outside('named'), 'unlisted');
  assert.equal(await outside('none'), 'clear');
  assert.equal(await outside('anonymous', 'out'), 'clear');
  assert.equal(await outside('anonymous', 'unknown'), 'clear');
});

test('an unlisted button on a sibling page holds the tap only on a later stack screen', async () => {
  const beside = (type: string, page: string, cut = false) =>
    coverOf(
      (shown) => {
        place(shown, 'offer-cover', [82, 157, 240, 40]);
        unlist(shown, 'offer-cover');
        if (cut) touchOnly(shown);
        const field = shown.layout[holderAt(shown, 'lab-field')];
        const other = shown.layout[holderAt(shown, 'pay-now')];
        assert.equal(field.parentHostIndex, other.parentHostIndex);
        shown.layout[field.parentHostIndex!].hostType = type;
        field.hostType = page;
        other.hostType = page;
      },
      'lab-field',
      cut ? 'unread' : undefined,
    );
  assert.equal(await beside('RNSTabsHostIOS', 'RNSTabsScreenIOS'), 'clear');
  assert.equal(await beside('RNSScreenStack', 'RNSScreen'), 'unlisted');
  // The same view without a testID or a press action, where iOS cut the list of every view short.
  const unread = { x: 82, y: 157, width: 240, height: 40 };
  assert.equal(await beside('RNSTabsHostIOS', 'RNSTabsScreenIOS', true), 'clear');
  assert.deepEqual(await beside('RNSScreenStack', 'RNSScreen', true), { unread });
});

// The bug: on a page with more views than iOS lists, a view without a testID took a tap and the step passed. Nothing but
// React's layout can tell there, so the rule must hold for a view with no known press action, and for no view that React
// shows as gone.
test('a list that iOS cut short leaves a raised view without a testID over the tap, unless it faded', async () => {
  const cut = (edit?: (shown: Shown) => void) =>
    coverOf(
      (shown) => {
        unlist(shown, 'offer-cover');
        edit?.(shown);
        touchOnly(shown);
      },
      'pay-now',
      'unread',
    );
  const unread = { x: 16, y: 529, width: 220, height: 40 };
  assert.deepEqual(await cut(), { unread });
  for (const fade of ['out', 'unknown'] as const) {
    assert.equal(await cut((shown) => (banner(shown).fade = fade)), 'clear');
    assert.equal(await cut((shown) => (holder(shown).fade = fade)), 'clear');
  }
  assert.equal(await cut((shown) => (banner(shown).pointerEvents = 'none')), 'clear');
});

test('a listed banner keeps its owner, and an uncertain sibling cannot clear another button', async () => {
  const pair = (listed: boolean) =>
    coverOf((shown) => {
      const button = banner(shown);
      const hostIndex = shown.hosts.length;
      shown.layout.push({ ...shown.layout[hostOf(shown, 'offer-cover')], hostIndex });
      shown.hosts.push({ ...button, order: 1, testID: 'second-offer' });
      if (!listed) {
        unlist(shown, 'offer-cover');
        button.fade = 'unknown';
      }
    });
  assert.equal(await pair(true), 'offer-cover');
  assert.equal(await pair(false), 'unlisted');
});

test('a raised button listed elsewhere has moved, not disappeared', async () => {
  const move = (shown: Shown) => {
    shown.nodes.find(({ identifier }) => identifier === 'offer-cover')!.rect!.y = 470;
  };
  assert.equal(await coverOf(move), 'clear');
  assert.equal(await coverOf((shown) => unlist(shown, 'offer-cover')), 'unlisted');
});

// A view found just before is forgotten on `clear` alone, so a read that cannot tell must not say it.
test('a read that is cut short or cannot place the target tells nothing about a raised view', async () => {
  const { ordinary, layout } = await bannerReads((shown) => (banner(shown).zIndex = 0));
  const button = ordinary.elements.find(({ testID }) => testID === 'pay-now')!;
  assert.equal(raisedCover(button, ordinary, layout), 'clear');
  const typography = layout.typography!;
  for (const cut of [
    { ...layout, complete: false },
    { ...layout, typography: undefined },
    { ...layout, typography: { ...typography, complete: false } },
  ])
    assert.equal(raisedCover(button, ordinary, cut), undefined);
  for (const [name, testID] of [
    // A key of iOS's own keyboard, for which React has no view.
    ['through-cover', 'shift'],
    // iOS shows a sheet at half height smaller than React lays it out.
    ['half-sheet', 't-smallbar'],
  ] as const) {
    const screen = await reading(recorded(name), true);
    const target = screen.elements.find((element) => element.testID === testID)!;
    assert.equal(raisedCover(target, screen), undefined, name);
  }
});

test('a label raised over a field takes its tap, unless the button that holds both does the same', async () => {
  const floating = (shown: Shown) => {
    shown.hosts[hostOf(shown, 'lab-title')].zIndex = 1;
    place(shown, 'lab-title', [16, 168, 370, 17]);
  };
  assert.equal(await coverOf(floating, 'lab-field'), 'lab-title');
  const oneButton = (shown: Shown) => {
    floating(shown);
    shown.hosts[holderAt(shown, 'lab-field')].capabilities.press = true;
  };
  assert.equal(await coverOf(oneButton, 'lab-field'), 'clear');
});

test('a view behind the target is not named for a raised view that iOS does not show', async () => {
  const { everyView } = await bannerReads((shown) => {
    unlist(shown, 'offer-cover');
    banner(shown).fade = 'out';
    delete banner(shown).testID;
    place(shown, 'lab-title', [16, 529, 220, 40]);
  });
  const button = everyView.elements.find(({ testID }) => testID === 'pay-now')!;
  assert.equal(raisedCover(button, everyView), 'clear');
});

// The targets that lay under a raised view when these screens were recorded. Any other name here is a Tap refused for a
// view that does not take it.
test('no recorded screen has a raised view over a target that was open', async () => {
  const folder = new URL('../../fixtures/paint-cover/', import.meta.url);
  const covered: string[] = [];
  for (const file of readdirSync(folder).sort()) {
    const name = file.replace('.json', '');
    const screen = await reading(recorded(name), true);
    for (const element of screen.elements) {
      if (!element.testID) continue;
      const cover = raisedCover(element, screen);
      if (cover === 'unlisted' || typeof cover === 'object')
        covered.push(`${name}: ${element.testID}`);
    }
  }
  assert.deepEqual(covered, [
    'full-modal-header: t-raisedearlier',
    'raised-in-static: profile-note-0',
    'sheet-header: t-raisedearlier',
    'sheet-inner-header: t-raisedearlier',
  ]);
});

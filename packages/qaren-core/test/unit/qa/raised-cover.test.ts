// The bug: an iOS tap goes to the middle of its target even where a view raised with a zIndex lies over it. These are the
// rules for which view takes that tap; raised-cover-walker.test.ts owns what a Tap and a Fill then do.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { test } from 'node:test';
import { raisedCover } from '../../../dist/qa/resolve.js';
import { reading, recorded } from './paint-cover-fixtures.ts';
import { bannerReads, hostOf, place, unlist, type Shown } from './raised-cover-fixtures.ts';

// The testID of the raised view that takes a tap on [target], in the recorded screen with a banner over its button.
async function coverOf(edit?: (shown: Shown) => void, target = 'pay-now') {
  const { ordinary, layout } = await bannerReads(edit);
  const found = ordinary.elements.filter(({ testID }) => testID === target);
  assert.equal(found.length, 1);
  const cover = raisedCover(found[0], ordinary, layout);
  return typeof cover === 'object' ? cover.owner.testID : cover;
}
const banner = (shown: Shown) => shown.hosts[hostOf(shown, 'offer-cover')];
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
  'iOS does not show it': (shown) => unlist(shown, 'offer-cover'),
  'it ends above the middle of the target': (shown) =>
    place(shown, 'offer-cover', [16, 508, 220, 40]),
};
for (const [reason, edit] of Object.entries(OPEN))
  test(`a raised view takes no tap from the target when ${reason}`, async () => {
    assert.equal(await coverOf(edit), 'clear');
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
    for (const element of screen.elements)
      if (element.testID && typeof raisedCover(element, screen) === 'object')
        covered.push(`${name}: ${element.testID}`);
  }
  assert.deepEqual(covered, [
    'full-modal-header: t-raisedearlier',
    'raised-in-static: profile-note-0',
    'sheet-header: t-raisedearlier',
    'sheet-inner-header: t-raisedearlier',
  ]);
});

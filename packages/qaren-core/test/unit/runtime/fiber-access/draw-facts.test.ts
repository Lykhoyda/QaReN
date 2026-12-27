// The bug: a Tap went to a view drawn over its target. React Native sorts a raised view among everything in its layer,
// so the hit test needs to know which views have a layer of their own (ViewShadowNode in React Native 0.85).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { qaDrawFacts } from '../../../../dist/runtime/fiber-access/draw-facts.js';
import { devFreeze } from '../../qa/rn-dev-freeze.ts';

type Props = Record<string, unknown>;

// The props below as each platform's view config lists them in React Native 0.85; the renderer drops the others.
const LISTED = {
  both: [
    'collapsable collapsableChildren accessible nativeID removeClippedSubviews experimental_accessibilityOrder',
    'onClick onStartShouldSetResponder onResponderTerminationRequest onTouchStart onPointerEnter onLayout',
  ],
  ios: ['accessibilityElementsHidden accessibilityViewIsModal onPointerDown'],
  android: ['importantForAccessibility elevation onPointerEnterCapture'],
};
type Platform = 'ios' | 'android';

// A host fiber as React Native's current renderer builds one.
const fabric = (props: Props, platform: Platform = 'ios', parent?: object) => ({
  tag: 5,
  type: 'RCTView',
  memoizedProps: props,
  return: { tag: 0, type: function Row() {}, return: parent ?? null },
  stateNode: {
    canonical: {
      viewConfig: {
        uiViewClassName: 'RCTView',
        validAttributes: Object.fromEntries(
          [...LISTED.both, ...LISTED[platform]]
            .flatMap((names) => names.split(' '))
            .map((name) => [name, true]),
        ),
      },
    },
  },
});
const layered = (props: Props, platform?: Platform) =>
  qaDrawFacts(fabric(props, platform))?.ownLayer;

test('a View with a layer of its own says so, for every prop that gives it one', () => {
  const handler = () => assert.fail('reading a fact must never call a handler');
  const props: Props[] = [
    { collapsable: false },
    { accessible: true },
    { nativeID: 'card' },
    { removeClippedSubviews: true },
    { experimental_accessibilityOrder: ['title', 'price'] },
    { onClick: handler },
    { onPointerEnter: handler },
    { onResponderTerminationRequest: handler },
    { onStartShouldSetResponder: handler },
    { onTouchStart: handler },
    { style: { opacity: 0.99 } },
    { style: { transform: [{ translateX: 0 }] } },
    { style: { transform: 'translateX(4px)' } },
    { style: { display: 'none' } },
    { style: { overflow: 'hidden' } },
    { style: { overflow: 'scroll' } },
    { style: { shadowColor: '#000' } },
    { style: { shadowColor: 'rgb(0, 0, 0)' } },
    { style: { cursor: 'pointer' } },
    { style: { filter: [{ brightness: 1 }] } },
    { style: { mixBlendMode: 'multiply' } },
    { style: { isolation: 'isolate' } },
    { style: [{ overflow: 'visible' }, { overflow: 'hidden' }] },
  ];
  for (const each of props) {
    assert.equal(layered(each), true, Object.keys((each.style as object) ?? each)[0]);
    assert.equal(layered(devFreeze(each)), true, 'the frozen props of a development build');
  }
});

test('a plain View has no layer of its own, so a raised view inside it may cover what is outside', () => {
  const props: Props[] = [
    {},
    { testID: 'card', accessibilityLabel: 'Card', accessible: false, collapsable: true },
    { nativeID: '', importantForAccessibility: 'auto', onLayout: () => {}, onClick: undefined },
    { style: { backgroundColor: '#fff', borderWidth: 1, boxShadow: '0 2px 8px #000' } },
    { style: { opacity: 1, overflow: 'visible', transform: [], filter: [], cursor: 'auto' } },
    { style: { mixBlendMode: 'normal', isolation: 'auto', position: 'absolute' } },
    { style: { shadowColor: 'transparent' } },
    { style: { shadowColor: '#00000000' } },
    { style: { shadowColor: 'rgba(0, 0, 0, 0)' } },
  ];
  for (const each of props) assert.equal(layered(each), false, JSON.stringify(each));
});

// The grid recorded on an iPhone simulator showed it: a raised view inside importantForAccessibility="yes" was on top.
test('a prop the platform does not know gives no layer', () => {
  const handler = () => assert.fail('reading a fact must never call a handler');
  const android: Props[] = [
    { style: { elevation: 4 } },
    { importantForAccessibility: 'yes' },
    { onPointerEnterCapture: handler },
  ];
  const ios: Props[] = [
    { accessibilityElementsHidden: true },
    { accessibilityViewIsModal: true },
    { onPointerDown: handler },
  ];
  for (const each of android)
    assert.deepEqual([layered(each, 'ios'), layered(each, 'android')], [false, true]);
  for (const each of ios)
    assert.deepEqual([layered(each, 'ios'), layered(each, 'android')], [true, false]);
  assert.equal(layered({ style: { elevation: 0 } }, 'android'), false);
});

// The bug: a view with opacity null read as a layer, so a raised view inside it was not seen over the target.
test('a number style that is no number is the default, as in React Native', () => {
  for (const value of [null, '0.5'])
    assert.equal(layered({ style: { opacity: value, elevation: value } }, 'android'), false);
});

// The bug: a cover at 1.2 listed after a target at 1.9 was not seen. React Native keeps zIndex as a C++ int.
test('a zIndex loses its fraction toward zero, and one below 1 is still a zIndex', () => {
  for (const [written, drawn] of [
    [1.2, 1],
    [1.9, 1],
    [-1.2, -1],
    [-1.9, -1],
    [0.5, 0],
  ])
    assert.equal(qaDrawFacts(fabric({ style: { zIndex: written } }))?.zIndex, drawn);
});

test('a parent that keeps its children gives each of them a layer, through the components between them', () => {
  const list = { tag: 5, type: 'RCTView', memoizedProps: { collapsableChildren: false } };
  assert.equal(qaDrawFacts(fabric({}, 'ios', list))?.ownLayer, true);
  const between = { tag: 5, type: 'RCTView', memoizedProps: {}, return: list };
  assert.equal(qaDrawFacts(fabric({}, 'ios', between))?.ownLayer, false);
});

test('before the Fabric renderer every View has its own layer and a static one is drawn in place', () => {
  const old = {
    tag: 5,
    type: 'RCTView',
    memoizedProps: { style: { position: 'static', zIndex: 3 } },
    stateNode: { _nativeTag: 7, viewConfig: { uiViewClassName: 'RCTView', validAttributes: {} } },
  };
  const facts = { zIndex: 3, positionStatic: false, ownLayer: true };
  assert.deepEqual(qaDrawFacts(old), { ...facts, clips: false });
  const style = { position: 'static', zIndex: 3, overflow: 'hidden' };
  assert.deepEqual(qaDrawFacts({ ...old, memoizedProps: { style } }), { ...facts, clips: true });
});

// A Tap must keep passing on a button under a closed dropdown: raised, but cut off by a holder of no height.
test('a View says when it cuts off what it holds: overflow hidden or scroll', () => {
  const clips = (style: Props) => qaDrawFacts(fabric(devFreeze({ style })))?.clips;
  for (const overflow of ['hidden', 'scroll']) assert.equal(clips({ overflow }), true, overflow);
  for (const style of [{}, { overflow: 'visible' }, { overflow: 'hidden', display: 'contents' }])
    assert.equal(clips(style), false, JSON.stringify(style));
});

import { isHostFiber } from './host-kind.js';
import { qaData, qaStyleFact } from './read.js';
import type { FiberLike } from './types.js';

// The handlers React Native's renderer counts as events of a View; onLayout is not one of them.
const VIEW_EVENT =
  /^on(?:(?:Click|(?:Move|Start)ShouldSetResponder|Pointer(?:Down|Enter|Leave|Move|Out|Over|Up))(?:Capture)?|Responder(?:End|Grant|Move|Reject|Release|Start|Terminate|TerminationRequest)|ShouldBlockNativeResponder|Touch(?:Cancel|End|Move|Start))$/;

const CLEAR_COLOR =
  /^(?:transparent|#(?:[0-9a-f]{3}0|[0-9a-f]{6}00)|(?:rgb|hsl)a?\((?:[^,]+,){3}\s*0(?:\.0+)?%?\s*\)|.*\/\s*0(?:\.0+)?%?\s*\))$/i;

const hasFunctionOrEntry = (value: unknown): boolean =>
  typeof value === 'string'
    ? value.indexOf('(') !== -1
    : Array.isArray(value) && (qaData(value, 'length', true) as number) > 0;

// React Native before its Fabric renderer mounts every View and orders siblings by zIndex alone.
function beforeFabric(fiber: FiberLike): boolean {
  const state = qaData(fiber, 'stateNode');
  return state != null && !qaData(state, 'canonical') && qaData(state, 'viewConfig') != null;
}

// The renderer drops a prop its platform does not list: elevation on iOS, accessibilityElementsHidden on Android.
function listedProps(fiber: FiberLike): (key: string) => boolean {
  const canonical = qaData(qaData(fiber, 'stateNode'), 'canonical');
  const attributes = qaData(qaData(canonical, 'viewConfig'), 'validAttributes');
  return (key) => qaData(attributes, key) != null;
}

function parentKeepsChildren(fiber: FiberLike): boolean {
  let parent = qaData(fiber, 'return');
  while (parent != null && qaData(parent, 'tag') !== 5) parent = qaData(parent, 'return');
  return (
    parent != null &&
    qaData(qaData(parent, 'memoizedProps', true), 'collapsableChildren', true) === false
  );
}

export interface DrawFacts {
  zIndex: number | null;
  positionStatic: boolean;
  ownLayer: boolean;
  clips: boolean;
}

/**
 * What decides where React Native draws a host among the views around it. [ownLayer] follows the stacking context rule
 * of React Native 0.85's ViewShadowNode: such a view keeps every zIndex inside it, and any other View is flattened, so a
 * zIndex inside it sorts among the views outside it. A zIndex and pointerEvents make a layer as well; the evidence
 * carries both, so they are left out here. [clips] says that nothing it holds shows, or takes a touch, outside its frame.
 * Null when a zIndex is no number; throws when a fact cannot be read.
 */
export function qaDrawFacts(fiber: FiberLike): DrawFacts | null {
  const props = qaData(fiber, 'memoizedProps', true);
  const styles = qaData(props, 'style', true);
  const listed = listedProps(fiber);
  const prop = (key: string) => (listed(key) ? qaData(props, key, true) : undefined);
  const style = (key: string) => qaStyleFact(styles, key, 0);
  const zIndex = style('zIndex');
  if (zIndex != null && !Number.isFinite(zIndex)) return null;
  const raised = zIndex == null ? null : (zIndex as number);
  const overflow = style('overflow');
  const clips = overflow === 'hidden' || overflow === 'scroll';
  // Before Fabric, iOS drops a zIndex's fraction and Android rounds it, so it is passed on as written.
  if (beforeFabric(fiber)) return { zIndex: raised, positionStatic: false, ownLayer: true, clips };
  const positionStatic = style('position') === 'static';
  // Never drawn as a view, so neither its zIndex nor anything else makes it a layer.
  if (style('display') === 'contents')
    return { zIndex: null, positionStatic, ownLayer: false, clips: false };
  // React Native takes a value that is no number as the default, null included.
  const numberStyle = (key: string, usual: number) => {
    const value = style(key);
    return typeof value === 'number' ? value : usual;
  };
  const opacity = numberStyle('opacity', 1);
  const shadow = style('shadowColor');
  const other = (value: unknown, usual: string) => value != null && value !== usual;
  const nativeID = prop('nativeID');
  const ownLayer =
    prop('collapsable') === false ||
    prop('accessible') === true ||
    (typeof nativeID === 'string' && nativeID !== '') ||
    opacity < 1 ||
    opacity > 1 ||
    hasFunctionOrEntry(style('transform')) ||
    style('display') === 'none' ||
    clips ||
    (shadow != null && !(typeof shadow === 'string' && CLEAR_COLOR.test(shadow.trim()))) ||
    prop('accessibilityElementsHidden') === true ||
    prop('accessibilityViewIsModal') === true ||
    other(prop('importantForAccessibility'), 'auto') ||
    prop('removeClippedSubviews') === true ||
    other(style('cursor'), 'auto') ||
    hasFunctionOrEntry(style('filter')) ||
    other(style('mixBlendMode'), 'normal') ||
    style('isolation') === 'isolate' ||
    hasFunctionOrEntry(prop('experimental_accessibilityOrder')) ||
    (!!numberStyle('elevation', 0) && listed('elevation')) ||
    Object.keys((props as object) ?? {}).some(
      (key) => VIEW_EVENT.test(key) && prop(key) != null && prop(key) !== false,
    ) ||
    parentKeepsChildren(fiber);
  // The renderer keeps zIndex as a C++ int, which drops the fraction toward zero: 1.9 is 1 and -1.9 is -1.
  return { zIndex: raised && Math.trunc(raised), positionStatic, ownLayer, clips };
}

/** What one read of React may still spend on the styles of owners. */
export interface FadeBudget {
  visits: number;
  until: number;
}

const MAX_STYLE_PARTS = 128;

function spend(budget: FadeBudget): void {
  if (--budget.visits < 0 || Date.now() >= budget.until) throw new Error('Capture refused');
}

// Reanimated's hooks, shared values and CSS animations. A React Native Animated node holds a graph, and writes its last
// value back to React, so what it holds is not looked at.
function setPastReact(style: unknown, budget: FadeBudget): boolean {
  const seen = new WeakSet<object>();
  const pending: unknown[] = [style];
  for (let parts = 0; pending.length; ) {
    const value = pending.pop();
    if (value == null || typeof value !== 'object' || seen.has(value)) continue;
    spend(budget);
    seen.add(value);
    if (
      'viewDescriptors' in value ||
      '_isReanimatedSharedValue' in value ||
      'animationName' in value
    )
      return true;
    if ('__getValue' in value) continue;
    const keys = Object.keys(value);
    if (++parts > MAX_STYLE_PARTS || keys.length > MAX_STYLE_PARTS) return true;
    for (const key of keys) pending.push(qaData(value, key, true));
  }
  return false;
}

/**
 * Whether iOS passes a touch on a host, and on all it holds, to what lies behind: 'out' under an opacity of 0.01, as
 * Fabric's own hit test has it, and 'unknown' when Reanimated gives the host its style on the phone or the budget does
 * not reach to tell. The renderer before Fabric takes touches at any opacity.
 */
export function qaFade(fiber: FiberLike, budget: FadeBudget): 'out' | 'unknown' | null {
  try {
    let owner = qaData(fiber, 'return') as FiberLike | null;
    while (owner && !isHostFiber(owner)) {
      spend(budget);
      const props = qaData(owner, 'memoizedProps', true);
      if (props != null && typeof props === 'object')
        for (const key of ['style', 'animatedProps'])
          if (setPastReact(qaData(props, key, true), budget)) return 'unknown';
      owner = qaData(owner, 'return') as FiberLike | null;
    }
    const style = qaData(qaData(fiber, 'memoizedProps', true), 'style', true);
    const opacity = qaStyleFact(style, 'opacity', 0);
    return typeof opacity === 'number' && opacity < 0.01 && !beforeFabric(fiber) ? 'out' : null;
  } catch {
    return 'unknown';
  }
}

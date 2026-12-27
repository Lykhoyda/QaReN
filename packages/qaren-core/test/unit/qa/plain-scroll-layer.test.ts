// A plain Scroll on iOS under a see-through layer that may take its drag. Source: the task's ask, after a real run in
// which such a layer took the drag, the list stood at 0 and the step passed as if it had moved. A list that can be
// scrolled is never refused, and one at its end never fails.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parsePlan } from '../../../dist/qa/plan.js';
import { NativeSnapshotIncomplete } from '../../../dist/qa/private-input.js';
import { plainScrollBand } from '../../../dist/qa/resolve.js';
import { join, type Screen } from '../../../dist/qa/screen.js';
import { listStayed } from '../../../dist/qa/scroll-motion.js';
import { renderReason } from '../../../dist/qa/untrusted.js';
import { walkBlock } from '../../../dist/qa/walker.js';
import { scriptedJudge, walker } from './judgment-fixtures.ts';

type PointerEvents = 'none' | 'box-none';
interface Layer {
  testID?: string;
  pointerEvents?: PointerEvents;
  parentPointerEvents?: PointerEvents;
}
// The Test App's unnamed-cards list: how far it was scrolled past the recorded place, the layer over it, and how
// often its own `Presses` text above the list counted a touch.
interface AppState {
  scrolled: number;
  presses: number;
  layer?: Layer;
}

const recorded = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`../../fixtures/ios-hidden-card/${name}.json`, import.meta.url), 'utf8'),
  ).joinArgs;
// Below the header, as the app's own content is.
const LAYER = { x: 0, y: 116, width: 402, height: 758 };

// One real iOS reading of that screen, changed only where the app state differs from the recorded one.
function reading(state: AppState, mode: 'ordinary' | 'layout' | 'presence'): Screen {
  const presence = recorded('g5-obs27-presence');
  const args = mode === 'presence' ? presence : recorded('g5-obs25-ordinary');
  const { nodes, reactHostEvidence: react } = args;
  if (mode === 'layout') react.typography = presence.reactHostEvidence.typography;
  const list = nodes.find((n: any) => n.type === 'ScrollView');
  const bar = (n: any) => /scroll bar/.test(n.label ?? '');
  const inList = (n: any): boolean =>
    n.parentIndex !== undefined &&
    (n.parentIndex === list.index || inList(nodes.find((p: any) => p.index === n.parentIndex)));
  for (const node of nodes) {
    if (inList(node) && !bar(node)) node.rect.y -= state.scrolled;
    if (node.label?.startsWith('Presses: ')) node.label = `Presses: ${state.presses}`;
  }
  if (state.layer) {
    const { testID, pointerEvents, parentPointerEvents } = state.layer;
    const app = nodes.find((n: any) => n.label === 'Result: none' && n.rect.y === LAYER.y);
    const index = nodes.length;
    nodes.push({
      ref: `@e${index}`,
      index,
      parentIndex: app.index,
      depth: app.depth + 1,
      type: 'Other',
      ...(testID ? { identifier: testID } : { label: 'Backdrop' }),
      enabled: true,
      hittable: true,
      rect: { ...LAYER },
    });
    args.nativePresence?.nodes.push({ status: 'observed', labelSource: 'direct' });
    const host = (extra: object) => ({
      role: null,
      roleSource: 'none',
      capabilities: {},
      ...extra,
    });
    const parent = react.hosts.length;
    react.hosts.push(host(parentPointerEvents ? { pointerEvents: parentPointerEvents } : {}));
    react.hosts.push(
      host({ ...(testID ? { testID } : {}), ...(pointerEvents ? { pointerEvents } : {}) }),
    );
    react.typography?.nodes.push(
      ...[null, parent].map((parentHostIndex, i) => ({
        hostIndex: parent + i,
        parentHostIndex,
        rootIndex: 0,
        hostType: 'RCTView',
        rect: { ...LAYER },
        text: { kind: 'none' },
      })),
    );
  }
  return {
    ...join(
      nodes,
      args.digest,
      args.front,
      args.coverage,
      react,
      args.nativePresence,
      args.nativeAcquisition,
    ),
    captureCoverage: { native: args.nativeAcquisition, react: args.coverage.react },
  };
}

// Walks one `Scroll down` against that app. `drag` is what the app does with it; `cutOff` ends every second read early.
async function scroll(
  layer: Layer | undefined,
  { drag, cutOff = false }: { drag: (app: AppState) => void; cutOff?: boolean },
) {
  const app: AppState = { scrolled: 0, presses: 0, layer };
  const f = walker(
    [],
    scriptedJudge(() => {
      throw new Error('unexpected model call');
    }),
  );
  f.deps.platform = 'ios';
  f.deps.captureScreen = async (options) => {
    if (options?.platformPresence && cutOff)
      throw new NativeSnapshotIncomplete(
        64,
        [
          'read=presence',
          'verdict=degraded',
          'presence-incomplete=revalidation:enumeration-changed',
        ],
        2,
        4_400,
      );
    return reading(
      app,
      options?.platformPresence ? 'presence' : options?.typography ? 'layout' : 'ordinary',
    );
  };
  f.deps.scroll = async (_direction, context) => {
    context!.authorize();
    f.actions.push('drag');
    drag(app);
    return { ok: true, proven: true };
  };
  const { blocks } = parsePlan('1. Scroll down\n');
  const result = await walkBlock(blocks![0], f.deps);
  return { drags: f.actions.length, result, row: result.rows.at(-1)! };
}

const layerTakesIt = (app: AppState) => void (app.presses += 1);
const listMoves = (app: AppState) => void (app.scrolled += 230);
const TAGGED = { testID: 'qa-read-cover' };

for (const cutOff of [false, true]) {
  const when = cutOff ? 'after a second read cut short' : 'after a complete second read';

  test(`a layer without a testID that takes the drag gets one drag and a marked pass ${when}`, async () => {
    const { drags, result, row } = await scroll({}, { drag: layerTakesIt, cutOff });
    assert.equal(drags, 1);
    assert.equal(result.block.outcome, 'pass');
    assert.deepEqual(row.scrollDetail, { status: 'list_did_not_move', attempts: 1 });
    assert.match(
      renderReason(row.reason!, (s) => s),
      /^SCROLL_LIST_DID_NOT_MOVE: /,
    );
  });

  test(`a list that moves under a layer without a testID passes unmarked ${when}`, async () => {
    const { drags, result, row } = await scroll(
      { pointerEvents: 'none' },
      { drag: listMoves, cutOff },
    );
    assert.equal(drags, 1);
    assert.equal(result.block.outcome, 'pass');
    assert.equal(row.scrollDetail, undefined);
    assert.equal(row.reason, undefined);
  });
}

test('the mark counts both drags when only the second one changed the screen', async () => {
  let sent = 0;
  const { drags, row } = await scroll({}, { drag: (app) => void (app.presses = sent++) });
  assert.equal(drags, 2);
  assert.deepEqual(row.scrollDetail, { status: 'list_did_not_move', attempts: 2 });
});

// plain-scroll.test.ts owns the same three layers after a complete second read.
test('a layer with a testID that takes touches is refused before any drag after a second read cut short', async () => {
  const { drags, result } = await scroll(TAGGED, { drag: layerTakesIt, cutOff: true });
  assert.equal(drags, 0);
  assert.equal(result.block.outcome, 'fail');
  assert.equal(result.failure?.cause, 'scroll_container_unreachable');
});

for (const [name, layer] of [
  ['is box-none itself', { ...TAGGED, pointerEvents: 'box-none' }],
  ['has a parent that is none', { ...TAGGED, parentPointerEvents: 'none' }],
] as const)
  test(`a layer with a testID that ${name} never stops the drag after a second read cut short`, async () => {
    const { drags, result, row } = await scroll(layer, { drag: listMoves, cutOff: true });
    assert.equal(drags, 1);
    assert.equal(result.block.outcome, 'pass');
    assert.equal(row.scrollDetail, undefined);
  });

test('a list with nothing over it passes unmarked when only the text above it changes', async () => {
  const { drags, result, row } = await scroll(undefined, { drag: layerTakesIt });
  assert.equal(drags, 1);
  assert.equal(result.block.outcome, 'pass');
  assert.equal(row.scrollDetail, undefined);
});

for (const mode of ['ordinary', 'presence'] as const) {
  const at = (scrolled: number) => reading({ scrolled, presses: 0 }, mode);
  const stayed = (before: Screen, after: Screen) => {
    const { container } = plainScrollBand(before, 'down', 'ios');
    return listStayed(container!, before, after);
  };

  test(`a list moved by one point did not stay in the ${mode} reading`, () => {
    assert.equal(stayed(at(0), at(1)), false);
  });

  test(`rows without names are no proof that a list stayed in the ${mode} reading`, () => {
    // The recorded rows are three nameless buttons of one size; without the title their scroll bars alone have a name.
    const nameless = () => {
      const screen = at(0);
      for (const element of screen.elements) if (element.label === 'Plans') delete element.label;
      return screen;
    };
    assert.equal(stayed(nameless(), nameless()), false);
  });
}

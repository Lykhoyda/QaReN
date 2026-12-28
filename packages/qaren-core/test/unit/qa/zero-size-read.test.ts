// Intent: only `✓ "X" is not on screen` may settle on a read cut short by a text of no width or height. That check compares the text's words in the app, and nothing else does.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureScreen } from '../../../dist/qa/capture.js';
import { dismissCandidate, pressRecord } from '../../../dist/qa/recover.js';
import { keyboardFallbackTarget } from '../../../dist/qa/resolve.js';
import { join, type NativeNode, type ReactHostEvidence } from '../../../dist/qa/screen.js';
import type { HostTypography } from '../../../dist/qa/host-typography.js';
import { replayCapture } from './ios-capture-replay.ts';
import { nativeCapture } from './platform-presence-fixtures.ts';

type Read = Pick<HostTypography, 'complete' | 'zeroSizeOnly'>;
const COMPLETE: Read = { complete: true };
const ZERO_SIZE: Read = { complete: false, zeroSizeOnly: true };

const nodeOf = (
  hostIndex: number,
  parentHostIndex: number | null,
  hostType: string,
  more: Partial<HostTypography['nodes'][number]> = {},
): HostTypography['nodes'][number] => ({
  hostIndex,
  parentHostIndex,
  rootIndex: 0,
  hostType,
  text: { kind: 'none' },
  accessibility: { accessible: 'absent', authoredLabel: 'absent' },
  ...more,
});
const typographyOf = (read: Read, nodes: HostTypography['nodes']): HostTypography => ({
  version: 1,
  ...read,
  durationMs: 5,
  coordinateSpace: 'window-points',
  nodes,
});
const plainHost = { role: null, roleSource: 'none', capabilities: {} } as const;

test('a read cut short by a zero-size text proves no heading', async () => {
  const styled = (content: string, fontSize: number) => ({
    kind: 'block' as const,
    content,
    runs: [{ start: 0, end: content.length, fontSize }],
    scaling: { allowFontScaling: true, maxFontSizeMultiplier: 0 },
  });
  const headings = async (read: Read) => {
    const native = nativeCapture();
    const [app, view] = native.nodes;
    const at = (type: string, label: string, y: number, height: number, identifier?: string) => ({
      ...view,
      type,
      label,
      identifier,
      rect: { x: 40, y, width: 250, height },
    });
    const nodes = [
      app,
      { ...at('Window', '', 0, 800), rect: app.rect },
      { ...at('Button', 'Open panel', 50, 400, 'panel'), parentIndex: 1, depth: 2 },
      { ...at('StaticText', 'Welcome', 70, 40), parentIndex: 2, depth: 3 },
      { ...at('StaticText', 'Your workspace', 130, 20), parentIndex: 2, depth: 3 },
    ].map((node, index) => ({
      ...node,
      index,
      ref: `@e${index}`,
      presence: { ...node.presence, nodeIndex: index },
    }));
    const hostEvidence: ReactHostEvidence = {
      complete: true,
      hosts: [{ ...plainHost, testID: 'panel' }, plainHost, plainHost],
      typography: typographyOf(read, [
        nodeOf(0, null, 'RCTView', { rect: { x: 40, y: 50, width: 250, height: 400 } }),
        nodeOf(1, 0, 'RCTText', {
          rect: { x: 40, y: 70, width: 250, height: 40 },
          text: styled('Welcome', 24),
        }),
        nodeOf(2, 0, 'RCTText', {
          rect: { x: 40, y: 130, width: 250, height: 20 },
          text: styled('Your workspace', 14),
        }),
      ]),
    };
    const screen = await captureScreen({
      appId: 'com.test',
      native: async () =>
        ({
          ...native,
          nodes,
          snapshotVerdict: { ...native.snapshotVerdict, nodeCount: nodes.length },
        }) as never,
      react: async () => ({
        interactive: [],
        verdict: { state: 'ok', path: 'interactive', complete: true },
        hostEvidence,
      }),
    });
    return screen.elements.filter((e) => e.semantic?.heading).map((e) => e.label);
  };
  assert.deepEqual(await headings(COMPLETE), ['Welcome']);
  assert.deepEqual(await headings(ZERO_SIZE), []);
});

test('a read cut short by a zero-size text neither resolves a tap nor dismisses a prompt', () => {
  const captured = (name: string, read: Read = COMPLETE) =>
    replayCapture(
      new URL(`../../fixtures/ios-optin-after-tap/${name}.json`, import.meta.url),
      (fixture) => {
        const { typography } = fixture.rawBeforeValidation.reactHostEvidence;
        if (typography) Object.assign(typography, read);
      },
    );
  const opener = captured('tap');
  const target = {
    phrase: 'qa-notification-pair-target',
    quoted: 'qa-notification-pair-target',
    exact: 'id' as const,
    kind: 'press' as const,
    line: 15,
    afterPlannedPress: true,
    pressRecord: pressRecord(
      opener,
      opener.elements.find((e) => e.testID === 'qa-notification-pair-start'),
    ),
  };
  const facts = (read: Read) => {
    const screen = captured('recovery', read);
    return {
      prompt: screen.elements.find((e) => e.testID === 'qa-notification-pair-prompt')?.semantic
        ?.press,
      dismissed: dismissCandidate(screen, [target], () => {}, 'covered-target') !== undefined,
    };
  };
  assert.deepEqual(facts(COMPLETE), { prompt: 'unsupported', dismissed: true });
  assert.deepEqual(facts(ZERO_SIZE), { prompt: 'unknown', dismissed: false });
});

test('a read cut short by a zero-size text does not place a field outside its wrapper', () => {
  const nodes: NativeNode[] = [
    { ref: '@app', type: 'Application', rect: { x: 0, y: 0, width: 400, height: 800 } },
    {
      ref: '@window',
      type: 'Window',
      parentIndex: 0,
      rect: { x: 0, y: 0, width: 400, height: 800 },
    },
    {
      ref: '@wrap',
      type: 'Other',
      identifier: 'email-pressable',
      label: 'email',
      parentIndex: 1,
      hittable: true,
      rect: { x: 20, y: 100, width: 360, height: 50 },
    },
  ];
  const tapped = (read: Read) =>
    keyboardFallbackTarget(
      { kind: 'fill', target: { phrase: 'email', quoted: 'email' }, text: 'qa@example.test' },
      join(
        nodes,
        [
          {
            role: 'button',
            testID: 'email-pressable',
            capabilities: { press: true, fill: false },
            hostIndex: 0,
            inputHostIndices: [1],
          },
          {
            role: 'textinput',
            testID: 'email',
            hostIndex: 1,
            inputHostIndices: [1],
            capabilities: { fill: true, press: false },
          },
        ],
        'app',
        { native: 'complete', react: 'complete' },
        {
          complete: true,
          hosts: [
            {
              testID: 'email-pressable',
              role: 'button',
              roleSource: 'role',
              capabilities: { press: true },
            },
            { testID: 'email', role: null, roleSource: 'none', capabilities: { fill: true } },
          ],
          // React draws the field in another root, so tapping the wrapper cannot reach it.
          typography: typographyOf(read, [
            nodeOf(0, null, 'RCTView'),
            { ...nodeOf(1, null, 'RCTSinglelineTextInputView'), rootIndex: 1 },
          ]),
        },
      ),
    )?.element.ref;
  assert.equal(tapped(COMPLETE), undefined);
  assert.equal(tapped(ZERO_SIZE), '@wrap', 'the place of the field is unknown, as in any cut read');
});

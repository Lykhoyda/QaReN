import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  fieldPresence,
  type FieldCarrier,
  type FieldVerdict,
  type FieldView,
} from '../../../dist/qa/field-presence.js';
import { fieldView, targetOnScreen } from '../../../dist/qa/resolve.js';
import type { DigestEntry, NativeNode, Screen } from '../../../dist/qa/screen.js';
import {
  fieldFrame,
  fieldId,
  fieldNode,
  fieldScreen,
  fieldTypes,
  guardFieldText,
} from './field-fixtures.ts';

const present = { verdict: 'present' } as const;
const absent = { verdict: 'absent' } as const;
const unsure = (
  gap: Extract<FieldVerdict, { verdict: 'unsure' }>['gap'],
  kind?: FieldCarrier['kind'],
): FieldVerdict => ({ verdict: 'unsure', gap, ...(kind ? { kind } : {}) });

function projection(screen: Screen) {
  guardFieldText(screen, (key) => {
    throw new Error(`value-bearing ${key} read after the boundary`);
  });
  return fieldView(screen, fieldId);
}

for (const [platform, types] of Object.entries(fieldTypes)) {
  test(`${platform}: field presence proves native controls without reading text members`, () => {
    const react = (role: string, press = false): DigestEntry => ({
      role,
      testID: fieldId,
      capabilities: { press, fill: false },
    });
    const input = fieldNode(types.input);
    const text = fieldNode(types.text);
    const view = fieldNode(types.view);
    const matchingText = fieldScreen([text]);
    assert.equal(
      targetOnScreen(matchingText, { quoted: fieldId, phrase: fieldId, exact: 'id' }),
      true,
    );
    const cases: {
      name: string;
      native: NativeNode[];
      react?: DigestEntry[];
      readReact?: boolean;
      verdict: FieldVerdict;
    }[] = [
      {
        name: 'native input with no React read',
        native: [input],
        readReact: false,
        verdict: present,
      },
      { name: 'native button', native: [fieldNode(types.button)], verdict: present },
      { name: 'static label', native: [text], verdict: unsure('not-control', 'text') },
      { name: 'plain wrapper', native: [view], verdict: unsure('not-control', 'other') },
      {
        name: 'text with own press handler',
        native: [text],
        react: [react('text', true)],
        verdict: present,
      },
      {
        name: 'text without a press handler',
        native: [text],
        react: [react('text')],
        verdict: unsure('not-control', 'text'),
      },
      {
        name: 'text with non-unique React ID',
        native: [text],
        react: [react('text', true), react('text', true)],
        verdict: unsure('not-control', 'text'),
      },
      {
        name: 'view with a button role and handler',
        native: [view],
        react: [react('button', true)],
        verdict: present,
      },
      {
        name: 'view with a button role only',
        native: [view],
        react: [react('button')],
        verdict: present,
      },
      {
        name: 'static label with no React read',
        native: [text],
        readReact: false,
        verdict: unsure('react-coverage', 'text'),
      },
      {
        name: 'plain wrapper with no React read',
        native: [view],
        readReact: false,
        verdict: unsure('react-coverage', 'other'),
      },
      {
        name: 'no carrier with no React read',
        native: [],
        readReact: false,
        verdict: unsure('react-coverage'),
      },
      {
        name: 'same ID on a control and a label',
        native: [input, { ...text, ref: '@name', rect: { ...fieldFrame, y: 440 } }],
        verdict: unsure('ambiguous'),
      },
      {
        name: 'React-only carrier',
        native: [],
        react: [react('textinput')],
        verdict: unsure('react-only'),
      },
      {
        name: 'other ID with matching label, value and placeholder',
        native: [{ ...input, identifier: 'other-id', label: fieldId, value: fieldId }],
        react: [{ role: 'textinput', testID: 'other-id', placeholder: fieldId }],
        verdict: absent,
      },
      {
        name: 'other ID with matching label and value but no React read',
        native: [{ ...input, identifier: 'other-id', label: fieldId, value: fieldId }],
        readReact: false,
        verdict: unsure('react-coverage'),
      },
    ];
    for (const { name, native, react: digest, readReact, verdict } of cases) {
      assert.deepEqual(
        fieldPresence(projection(fieldScreen(native, digest, { readReact }))),
        verdict,
        name,
      );
    }
    assert.deepEqual(JSON.parse(JSON.stringify(projection(fieldScreen([input])))), {
      front: 'app',
      native: 'complete',
      react: 'complete',
      carriers: [
        {
          origin: 'native',
          kind: 'input',
          control: 'yes',
          offscreen: false,
          hiddenInPlace: false,
          cover: 'none',
        },
      ],
    });
  });

  test(`${platform}: field visibility respects native capture, front, viewport and keyboard`, () => {
    const input = fieldNode(types.input);
    const belowViewport = { ...input, rect: { ...fieldFrame, y: 1700 } };
    const keyboard: NativeNode = {
      ref: '@keyboard',
      type: 'Keyboard',
      rect: { x: 0, y: 800, width: 720, height: 800 },
      parentIndex: 1,
    };
    const behindKeys = { ...input, rect: { ...fieldFrame, y: 900 } };
    for (const [screen, expected] of [
      [fieldScreen([input], [], { front: 'dialog' }), unsure('front')],
      [fieldScreen([input], [], { incomplete: true }), unsure('capture')],
      [fieldScreen([belowViewport]), unsure('offscreen')],
      [fieldScreen([behindKeys, keyboard]), unsure('under-keyboard')],
    ] as const)
      assert.deepEqual(fieldPresence(projection(screen)), expected);
  });
}

test('Android: the footer covers a field but a clear input hidden in place is present', () => {
  const input = fieldNode(fieldTypes.android.input);
  const scroll = fieldNode('android.widget.ScrollView', {
    ref: '@list',
    identifier: 'qa-otp-screen',
    rect: { x: 0, y: 82, width: 720, height: 1428 },
    scrollable: true,
  });
  const footer = fieldNode(fieldTypes.android.button, {
    ref: '@footer',
    identifier: 'qa-footer',
    label: 'Footer',
    rect: { x: 0, y: 300, width: 720, height: 1210 },
  });
  const covered = fieldScreen([scroll, { ...input, parentIndex: 3 }, footer]);
  const hidden = fieldScreen([
    { ...input, visibleToUser: false, hittable: false, rect: { ...fieldFrame, width: 14 } },
  ]);
  assert.deepEqual(fieldPresence(projection(covered)), unsure('covered'));
  assert.deepEqual(fieldPresence(projection(hidden)), present);
});

test('field presence admits only a proven control and checks observation gaps in order', () => {
  const carrier: FieldCarrier = {
    origin: 'native',
    kind: 'input',
    control: 'yes',
    offscreen: false,
    hiddenInPlace: false,
    cover: 'none',
  };
  const view: FieldView = {
    front: 'app',
    native: 'complete',
    react: 'complete',
    carriers: [carrier],
  };
  const pair = { carriers: [carrier, carrier] };
  const check = (v: Partial<FieldView>, expected: FieldVerdict) =>
    assert.deepEqual(fieldPresence({ ...view, ...v }), expected);
  const checkCarrier = (c: Partial<FieldCarrier>, expected: FieldVerdict) =>
    check({ carriers: [{ ...carrier, ...c }] }, expected);
  check({ front: 'dialog', native: 'incomplete', ...pair }, unsure('front'));
  check({ native: 'incomplete', ...pair }, unsure('capture'));
  check(pair, unsure('ambiguous'));
  check({ carriers: [] }, absent);
  check({ carriers: [], react: 'unknown' }, unsure('react-coverage'));
  checkCarrier({ origin: 'react-only', control: 'no' }, unsure('react-only'));
  check(
    { react: 'unknown', carriers: [{ ...carrier, control: 'unknown' }] },
    unsure('react-coverage', 'input'),
  );
  checkCarrier({ control: 'unknown' }, unsure('not-control', 'input'));
  checkCarrier(
    { control: 'no', hiddenInPlace: true, offscreen: true },
    unsure('not-control', 'input'),
  );
  checkCarrier({ hiddenInPlace: true, offscreen: true }, present);
  checkCarrier({ offscreen: true }, unsure('offscreen'));
  checkCarrier({ cover: 'viewport' }, unsure('offscreen'));
  checkCarrier({ cover: 'keyboard' }, unsure('under-keyboard'));
  checkCarrier({ cover: 'overlay' }, unsure('covered'));
  check({}, present);
});

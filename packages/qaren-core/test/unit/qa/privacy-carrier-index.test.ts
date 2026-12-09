// Intent: issue #1280, "Avoid repeated fact searches during privacy capture". Indexing the
// value-carrying elements once must leave cause priority, first-carrier ordering and media
// withholding as they were, and the lookup must stop growing with the screen.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capturePrivateScreen, ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { join, type DigestEntry, type NativeNode } from '../../../dist/qa/screen.js';
import { applyNativePrivateInputs } from '../../../dist/qa/private-input.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { runPlan } from '../../../dist/qa/walker.js';
import { element, screen, scriptedJudge, walker } from './judgment-fixtures.ts';

const canary = 'PRIVATE-CANARY-1280';
const EMPTY_CONTAINERS = 300;

type Node = Omit<NativeNode, 'ref'>;

function among(container: string, carriers: readonly Node[], digest: DigestEntry[] = []) {
  const half = Array.from({ length: EMPTY_CONTAINERS / 2 }, () => ({ type: container }));
  const nodes: NativeNode[] = [...half, ...carriers, ...half].map((node, i) => ({
    ...node,
    ref: `@n${i}`,
  }));
  return applyNativePrivateInputs(join(nodes, digest), nodes);
}

function latched(observed: ReturnType<typeof among>) {
  const privacy = new ObservedPrivacy();
  privacy.observe(observed);
  return privacy.latched();
}

const PLATFORMS = [
  {
    name: 'iOS',
    container: 'Other',
    valuedText: { type: 'StaticText', value: canary },
    emptyField: { type: 'TextField', label: 'Email' },
    valuedField: { type: 'TextField', value: canary },
    secureField: { type: 'SecureTextField' },
  },
  {
    name: 'Android',
    container: 'android.view.ViewGroup',
    valuedText: { type: 'android.widget.TextView', value: canary },
    emptyField: { type: 'android.widget.EditText', identifier: 'email' },
    valuedField: { type: 'android.widget.EditText', label: canary },
    secureField: { type: 'android.widget.EditText', identifier: 'password', secure: true },
  },
] as const;

for (const { name, container, valuedText, emptyField, valuedField, secureField } of PLATFORMS) {
  const valuedContainer = { type: container, value: canary };
  const rows: readonly (readonly [string, readonly Node[], unknown])[] = [
    ['no carrier', [], undefined],
    ['a valued container', [valuedContainer], { reason: 'generic-value', kind: 'other' }],
    [
      'an empty field before a valued container',
      [emptyField, valuedContainer],
      { reason: 'generic-value', kind: 'other' },
    ],
    [
      'valued text that no fact names before a valued container',
      [valuedText, valuedContainer],
      { reason: 'generic-value', kind: 'other' },
    ],
    [
      'a valued container and a valued field',
      [valuedContainer, valuedField],
      { reason: 'input-value' },
    ],
    [
      'a valued container, a valued field and a secure field',
      [valuedContainer, valuedField, secureField],
      { reason: 'secure-field' },
    ],
  ];
  for (const [label, carriers, expected] of rows) {
    test(`${name}: ${EMPTY_CONTAINERS} empty containers leave the cause of ${label} unchanged (#1280)`, () => {
      assert.deepEqual(latched(among(container, carriers)), expected);
    });
  }

  test(`${name}: a container whose value comes only from its React control still names the generic kind (#1280)`, () => {
    const observed = among(
      container,
      [{ type: container, identifier: 'wifi' }],
      [{ role: 'switch', testID: 'wifi', value: true }],
    );
    assert.deepEqual(latched(observed), { reason: 'generic-value', kind: 'other' });
  });
}

const fact = (elements: ReturnType<typeof element>[], values: string[], unique = true) => ({
  values,
  secure: false,
  elements,
  associationUnique: unique,
});
const carrierOf = (kind: 'text' | 'other', ref: string) =>
  element(ref, '', { kind, nativeKind: kind, value: canary });

function directCause(elements: ReturnType<typeof element>[], facts: ReturnType<typeof fact>[]) {
  const observed = screen([element('@ready', 'Ready', { kind: 'text' }), ...elements]);
  capturePrivateScreen(observed, facts);
  const privacy = new ObservedPrivacy();
  privacy.observe(observed);
  return privacy.latched();
}

test('the first carrier on screen names the generic kind whatever order its facts arrive in (#1280)', () => {
  const first = carrierOf('text', '@first');
  const second = carrierOf('other', '@second');
  assert.deepEqual(
    directCause([first, second], [fact([second], [canary]), fact([first], [canary])]),
    { reason: 'generic-value', kind: 'text' },
  );
});

test('every element of a valued fact is a carrier, not only the first it lists (#1280)', () => {
  const first = carrierOf('text', '@first');
  const second = carrierOf('other', '@second');
  assert.deepEqual(directCause([first, second], [fact([second, first], [canary], false)]), {
    reason: 'generic-value',
    kind: 'text',
  });
});

test('a fact marks its element when any of its values is non-empty (#1280)', () => {
  const first = carrierOf('text', '@first');
  const second = carrierOf('other', '@second');
  assert.deepEqual(
    directCause([first, second], [fact([first], ['', canary]), fact([second], [canary])]),
    { reason: 'generic-value', kind: 'text' },
  );
});

for (const order of ['empty fact first', 'valued fact first'] as const) {
  test(`an element named by an empty fact and a valued fact is a carrier (${order}) (#1280)`, () => {
    const first = carrierOf('text', '@first');
    const second = carrierOf('other', '@second');
    const pair = [fact([first], []), fact([first], [canary])];
    assert.deepEqual(
      directCause(
        [first, second],
        [...(order === 'empty fact first' ? pair : pair.reverse()), fact([second], [canary])],
      ),
      { reason: 'generic-value', kind: 'text' },
    );
  });
}

test('a field whose only reported value is empty is not a carrier (#1280)', () => {
  const blank = element('@blank', 'Email', { kind: 'input', nativeKind: 'input' });
  const valued = carrierOf('other', '@valued');
  assert.deepEqual(directCause([blank, valued], [fact([blank], ['']), fact([valued], [canary])]), {
    reason: 'generic-value',
    kind: 'other',
  });
});

for (const policy of ['strict', 'non-strict'] as const) {
  for (const valued of [true, false]) {
    const withheld = valued && policy === 'strict';
    test(`${policy} screenshots are ${withheld ? 'withheld as a generic value' : 'published'} when ${valued ? 'one' : 'none'} of ${EMPTY_CONTAINERS} containers has a value (#1280)`, async () => {
      const observed = among('Other', valued ? [{ type: 'Other', value: canary }] : []);
      observed.elements.push(element('@ready', 'Ready', { kind: 'text' }));
      observed.visibleText.push('Ready');
      const f = walker(
        [observed, observed],
        scriptedJudge(() => assert.fail('literal check')),
      );
      f.deps.videoPolicy = policy;
      const ledger = await runPlan(parsePlan('✓ "Ready"\n✓ "Ready"').blocks!, f.deps);
      assert.equal(ledger.verdict, 'PASS');
      assert.deepEqual(
        ledger.mediaWithheld?.screenshots,
        withheld ? { reason: 'generic-value', kind: 'other', line: 1, count: 2 } : undefined,
      );
      assert.deepEqual(
        ledger.steps.map((row) => row.screenshotWithheld),
        withheld ? ['generic-value', 'generic-value'] : [undefined, undefined],
      );
      assert.deepEqual(
        ledger.steps.map((row) => row.screenshot !== undefined),
        withheld ? [false, false] : [true, true],
      );
    });
  }
}

// Counts every property read of the facts and of their value and element lists, so the result
// does not depend on the clock or the host. Valued carriers are text elements that only their
// fact marks as carriers; `extras` are screen elements with no fact at all.
function factReads(size: { empties: number; valued: number; extras?: number }) {
  const reads = { empties: 0, valued: 0 };
  const counted = <T extends object>(target: T, group: keyof typeof reads): T =>
    new Proxy(target, {
      get(inner, key, receiver) {
        reads[group]++;
        return Reflect.get(inner, key, receiver);
      },
    });
  const countedFact = (carrier: ReturnType<typeof element>, group: keyof typeof reads) =>
    counted(
      {
        values: counted(carrier.value ? [carrier.value] : [], group),
        secure: false,
        elements: counted([carrier], group),
        associationUnique: true,
      },
      group,
    );
  const valued = Array.from({ length: size.valued }, (_, i) => carrierOf('text', `@valued${i}`));
  const empties = Array.from({ length: size.empties }, (_, i) =>
    element(`@empty${i}`, '', { kind: 'other', nativeKind: 'other' }),
  );
  const extras = Array.from({ length: size.extras ?? 0 }, (_, i) =>
    element(`@extra${i}`, 'Row', { kind: 'text', nativeKind: 'text' }),
  );
  const observed = screen([...valued, ...empties, ...extras]);
  capturePrivateScreen(observed, [
    ...valued.map((carrier) => countedFact(carrier, 'valued')),
    ...empties.map((empty) => countedFact(empty, 'empties')),
  ]);
  const privacy = new ObservedPrivacy();
  privacy.observe(observed);
  assert.deepEqual(privacy.latched(), { reason: 'generic-value', kind: 'text' });
  return reads;
}

// The three scaling tests compare two runs of the same code on purpose: the stated intent is
// how the work grows, and a typed read count would pin an implementation detail instead.
test('screen elements that have no fact add no reads of any fact (#1280)', () => {
  const alone = factReads({ empties: 50, valued: 1 });
  assert.deepEqual(factReads({ empties: 50, valued: 1, extras: 200 }), alone);
  assert.deepEqual(factReads({ empties: 50, valued: 1, extras: 800 }), alone);
});

test('reads of an empty container fact do not grow with the number of containers (#1280)', () => {
  assert.equal(
    factReads({ empties: 800, valued: 1 }).empties / 800,
    factReads({ empties: 200, valued: 1 }).empties / 200,
  );
});

test('reads of a valued fact do not grow with the number of valued elements (#1280)', () => {
  assert.equal(
    factReads({ empties: 10, valued: 800 }).valued / 800,
    factReads({ empties: 10, valued: 200 }).valued / 200,
  );
});

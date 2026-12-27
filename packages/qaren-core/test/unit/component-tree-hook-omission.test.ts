import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildFiber, createSandbox } from './helpers/inject-harness.js';

const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.SYNTHETIC_INVALID_SIGNATURE';
const person = 'SYNTHETIC_PERSON_SENTINEL';
const address = 'SYNTHETIC_ADDRESS_SENTINEL';

test('the interactive tree omits queued hooks without inspecting payloads', () => {
  let payloadReads = 0;
  const root = buildFiber({
    name: 'SyntheticCarousel',
    props: { testID: 'synthetic-carousel' },
    children: [
      {
        name: 'Pressable',
        props: { testID: 'synthetic-next', onPress() {}, disabled: true },
      },
    ],
  });
  root.memoizedState = {
    queue: {},
    memoizedState: token,
    next: {
      queue: {},
      memoizedState: { session: { token }, user: { name: person, address } },
      next: {
        queue: {},
        memoizedState: {
          get personalData() {
            payloadReads++;
            return person;
          },
          toJSON() {
            payloadReads++;
            return { personalData: this.personalData };
          },
        },
        next: null,
      },
    },
  };
  const sandbox = createSandbox({ fiberRoot: root });
  const helperText = sandbox.__QAREN.getTree({ interactiveOnly: true });
  const tree = JSON.parse(helperText);

  assert.equal(tree.verdict.state, 'ok');
  assert.equal(tree.verdict.complete, true);
  assert.equal(tree.verdict.path, 'interactive');
  for (const omitted of ['hookStates', token, person, address]) {
    assert.equal(helperText.includes(omitted), false, `tree must omit ${omitted}`);
  }
  assert.equal(payloadReads, 0, 'tree reads must not call hook payload getters or toJSON');
  assert.deepEqual(tree.interactive, [
    {
      role: 'button',
      capabilities: { press: true, fill: false },
      testID: 'synthetic-next',
      disabled: true,
    },
  ]);
});

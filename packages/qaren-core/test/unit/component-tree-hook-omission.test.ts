import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildFiber, createSandbox } from './helpers/inject-harness.js';

const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.SYNTHETIC_INVALID_SIGNATURE';
const person = 'SYNTHETIC_PERSON_SENTINEL';
const address = 'SYNTHETIC_ADDRESS_SENTINEL';

for (const filter of [undefined, 'carousel']) {
  test(`component tree omits queued hooks without inspecting payloads (${filter ?? 'unfiltered'})`, () => {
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
    const helperText = sandbox.__QAREN.getTree({ filter, maxDepth: 4 });
    const tree = JSON.parse(helperText);

    assert.equal(tree.verdict.state, 'ok');
    assert.equal(tree.verdict.complete, true);
    assert.equal(tree.verdict.path, filter ? 'filter' : 'full');
    for (const omitted of ['hookStates', token, person, address]) {
      assert.equal(helperText.includes(omitted), false, `tree must omit ${omitted}`);
    }
    assert.equal(payloadReads, 0, 'tree reads must not call hook payload getters or toJSON');
    assert.deepEqual(tree.tree, {
      component: 'SyntheticCarousel',
      testID: 'synthetic-carousel',
      children: [
        {
          component: 'Pressable',
          testID: 'synthetic-next',
          disabled: true,
          props: { onPress: '[Function]', disabled: true },
        },
      ],
    });
  });
}

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { QaDispatchContext } from '../../../dist/domain/qa-dispatch.js';
import { dismissAndroidKeyboardForQa } from '../../../dist/qa/android-ime.js';

const moduleName = 'node_modules/react-native/Libraries/Components/TextInput/TextInputState.js';
const context = () => new QaDispatchContext(2000, () => 0);

function helperWorld() {
  const host = {
    get value() {
      throw new Error('must not inspect input values');
    },
  };
  let input: object | null = host;
  const calls: unknown[] = [];
  const record = {
    isInitialized: true,
    verboseName: moduleName,
    publicModule: {
      exports: {
        default: {
          currentlyFocusedInput: () => input,
          isTextInput: (candidate: unknown) => candidate !== null && candidate === input,
          blurTextInput: (candidate: unknown) => calls.push(candidate),
        },
      },
    },
  };
  const modules = new Map<number, object>([[42, record]]);
  const world = createContext({ __r: { getModules: () => modules } });
  const client = {
    helperWorldGeneration: 3,
    withPrivateHelperWorld: <T>(
      run: (evaluate: (expression: string) => Promise<unknown>) => Promise<T>,
    ) => run(async (expression) => runInContext(expression, world)),
  };
  return {
    client,
    calls,
    host,
    modules,
    record,
    unfocus: () => {
      input = null;
    },
  };
}

test('AI-796 A1 invokes one registered blur with no selector, no key and no value read', async () => {
  const { client, calls, host, modules, record, unfocus } = helperWorld();
  const dispatched = context();
  assert.equal(await dismissAndroidKeyboardForQa(client, 3, dispatched, () => 0), 'js');
  assert.deepEqual(calls, [host]);
  assert.equal(dispatched.authorizations, 1);
  modules.set(43, record);
  assert.equal(await dismissAndroidKeyboardForQa(client, 3, context(), () => 0), 'none');
  modules.delete(43);
  unfocus();
  assert.equal(await dismissAndroidKeyboardForQa(client, 3, context(), () => 0), 'none');
  assert.deepEqual(calls, [host]);
});

test('AI-796 A1 changed runtime and lost reply cannot re-send clearance', async () => {
  let sends = 0;
  const client = {
    helperWorldGeneration: 3,
    withPrivateHelperWorld: <T>(run: (evaluate: () => Promise<unknown>) => Promise<T>) =>
      run(async () => {
        sends++;
        throw new Error('lost reply');
      }),
  };
  await assert.rejects(
    dismissAndroidKeyboardForQa(client, 2, context(), () => 0),
    /ACTION_CONTEXT_CHANGED/,
  );
  assert.equal(sends, 0);
  await assert.rejects(
    dismissAndroidKeyboardForQa(client, 3, context(), () => 0),
    /ACTION_CONTEXT_CHANGED/,
  );
  assert.equal(sends, 1);
});

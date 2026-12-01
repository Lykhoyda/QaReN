import type { CDPClient } from '../cdp-client.js';
import { isAbort } from '../domain/cancellation.js';
import type { QaDispatchContext } from '../domain/qa-dispatch.js';

// Ask the application's already initialized RN registry to blur its current input.
// React Native's Android blur uses the view's IME window token.
const BLUR_FOCUSED_INPUT = `(function () {
  var metro = globalThis.__r;
  if (!metro || typeof metro.getModules !== 'function') return false;
  var modules = metro.getModules();
  if (!modules || typeof modules.values !== 'function') return false;
  var entries = modules.values();
  var match = null;
  for (var i = 0; i <= 20000; i++) {
    var entry = entries.next();
    if (entry.done) {
      var state = match && match.publicModule && match.publicModule.exports && match.publicModule.exports.default;
      if (!state || typeof state.currentlyFocusedInput !== 'function' ||
          typeof state.isTextInput !== 'function' || typeof state.blurTextInput !== 'function') return false;
      var input = state.currentlyFocusedInput();
      if (input == null || !state.isTextInput(input)) return false;
      state.blurTextInput(input);
      return true;
    }
    if (i === 20000) return false;
    var mod = entry.value;
    if (mod && mod.isInitialized === true && typeof mod.verboseName === 'string' &&
        mod.verboseName.endsWith('/react-native/Libraries/Components/TextInput/TextInputState.js')) {
      if (match !== null) return false;
      match = mod;
    }
  }
  return false;
})()`;

type HelperWorld = Pick<CDPClient, 'helperWorldGeneration' | 'withPrivateHelperWorld'>;

export async function dismissAndroidKeyboardForQa(
  client: HelperWorld,
  generation: number,
  context: QaDispatchContext,
  now: () => number,
): Promise<'js' | 'none'> {
  if (generation !== client.helperWorldGeneration) return context.invalidate(true);
  try {
    return await client.withPrivateHelperWorld(async (evaluate) => {
      if (generation !== client.helperWorldGeneration) return context.invalidate(true);
      context.authorize();
      return (await evaluate(BLUR_FOCUSED_INPUT, Math.min(1500, context.deadline - now()))) === true
        ? 'js'
        : 'none';
    });
  } catch (error) {
    if (isAbort(error)) throw error;
    context.assertComplete();
    return context.invalidate(context.authorizations === 0);
  }
}

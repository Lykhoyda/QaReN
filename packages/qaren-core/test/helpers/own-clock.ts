// A clock that moves only when the test moves it, so a busy computer cannot use up a deadline.
// Date, performance and timers move together: the core reads a deadline from one and ends work with another.
import { syncBuiltinESMExports } from 'node:module';
import type { TestContext } from 'node:test';

// Starts the clock at 0. The returned function moves it and lets the work that became due run.
export function ownClock(t: TestContext): (ms: number) => Promise<void> {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  // A named import of node:timers/promises keeps the real timer until the exports are synced.
  syncBuiltinESMExports();
  t.mock.method(performance, 'now', () => Date.now());
  t.after(() => {
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
  return async (ms) => {
    t.mock.timers.tick(ms);
    await new Promise(setImmediate);
  };
}

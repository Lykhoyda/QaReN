// The runner saw the app process gone; content-free, so it may leave capture unmasked.
export class AppProcessGoneError extends Error {
  constructor() {
    super(
      'APP_PROCESS_CHANGED: the app process is not running; inspect the crash report and re-run the plan',
    );
    this.name = 'AppProcessGoneError';
  }
}

// How long after a first look a second one tells a short-lived child from the app.
export const PROCESS_LOOK_MS = 1_000;

// The ids of a first `pidof` look that are the app itself. A short-lived child carries the app's name too: its
// parent is the app, another id of that same look, or process 1 once the app that forked it has ended.
export function appProcessIds(
  first: readonly number[],
  parents: ReadonlyMap<number, number>,
  starting: readonly number[] = [],
): number[] {
  return first.filter((id) => {
    const parent = parents.get(id);
    return (
      parent !== undefined &&
      parent !== 1 &&
      !starting.includes(parent) &&
      !(first.includes(parent) && parent !== id)
    );
  });
}

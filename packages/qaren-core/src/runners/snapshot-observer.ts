import type { ToastAnswer } from '../qa/listed-private.js';
import { type AndroidToast, validateAndroidToast } from '../qa/screen.js';

type SnapshotObserver = (nodes: readonly unknown[] | undefined, answer?: ToastAnswer) => void;

let observer: SnapshotObserver | undefined;

export function observeSnapshots(next: SnapshotObserver | undefined): void {
  observer = next;
}

export const snapshotsObserved = (): boolean => observer !== undefined;

let moments = 0;
// The place of a request or an answer in the order of all of them.
export const nextMoment = (): number => (moments += 1);

// Called where a runner's reply is decoded, because its callers may drop a snapshot and take another one. One that was
// asked for the toast and brought none back, also because it was lost or refused, reaches the observer with an
// unreadable one: the next snapshot can be too late for it. `asked`: when the toast was asked for.
export function noteSnapshotReply<T>(reply: T, asked?: number, look?: string): T {
  if (observer) {
    const data = (
      reply as { data?: { nodes?: unknown; toast?: unknown; earlierToasts?: object } } | undefined
    )?.data;
    const nodes = Array.isArray(data?.nodes) ? data.nodes : undefined;
    const answer: ToastAnswer | undefined = asked
      ? {
          toast: toastToPublish(data?.toast),
          look,
          asked,
          answered: nextMoment(),
          earlier: Object.entries(data?.earlierToasts ?? {}).map(([id, raw]) => [
            id,
            toastToPublish(raw),
          ]),
        }
      : undefined;
    if (nodes || answer) observer(nodes, answer);
  }
  return reply;
}

// A check takes a queue that is no list for an empty one. It can still hold a listed text, so publishing must not.
function toastToPublish(raw: unknown): AndroidToast {
  const toast = validateAndroidToast(raw);
  const queue = (raw as { queuedTexts?: unknown } | undefined)?.queuedTexts;
  return 'text' in toast && queue !== undefined && !Array.isArray(queue)
    ? { ...toast, queuedUnreadable: true }
    : toast;
}

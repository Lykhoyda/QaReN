import { type AndroidToast, validateAndroidToast } from '../qa/screen.js';

interface ToastAnswer {
  toast: AndroidToast;
  look?: string;
  // By look: the toasts that were late for the answers of those looks.
  earlier: [look: string, toast: AndroidToast][];
}

type SnapshotObserver = (nodes: readonly unknown[] | undefined, answer?: ToastAnswer) => void;

let observer: SnapshotObserver | undefined;

export function observeSnapshots(next: SnapshotObserver | undefined): void {
  observer = next;
}

export const snapshotsObserved = (): boolean => observer !== undefined;

// Called where a runner's reply is decoded, because its callers may drop a snapshot and take another one. One that was
// asked for the toast and brought none back, also because it was lost or refused, reaches the observer with an
// unreadable one: the next snapshot can be too late for it.
export function noteSnapshotReply<T>(reply: T, toastAsked = false, look?: string): T {
  if (observer) {
    const data = (
      reply as { data?: { nodes?: unknown; toast?: unknown; earlierToasts?: object } } | undefined
    )?.data;
    const nodes = Array.isArray(data?.nodes) ? data.nodes : undefined;
    const answer: ToastAnswer | undefined = toastAsked
      ? {
          toast: toastToPublish(data?.toast),
          look,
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

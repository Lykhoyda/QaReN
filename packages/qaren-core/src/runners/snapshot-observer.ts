import { type AndroidToast, validateAndroidToast } from '../qa/screen.js';

type SnapshotObserver = (nodes: readonly unknown[] | undefined, toast?: AndroidToast) => void;

let observer: SnapshotObserver | undefined;

export function observeSnapshots(next: SnapshotObserver | undefined): void {
  observer = next;
}

export const snapshotsObserved = (): boolean => observer !== undefined;

// Called where a runner's reply is decoded, because its callers may drop a snapshot and take another one. One that was
// asked for the toast and brought none back, also because it was lost or refused, reaches the observer with an
// unreadable one: the next snapshot can be too late for it.
export function noteSnapshotReply<T>(reply: T, toastAsked = false): T {
  if (observer) {
    const data = (reply as { data?: { nodes?: unknown; toast?: unknown } } | undefined)?.data;
    const nodes = Array.isArray(data?.nodes) ? data.nodes : undefined;
    const toast = toastAsked ? toastToPublish(data?.toast) : undefined;
    if (nodes || toast) observer(nodes, toast);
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

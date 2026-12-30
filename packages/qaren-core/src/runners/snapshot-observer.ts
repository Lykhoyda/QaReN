import { type AndroidToast, validateAndroidToast } from '../qa/screen.js';

type SnapshotObserver = (nodes: readonly unknown[], toast?: AndroidToast) => void;

let observer: SnapshotObserver | undefined;

export function observeSnapshots(next: SnapshotObserver | undefined): void {
  observer = next;
}

export const snapshotsObserved = (): boolean => observer !== undefined;

// Called where a runner's reply is decoded, because its callers may drop a snapshot and take another one. A reply that
// was asked for the toast and leaves it out reaches the observer as an unreadable one.
export function noteSnapshotReply<T>(reply: T, toastAsked = false): T {
  const data = observer && (reply as { data?: { nodes?: unknown; toast?: unknown } })?.data;
  if (Array.isArray(data?.nodes))
    observer?.(data.nodes, toastAsked ? validateAndroidToast(data.toast) : undefined);
  return reply;
}

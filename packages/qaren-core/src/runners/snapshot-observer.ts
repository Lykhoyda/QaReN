type SnapshotObserver = (nodes: readonly unknown[]) => void;

let observer: SnapshotObserver | undefined;

export function observeSnapshots(next: SnapshotObserver | undefined): void {
  observer = next;
}

// Called where a runner's reply is decoded, because its callers may drop a snapshot and take another one.
export function noteSnapshotReply<T>(reply: T): T {
  const nodes = observer && (reply as { data?: { nodes?: unknown } } | undefined)?.data?.nodes;
  if (Array.isArray(nodes)) observer?.(nodes);
  return reply;
}

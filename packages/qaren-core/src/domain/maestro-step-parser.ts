export interface ExecErrorClass {
  timedOut: boolean;
  outputTruncated: boolean;
}

// execFile timeout kills the child (killed===true, signal 'SIGTERM', code null).
// A 10MB maxBuffer overflow ALSO rejects with killed===true but code
// 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' — that's truncation, not a timeout, so it
// must not be mislabeled. `killed` is authoritative; `code` only subtracts the
// overflow case (a SIGTERM-trapping child can leave a non-null exit code).
export function classifyExecError(err: unknown): ExecErrorClass {
  const e = err as { killed?: unknown; code?: unknown } | null;
  const killed = e?.killed === true;
  const overflow = e?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
  return { timedOut: (killed || e?.code === 'ETIMEDOUT') && !overflow, outputTruncated: overflow };
}

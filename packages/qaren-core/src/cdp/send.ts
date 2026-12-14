import type WebSocket from 'ws';
import { ledger, type Complete } from '../qa/fixture/send-ledger.js';

export type Evaluation = 'read' | 'blur' | 'inject' | 'requestFault' | 'asyncSlot';

// Only known protocol methods may survive a forwarded frame. An arbitrary string is not metadata.
const methods = new Set([
  'Runtime.enable',
  'Runtime.evaluate',
  'Runtime.getHeapUsage',
  'Debugger.enable',
  'Debugger.resume',
  'Log.enable',
  'Log.disable',
  'Profiler.enable',
  'Profiler.disable',
  'Profiler.start',
  'Profiler.stop',
  'Network.enable',
  'Network.disable',
  'Network.getResponseBody',
  'HeapProfiler.enable',
  'HeapProfiler.disable',
  'HeapProfiler.startTrackingHeapObjects',
  'HeapProfiler.takeHeapSnapshot',
]);

// Forwarded upstream messages do not inherit the original evaluator's authority or classification.
export function sendSocket(
  ws: WebSocket,
  bytes: string,
  origin: 'upstream' | 'consumer' | { method: string; id: number; evaluation?: Evaluation },
): Complete | undefined {
  const record = ledger();
  if (!record) {
    ws.send(bytes);
    return;
  }
  let method: unknown;
  if (typeof origin === 'object') method = origin.method;
  else if (origin === 'upstream') {
    try {
      method = JSON.parse(bytes)?.method;
    } catch {
      // A malformed frame is still a send, never a proven read.
    }
  }
  const verb = typeof method === 'string' && methods.has(method) ? method : 'unknown';
  const cdpClass =
    origin === 'consumer'
      ? 'consumer'
      : verb === 'Debugger.resume'
        ? 'debuggerResume'
        : verb === 'Runtime.evaluate' && typeof origin === 'object' && origin.evaluation
          ? origin.evaluation
          : 'unclassified';
  const complete = record.intent({
    class: 'cdp',
    verb,
    cdpClass,
    mutation: cdpClass !== 'read' && cdpClass !== 'consumer',
    commandId: typeof origin === 'object' ? origin.id : undefined,
  });
  try {
    ws.send(bytes);
    if (typeof origin === 'object') return complete;
    complete('sent');
  } catch (error) {
    complete('unknown');
    throw error;
  }
}

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { QaDispatchError } from '../../../dist/domain/qa-dispatch.js';
import {
  entryMismatchOf,
  extractMutationDisposition,
} from '../../../dist/handlers/device-interact.js';
import { HandlerError, describeError, fillEvidence, unwrap } from '../../../dist/qa/adapt.js';
import { AppProcessGoneError } from '../../../dist/qa/capture.js';
import * as liveHit from '../../../dist/qa/live-hit.js';
import { isRecord } from '../../../dist/qa/questions.js';
import { createStop } from '../../../dist/qa/stop.js';
import { observeTiming, type TimingContext } from '../../../dist/qa/timing.js';
import type { ActResult } from '../../../dist/qa/walker.js';
import type { ToolResult } from '../../../dist/utils.js';

export function actAdapter(throwSink = false) {
  const source = readFileSync(new URL('../../../dist/qa/walk.js', import.meta.url), 'utf8');
  const from = source.indexOf('function act(');
  const to = source.indexOf('// Attach over CDP', from);
  assert.ok(from >= 0 && to > from);
  const logs: string[] = [];
  const stop = createStop();
  // Execute the built action adapter without starting the wire, CDP, or a device session.
  const act: (
    handler: () => Promise<ToolResult>,
    proven: boolean,
    timing?: TimingContext,
  ) => Promise<ActResult> = runInNewContext(`${source.slice(from, to)}; act`, {
    observeTiming,
    QaDispatchError,
    AppProcessGoneError,
    HandlerError,
    extractMutationDisposition,
    entryMismatchOf,
    describeError,
    fillEvidence,
    unwrap,
    isRecord,
    sentAfterUnavailableRead: liveHit.sentAfterUnavailableRead,
    stop,
    log: (line: string) => {
      logs.push(line);
      if (throwSink) throw new Error('PRIVATE-log-sink');
    },
  });
  return { act, logs, stop };
}

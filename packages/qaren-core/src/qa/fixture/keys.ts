import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { TEST_APP, type Tag } from './read-role.js';
import { SendLedger, withLedger } from './send-ledger.js';

type Launch = {
  android: string[];
  ios: { RN_QAREN_FIXTURE: string; TEST_RUNNER_RN_QAREN_FIXTURE: string };
};

function verify(bytes: Buffer, expected: Buffer): Tag | undefined {
  const reply: unknown = JSON.parse(bytes.toString());
  if (
    !reply ||
    typeof reply !== 'object' ||
    !('mac' in reply) ||
    typeof reply.mac !== 'string' ||
    !/^[a-f0-9]{64}$/.test(reply.mac) ||
    !timingSafeEqual(expected, Buffer.from(reply.mac, 'hex')) ||
    !('tag' in reply) ||
    !reply.tag ||
    typeof reply.tag !== 'object'
  )
    return;
  const { tag } = reply;
  if (
    'role' in tag &&
    (tag.role === 'after-press' || tag.role === 'after-blur') &&
    'line' in tag &&
    typeof tag.line === 'number' &&
    Number.isSafeInteger(tag.line) &&
    tag.line > 0
  )
    return { role: tag.role, line: tag.line };
}

// A single budget includes connecting, sending the challenge, receiving and verifying the reply.
async function hello(nonce: string, port: number): Promise<Tag | undefined> {
  const end = performance.now() + 200;
  const instanceId = randomUUID();
  const c = randomBytes(32).toString('hex');
  const expected = createHmac('sha256', nonce)
    .update(instanceId + c + 'core')
    .digest();
  const socket = createConnection({ host: '127.0.0.1', port });
  const timer = setTimeout(() => socket.destroy(), Math.max(0, end - performance.now()));
  try {
    // Core's process time origin identifies this JS lifetime, not a native reader birth.
    socket.write(
      `${JSON.stringify({ role: 'core', instanceId, pid: process.pid, birth: performance.timeOrigin, c })}\n`,
    );
    let message = Buffer.alloc(0);
    for await (const chunk of socket) {
      if (message.length + chunk.length > 1024 || performance.now() >= end) return;
      message = Buffer.concat([message, chunk]);
      if (message.includes(10)) {
        const tag = verify(message, expected);
        return performance.now() < end ? tag : undefined;
      }
    }
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}

// A walk is the only request in its Core child. Every replacement shares the first decision.
let prepare: ((target: string) => Promise<Launch | undefined> | undefined) | undefined;
export const prepareReader = (target: string) => prepare?.(target);

export async function withFixture<T>(
  request: { appId: string; runDir: string },
  run: () => Promise<T>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<T> {
  const value = env.QAREN_RECOVERY_FIXTURE;
  const path = env.QAREN_RECOVERY_LEDGER;
  for (const name of Object.keys(env)) {
    if (
      /^(?:TEST_RUNNER_)?RN_QAREN_FIXTURE/i.test(name) ||
      /^QAREN_RECOVERY_(FIXTURE|LEDGER)$/i.test(name)
    )
      delete env[name];
  }
  const match = value?.match(/^([a-f0-9]{64}):([1-9]\d{0,4})$/);
  if (
    !match ||
    !value ||
    !path ||
    request.appId !== TEST_APP ||
    Number(match[2]) > 65535 ||
    path !== join(request.runDir, 'recovery-sends.jsonl') ||
    prepare
  )
    return run();
  const record = new SendLedger();
  let first: Promise<Launch | undefined> | undefined;
  prepare = (target) => {
    if (target !== TEST_APP || !record.available) {
      record.discard();
      return;
    }
    return (first ??= hello(match[1], Number(match[2]))
      .catch(() => undefined)
      .then((tag) => {
        if (!tag || !record.arm(path, tag)) {
          record.discard();
          return;
        }
        return {
          android: ['-e', 'RN_QAREN_FIXTURE', value],
          ios: { RN_QAREN_FIXTURE: value, TEST_RUNNER_RN_QAREN_FIXTURE: value },
        };
      }));
  };
  const finish = () => record.finish();
  process.once('exit', finish);
  try {
    return await withLedger(record, run);
  } finally {
    prepare = undefined;
    process.off('exit', finish);
    finish();
  }
}

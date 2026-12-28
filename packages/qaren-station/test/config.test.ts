// Intent: a mistake in the station's config is named before the station watches anything.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError, parseConfig } from '../src/config.ts';

const valid = {
  repository: 'owner/app',
  app: '/station/app',
  qarenConfig: '/station/app.yaml',
  qaren: '/station/bin/qaren',
  qarenHome: '/station/home',
  device: '00000000-0000-4000-8000-000000000001',
  state: '/station/state',
  defaultPlan: '/station/default.md',
};

test('the documented defaults apply', () => {
  const config = parseConfig(valid);
  assert.equal(config.pollSeconds, 25);
  assert.equal(config.lastResortSeconds, 14_400);
  assert.equal(config.machine, null);
  assert.deepEqual(config.signIn, { kind: 'gh' });
});

const mistakes: [string, Record<string, unknown>, RegExp][] = [
  ['a misspelled key', { polSeconds: 30 }, /unknown key polSeconds/],
  ['a missing value', { device: undefined }, /device is required/],
  ['a relative path', { state: 'state' }, /state must be an absolute path/],
  ['a device name instead of its UUID', { device: 'iPhone 17' }, /UUID/],
  ['a repository address', { repository: 'https://github.com/owner/app' }, /owner\/name/],
  ['a host name with a domain as the machine', { machine: 'mac.example.com' }, /machine must be/],
  ['a machine name of 33 characters', { machine: 'a'.repeat(33) }, /machine must be/],
  ['a zero interval', { pollSeconds: 0 }, /pollSeconds must be a positive number/],
  ['an unknown sign-in', { signIn: { kind: 'token' } }, /signIn.kind must be gh/],
  [
    'a webhook on every path',
    { webhook: { port: 8787, path: '/', secretFile: '/station/secret' } },
    /webhook.path must/,
  ],
  [
    'a webhook secret in the config itself',
    { webhook: { port: 8787, path: '/github', secret: 'x' } },
    /unknown key webhook.secret/,
  ],
  ['a value among the variable names', { passEnvironment: ['A=b'] }, /variable names/],
];
for (const [name, change, message] of mistakes) {
  test(`${name} is refused by name`, () => {
    assert.throws(
      () => parseConfig({ ...valid, ...change }),
      (error) => error instanceof ConfigError && message.test(error.message),
    );
  });
}

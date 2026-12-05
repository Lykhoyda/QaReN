// `qaren cleanup` releases the core's Android runner from Rust, without a Node
// runtime, so the CLI names the runner's device port and packages itself. This
// sync test pins them equal to the core's (same style as gh-383-protocol-sync).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ANDROID_RUNNER_PACKAGES,
  LEGACY_ANDROID_RUNNER_PACKAGES,
} from '../../dist/domain/android-runner-identity.js';

const CORE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_ANDROID = readFileSync(
  join(CORE_ROOT, '..', 'qaren-cli', 'src', 'adapters', 'android.rs'),
  'utf8',
);
const CLIENT = readFileSync(
  join(CORE_ROOT, 'src', 'runners', 'qaren-android-runner-client.ts'),
  'utf8',
);

function match(src: string, regex: RegExp, what: string): RegExpMatchArray {
  const m = src.match(regex);
  assert.ok(m, `${what} must be declared (${regex})`);
  return m;
}

test('the CLI runner device port equals the core DEFAULT_PORT', () => {
  const cli = Number(
    match(CLI_ANDROID, /pub const RUNNER_DEVICE_PORT: u16 = (\d+);/, 'RUNNER_DEVICE_PORT')[1],
  );
  const core = Number(match(CLIENT, /const DEFAULT_PORT = (\d+);/, 'DEFAULT_PORT')[1]);
  assert.equal(cli, core);
});

for (const [name, core] of [
  ['RUNNER_PACKAGES', ANDROID_RUNNER_PACKAGES],
  ['LEGACY_RUNNER_PACKAGES', LEGACY_ANDROID_RUNNER_PACKAGES],
] as const) {
  test(`R5 the CLI ${name} equal the core's exact Android runner IDs`, () => {
    const declared = new RegExp(`pub const ${name}: \\[&str; 2\\] = \\[([^\\]]*)\\];`);
    const body = match(CLI_ANDROID, declared, name)[1];
    assert.deepEqual(
      [...body.matchAll(/"([^"]+)"/g)].map((m) => m[1]),
      [...core],
    );
  });
}

test('the CLI and the core recognise the same runner processes dump', () => {
  const cli = match(
    CLI_ANDROID,
    /const PROCESSES_HEADER: &str = "([^"]+)";/,
    'PROCESSES_HEADER',
  )[1];
  const core = match(CLIENT, /const PROCESSES_HEADER = '([^']+)';/, 'PROCESSES_HEADER')[1];
  assert.equal(cli, core);
  assert.doesNotMatch(CLIENT, /'activity',\s*'instrumentation'/);
});

// Three more pairs the CLI and the core keep by hand: a refusal sentence the CLI
// matches by its opening words, the refusal codes the CLI maps, and the
// saved-action header keys both sides read. These three are the accepted exception
// to the rule against source-text tests: the Rust and TypeScript sides share no
// runtime interface that could compare them.
const CLI_SRC = join(CORE_ROOT, '..', 'qaren-cli', 'src');
const CLI_FAILURE = readFileSync(join(CLI_SRC, 'failure.rs'), 'utf8');
const CLI_RUN = readFileSync(join(CLI_SRC, 'run.rs'), 'utf8');
const CLI_ACTIONS = readFileSync(join(CLI_SRC, 'actions.rs'), 'utf8');
const CORE_SRC = join(CORE_ROOT, 'src');
const WALKER = readFileSync(join(CORE_SRC, 'qa', 'walker.ts'), 'utf8');
const ACTION_HEADER = readFileSync(join(CORE_SRC, 'domain', 'reusable-action.ts'), 'utf8');

// One function's text, from its signature to its closing brace at `indent`.
function fnText(src: string, signature: string, indent = ''): string {
  const start = src.indexOf(signature);
  assert.notEqual(start, -1, `${signature} must be declared`);
  const end = src.indexOf(`\n${indent}}\n`, start);
  assert.notEqual(end, -1, `${signature} must close`);
  return src.slice(start, end);
}

test('the CLI walk-time runner-down prefix opens the sentence the walker refuses with', () => {
  const sentence = match(WALKER, /const RUNNER_DOWN =\s*"([^"]+)";/, 'RUNNER_DOWN')[1];
  const prefix = match(
    fnText(CLI_FAILURE, 'pub fn core_refusal_next_action_for(', '    '),
    /message\.starts_with\(\s*"([^"]+)",?\s*\)/,
    'the runner-down message prefix',
  )[1];
  assert.ok(
    sentence.startsWith(prefix),
    `walker.ts RUNNER_DOWN must start with the words failure.rs matches: ${prefix}`,
  );
});

test('every core refusal code the CLI maps is one the core can send', () => {
  const arms = [
    fnText(CLI_RUN, 'fn refusal_code(code: &str)'),
    fnText(CLI_FAILURE, 'pub fn core_refusal_next_action(code: &str)', '    '),
    fnText(CLI_FAILURE, 'pub fn core_refusal_next_action_for(', '    '),
    fnText(CLI_FAILURE, 'pub fn core_refusal_subreason(code: &str)', '    '),
  ].join('\n');
  const mapped = [
    ...new Set([...arms.matchAll(/"([A-Z][A-Z0-9_]+)"(?=\s*(?:\||=>))/g)].map((m) => m[1])),
  ];
  assert.ok(mapped.length >= 20, 'the CLI refusal tables must be read');
  const core = readdirSync(CORE_SRC, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .map((file) => readFileSync(join(CORE_SRC, file), 'utf8'))
    .join('\n');
  // The walker composes its development-overlay codes from this closed cause list.
  const causes = match(
    WALKER,
    /const DEV_ERROR_REFUSALS = \{([\s\S]*?)\n\} as const;/,
    'DEV_ERROR_REFUSALS',
  )[1];
  const composed = new Set(
    [...causes.matchAll(/^ {2}([A-Z][A-Z0-9_]+):/gm)].map((m) => `DEV_REDBOX_${m[1]}`),
  );
  const unknown = mapped.filter(
    (code) => !composed.has(code) && !new RegExp(`['"\`]${code}['"\`]`).test(core),
  );
  assert.deepEqual(unknown, [], 'the CLI maps refusal codes the core never sends');
});

test('the CLI and the core read the same saved-action header keys', () => {
  const list = match(
    fnText(CLI_ACTIONS, 'pub fn header(text: &str'),
    /matches!\(\s*key,([^)]*)\)/,
    'the CLI header key list',
  )[1];
  const cli = [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const core = [
    ...fnText(ACTION_HEADER, 'export function parseM7Header(').matchAll(/key === '([^']+)'/g),
  ].map((m) => m[1]);
  assert.deepEqual(cli.toSorted(), core.toSorted());
});

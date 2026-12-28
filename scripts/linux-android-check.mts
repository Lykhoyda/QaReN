#!/usr/bin/env node
// Judges one qaren check of the Expo compat fixture in the Linux Android workflow
// (.github/workflows/linux-android.yml). Reads only files the check wrote; prints key=value facts
// the workflow reads back, then verdict=accepted or verdict=rejected, and exits 0 or 1 to match.
// Output is public: it carries numbers, fixed words and short tokens, never screen text, paths or
// free-form details.
//
//   node scripts/linux-android-check.mts live-metro <runs-dir> <names-before> <out.json>
//     While a check runs: copy Metro's pid and group from the one new run record that names them.
//     Exits 0 once captured and 2 while nothing is recorded yet.
//   node scripts/linux-android-check.mts new-run <runs-dir> <names-before>
//     Prints the one new run whose record names it, even one that ended before Metro started;
//     exits 1 when there is none or more than one.
//   node scripts/linux-android-check.mts status <status.json> <run-id> <exit> cleaned|interrupted
//     `qaren status --json` for this run: cleaned with exit 0, or, for a run whose emulator was
//     stopped, the walking record its unclean teardown left: failed, exit 1, INTERRUPTED.
//   node scripts/linux-android-check.mts live-core <runs-dir> <run-id>
//     Prints the screen child's process group from that run's live record; exits 1 without one.
//   node scripts/linux-android-check.mts judge pass|fail <receipt.json> <exit> <app-root> \
//     <live-metro.json> <fail-line> <wrong-text>
//     pass: PASS, exit 0. fail: FAIL, exit 1, a definite step failure at <fail-line> for the wrong
//     text.
//   node scripts/linux-android-check.mts judge lost <receipt.json> <exit> <app-root> \
//     <live-metro.json> <stopped-after-line> - <progress.log>
//     The emulator was stopped after <stopped-after-line> passed: a refusal, exit 4, because the
//     Android runner went down at a later line, that cleans the host side, keeps the device claim
//     and names `qaren cleanup <run>` as the next step.
//   node scripts/linux-android-check.mts cleaned <cleanup.json> <run-id> <lost-receipt.json>
//     The `qaren cleanup --json` receipt after the stopped emulator is started again: result
//     cleaned, and every leg the lost run left open, the device claim among them, removed or
//     absent. Legs the lost run already cleaned leave its record, so cleanup does not list them.
//   node scripts/linux-android-check.mts project receipt|status|progress <in> <out.json>
//     An allowlisted projection for the uploaded evidence; exits 1 when the input is missing.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { constants } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';

type Json = Record<string, unknown>;
const record = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
const readJson = (path: string): Json | undefined => {
  try {
    return record(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return undefined;
  }
};
// A cleanup outcome's kind: removed, absent, kept, held, refused or unresolved.
const kind = (value: unknown): string =>
  typeof value === 'string' ? (value.match(/^[a-z]+/)?.[0] ?? 'malformed') : 'missing';
const proven = (value: unknown): boolean =>
  typeof value === 'string' && /^(removed( \(reclaimed [0-9]+ bytes\))?|absent)$/.test(value);
const RUN_ID = /^[A-Za-z0-9._-]+$/;
// When the emulator disappears mid-walk the walker finds its Android runner down and refuses that
// line with RN_ANDROID_RUNNER_DOWN, which the CLI reports as CORE_REFUSED with the core's code
// leading the detail. Other codes, such as a system dialog's DEVICE_UNAVAILABLE, are other causes.
const LOSS_CODE = 'CORE_REFUSED';
const LOSS_INNER = 'RN_ANDROID_RUNNER_DOWN';
const DEVICE_SIDE = ['adb_reverse', 'android_runner'];

// The core also takes a code from any exception whose message starts with a capital-letter word and
// a colon, which can be app text. So a word is public only when it is a system error's name or this
// commit's core or Android runner source quotes it; any other shows as unlisted. Some DEV_REDBOX_
// codes are assembled from parts and show as unlisted too, beside the CLI's own DEV_REDBOX.
const CODE_SOURCES = ['../packages/qaren-core/src', '../packages/qaren-android-runner/app/src'];
function publicCodes(): Set<string> {
  const codes = new Set(Object.keys(constants.errno));
  for (const source of CODE_SOURCES) {
    const root = join(import.meta.dirname, source);
    for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      if (!/\.(ts|kt)$/.test(file)) continue;
      const text = readFileSync(join(root, file), 'utf8');
      for (const [, code] of text.matchAll(/['"`]([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?=['"`:])/g))
        codes.add(code);
    }
  }
  return codes;
}
function innerCode(failure: Json): string {
  const detail = typeof failure.detail === 'string' ? failure.detail : '';
  const word = detail.match(/^([A-Z][A-Z0-9_]+):/)?.[1];
  if (!word) return 'none';
  return publicCodes().has(word) ? word : 'unlisted';
}

// Plan rows of the progress stream, in order: glyph and line.
function planRows(path: string): { glyph: string; line: number }[] {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  return text
    .split('\n')
    .map((row) => row.match(/^\s*([✓✗·↻])\s+([0-9]+)\s+\(/u))
    .filter((match) => match !== null)
    .map((match) => ({ glyph: match[1], line: Number(match[2]) }));
}

function newRun(runsDir: string, beforeFile: string): number {
  const before = new Set(readFileSync(beforeFile, 'utf8').split('\n').filter(Boolean));
  let entries: string[];
  try {
    entries = readdirSync(runsDir).filter((entry) => !before.has(entry));
  } catch {
    return 1;
  }
  const runs = entries.filter(
    (entry) => RUN_ID.test(entry) && readJson(join(runsDir, entry, 'run.json'))?.run_id === entry,
  );
  if (runs.length !== 1) return 1;
  console.log(runs[0]);
  return 0;
}

function status(argv: string[]): number {
  const [file, runId, exitText, want] = argv;
  const problems: string[] = [];
  const receipt = readJson(file) ?? {};
  const code = record(receipt.failure).code;
  console.log(
    `status result=${kind(receipt.result)} phase=${kind(receipt.phase)} exit=${/^[0-9]+$/.test(exitText) ? exitText : 'none'} code=${typeof code === 'string' && /^[A-Z_]+$/.test(code) ? code : ''}`,
  );
  if (!RUN_ID.test(runId) || receipt.run_id !== runId)
    problems.push('the status is not this run’s');
  if (want === 'cleaned') {
    if (receipt.result !== 'cleaned' || exitText !== '0') problems.push('the run is not cleaned');
  } else if (want === 'interrupted') {
    if (
      receipt.result !== 'failed' ||
      exitText !== '1' ||
      receipt.phase !== 'walking' ||
      code !== 'INTERRUPTED'
    ) {
      problems.push('the run is not an interrupted walk');
    }
  } else problems.push('unknown status');
  return finish(problems);
}

function liveCore(runsDir: string, runId: string): number {
  if (!RUN_ID.test(runId)) return 1;
  const run = readJson(join(runsDir, runId, 'run.json'));
  const pgid = record(record(run?.resources).core).pgid;
  if (run?.run_id !== runId || !Number.isInteger(pgid) || (pgid as number) <= 1) return 1;
  console.log(String(pgid));
  return 0;
}

function liveMetro(runsDir: string, beforeFile: string, outFile: string): number {
  const before = new Set(readFileSync(beforeFile, 'utf8').split('\n').filter(Boolean));
  let entries: string[];
  try {
    entries = readdirSync(runsDir).filter((entry) => !before.has(entry));
  } catch {
    return 2;
  }
  // The runs directory also holds shared caches; only a folder whose record names it is a run.
  const captures: { run_id: string; pid: number; pgid: number }[] = [];
  for (const entry of entries) {
    const run = readJson(join(runsDir, entry, 'run.json'));
    if (!run) continue;
    const spawned = record(record(record(run.resources).metro).spawned);
    if (run.run_id === entry && Number.isInteger(spawned.pid) && Number.isInteger(spawned.pgid)) {
      captures.push({ run_id: entry, pid: spawned.pid as number, pgid: spawned.pgid as number });
    }
  }
  if (captures.length > 1) {
    console.error(`more than one new run with Metro: ${captures.length}`);
    return 1;
  }
  if (captures.length === 0) return 2;
  writeFileSync(outFile, `${JSON.stringify(captures[0])}\n`);
  return 0;
}

function finish(problems: string[]): number {
  for (const problem of problems) console.log(`problem=${problem}`);
  console.log(problems.length === 0 ? 'verdict=accepted' : 'verdict=rejected');
  return problems.length === 0 ? 0 : 1;
}

function judge(argv: string[]): number {
  const [name, receiptFile, exitText, appRoot, liveMetroFile, failLine, wrongText, progressFile] =
    argv;
  const problems: string[] = [];
  const receipt = readJson(receiptFile) ?? {};
  if (Object.keys(receipt).length === 0) problems.push('the receipt is missing or not JSON');
  const runId = typeof receipt.run_id === 'string' ? receipt.run_id : '';
  const runIdOk = RUN_ID.test(runId) && runId !== 'none';
  if (!runIdOk) problems.push('receipt has no run id');
  console.log(`run_id=${runIdOk ? runId : 'none'}`);
  const failure = receipt.failure ? record(receipt.failure) : undefined;
  const code =
    typeof failure?.code === 'string' && /^[A-Z_]+$/.test(failure.code) ? failure.code : '';
  const step = Number.isInteger(failure?.step) ? String(failure?.step) : '';
  const inner = failure ? innerCode(failure) : '';
  console.log(
    `result=${kind(receipt.result)} exit=${exitText} code=${code} inner=${inner} step=${step}`,
  );

  const cleanup = record(receipt.cleanup);
  for (const [leg, outcome] of Object.entries(cleanup)) {
    if (/^[a-z_]+$/.test(leg)) console.log(`cleanup ${leg}=${kind(outcome)}`);
  }
  if (name === 'lost') {
    // The host side is cleaned; the device side cannot be reached, so the run keeps the device
    // claim and names its own cleanup as the next step.
    for (const leg of ['core', 'metro']) {
      if (!proven(cleanup[leg])) problems.push(`cleanup leg ${leg} is not proven gone`);
    }
    const lease = cleanup.device_lease;
    if (typeof lease !== 'string' || !lease.startsWith('unresolved: retained:')) {
      problems.push('the device claim was not retained');
    }
    // Both device-side legs report an outcome; at least one could not reach the stopped emulator.
    for (const leg of DEVICE_SIDE) {
      if (!['removed', 'absent', 'unresolved', 'refused'].includes(kind(cleanup[leg]))) {
        problems.push(`cleanup leg ${leg} has no outcome`);
      }
    }
    if (!DEVICE_SIDE.some((leg) => ['unresolved', 'refused'].includes(kind(cleanup[leg])))) {
      problems.push('no device-side leg is left unresolved');
    }
    for (const [leg, outcome] of Object.entries(cleanup)) {
      if (['core', 'metro', 'device_lease', ...DEVICE_SIDE].includes(leg)) continue;
      if (!proven(outcome) && outcome !== 'kept') problems.push(`cleanup leg ${leg} is not clean`);
    }
    const next = typeof failure?.next_action === 'string' ? failure.next_action : '';
    if (!runIdOk || !next.includes(`qaren cleanup ${runId}`)) {
      problems.push('the next step is not this run’s cleanup');
    } else console.log('next_action=qaren-cleanup');
  } else {
    // Every leg of an Android run that keeps its emulator is removed or proven absent.
    for (const leg of ['core', 'metro', 'device_lease', ...DEVICE_SIDE]) {
      if (!proven(cleanup[leg])) problems.push(`cleanup leg ${leg} is not proven gone`);
    }
    for (const [leg, outcome] of Object.entries(cleanup)) {
      if (!proven(outcome) && outcome !== 'kept') problems.push(`cleanup leg ${leg} is not clean`);
    }
  }

  // A clean teardown drops Metro from the run record before the receipt, so the workflow
  // captured it from the live record; it must belong to this receipt's run.
  const live = readJson(liveMetroFile) ?? {};
  if (!runIdOk || live.run_id !== runId) problems.push('the live Metro capture is not this run’s');
  for (const key of ['pid', 'pgid']) {
    const value = live[key];
    if (Number.isInteger(value) && (value as number) > 1)
      console.log(`metro_${key}=${String(value)}`);
    else problems.push(`the live Metro capture has no ${key}`);
  }
  const core = record(receipt.core_cleanup);
  if (
    !runIdOk ||
    core.run_id !== runId ||
    !Number.isInteger(core.pgid) ||
    (core.pgid as number) <= 1
  ) {
    problems.push('the receipt has no core process group for this run');
  } else console.log(`core_pgid=${String(core.pgid)}`);

  // Files a run may add to the app: its saved plan and the blocks it wrote.
  const recipe = record(receipt.recipe);
  if (recipe.outcome === 'saved' && typeof recipe.path === 'string') {
    const path = isAbsolute(recipe.path) ? relative(appRoot, recipe.path) : recipe.path;
    if (path.startsWith('..') || !/^[A-Za-z0-9._/-]+$/.test(path)) {
      problems.push('the saved plan is outside the app or has an unexpected name');
    } else console.log(`allow=${path}`);
  }
  for (const slug of Array.isArray(receipt.blocks_written) ? receipt.blocks_written : []) {
    if (typeof slug === 'string' && /^[A-Za-z0-9._-]+$/.test(slug)) {
      console.log(`allow=.qaren/actions/${slug}.yaml`);
    } else problems.push('blocks_written holds an unexpected name');
  }

  if (name === 'pass') {
    if (exitText !== '0' || receipt.result !== 'pass' || failure) {
      problems.push('the control plan did not PASS with exit 0');
    }
  } else if (name === 'fail') {
    if (exitText !== '1' || receipt.result !== 'fail')
      problems.push('the changed plan did not FAIL with exit 1');
    if (code !== 'PLAN_STEP_FAILED') problems.push('the failure is not PLAN_STEP_FAILED');
    if (step !== failLine) problems.push('the receipt step is not the changed line');
    // The ledger tells a definite step failure from an obstructed or uncertain check.
    const ledgerPath = record(receipt.artifacts).ledger;
    const ledger = (typeof ledgerPath === 'string' && readJson(ledgerPath)) || {};
    if (typeof ledgerPath !== 'string') problems.push('the receipt names no ledger');
    const seen = record(ledger.failure);
    const seenText = typeof seen.seen === 'string' ? seen.seen : '';
    const seenStep = Number.isInteger(seen.step) ? String(seen.step) : '';
    console.log(
      `ledger verdict=${ledger.verdict === 'FAIL' ? 'FAIL' : 'other'} step=${seenStep} kind=${kind(seen.kind)}`,
    );
    if (ledger.verdict !== 'FAIL') problems.push('the ledger verdict is not FAIL');
    if (seenStep !== failLine) problems.push('the ledger failure is not at the changed line');
    if (seen.kind !== 'step') problems.push('the ledger does not mark a definite step failure');
    if (!seenText.startsWith(`"${wrongText}" is not satisfied on screen`)) {
      problems.push('the ledger failure is not the wrong text missing from the screen');
    }
    if (/CHECK_UNSURE|came in front/.test(seenText))
      problems.push('the ledger failure is uncertain or obstructed');
  } else if (name === 'lost') {
    // Losing the device is QaReN's to report as a typed refusal, never a verdict about the app.
    if (exitText !== '4' || receipt.result !== 'refused') {
      problems.push('the run without its emulator did not end as a refusal with exit 4');
    }
    if (code !== LOSS_CODE || inner !== LOSS_INNER) {
      problems.push('the refusal is not the Android runner going down');
    }
    // The refusal is at a line after the one that passed before the stop, and progress shows
    // that line passed and then the refused line failed.
    const stoppedAfter = Number(failLine);
    if (!(Number(step) > stoppedAfter)) problems.push('the refused line is not after the stop');
    const rows = planRows(progressFile ?? '');
    const passedAt = rows.findIndex((row) => row.glyph === '✓' && row.line === stoppedAfter);
    const refusedAt = rows.findIndex(
      (row, index) => index > passedAt && row.glyph === '✗' && String(row.line) === step,
    );
    if (passedAt < 0 || refusedAt < 0) {
      problems.push('progress does not show the stop line passing, then the refused line failing');
    }
  } else {
    problems.push('unknown check');
  }
  return finish(problems);
}

function cleaned(argv: string[]): number {
  const [file, runId, lostFile] = argv;
  const problems: string[] = [];
  const receipt = readJson(file) ?? {};
  if (receipt.run_id !== runId) problems.push('the cleanup receipt is not this run’s');
  console.log(`cleanup_result=${kind(receipt.result)}`);
  if (receipt.result !== 'cleaned') problems.push('the cleanup result is not cleaned');
  const cleanup = record(receipt.cleanup);
  for (const [leg, outcome] of Object.entries(cleanup)) {
    if (/^[a-z_]+$/.test(leg)) console.log(`cleanup ${leg}=${kind(outcome)}`);
    if (!proven(outcome) && outcome !== 'kept') problems.push(`cleanup leg ${leg} is not clean`);
  }
  const lost = readJson(lostFile) ?? {};
  if (lost.run_id !== runId) problems.push('the lost receipt is not this run’s');
  const owed = Object.entries(record(lost.cleanup))
    .filter(([, outcome]) => !proven(outcome) && outcome !== 'kept')
    .map(([leg]) => leg);
  if (!owed.includes('device_lease')) problems.push('the lost run owed no device claim');
  for (const leg of owed) {
    if (!proven(cleanup[leg])) problems.push(`owed leg ${leg} is not removed or absent`);
  }
  console.log(`owed_legs=${owed.filter((leg) => /^[a-z_]+$/.test(leg)).length}`);
  return finish(problems);
}

// Only numbers, booleans and short tokens pass; screen text, details and paths stay on the runner.
const token = (value: unknown): string | number | boolean | null => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string' && /^[A-Za-z0-9._:+-]{1,128}$/.test(value)) return value;
  return null;
};
const tokens = (value: unknown): Json =>
  Object.fromEntries(
    Object.entries(record(value))
      .map(([key, field]) => [key, token(field)])
      .filter(([, field]) => field !== null),
  );
const pick = (value: unknown, keys: string[]): Json => {
  const all = tokens(value);
  return Object.fromEntries(keys.filter((key) => key in all).map((key) => [key, all[key]]));
};

function project(mode: string, inFile: string, outFile: string): number {
  let text: string;
  try {
    text = readFileSync(inFile, 'utf8');
  } catch {
    console.error(`no ${mode} to keep`);
    return 1;
  }
  if (mode === 'progress') {
    // Plan rows (`  ✓  11  (exact)`) keep their glyph, line and resolver; phase rows their name.
    const rows = text
      .split('\n')
      .map((line) => line.match(/^\s*([✓✗·↻▸])\s+([0-9]+|[A-Za-z_-]+)\b(?:\s+\(([a-z_-]+)\))?/u))
      .filter((match) => match !== null)
      .map((match) => [match[1], match[2], match[3] ?? ''].join(' ').trim());
    writeFileSync(outFile, `${JSON.stringify({ rows, last: rows.at(-1) ?? null })}\n`);
    return 0;
  }
  let input: Json;
  try {
    input = record(JSON.parse(text));
  } catch {
    console.error(`the ${mode} is not JSON`);
    return 1;
  }
  if (mode === 'status') {
    writeFileSync(
      outFile,
      `${JSON.stringify({ ...pick(input, ['run_id', 'verb', 'phase', 'result']), failure: pick(input.failure, ['code']) })}\n`,
    );
    return 0;
  }
  if (mode !== 'receipt') {
    console.error('unknown projection');
    return 1;
  }
  const failure = input.failure ? record(input.failure) : undefined;
  const projection = {
    ...pick(input, ['schema', 'verb', 'run_id', 'result', 'phase', 'commands_executed']),
    candidate: pick(input.candidate, ['app_id', 'git_sha', 'git_dirty', 'lockfile_sha256']),
    device: tokens(input.device),
    scenario: pick(input.scenario, ['name', 'platform', 'sha256']),
    build: {
      ...pick(input.build, ['decision', 'fingerprint', 'regenerate_native_dir']),
      artifact: pick(record(input.build).artifact, ['kind', 'sha256']),
    },
    timings_ms: tokens(input.timings_ms),
    ledger: tokens(input.ledger),
    fresh_install: pick(input.fresh_install, ['status']),
    failure: failure
      ? {
          ...pick(failure, ['code', 'phase', 'step', 'subreason']),
          inner_code: innerCode(failure),
          recovery: pick(record(failure.recovery), ['action', 'automatic', 'cause']),
        }
      : null,
    cleanup: Object.fromEntries(
      Object.entries(record(input.cleanup)).map(([leg, value]) => [leg, kind(value)]),
    ),
    core_cleanup: pick(input.core_cleanup, ['run_id', 'pgid']),
  };
  writeFileSync(outFile, `${JSON.stringify(projection, null, 1)}\n`);
  return 0;
}

const [command, ...rest] = process.argv.slice(2);
if (command === 'live-core' && rest.length === 2) process.exit(liveCore(rest[0], rest[1]));
if (command === 'new-run' && rest.length === 2) process.exit(newRun(rest[0], rest[1]));
if (command === 'status' && rest.length === 4) process.exit(status(rest));
if (command === 'live-metro' && rest.length === 3)
  process.exit(liveMetro(rest[0], rest[1], rest[2]));
if (command === 'judge' && (rest.length === 7 || (rest[0] === 'lost' && rest.length === 8)))
  process.exit(judge(rest));
if (command === 'cleaned' && rest.length === 3) process.exit(cleaned(rest));
if (command === 'project' && rest.length === 3) process.exit(project(rest[0], rest[1], rest[2]));
console.error(
  'usage: linux-android-check.mts live-metro <runs> <before> <out> | new-run <runs> <before> | status <status.json> <run-id> <exit> cleaned|interrupted | live-core <runs> <run-id> | judge pass|fail <receipt> <exit> <app> <live-metro> <line> <text> | judge lost <receipt> <exit> <app> <live-metro> <line> - <progress> | cleaned <cleanup.json> <run-id> <lost-receipt> | project receipt|status|progress <in> <out>',
);
process.exit(2);

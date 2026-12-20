#!/usr/bin/env node
// Judges one qaren check of the Expo compat fixture in the Linux Android workflow
// (.github/workflows/linux-android.yml). Reads only files the check wrote; prints key=value facts
// the workflow reads back, then verdict=accepted or verdict=rejected, and exits 0 or 1 to match.
//
//   node scripts/linux-android-check.mts live-metro <runs-dir> <names-before> <out.json>
//     While a check runs: copy Metro's pid and group from the one new run record that names them.
//     Exits 0 once captured and 2 while nothing is recorded yet.
//   node scripts/linux-android-check.mts judge pass|fail|lost <receipt.json> <exit> <app-root> \
//     <live-metro.json> [<fail-line> <wrong-text>]
//     pass: PASS, exit 0. fail: FAIL, exit 1, a definite step failure at <fail-line> for the wrong
//     text. lost: the emulator was stopped during the walk; a typed refusal, exit 4.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';

type Json = Record<string, unknown>;
const record = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};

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
    let run: Json;
    try {
      run = record(JSON.parse(readFileSync(join(runsDir, entry, 'run.json'), 'utf8')));
    } catch {
      continue;
    }
    const spawned = record(record(record(run.resources).metro).spawned);
    if (run.run_id === entry && Number.isInteger(spawned.pid) && Number.isInteger(spawned.pgid)) {
      captures.push({ run_id: entry, pid: spawned.pid as number, pgid: spawned.pgid as number });
    }
  }
  if (captures.length > 1) {
    console.error(`more than one new run with Metro: ${captures.map((c) => c.run_id).join(' ')}`);
    return 1;
  }
  if (captures.length === 0) return 2;
  writeFileSync(outFile, `${JSON.stringify(captures[0])}\n`);
  return 0;
}

function judge(argv: string[]): number {
  const [name, receiptFile, exitText, appRoot, liveMetroFile, failLine, wrongText] = argv;
  const problems: string[] = [];
  const readJson = (path: string): Json => {
    try {
      return record(JSON.parse(readFileSync(path, 'utf8')));
    } catch (error) {
      problems.push(`${path} is missing or not JSON: ${String(error)}`);
      return {};
    }
  };

  const receipt = readJson(receiptFile);
  const runId = typeof receipt.run_id === 'string' ? receipt.run_id : '';
  if (!/^[A-Za-z0-9._-]+$/.test(runId) || runId === 'none') problems.push('receipt has no run id');
  console.log(`run_id=${runId || 'none'}`);
  const failure = receipt.failure ? record(receipt.failure) : undefined;
  console.log(
    `result=${String(receipt.result)} exit=${exitText} code=${String(failure?.code ?? '')} step=${String(failure?.step ?? '')}`,
  );

  // Every Android run reports these legs removed or proven absent. With the emulator gone the
  // device-side legs cannot be read back, so a lost run shows them without requiring them.
  const cleanup = record(receipt.cleanup);
  const proven = /^(removed( \(reclaimed [0-9]+ bytes\))?|absent)$/;
  const deviceSide = ['adb_reverse', 'android_runner'];
  const required = ['core', 'metro', 'device_lease', ...(name === 'lost' ? [] : deviceSide)];
  for (const leg of required) {
    if (!proven.test(String(cleanup[leg] ?? ''))) {
      problems.push(`cleanup leg ${leg} is ${String(cleanup[leg] ?? 'missing')}`);
    }
  }
  for (const [leg, outcome] of Object.entries(cleanup)) {
    console.log(`cleanup ${leg}=${String(outcome)}`);
    const shownOnly = name === 'lost' && deviceSide.includes(leg);
    if (
      !required.includes(leg) &&
      !shownOnly &&
      !proven.test(String(outcome)) &&
      outcome !== 'kept'
    ) {
      problems.push(`cleanup leg ${leg} is ${String(outcome)}`);
    }
  }

  // A clean teardown drops Metro from the run record before the receipt, so the workflow
  // captured it from the live record; it must belong to this receipt's run.
  const live = readJson(liveMetroFile);
  if (live.run_id !== runId) problems.push('the live Metro capture belongs to another run');
  for (const key of ['pid', 'pgid']) {
    const value = live[key];
    if (Number.isInteger(value) && (value as number) > 1)
      console.log(`metro_${key}=${String(value)}`);
    else problems.push(`the live Metro capture has no ${key}`);
  }
  const core = record(receipt.core_cleanup);
  if (core.run_id !== runId || !Number.isInteger(core.pgid) || (core.pgid as number) <= 1) {
    problems.push('the receipt has no core process group for this run');
  } else console.log(`core_pgid=${String(core.pgid)}`);

  // Files a run may add to the app: its saved plan and the blocks it wrote.
  const recipe = record(receipt.recipe);
  if (recipe.outcome === 'saved' && typeof recipe.path === 'string') {
    const path = isAbsolute(recipe.path) ? relative(appRoot, recipe.path) : recipe.path;
    if (path.startsWith('..')) problems.push(`saved plan ${recipe.path} is outside the app`);
    else console.log(`allow=${path}`);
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
    if (failure?.code !== 'PLAN_STEP_FAILED') problems.push('the failure is not PLAN_STEP_FAILED');
    if (String(failure?.step ?? '') !== failLine)
      problems.push(`the receipt step is not line ${failLine}`);
    // The ledger tells a definite step failure from an obstructed or uncertain check.
    const ledgerPath = record(receipt.artifacts).ledger;
    const ledger = typeof ledgerPath === 'string' ? readJson(ledgerPath) : {};
    if (typeof ledgerPath !== 'string') problems.push('the receipt names no ledger');
    const seen = record(ledger.failure);
    const seenText = typeof seen.seen === 'string' ? seen.seen : '';
    console.log(
      `ledger verdict=${String(ledger.verdict)} step=${String(seen.step)} kind=${String(seen.kind)}`,
    );
    if (ledger.verdict !== 'FAIL') problems.push('the ledger verdict is not FAIL');
    if (String(seen.step) !== failLine)
      problems.push(`the ledger failure is not at line ${failLine}`);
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
    if (typeof failure?.code !== 'string' || failure.code === '')
      problems.push('the refusal has no code');
  } else {
    problems.push(`unknown check ${name}`);
  }

  for (const problem of problems) console.log(`problem=${problem}`);
  console.log(problems.length === 0 ? 'verdict=accepted' : 'verdict=rejected');
  return problems.length === 0 ? 0 : 1;
}

const [command, ...rest] = process.argv.slice(2);
if (command === 'live-metro' && rest.length === 3)
  process.exit(liveMetro(rest[0], rest[1], rest[2]));
if (command === 'judge' && rest.length >= 5) process.exit(judge(rest));
console.error(
  'usage: linux-android-check.mts live-metro <runs> <before> <out> | judge <name> <receipt> <exit> <app> <live-metro> [<line> <text>]',
);
process.exit(2);

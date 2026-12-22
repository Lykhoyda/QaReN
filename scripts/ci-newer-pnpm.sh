#!/usr/bin/env bash
# ci-newer-pnpm.sh <pnpm version> <folder of that install> <test command...>
# Runs the launch tests of packages/qaren-cli/tests/pnpm_launch.rs with a real pnpm release. They prove something only
# where that release moves a command, so this script first shows, in the same place, that the exact release is the one in
# use, that there is no terminal, and that a plain start does move the command. It accepts the tests only when each one
# ran, passed and used that pnpm.
set -euo pipefail
version=$1 install=$2
shift 2
fail() {
  echo "::error title=Newer pnpm::$*"
  exit 1
}
export QAREN_TEST_PNPM="$install/node_modules/.bin/pnpm" PATH="$install/node_modules/.bin:$PATH"
[ -x "$QAREN_TEST_PNPM" ] || fail "SETUP: pnpm $version is not installed in $install"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
echo '{"private":true}' > "$work/package.json"
[ "$(command -v pnpm)" = "$QAREN_TEST_PNPM" ] || fail "SETUP: another pnpm comes first on PATH: $(command -v pnpm)"
found=$(cd "$work" && pnpm --version) || fail "SETUP: pnpm --version failed"
[ "$found" = "$version" ] || fail "SETUP: this is pnpm $found, not $version"
if (: < /dev/tty) 2> /dev/null; then fail "SETUP: there is a terminal here, so the tests would prove nothing"; fi
own=$(ps -o pgid= -p $$ | tr -d ' ') || fail "SETUP: ps failed"
moved=$(cd "$work" && pnpm --silent exec sh -c 'ps -o pgid= -p $$' | tail -n 1 | tr -d ' ') ||
  fail "SETUP: a plain pnpm exec failed"
for group in "$own" "$moved"; do
  case $group in '' | *[!0-9]*) fail "SETUP: not a process group: '$group'" ;; esac
done
[ "$own" != "$moved" ] || fail "SETUP: pnpm $version keeps the group without a terminal, so the tests would prove nothing"
echo "pnpm $version: this script is in group $own, a plain command moved to $moved, no terminal"

names="every_launch_keeps_the_pnpm_command_in_the_group_qaren_records_and_ends
metro_stays_in_its_group_after_the_qaren_that_started_it_has_exited
a_command_that_uses_the_private_terminal_neither_hangs_nor_leaves_what_it_prints
what_a_finished_command_leaves_running_is_ended_or_named
a_worker_outside_the_group_of_a_stopped_command_is_named
a_command_whose_terminal_reader_dies_ends"
# shellcheck disable=SC2086 # one argument per name
"$@" $names --exact --show-output > "$work/out" 2>&1 || {
  cat "$work/out"
  fail "a launch test failed with pnpm $version"
}
grep -E '^test |^test result' "$work/out"
for name in $names; do
  grep -q "^test $name \.\.\. ok$" "$work/out" || fail "DID_NOT_RUN: $name"
done
grep -qxF "pnpm under test: $QAREN_TEST_PNPM" "$work/out" ||
  fail "DID_NOT_RUN: the tests used the stand-in, not pnpm $version"

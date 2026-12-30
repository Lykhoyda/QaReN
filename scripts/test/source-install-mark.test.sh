#!/usr/bin/env bash
# Intent: the source installer marks its own clone for `qaren update` after a
# successful install, never a repository around it, and a failed mark does not fail the install.
# The real installer and real git run; the build tools and the runtime installer stand in.
#
# Run: bash scripts/test/source-install-mark.test.sh

set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR
failed=0
fail() {
  echo "FAIL: $*" >&2
  failed=1
}

mkdir -p "$tmp/bin"
# `node -p` is asked for Node's major version and for the plugin version.
cat > "$tmp/bin/node" <<'SH'
#!/bin/sh
case "${2:-}" in *process.versions*) echo 24 ;; *plugin.json*) echo 2.0.0 ;; esac
SH
printf '#!/bin/sh\n' > "$tmp/bin/corepack"
printf '#!/bin/sh\n' > "$tmp/bin/cargo"
chmod +x "$tmp/bin/"*

checkout() {
  mkdir -p "$1/scripts" "$1/packages/qaren-plugin/scripts"
  cp "$ROOT/scripts/install-qaren-from-source.sh" "$1/scripts/"
  cat > "$1/packages/qaren-plugin/scripts/ensure-qaren.sh" <<'SH'
case "$1" in
  --check-host) echo linux-x64-gnu ;;
  --install)
    [ -z "${FAIL_INSTALL:-}" ] || exit 1
    echo /installed/bin/qaren
    ;;
esac
SH
}

commit() {
  git -C "$1" init -q
  git -C "$1" -c user.name=t -c user.email=t@t commit -q --allow-empty -m seed
}

run() {
  PATH="$tmp/bin:$PATH" bash "$1/scripts/install-qaren-from-source.sh" 2>"$tmp/stderr"
}

mark() {
  git --git-dir="$1/.git" config --local --get qaren.sourceInstall
}

checkout "$tmp/clone"
commit "$tmp/clone"
FAIL_INSTALL=1 run "$tmp/clone" >/dev/null && fail "a failed install exited 0"
[ -z "$(mark "$tmp/clone")" ] || fail "a failed install marked the clone"
out=$(run "$tmp/clone") || fail "the install exited $?: $(cat "$tmp/stderr")"
[ "$out" = /installed/bin/qaren ] || fail "stdout was '$out'"
[ "$(mark "$tmp/clone")" = true ] || fail "the clone is not marked"

# A copy kept inside another repository, without its own .git.
commit_dir="$tmp/outer"
mkdir -p "$commit_dir"
commit "$commit_dir"
checkout "$commit_dir/vendored"
out=$(run "$commit_dir/vendored") || fail "the vendored install exited $?: $(cat "$tmp/stderr")"
[ "$out" = /installed/bin/qaren ] || fail "vendored stdout was '$out'"
[ -z "$(mark "$commit_dir")" ] || fail "the surrounding repository was marked"
grep -q "could not mark this clone" "$tmp/stderr" || fail "no notice for the vendored copy"

# A lock left on the settings file makes the write fail.
checkout "$tmp/locked"
commit "$tmp/locked"
: > "$tmp/locked/.git/config.lock"
out=$(run "$tmp/locked") || fail "a failed mark changed the exit code to $?"
[ "$out" = /installed/bin/qaren ] || fail "stdout after a failed mark was '$out'"
[ -z "$(mark "$tmp/locked")" ] || fail "the locked clone was marked"
grep -q "could not mark this clone" "$tmp/stderr" || fail "no notice for the failed write"

[ "$failed" = 0 ] && echo "source-install-mark: ok"
exit "$failed"

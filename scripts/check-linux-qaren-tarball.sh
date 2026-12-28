#!/usr/bin/env bash
# Checks a linux-x64-gnu qaren tarball before anything installs it: its native helpers are the
# Linux x64 pair only, its binary names no builder's home or work folder, and its binary asks for
# glibc 2.35 at most, the floor ensure-qaren.sh promises.
#
# Run: bash scripts/check-linux-qaren-tarball.sh <qaren-<version>-linux-x64-gnu.tar.gz>
set -euo pipefail

TARBALL=${1:?usage: check-linux-qaren-tarball.sh <tarball>}
GLIBC_FLOOR=2.35
fail() { echo "check-linux-qaren-tarball: $*" >&2; exit 1; }

dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
tar -xzf "$TARBALL" -C "$dir"
top=$(find "$dir" -mindepth 1 -maxdepth 1 -type d)
[ "$(printf '%s\n' "$top" | wc -l)" = 1 ] || fail "expected one top folder"
case "$(basename "$top")" in *-linux-x64-gnu) ;; *) fail "not a linux-x64-gnu archive: $(basename "$top")" ;; esac

helpers=$(cd "$top/runtime/native" && ls -A | sort | tr '\n' ' ')
[ "$helpers" = "linux-conditional-publication-x64 linux-conditional-publication-x64.json " ] \
  || fail "native helpers are '$helpers', not the Linux x64 pair"
if find "$top" -iname '*darwin*' | grep -q .; then fail "a Darwin file is in the archive"; fi

bin="$top/bin/qaren"
file -b "$bin" | grep -Eq '^ELF 64-bit LSB .*x86-64' || fail "bin/qaren is $(file -b "$bin")"
if strings -n 6 "$bin" | grep -E '/home/|/root/|/__w/|/Users/'; then fail "bin/qaren names a builder path"; fi

highest=$(objdump -T "$bin" | grep -o 'GLIBC_[0-9][0-9.]*' | sed 's/GLIBC_//' | sort -uV | tail -1)
[ -n "$highest" ] || fail "bin/qaren lists no GLIBC_ symbol version"
[ "$(printf '%s\n%s\n' "$highest" "$GLIBC_FLOOR" | sort -V | tail -1)" = "$GLIBC_FLOOR" ] \
  || fail "bin/qaren needs glibc $highest, above $GLIBC_FLOOR"
echo "linux archive ok: helpers $helpers; highest glibc symbol $highest; no builder paths"

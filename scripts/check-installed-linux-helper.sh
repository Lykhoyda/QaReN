#!/usr/bin/env bash
# Checks the Linux helper in an installed qaren runtime (the folder holding bin/qaren and
# runtime/): the screen child runs it for every saved-action write and refuses one that another
# user can write to or whose bytes differ from the digest built into it.
#   bash scripts/check-installed-linux-helper.sh <install-root>
set -euo pipefail
root=${1:?usage: check-installed-linux-helper.sh <install-root>}
helper="$root/runtime/native/linux-conditional-publication-x64"
fail() { echo "installed helper: $*" >&2; exit 1; }
[ -f "$helper" ] && [ ! -L "$helper" ] || fail "missing or not a regular file"
mode=$(stat -c '%a' "$helper")
(( (8#$mode & 8#022) == 0 )) || fail "mode $mode lets other users write to it"
(( (8#$mode & 8#111) != 0 )) || fail "mode $mode is not executable"
digest=$(sha256sum "$helper" | cut -d' ' -f1)
recorded=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).binarySha256)' "$helper.json")
[ "$digest" = "$recorded" ] || fail "sha256 $digest differs from its record $recorded"
grep -rqlF --include='*.js' "$digest" "$root/runtime" || fail "no bundled screen-child code trusts sha256 $digest"
echo "installed helper: mode $mode, sha256 $digest matches its record and the bundled digest"

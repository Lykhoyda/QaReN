#!/bin/sh
basedir=$(dirname "$(echo "$0" | sed -e 's,\\,/,g')")

case `uname` in
    *CYGWIN*) basedir=`cygpath -w "$basedir"`;;
esac

if [ -z "$NODE_PATH" ]; then
  export NODE_PATH="@ROOT@/node_modules/.pnpm/expo@1.0.0/node_modules/expo/bin/node_modules:@ROOT@/node_modules/.pnpm/expo@1.0.0/node_modules/expo/node_modules:@ROOT@/node_modules/.pnpm/expo@1.0.0/node_modules:@ROOT@/node_modules/.pnpm/node_modules"
else
  export NODE_PATH="@ROOT@/node_modules/.pnpm/expo@1.0.0/node_modules/expo/bin/node_modules:@ROOT@/node_modules/.pnpm/expo@1.0.0/node_modules/expo/node_modules:@ROOT@/node_modules/.pnpm/expo@1.0.0/node_modules:@ROOT@/node_modules/.pnpm/node_modules:$NODE_PATH"
fi
if [ -x "$basedir/node" ]; then
  exec "$basedir/node"  "$basedir/../expo/bin/cli" "$@"
else
  exec node  "$basedir/../expo/bin/cli" "$@"
fi

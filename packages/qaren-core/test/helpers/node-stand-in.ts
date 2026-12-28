// The text of a stand-in executable written in JavaScript and run by this test process's Node.
//
// A first line of `#!<Node path>` fails when that path holds a space, such as a Node unpacked
// inside macOS's Application Support folder: the kernel ends a #! interpreter path at the first
// space. The stand-in starts as a /bin/sh script instead, which execs Node by its quoted path.
// Node skips the #! line and reads the exec line as a string and a comment. exec keeps the one
// process the code under test started, so its timeout signal reaches Node, and process.argv is
// the same as a #! start gives: the stand-in's own path, then its arguments.
export function nodeStandIn(body: string, node = process.execPath): string {
  return `#!/bin/sh\n':' //; exec ${shellQuoted(node)} "$0" "$@"\n${body}`;
}

function shellQuoted(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

// Keeps this test process, and every process it starts, from finding the real adb.
//
// Some adb reads take no stand-in: the look for competing UI drivers after an Android open, the
// package list that tells which platform an app id belongs to, and the Play Protect focus read.
// Where Android platform-tools is on PATH, they run the real program. The package list names no
// device, so it asks the one that is attached. With no adb server running, each of them starts
// one, which outlives the test and leaves adb.<uid>.log in its temp folder.
//
// Import it in a test file whose tests reach one of those reads. It empties PATH, so such a test
// must start any other program, such as Node, by its full path. Deleting PATH instead would make
// the system search its default folders.
process.env.PATH = '';

// Lets this test process read its own identity on a busy computer.
//
// Taking the Android runner APK lock reads the process's identity with ps and a verified helper,
// each cut off after two seconds. A computer running many tests can need longer, and the start then
// refuses before the behavior under test. The same programs run here, without that limit.
//
// Import it in a test file whose tests take the lock but are not about it.
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const run = childProcess.execFileSync;
childProcess.execFileSync = ((file: string, args: string[], options?: object) =>
  run(file, args, { ...options, timeout: undefined })) as typeof run;
syncBuiltinESMExports();

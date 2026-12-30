// Stands in for xcodebuild and adb where QaReN starts its own runner, as the process it starts. Each
// start is written down and leaves the runner's health under the identity it was started with, or ends
// as the script says; mock-walk-fixture.ts answers QaReN's health checks from that. It also stands in
// for the commands that ask for the app's name and its links and that open a link, and writes down each
// link opened. Any other command fails.
import {
  appendFileSync,
  existsSync,
  lstatSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import * as protocol from '../../../dist/runners/protocol.js';

const [, path, ...args] = process.argv;
const { dir, ends } = JSON.parse(process.env.QAREN_MOCK_RUNNER!);
// The one folder it writes in is the one the test gives it: a link there could lead a write out of it.
function written(name: string): string {
  const file = join(dir, name);
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error(`the stand-in writes to no link: ${name}`);
  return file;
}
const starts = written('starts');
const forwarded = written('forwarded');
const command = `${basename(path)} ${args.join(' ')}`;

function answer(text: string): never {
  process.stdout.write(`${text}\n`);
  process.exit(0);
}

if (command.endsWith(' get-state')) answer('device');
// The app under test, which no runner start may touch.
if (command.endsWith(' pidof com.example.synthetic')) answer('41');
if (/^xcrun simctl spawn \S+ launchctl list$/.test(command))
  answer('41\t0\tUIKitApplication:com.example.synthetic[1]');
if (/ install -r \S.*\.apk$/.test(command)) answer('Success');
if (command.includes(' simctl appinfo '))
  answer(`{\n    CFBundleDisplayName = "Test App";\n    Path = "${dir}";\n}`);
if (command.startsWith('plutil ')) answer('[{"CFBundleURLSchemes":["myapp"]}]');
if (command.includes(' resolve-activity ')) answer('  packageName=com.example.synthetic');
if (/ (simctl openurl|shell am start) /.test(command)) {
  appendFileSync(written('links'), 'opened\n');
  answer('');
}
const forward = / forward tcp:(\d+) tcp:\d+$/.exec(command);
if (forward) {
  // Another program can take the port between QaReN's look for a free one and this command, and QaReN then asks once
  // more. So each folder's first forward is refused.
  const refused = written('refused');
  if (!existsSync(refused)) {
    writeFileSync(refused, '');
    process.exit(1);
  }
  writeFileSync(forwarded, forward[1]);
  answer(forward[1]);
}
const ios = command.startsWith('xcodebuild test-without-building ');
if (!ios && !/^adb .*shell am instrument /.test(command)) process.exit(1);

appendFileSync(starts, 'start\n');
const end = ends[readFileSync(starts, 'utf8').length / 6 - 1];
if (end === 'dies') process.exit(1);
// The walk it belongs to has ended.
const owner = process.ppid;
setInterval(() => process.ppid === owner || process.exit(), 50);
if (end === 'cancelled') {
  process.kill(owner, 'SIGTERM');
  // It never gets ready: a walk that a busy computer runs late could see that before the signal and go on.
  await new Promise(() => {});
}
const own = (name: string) => (ios ? process.env[name] : args[args.indexOf(name) + 1]);
// Nothing listens there: the walk asks no port, only this file.
const port = ios ? 22_087 : Number(readFileSync(forwarded, 'utf8'));
const health = written('health');
const reply = {
  ok: true,
  protocolVersion: 2,
  runnerVersion: protocol.getPluginVersion(),
  commands: ios ? protocol.REQUIRED_IOS_COMMANDS : protocol.REQUIRED_ANDROID_COMMANDS,
  capabilities: [
    ...(ios ? protocol.REQUIRED_IOS_FEATURES : protocol.REQUIRED_ANDROID_FEATURES),
    'PLATFORM_PRESENCE_V2',
  ],
  instanceId: own('RN_RUNNER_INSTANCE_ID'),
  sessionId: own('RN_RUNNER_SESSION_ID'),
  claimEpoch: Number(own('RN_RUNNER_CLAIM_EPOCH')),
  deviceId: own('RN_RUNNER_DEVICE_ID'),
  appId: own('RN_RUNNER_APP_ID'),
};
// The walk may read at any moment, so the file gets its name only once it is whole.
writeFileSync(written('health.new'), JSON.stringify({ pid: process.pid, port, reply }));
renameSync(written('health.new'), health);
if (ios) process.stdout.write(`RN_FAST_RUNNER_LISTENER_READY\nRN_FAST_RUNNER_PORT=${port}\n`);

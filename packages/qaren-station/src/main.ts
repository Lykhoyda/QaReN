#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigError, loadConfig } from './config.ts';
import { ghAccount } from './github.ts';
import { Station } from './station.ts';
import { lockFolder, readState } from './store.ts';

const USAGE = `usage: qaren-station <run|check|status|resume> --config <station.json>

run     watch the repository and test each labelled pull request, until stopped
check   run the checks that come before each job, once
status  print the station's state file
resume  after a pause that needs a person: try the owed cleanup again and go on`;

const log = (line: string): void => console.log(`${new Date().toISOString()} ${line}`);

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { config: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
  });
  const [command, ...rest] = positionals;
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (!values.config || rest.length > 0) {
    console.error(USAGE);
    return 2;
  }
  const config = loadConfig(values.config);
  switch (command) {
    case 'run': {
      const unlock = lockFolder(config.state);
      const station = new Station(config, ghAccount, log);
      const stop = () => {
        log('stopping');
        station.stop();
      };
      process.once('SIGTERM', stop);
      process.once('SIGINT', stop);
      log(`watching ${config.repository}`);
      await station.run();
      unlock();
      return 0;
    }
    case 'check': {
      const station = new Station(config, ghAccount, log);
      const problem = (await station.preflight()) ?? station.webhookProblem();
      console.log(problem ?? 'ready');
      return problem ? 1 : 0;
    }
    case 'status': {
      const state = readState(join(config.state, 'station.json'));
      console.log(JSON.stringify(state, null, 2));
      return state ? 0 : 1;
    }
    case 'resume':
      mkdirSync(config.state, { recursive: true, mode: 0o700 });
      writeFileSync(join(config.state, 'resume'), '');
      console.log('the station goes on at its next poll if the cause is gone');
      return 0;
    default:
      console.error(USAGE);
      return 2;
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  // Ends the parts of the station that still run, so that launchd starts a whole one.
  process.exit(error instanceof ConfigError || error instanceof TypeError ? 2 : 1);
}

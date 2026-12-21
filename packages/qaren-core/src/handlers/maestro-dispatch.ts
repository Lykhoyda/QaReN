import {
  getMaestroRunnerPath,
  MAESTRO_RUNNER_PIN,
  PINNED_RUNNER_INSTALL_HINT,
} from '../domain/engine-pin.js';

export type MaestroRunner = 'maestro-runner' | 'maestro';

export interface MaestroDispatch {
  runner: MaestroRunner;
  binPath: string;
  buildArgs(
    platform: 'ios' | 'android',
    flowFile: string,
    appFile?: string,
    deviceId?: string,
  ): string[];
  fallbackReason?: string;
  degradedReason?: string;
}

export interface MaestroDispatchInputs {
  platform: 'ios' | 'android';
  flowHasHideKeyboard?: boolean;
  whichAdb?: () => string | null;
  whichMaestro?: () => string | null;
  maestroRunnerPath?: () => string | null;
}

export interface MaestroDispatchError {
  error: string;
  hint: string;
}

export function chooseMaestroDispatch(
  inputs: MaestroDispatchInputs,
): MaestroDispatch | MaestroDispatchError {
  const runnerPath = (inputs.maestroRunnerPath ?? getMaestroRunnerPath)();
  if (runnerPath) {
    return {
      runner: 'maestro-runner',
      binPath: runnerPath,
      buildArgs: (platform, flowFile, appFile, deviceId) => [
        ...(appFile ? ['--app-file', appFile] : []),
        '--platform',
        platform,
        ...(deviceId ? ['--device', deviceId] : []),
        'test',
        flowFile,
      ],
    };
  }

  return {
    error:
      `Session maestro-runner ${MAESTRO_RUNNER_PIN.version} is not installed in the pin-cache. ` +
      `${PINNED_RUNNER_INSTALL_HINT} The pin-cache takes only attested ${MAESTRO_RUNNER_PIN.version} (floor >= ${MAESTRO_RUNNER_PIN.version}). ` +
      `Ambient PATH maestro-runner, ~/.maestro-runner, and brew maestro are never used.`,
    hint: `no qaren command installs attested ${MAESTRO_RUNNER_PIN.version} into the pin-cache`,
  };
}

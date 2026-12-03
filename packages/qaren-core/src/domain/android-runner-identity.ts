export const ANDROID_RUNNER_APP = 'dev.lykhoyda.qaren.androidrunner';
export const ANDROID_RUNNER_TEST = `${ANDROID_RUNNER_APP}.test`;
export const LEGACY_ANDROID_RUNNER_APP = 'dev.lykhoyda.rndevagent.androidrunner';

export const ANDROID_RUNNER_PACKAGES = [ANDROID_RUNNER_TEST, ANDROID_RUNNER_APP] as const;
export const LEGACY_ANDROID_RUNNER_PACKAGES = [
  `${LEGACY_ANDROID_RUNNER_APP}.test`,
  LEGACY_ANDROID_RUNNER_APP,
] as const;

export const ALL_ANDROID_RUNNER_PACKAGES: readonly string[] = [
  ...ANDROID_RUNNER_PACKAGES,
  ...LEGACY_ANDROID_RUNNER_PACKAGES,
];

export const ANDROID_RUNNER_MIGRATION_BLOCKED = 'ANDROID_RUNNER_MIGRATION_BLOCKED';

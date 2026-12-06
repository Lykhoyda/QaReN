export const ANDROID_RUNNER_APP = 'dev.lykhoyda.qaren.androidrunner';
export const ANDROID_RUNNER_TEST = `${ANDROID_RUNNER_APP}.test`;

export const ANDROID_RUNNER_PACKAGES = [ANDROID_RUNNER_TEST, ANDROID_RUNNER_APP] as const;

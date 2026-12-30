let redactionKey: string | undefined;

export function setRedactionKey(key: string | undefined): void {
  redactionKey = key;
}

export function isSecretEnvName(name: string): boolean {
  return /(?:TOKEN|_API_KEY|APIKEY)$|SECRET|PASSWORD|PASSWD|_CREDENTIALS|_PRIVATE_KEY|^QAREN_INPUT_/i.test(
    name,
  );
}

export const keyForms = (key = redactionKey): string[] =>
  key ? [JSON.stringify(key).slice(1, -1), key] : [];

export function redactApiKey(value: string, key = redactionKey): string {
  return keyForms(key).reduce((text, form) => text.split(form).join('[REDACTED_SECRET]'), value);
}

// The log guard masks the key and all private text at once: a mask set before it would hide from it the words they share.
export const maskForStderr = (text: string, mask: (own: string) => string = redactApiKey): string =>
  'masksAll' in process.stderr.write ? text : mask(text);

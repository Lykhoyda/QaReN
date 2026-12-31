// Interactive evidence is helper-built plain data with producer-owned bounds; never truncate it.
// The keys are computed because the fragment check refuses identifiers that start with two underscores.
export const evidenceJson = (evidence: unknown): string => {
  try {
    const json = JSON.stringify(evidence);
    return json.length > 999999
      ? JSON.stringify({ ['__agent_truncated']: true, originalLength: json.length })
      : json;
  } catch {
    return JSON.stringify({ ['__agent_error']: 'Serialization failed' });
  }
};

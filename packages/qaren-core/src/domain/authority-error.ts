export interface SessionAuthorityDetails {
  axis?: string;
  cause?: string;
  expected?: string;
  observed?: string;
  nextAction?: string;
}

export class SessionAuthorityError extends Error {
  readonly code: string;
  readonly holder?: { sessionId: string; claimEpoch: number };
  readonly details?: SessionAuthorityDetails;

  constructor(
    code: string,
    message: string,
    holder?: { sessionId: string; claimEpoch: number },
    details?: SessionAuthorityDetails,
  ) {
    super(`${code}: ${message}`);
    this.name = 'SessionAuthorityError';
    this.code = code;
    this.holder = holder;
    this.details = details;
  }
}

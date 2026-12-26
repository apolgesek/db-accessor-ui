// Browser login session as returned by the backend's /session routes. Times are Unix ms.
export type SessionSnapshot = {
  sessionId: string;
  serverNow: number;
  idleExpiresAt: number;
  revision: number;
};

// A snapshot with its idle deadline on this browser's own clock (Unix ms).
export type ConfirmedSession = SessionSnapshot & { localDeadline: number };

// The deadline as the tabs of one browser share it. They also share its clock, so they agree on the deadline; a
// higher revision is a later state of the same session.
export type SharedDeadline = Pick<ConfirmedSession, 'sessionId' | 'localDeadline' | 'revision'>;

export const SHARED_ENDINGS = ['timeout', 'logout', 'login-expired', 'session-ended'] as const;

export type SharedEnding = (typeof SHARED_ENDINGS)[number];

// What the tabs of one browser share: the current deadline, or that the session is over.
export type SharedSession = SharedDeadline | { sessionId: string; ended: SharedEnding };

export const SESSION_REJECTION_CODES = [
  'SESSION_REQUIRED',
  'SESSION_EXPIRED',
  'SESSION_REVOKED',
  'LOGIN_REQUIRED',
] as const;

export type SessionRejectionCode = (typeof SESSION_REJECTION_CODES)[number];

export function isSessionRejectionCode(value: unknown): value is SessionRejectionCode {
  return SESSION_REJECTION_CODES.includes(value as SessionRejectionCode);
}

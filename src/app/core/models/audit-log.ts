export type AuditEntry = {
  userId: string;
  createdAt: number; // Unix ms
  table: string;
  targetPk: string;
  targetSk?: string;
  // Entries from before the audit log do not have the following.
  accountId?: string;
  region?: string;
  requestId?: string;
  issueKey?: string;
  recordFound?: boolean;
  unredactedPaths?: string[]; // paths only, never values
};

export type AuditLogFilter = {
  startDate: string; // YYYY-MM-DD, UTC, inclusive
  endDate: string; // YYYY-MM-DD, UTC, inclusive
  userId?: string;
  accountId?: string;
  region?: string;
  table?: string;
};

// `items` can be empty although there is a `nextCursor`, which is valid only with the same filter.
export type AuditLogPage = {
  items: AuditEntry[];
  nextCursor?: string;
};

import { AuditEntry } from '../../../core/models';

export const NOT_RECORDED = 'Not recorded';

const COLUMNS: { header: string; value: (entry: AuditEntry) => string | undefined }[] = [
  { header: 'Time (UTC)', value: (entry) => new Date(entry.createdAt).toISOString() },
  { header: 'Username', value: (entry) => entry.userId },
  { header: 'Account', value: (entry) => entry.accountId ?? NOT_RECORDED },
  { header: 'Region', value: (entry) => entry.region ?? NOT_RECORDED },
  { header: 'Table', value: (entry) => entry.table },
  { header: 'Target PK', value: (entry) => entry.targetPk },
  { header: 'Target SK', value: (entry) => entry.targetSk },
  { header: 'Request ID', value: (entry) => entry.requestId ?? NOT_RECORDED },
  { header: 'Jira issue', value: (entry) => entry.issueKey ?? NOT_RECORDED },
  { header: 'Record found', value: (entry) => describeRecordFound(entry) },
  { header: 'Unredacted paths', value: (entry) => describePaths(entry) },
];

// Spreadsheets need the byte order mark to read the file as UTF-8.
const BYTE_ORDER_MARK = '\uFEFF';

export function toAuditLogCsv(entries: AuditEntry[]): string {
  const rows = [
    COLUMNS.map(({ header }) => header),
    ...entries.map((entry) => COLUMNS.map(({ value }) => value(entry) ?? '')),
  ];
  return BYTE_ORDER_MARK + rows.map((row) => `${row.map(toCell).join(',')}\r\n`).join('');
}

export function describeRecordFound({ recordFound }: AuditEntry): string {
  if (recordFound === undefined) return NOT_RECORDED;
  return recordFound ? 'Yes' : 'No';
}

function describePaths({ unredactedPaths }: AuditEntry): string {
  if (!unredactedPaths) return NOT_RECORDED;
  return unredactedPaths.join('; ') || 'None';
}

// Where a spreadsheet would find a formula: at the start of a cell, and after the characters at which it may split one.
// Excel splits at semicolons in many locales, and quotes do not prevent it.
const FORMULA_START = /^(?=[=+\-@\t\r])|(?<=[;\t\r\n])(?="*[=+\-@\t\r])/g;

// Record keys come from outside, so they must not run as formulas.
function toCell(value: string): string {
  const text = value.replace(FORMULA_START, "'");
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

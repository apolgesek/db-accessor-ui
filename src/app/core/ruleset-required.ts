import { HttpErrorResponse } from '@angular/common/http';

export const RULESET_REQUIRED_MESSAGE =
  'No ruleset covers this record. Ask an administrator to add one.';

// The backend refuses a record that no active ruleset scope covers.
export function isRulesetRequired(error: unknown): boolean {
  return error instanceof HttpErrorResponse && error.error?.code === 'RULESET_REQUIRED';
}

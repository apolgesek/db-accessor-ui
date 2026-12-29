import { HttpErrorResponse } from '@angular/common/http';

// What the user has to enter instead, when the backend refuses a key that does not fit its type in the table.
export function invalidKeyMessage(error: unknown): string | null {
  return error instanceof HttpErrorResponse && error.error?.code === 'INVALID_KEY'
    ? error.error.message
    : null;
}

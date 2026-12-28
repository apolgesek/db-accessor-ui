import { Injectable } from '@angular/core';
import { AbstractSecurityStorage } from 'angular-auth-oidc-client';
import { entryBelongsTo } from './stored-login';

// The OIDC library's storage, shared by every tab. The library keeps its whole state, credentials included, in one
// entry, and writes it whenever a token renewal ends, however long ago the login it belongs to was replaced.
@Injectable({
  providedIn: 'root',
})
export class LocalStorageService implements AbstractSecurityStorage {
  private sessionId: string | null = null;

  // From here on this page writes only while the stored credentials belong to the given session. It is never lifted,
  // as a renewal can end after the logout: a new login starts with a page load.
  restrictTo(sessionId: string | null): void {
    this.sessionId = sessionId;
  }

  read(key: string): string | null {
    return localStorage.getItem(key);
  }

  write(key: string, value: string): void {
    if (this.sessionId && !entryBelongsTo(this.sessionId, localStorage.getItem(key))) return;

    localStorage.setItem(key, value);
  }

  remove(key: string): void {
    localStorage.removeItem(key);
  }

  clear(): void {
    localStorage.clear();
  }
}

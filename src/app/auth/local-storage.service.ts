import { Injectable } from '@angular/core';
import { AbstractSecurityStorage } from 'angular-auth-oidc-client';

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
    if (this.sessionId && !belongsTo(this.sessionId, localStorage.getItem(key))) return;

    localStorage.setItem(key, value);
  }

  remove(key: string): void {
    localStorage.removeItem(key);
  }

  clear(): void {
    localStorage.clear();
  }
}

// The library stores the access token twice. It removes the copies one by one when it clears a login, and replaces them
// one by one during a sign-in, so every copy present must be the session's own. False without any.
function belongsTo(sessionId: string, entry: string | null): boolean {
  try {
    const { authzData, authnResult } = JSON.parse(entry ?? '{}');
    const accessTokens: string[] = [authzData, authnResult?.access_token].filter(Boolean);
    return accessTokens.length > 0 && accessTokens.every((token) => sessionIdOf(token) === sessionId);
  } catch {
    return false;
  }
}

function sessionIdOf(accessToken: string): unknown {
  const payload = accessToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
  return JSON.parse(atob(payload)).origin_jti;
}

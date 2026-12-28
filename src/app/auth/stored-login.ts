import { inject, Injectable } from '@angular/core';
import { OidcSecurityService } from 'angular-auth-oidc-client';
import { catchError, defer, Observable, of, take, timeout } from 'rxjs';

const RENEWAL_TIMEOUT_MS = 10_000;
// Leaves time for a request to arrive before the token expires. The OIDC library renews earlier than this.
const TOKEN_EXPIRY_MARGIN_MS = 5_000;

// The login whose credentials are in shared storage, which can be a newer one than this tab started with.
@Injectable({
  providedIn: 'root',
})
export class StoredLogin {
  private readonly oidcSecurityService = inject(OidcSecurityService);

  // Empty when there is none.
  accessToken(): string {
    return readNow(this.oidcSecurityService.getAccessToken()) ?? '';
  }

  // The backend uses the access token's `origin_jti` as the session ID. Null when a logout cleared the credentials.
  sessionId(): string | null {
    const { origin_jti: sessionId } = this.accessTokenClaims();
    return typeof sessionId === 'string' ? sessionId : null;
  }

  // False without a token, as there is nothing to renew then.
  isTokenExpired(): boolean {
    const { exp } = this.accessTokenClaims();
    return typeof exp === 'number' && exp * 1_000 - Date.now() <= TOKEN_EXPIRY_MARGIN_MS;
  }

  // Whether the library still holds credentials to renew. It drops them when a renewal fails for good, and from then
  // on no request can succeed.
  isRenewable(): boolean {
    return this.oidcSecurityService.authenticated().isAuthenticated;
  }

  // Renews an expired access token; the OIDC library takes over the tokens of another tab that is already renewing.
  // Emits anyway when that fails or takes too long: the backend's answer decides, as this browser's clock may be wrong
  // about the token. Synchronously when there is nothing to renew.
  tokenRenewed(): Observable<unknown> {
    return defer(() =>
      this.isTokenExpired()
        ? this.oidcSecurityService.forceRefreshSession().pipe(
            timeout(RENEWAL_TIMEOUT_MS),
            catchError(() => of(undefined)),
          )
        : of(undefined),
    );
  }

  private accessTokenClaims(): Record<string, unknown> {
    return readNow<Record<string, unknown>>(this.oidcSecurityService.getPayloadFromAccessToken()) ?? {};
  }
}

// The value the OIDC library reads from storage, which it emits synchronously. Undefined when reading fails.
function readNow<T>(source: Observable<T>): T | undefined {
  let value: T | undefined;
  source.pipe(take(1)).subscribe({ next: (stored) => (value = stored), error: () => undefined });
  return value;
}

// What follows reads the entry in which the library keeps its state. Its format is private to the library, so check it
// here when upgrading.
interface LibraryEntry {
  authzData?: string;
  authnResult?: { access_token?: string };
  access_token_expires_at?: number;
}

// Identifies the stored tokens without revealing them.
export interface TokenVersion {
  tokenId: string;
  expiresAt: number;
}

// The library stores the access token twice. It removes the copies one by one when it clears a login, and replaces them
// one by one during a sign-in, so every copy present must be the session's own. False without any.
export function entryBelongsTo(sessionId: string, entry: string | null): boolean {
  try {
    const { authzData, authnResult } = parseEntry(entry);
    const accessTokens = [authzData, authnResult?.access_token].filter((token) => token !== undefined && token !== '');
    return accessTokens.length > 0 && accessTokens.every((token) => claimsOf(token)['origin_jti'] === sessionId);
  } catch {
    return false;
  }
}

// Null without a readable access token.
export function tokenVersionOf(entry: string | null): TokenVersion | null {
  try {
    const { authzData, access_token_expires_at: expiresAt } = parseEntry(entry);
    return { tokenId: claimsOf(authzData)['jti'] as string, expiresAt: expiresAt as number };
  } catch {
    return null;
  }
}

function parseEntry(entry: string | null): LibraryEntry {
  return JSON.parse(entry ?? '{}');
}

function claimsOf(accessToken: string | undefined): Record<string, unknown> {
  if (!accessToken) throw new Error('No access token');

  return JSON.parse(atob(accessToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
}

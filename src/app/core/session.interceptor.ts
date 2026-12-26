import { HttpErrorResponse, HttpInterceptorFn, HttpRequest } from '@angular/common/http';
import { inject, Injector } from '@angular/core';
import { filter, switchMap, takeUntil, tap } from 'rxjs';
import { ConfigService } from './services/config.service';
import { SessionCoordinator } from './services/session-coordinator';

// Business requests run only while the browser login session is usable: a locked tab holds them until it resumes,
// and a logout cancels them. An answer is dropped when its session is no longer current, which another tab can have
// decided. Rejections by the backend, and of the refresh token, are passed to the coordinator.
export const sessionInterceptor: HttpInterceptorFn = (req, next) => {
  const injector = inject(Injector);

  if (isTokenRenewal(req)) {
    const coordinator = injector.get(SessionCoordinator);
    // Never cancelled: the OIDC library holds its cross-tab lock until the request ends. The storage it writes to
    // drops renewed credentials that come too late.
    return next(req).pipe(
      tap({
        error: (error: unknown) => {
          // Anything else, such as a network failure, says nothing about the login.
          if (isRefreshTokenRejected(error)) coordinator.endExpiredLogin();
        },
      }),
    );
  }

  if (!isBusinessRequest(req, inject(ConfigService).apiUrl())) return next(req);

  // Resolved only here: the coordinator reads BASE_URL, which is not known until config.json has loaded.
  const sessionCoordinator = injector.get(SessionCoordinator);
  return sessionCoordinator.readyForRequests().pipe(
    // Checked before sending too: the request would carry the credentials of a newer login.
    filter(() => sessionCoordinator.isCurrent()),
    switchMap(() => next(req)),
    filter(() => sessionCoordinator.isCurrent()),
    tap({
      error: (error: unknown) => {
        if (sessionCoordinator.isCurrent()) sessionCoordinator.endIfUnauthorized(error);
      },
    }),
    takeUntil(sessionCoordinator.ended),
  );
};

// Recognized by its form body, because the token endpoint's address comes from the identity provider's metadata.
function isTokenRenewal(req: HttpRequest<unknown>): boolean {
  return (
    typeof req.body === 'string' &&
    new URLSearchParams(req.body).get('grant_type') === 'refresh_token'
  );
}

function isRefreshTokenRejected(error: unknown): boolean {
  return error instanceof HttpErrorResponse && error.error?.error === 'invalid_grant';
}

// The session routes work without a usable session, so the coordinator handles their failures itself.
function isBusinessRequest(req: HttpRequest<unknown>, apiUrl: string): boolean {
  if (!apiUrl || !req.url.startsWith(`${apiUrl}/`)) return false;

  const path = req.url.slice(apiUrl.length);
  return path !== '/session' && !path.startsWith('/session/');
}

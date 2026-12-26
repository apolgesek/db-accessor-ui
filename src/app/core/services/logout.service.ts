import { inject, Injectable } from '@angular/core';
import { OidcSecurityService } from 'angular-auth-oidc-client';
import { PAGE_NAVIGATION } from '../page-navigation';
import { AuthService } from './auth.service';
import { ConfigService } from './config.service';
import { LogoutReason, LogoutReasonService } from './logout-reason.service';
import { NotificationService } from './notification.service';

@Injectable({
  providedIn: 'root',
})
export class LogoutService {
  private readonly authService = inject(AuthService);
  private readonly configService = inject(ConfigService);
  private readonly logoutReasonService = inject(LogoutReasonService);
  private readonly notificationService = inject(NotificationService);
  private readonly oidcSecurityService = inject(OidcSecurityService);
  private readonly navigate = inject(PAGE_NAVIGATION);

  // Leaves the credentials alone.
  clearProtectedState(): void {
    this.notificationService.reset();
    this.authService.clear();
  }

  logout(reason: LogoutReason): void {
    this.clearLogin();
    this.redirectToLogin(reason);
  }

  // Clears protected state and the shared credentials, along with any sign-in another tab has in progress. Call it
  // only while the credentials are known to be this tab's own.
  clearLogin(): void {
    this.clearProtectedState();
    try {
      this.oidcSecurityService.logoffLocal();
    } catch {
      // The library keeps the credentials in shared storage. If that fails, the logout must still go on.
      console.warn('The local credentials could not be cleared');
    }
  }

  // Leaves through the Cognito logout to the login page, which explains the reason.
  redirectToLogin(reason: LogoutReason): void {
    const auth = this.configService.auth();

    this.logoutReasonService.set(reason);

    if (!auth?.clientId || !auth.authority) {
      this.navigate(window.location.origin);
      return;
    }

    const logoutUrl = new URL(`${auth.cognitoDomain}/logout`);

    logoutUrl.searchParams.set('client_id', auth.clientId);
    logoutUrl.searchParams.set('logout_uri', `${window.location.origin}/login`);

    this.navigate(logoutUrl.toString());
  }
}

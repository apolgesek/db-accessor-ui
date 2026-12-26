import { Component, inject, signal } from '@angular/core';
import { OidcSecurityService } from 'angular-auth-oidc-client';
import { NzAlertModule } from 'ng-zorro-antd/alert';
import { NzButtonModule } from 'ng-zorro-antd/button';
import { NzCardModule } from 'ng-zorro-antd/card';
import { NzTypographyModule } from 'ng-zorro-antd/typography';
import {
  LastSignedInAccount,
  LastSignedInAccountService,
} from '../../auth/last-signed-in-account.service';
import { NzIconModule } from 'ng-zorro-antd/icon';
import { LogoutReason, LogoutReasonService } from '../../core/services/logout-reason.service';

const REASON_MESSAGES: Record<LogoutReason, string> = {
  inactivity: 'You were signed out because of inactivity.',
  'signed-out': 'You have signed out.',
  'signed-out-unconfirmed':
    'You are signed out in this browser, but sign-out was not confirmed by the service. The session ends by itself after 15 minutes without activity.',
  'session-ended': 'Your session has ended. Sign in again to continue.',
  'login-expired': 'Your sign-in has expired. Sign in again to continue.',
};

@Component({
  selector: 'app-login',
  templateUrl: './login.html',
  styleUrls: ['./login.scss'],
  imports: [NzAlertModule, NzButtonModule, NzCardModule, NzTypographyModule, NzIconModule],
})
export class Login {
  private readonly oidcSecurityService = inject(OidcSecurityService);
  private readonly lastSignedInAccountService = inject(LastSignedInAccountService);

  private readonly logoutReason = inject(LogoutReasonService).take();

  logoutMessage = this.logoutReason && REASON_MESSAGES[this.logoutReason];
  logoutConfirmed = this.logoutReason !== 'signed-out-unconfirmed';
  lastSignedInAccount = signal<LastSignedInAccount | null>(this.lastSignedInAccountService.get());

  login() {
    this.oidcSecurityService.authorize();
  }

  loginAsLastSignedInAccount(): void {
    this.lastSignedInAccountService.cancelClearAfterSignIn();
    this.login();
  }
}

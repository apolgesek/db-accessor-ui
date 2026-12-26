import { inject, Injectable } from '@angular/core';
import { TAB_STORAGE } from '../tab-storage';
import { ConfigService } from './config.service';

export const LOGOUT_REASONS = [
  'inactivity',
  'signed-out',
  'signed-out-unconfirmed',
  'session-ended',
  'login-expired',
] as const;

export type LogoutReason = (typeof LOGOUT_REASONS)[number];

// Carries why a session ended across the Cognito logout redirect to the login page, which shows it once. Kept per
// tab: a logout ends every tab of the session, and each of them explains it.
@Injectable({
  providedIn: 'root',
})
export class LogoutReasonService {
  private readonly storage = inject(TAB_STORAGE);
  private readonly configService = inject(ConfigService);

  // Returns the stored reason and forgets it, so a reload or a new tab does not explain an old logout again.
  take(): LogoutReason | null {
    try {
      const stored = this.storage?.getItem(this.storageKey());
      this.clear();
      return LOGOUT_REASONS.find((reason) => reason === stored) ?? null;
    } catch {
      return null;
    }
  }

  // Never throws: failing to store the explanation must not stop the logout.
  set(reason: LogoutReason): void {
    try {
      this.storage?.setItem(this.storageKey(), reason);
    } catch {
      console.warn('The logout reason could not be stored');
    }
  }

  clear(): void {
    try {
      this.storage?.removeItem(this.storageKey());
    } catch {
      console.warn('The logout reason could not be cleared');
    }
  }

  private storageKey(): string {
    return `${this.configService.storagePrefix()}:logout-reason`;
  }
}

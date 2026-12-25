import { inject, Injectable } from '@angular/core';
import { SHARED_STORAGE } from '../shared-storage';
import { ConfigService } from './config.service';

export const LOGOUT_REASONS = [
  'inactivity',
  'signed-out',
  'session-ended',
  'login-expired',
] as const;

export type LogoutReason = (typeof LOGOUT_REASONS)[number];

// Carries why a session ended across the Cognito logout redirect to the login page. Kept until the next sign-in,
// so reloading the login page still explains it.
@Injectable({
  providedIn: 'root',
})
export class LogoutReasonService {
  private readonly storage = inject(SHARED_STORAGE);
  private readonly configService = inject(ConfigService);

  get(): LogoutReason | null {
    try {
      const stored = this.storage?.getItem(this.storageKey());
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

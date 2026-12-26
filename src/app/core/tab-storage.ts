import { InjectionToken } from '@angular/core';

// This tab's own sessionStorage, which survives its page loads, or null when the browser refuses access to it.
export const TAB_STORAGE = new InjectionToken<Storage | null>('TAB_STORAGE', {
  providedIn: 'root',
  factory: () => {
    try {
      return window.sessionStorage;
    } catch {
      return null;
    }
  },
});

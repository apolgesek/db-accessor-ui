import { InjectionToken } from '@angular/core';

// Leaves the application for another page.
export const PAGE_NAVIGATION = new InjectionToken<(url: string) => void>('PAGE_NAVIGATION', {
  providedIn: 'root',
  factory: () => (url) => window.location.assign(url),
});

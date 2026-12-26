import { DOCUMENT, inject, InjectionToken } from '@angular/core';
import { EMPTY, filter, fromEvent, map, merge, Observable } from 'rxjs';

// Why the page may have missed something. A restored page comes from the back/forward cache, exactly as it was left.
export type PageResume = 'visible' | 'restored' | 'online';

// One return to the page can emit several times.
export const PAGE_RESUMED = new InjectionToken<Observable<PageResume>>('PAGE_RESUMED', {
  providedIn: 'root',
  factory: () => {
    const document = inject(DOCUMENT);
    const window = document.defaultView;
    if (!window) return EMPTY;

    return merge(
      fromEvent(document, 'visibilitychange').pipe(
        filter(() => document.visibilityState === 'visible'),
        map((): PageResume => 'visible'),
      ),
      // Also fires for every ordinary page load.
      fromEvent<PageTransitionEvent>(window, 'pageshow').pipe(
        filter(({ persisted }) => persisted),
        map((): PageResume => 'restored'),
      ),
      fromEvent(window, 'online').pipe(map((): PageResume => 'online')),
    );
  },
});

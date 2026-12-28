import { InjectionToken } from '@angular/core';
import { Subject } from 'rxjs';
import { webSocket } from 'rxjs/webSocket';

// `onOpen` runs each time the connection opens.
export type WebSocketFactory = <T>(url: string, onOpen: () => void) => Subject<T>;

export const WEB_SOCKET_FACTORY = new InjectionToken<WebSocketFactory>('WEB_SOCKET_FACTORY', {
  providedIn: 'root',
  factory: () => (url, onOpen) => webSocket({ url, openObserver: { next: onOpen } }),
});

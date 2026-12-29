import { computed, inject, Injectable, signal } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import {
  catchError,
  concat,
  defer,
  NEVER,
  Observable,
  of,
  retry,
  Subscription,
  switchMap,
  take,
  tap,
  throwError,
  timer,
} from 'rxjs';
import { ConfigService } from './config.service';
import { OidcSecurityService } from 'angular-auth-oidc-client';
import { BASE_URL } from '../base-url';
import { WEB_SOCKET_FACTORY } from '../web-socket-factory';

export type RequestNotification = {
  id: string;
  userId: string;
  status: 'APPROVED' | 'REJECTED' | 'REVOKED';
  requestId: string;
  requestPk: string;
  requestSk: string;
  accountId: string;
  region: string;
  table: string;
  targetPk: string;
  targetSk?: string;
  reason: string;
  comment?: string | null;
  createdAt: string;
  actorUsername: string;
  readAt?: string;
};

export type RequestStatusChangedMessage = {
  type: 'REQUEST_STATUS_CHANGED';
  notification: RequestNotification;
};

export type NotificationsResponse = {
  count: number;
  unreadCount: number;
  items: RequestNotification[];
  nextCursor?: string;
};

export type MarkNotificationsReadResponse = {
  count: number;
  unreadCount: number;
  items: RequestNotification[];
};

// What the notification connection needs to know about the browser login session.
export type NotificationSession = {
  // Emits once the session is usable and the access token is fresh.
  readyForRequests(): Observable<unknown>;
  isCurrent(): boolean;
};

const LATEST_NOTIFICATIONS_LIMIT = 5;
const MIN_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 60_000;

@Injectable({
  providedIn: 'root',
})
export class NotificationService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = inject(BASE_URL);
  private readonly configService = inject(ConfigService);
  private readonly oidcService = inject(OidcSecurityService);
  private readonly webSocketFactory = inject(WEB_SOCKET_FACTORY);
  private readonly notificationState = signal<RequestNotification[]>([]);
  private readonly unreadNotificationCountState = signal(0);
  private connection?: Subscription;

  notifications = this.notificationState.asReadonly();
  unreadNotifications = computed(() =>
    this.notificationState().filter((notification) => !notification.readAt),
  );
  notificationCount = computed(() => this.unreadNotificationCountState());

  loadNotifications(): void {
    this.getNotificationsPage(LATEST_NOTIFICATIONS_LIMIT)
      .pipe(take(1))
      .subscribe({
        error: (error) => console.error('Failed to load notifications', error),
      });
  }

  getNotificationsPage(limit: number, cursor?: string): Observable<NotificationsResponse> {
    let params = new HttpParams().set('limit', limit);
    if (cursor) {
      params = params.set('cursor', cursor);
    }

    return this.http.get<NotificationsResponse>(`${this.baseUrl}/notifications`, { params }).pipe(
      tap(({ items, unreadCount }) => {
        this.unreadNotificationCountState.set(unreadCount);
        this.upsertNotifications(items);
      }),
    );
  }

  markNotificationsRead(notificationIds: string[]): Observable<MarkNotificationsReadResponse> {
    const unreadNotificationIds = new Set(
      this.notificationState()
        .filter((notification) => notificationIds.includes(notification.id) && !notification.readAt)
        .map((notification) => notification.id),
    );

    if (!unreadNotificationIds.size) {
      return of({
        count: 0,
        unreadCount: this.notificationCount(),
        items: [],
      });
    }

    const readAt = new Date().toISOString();
    this.markNotificationsReadLocally(unreadNotificationIds, readAt);
    this.unreadNotificationCountState.update((count) =>
      Math.max(0, count - unreadNotificationIds.size),
    );

    return this.http
      .post<MarkNotificationsReadResponse>(`${this.baseUrl}/notifications/read`, {
        notificationIds: [...unreadNotificationIds],
      })
      .pipe(
        tap(({ items, unreadCount }) => {
          const markedNotificationIds = new Set(items.map((notification) => notification.id));
          const unmarkedNotificationIds = new Set(
            [...unreadNotificationIds].filter((id) => !markedNotificationIds.has(id)),
          );
          if (unmarkedNotificationIds.size) {
            this.markNotificationsUnreadLocally(unmarkedNotificationIds);
          }

          this.unreadNotificationCountState.set(unreadCount);
          this.upsertNotifications(items);
        }),
        catchError((error) => {
          this.markNotificationsUnreadLocally(unreadNotificationIds);
          this.unreadNotificationCountState.update((count) => count + unreadNotificationIds.size);

          return throwError(() => error);
        }),
      );
  }

  // Stays connected until `closeConnection`; call only once the browser login session is active. API Gateway closes a
  // connection after 10 minutes without traffic, and any connection after 2 hours, so a lost one is opened again.
  // Events are dropped unless the session is still current when they arrive.
  connect(session: NotificationSession): void {
    if (this.connection || !this.configService.webSocketUrl()) return;

    let failures = 0;
    let wasLost = false;
    const onOpen = () => {
      failures = 0;
      // Nothing is delivered between two connections.
      if (wasLost) this.loadNotifications();
    };

    this.connection = concat(
      defer(() => this.openSocket(session, onOpen)),
      throwError(() => new Error('Notification connection closed')),
    )
      .pipe(
        retry({
          delay: () => {
            wasLost = true;
            return timer(Math.min(MIN_RECONNECT_DELAY_MS * 2 ** failures++, MAX_RECONNECT_DELAY_MS));
          },
        }),
      )
      .subscribe((message) => {
        if (session.isCurrent()) this.receiveMessage(message);
      });
  }

  closeConnection(): void {
    this.connection?.unsubscribe();
    this.connection = undefined;
  }

  // The session ended: nothing it loaded may stay visible.
  reset(): void {
    this.closeConnection();
    this.notificationState.set([]);
    this.unreadNotificationCountState.set(0);
  }

  private openSocket(
    session: NotificationSession,
    onOpen: () => void,
  ): Observable<RequestStatusChangedMessage> {
    return session.readyForRequests().pipe(
      take(1),
      switchMap(() => this.oidcService.getAccessToken().pipe(take(1))),
      switchMap((accessToken) =>
        // The stored token can already belong to a newer login, and a session that is over never reconnects.
        session.isCurrent()
          ? this.webSocketFactory<RequestStatusChangedMessage>(
              `${this.configService.webSocketUrl()}?token=${encodeURIComponent(accessToken)}`,
              onOpen,
            )
          : NEVER,
      ),
    );
  }

  private receiveMessage(message: RequestStatusChangedMessage): void {
    if (message.type !== 'REQUEST_STATUS_CHANGED') return;

    this.applyUnreadCountChange(message.notification);
    this.upsertNotifications([message.notification]);
  }

  private applyUnreadCountChange(notification: RequestNotification): void {
    const existingNotification = this.notificationState().find(
      (item) => item.id === notification.id,
    );
    const wasUnread = existingNotification ? !existingNotification.readAt : false;
    const isUnread = !notification.readAt;

    if (isUnread && !wasUnread) {
      this.unreadNotificationCountState.update((count) => count + 1);
    }

    if (!isUnread && wasUnread) {
      this.unreadNotificationCountState.update((count) => Math.max(0, count - 1));
    }
  }

  private upsertNotifications(incoming: RequestNotification[]): void {
    this.notificationState.update((notifications) => {
      const byId = new Map(notifications.map((notification) => [notification.id, notification]));

      for (const notification of incoming) {
        byId.set(notification.id, { ...byId.get(notification.id), ...notification });
      }

      return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    });
  }

  private markNotificationsReadLocally(notificationIds: Set<string>, readAt: string): void {
    this.notificationState.update((notifications) =>
      notifications.map((notification) =>
        notificationIds.has(notification.id)
          ? { ...notification, readAt: notification.readAt ?? readAt }
          : notification,
      ),
    );
  }

  private markNotificationsUnreadLocally(notificationIds: Set<string>): void {
    this.notificationState.update((notifications) =>
      notifications.map((notification) =>
        notificationIds.has(notification.id)
          ? { ...notification, readAt: undefined }
          : notification,
      ),
    );
  }
}

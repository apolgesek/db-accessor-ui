import { HttpErrorResponse } from '@angular/common/http';
import { inject, Injectable, NgZone, OnDestroy, signal } from '@angular/core';
import { OidcSecurityService } from 'angular-auth-oidc-client';
import {
  lastValueFrom,
  MonoTypeOperatorFunction,
  ReplaySubject,
  share,
  Subscription,
  takeUntil,
  tap,
  timeout,
} from 'rxjs';
import { ConfirmedSession, isSessionRejectionCode, SessionRejectionCode } from '../models';
import { PAGE_RELOAD } from '../page-reload';
import { SHARED_STORAGE } from '../shared-storage';
import { ConfigService } from './config.service';
import { LogoutReason, LogoutReasonService } from './logout-reason.service';
import { LogoutService } from './logout.service';
import { SessionHttp } from './session-http';

export type SessionState =
  'bootstrapping' | 'setupError' | 'active' | 'warning' | 'locked' | 'terminating' | 'signedOut';

const WARNING_MS = 2 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;

const REJECTION_REASONS: Record<SessionRejectionCode, LogoutReason> = {
  SESSION_EXPIRED: 'inactivity',
  SESSION_REVOKED: 'signed-out',
  SESSION_REQUIRED: 'session-ended',
  LOGIN_REQUIRED: 'session-ended',
};

// One per tab. Establishes the browser login session at startup, and follows the idle deadline from the latest
// session response: warns during its final two minutes and locks the tab when it passes. The local deadline only
// decides when to ask; the backend decides whether the session expired.
@Injectable({
  providedIn: 'root',
})
export class SessionCoordinator implements OnDestroy {
  private readonly sessionHttp = inject(SessionHttp);
  private readonly storage = inject(SHARED_STORAGE);
  private readonly configService = inject(ConfigService);
  private readonly logoutService = inject(LogoutService);
  private readonly logoutReasonService = inject(LogoutReasonService);
  private readonly oidcSecurityService = inject(OidcSecurityService);
  private readonly reloadPage = inject(PAGE_RELOAD);
  private readonly zone = inject(NgZone);
  private readonly stateSignal = signal<SessionState>('bootstrapping');
  private readonly storageBlockedSignal = signal(false);
  private readonly remainingMsSignal = signal<number | null>(null);
  private readonly sessionIdSignal = signal<string | null>(null);
  private readonly endedSubject = new ReplaySubject<void>(1);
  private readonly statusCheckFailedSignal = signal(false);
  private usableWaiters: (() => void)[] = [];
  private localDeadline = 0;
  private deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  private statusCheck: Subscription | undefined;

  readonly state = this.stateSignal.asReadonly();
  readonly storageBlocked = this.storageBlockedSignal.asReadonly();
  readonly remainingMs = this.remainingMsSignal.asReadonly();
  // Set once per confirmed session, unlike `state`, which also changes with every warning.
  readonly sessionId = this.sessionIdSignal.asReadonly();
  // Locked tab: the backend could not be asked, so Retry is offered.
  readonly statusCheckFailed = this.statusCheckFailedSignal.asReadonly();
  // Emits once the session is over, also to late subscribers. In-flight work for the session stops here.
  readonly ended = this.endedSubject.asObservable();
  // Subscribing sends one qualifying-activity report, or joins the one in flight. Only an accepted report moves the
  // deadline; one that gets no answer in time is abandoned so it cannot hold back later ones.
  readonly activityReport = this.sessionHttp.recordActivity().pipe(this.applyAnswer(), share());

  ngOnDestroy(): void {
    clearTimeout(this.deadlineTimer);
    this.statusCheck?.unsubscribe();
  }

  // Called before the OIDC login is checked, since OIDC keeps its state in the same storage. Without shared
  // storage the tabs cannot act as one session, so the tab shows the setup error instead of running one alone.
  canStart(): boolean {
    if (this.isStorageAvailable()) return true;

    this.storageBlockedSignal.set(true);
    this.stateSignal.set('setupError');
    return false;
  }

  // Called once the OIDC login is confirmed: fresh login, reload, or a new tab.
  start(): void {
    this.logoutReasonService.clear();
    this.establish();
  }

  // Locked tab: ask for the status again. Setup error screen: try establishing again, or rerun the whole startup
  // if it never got past storage.
  retry(): void {
    if (this.state() === 'locked' && this.statusCheckFailed()) {
      this.checkStatus();
      return;
    }
    if (this.state() !== 'setupError') return;

    if (this.storageBlocked()) this.reloadPage();
    else this.establish();
  }

  // The user chose to sign out.
  logout(): void {
    this.end();
  }

  // Continue on the expiry warning. Rejects when the extension was not accepted; the deadline then stands.
  async continue(): Promise<void> {
    if (!this.isUsable()) return;

    // Completes without a value when the session ends meanwhile.
    await lastValueFrom(this.activityReport, { defaultValue: undefined });
  }

  // Ends the session when the request was refused: by the backend, with a code, or by Cognito, without one, which
  // means the login itself is no longer accepted.
  endIfUnauthorized(error: unknown): void {
    if (!(error instanceof HttpErrorResponse) || error.status !== 401) return;

    const code: unknown = error.error?.code;
    if (isSessionRejectionCode(code)) this.end(REJECTION_REASONS[code]);
    else if (!code) this.endExpiredLogin();
  }

  // The login can no longer renew its tokens, so no server call could be authenticated either.
  endExpiredLogin(): void {
    this.end('login-expired');
  }

  isUsable(): boolean {
    return this.state() === 'active' || this.state() === 'warning';
  }

  whenUsable(): Promise<void> {
    if (this.isUsable()) return Promise.resolve();

    return new Promise((resolve) => this.usableWaiters.push(resolve));
  }

  private establish(): void {
    this.stateSignal.set('bootstrapping');
    this.sessionHttp
      .establish()
      .pipe(
        tap({
          next: (session) => this.adopt(session),
          error: (error: unknown) => this.endIfUnauthorized(error),
        }),
        takeUntil(this.ended),
      )
      .subscribe({ error: () => this.stateSignal.set('setupError') });
  }

  // Takes the deadline from a session response the backend just gave.
  private adopt(session: ConfirmedSession): void {
    this.statusCheck?.unsubscribe();
    this.sessionIdSignal.set(session.sessionId);
    this.localDeadline = session.localDeadline;
    this.followDeadline();
  }

  // Recomputes the remaining time from the wall clock, since timers are suspended while the computer sleeps.
  private followDeadline(): void {
    clearTimeout(this.deadlineTimer);
    const remaining = this.localDeadline - Date.now();
    this.remainingMsSignal.set(Math.max(0, remaining));

    if (remaining <= 0) {
      this.zone.run(() => this.lock());
      return;
    }

    this.stateSignal.set(remaining <= WARNING_MS ? 'warning' : 'active');
    const waiters = this.usableWaiters;
    this.usableWaiters = [];
    waiters.forEach((resolve) => resolve());

    // Ticks fall on whole remaining seconds, so the warning and the lock start exactly on time. They run outside
    // the Angular zone because signals refresh the countdown, and an idle tab needs no change detection.
    this.zone.runOutsideAngular(() => {
      this.deadlineTimer = setTimeout(() => this.followDeadline(), remaining % 1_000 || 1_000);
    });
  }

  private lock(): void {
    this.stateSignal.set('locked');
    this.checkStatus();
  }

  private checkStatus(): void {
    this.statusCheckFailedSignal.set(false);
    this.statusCheck = this.sessionHttp
      .getStatus()
      .pipe(this.applyAnswer())
      .subscribe({ error: () => this.statusCheckFailedSignal.set(true) });
  }

  // Applies the backend's answer about a running session. Errors reach the caller only while the session goes on.
  private applyAnswer(): MonoTypeOperatorFunction<ConfirmedSession> {
    return (request) =>
      request.pipe(
        timeout(REQUEST_TIMEOUT_MS),
        tap({
          next: (session) => this.adopt(session),
          error: (error: unknown) => {
            if (!this.isAwaitingRenewal(error)) this.endIfUnauthorized(error);
          },
        }),
        takeUntil(this.ended),
      );
  }

  // After sleep the access token can expire before the OIDC library renews it, and Cognito then refuses it without
  // a code. That says nothing about the login while the library still holds credentials to renew. It drops them
  // when a renewal fails for good, and from then on no request can succeed.
  private isAwaitingRenewal(error: unknown): boolean {
    return (
      error instanceof HttpErrorResponse &&
      !error.error?.code &&
      this.oidcSecurityService.authenticated().isAuthenticated
    );
  }

  // The one teardown every logout runs. Nothing brings a terminated tab back.
  private end(reason?: LogoutReason): void {
    if (this.state() === 'terminating') return;

    this.stateSignal.set('terminating');
    clearTimeout(this.deadlineTimer);
    this.endedSubject.next();
    this.sessionIdSignal.set(null);
    this.remainingMsSignal.set(null);
    this.logoutService.logout(reason);
  }

  private isStorageAvailable(): boolean {
    if (!this.storage) return false;

    const probeKey = `${this.configService.storagePrefix()}:session-storage-probe`;
    try {
      this.storage.setItem(probeKey, '1');
      this.storage.removeItem(probeKey);
      return true;
    } catch {
      return false;
    }
  }
}

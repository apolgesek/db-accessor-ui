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
import {
  ConfirmedSession,
  isSessionRejectionCode,
  SessionRejectionCode,
  SharedDeadline,
  SharedEnding,
  SharedSession,
} from '../models';
import { PAGE_RELOAD } from '../page-reload';
import { SHARED_STORAGE } from '../shared-storage';
import { ConfigService } from './config.service';
import { LogoutReason, LogoutReasonService } from './logout-reason.service';
import { LogoutService } from './logout.service';
import { SessionHttp } from './session-http';
import { SharedSessionService } from './shared-session.service';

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

const SHARED_ENDINGS_BY_REASON: Record<LogoutReason, SharedEnding> = {
  inactivity: 'timeout',
  'signed-out': 'logout',
  'session-ended': 'session-ended',
  'login-expired': 'login-expired',
};

const REASONS_BY_SHARED_ENDING: Record<SharedEnding, LogoutReason> = {
  timeout: 'inactivity',
  logout: 'signed-out',
  'session-ended': 'session-ended',
  'login-expired': 'login-expired',
};

// One per tab. Establishes the browser login session at startup, and follows the idle deadline from the latest
// session response: warns during its final two minutes and locks the tab when it passes. The local deadline only
// decides when to ask; the backend decides whether the session expired. Deadlines and logouts are shared with the
// other tabs of the browser through one stored record.
@Injectable({
  providedIn: 'root',
})
export class SessionCoordinator implements OnDestroy {
  private readonly sessionHttp = inject(SessionHttp);
  private readonly sharedSession = inject(SharedSessionService);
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
  private readonly switchingLoginSignal = signal(false);
  private usableWaiters: (() => void)[] = [];
  private deadline: SharedDeadline | null = null;
  private deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  private statusCheck: Subscription | undefined;
  private readonly otherTabs = this.sharedSession.changedElsewhere.subscribe(() =>
    this.followSharedSession(),
  );

  readonly state = this.stateSignal.asReadonly();
  readonly storageBlocked = this.storageBlockedSignal.asReadonly();
  readonly remainingMs = this.remainingMsSignal.asReadonly();
  // Set once per confirmed session, unlike `state`, which also changes with every warning.
  readonly sessionId = this.sessionIdSignal.asReadonly();
  // Locked tab: the session could not be confirmed, or not shared with the other tabs, so Retry is offered.
  readonly statusCheckFailed = this.statusCheckFailedSignal.asReadonly();
  // Terminating tab: it restarts as a newer login rather than signing out.
  readonly switchingLogin = this.switchingLoginSignal.asReadonly();
  // Emits once the session is over, also to late subscribers. In-flight work for the session stops here.
  readonly ended = this.endedSubject.asObservable();
  // Subscribing sends one qualifying-activity report, or joins the one in flight. Only an accepted report moves the
  // deadline; one that gets no answer in time is abandoned so it cannot hold back later ones.
  readonly activityReport = this.sessionHttp.recordActivity().pipe(this.applyAnswer(), share());

  ngOnDestroy(): void {
    clearTimeout(this.deadlineTimer);
    this.statusCheck?.unsubscribe();
    this.otherTabs.unsubscribe();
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

  // Takes the deadline from a session response the backend just gave, unless a later state is already known: other
  // tabs extend the same session, and answers can arrive out of order.
  private adopt(session: ConfirmedSession): void {
    this.statusCheck?.unsubscribe();
    const { sessionId, localDeadline, revision } = session;
    // Requests carry the credentials in shared storage, which a newer login may have replaced.
    if (this.deadline && this.deadline.sessionId !== sessionId) {
      this.switchToNewerLogin();
      return;
    }

    let shared = this.sharedSession.read();
    // A tab that is starting takes over from the record of an earlier login.
    if (!this.deadline && shared?.sessionId !== sessionId) shared = null;
    if (this.yieldToOtherTab(shared, sessionId)) return;

    let latest: SharedDeadline = { sessionId, localDeadline, revision };
    for (const known of [this.deadline, shared]) {
      if (known && !('ended' in known) && known.revision > latest.revision) latest = known;
    }
    if (!this.sharedSession.write(latest)) {
      this.withholdSession();
      return;
    }
    this.storageBlockedSignal.set(false);
    this.deadline = latest;
    this.sessionIdSignal.set(sessionId);
    this.followDeadline();
  }

  // Shared storage stopped working, so this tab would miss what the others do. A running session is locked, which
  // keeps the page; one that is only starting has nothing to keep.
  private withholdSession(): void {
    this.storageBlockedSignal.set(true);
    if (!this.deadline) {
      this.stateSignal.set('setupError');
      return;
    }
    clearTimeout(this.deadlineTimer);
    this.stateSignal.set('locked');
    this.statusCheckFailedSignal.set(true);
  }

  // Another tab changed the shared record. A tab that is still starting learns its session from the backend.
  private followSharedSession(): void {
    if (!this.deadline) return;

    const shared = this.sharedSession.read();
    if (!shared) {
      this.checkStatus();
      return;
    }
    if (this.yieldToOtherTab(shared, this.deadline.sessionId)) return;
    if ('ended' in shared || shared.revision <= this.deadline.revision) return;

    this.deadline = shared;
    // Only the backend's answer unlocks a tab.
    if (this.isUsable()) this.followDeadline();
    else this.checkStatus();
  }

  // Gives way when another tab already ended this session or signed in anew, and returns whether it did. Checked
  // before acting on any response too, since one can arrive before the browser reports the other tab's change.
  private yieldToOtherTab(shared: SharedSession | null, sessionId: string): boolean {
    if (!shared) return false;

    if (shared.sessionId !== sessionId) {
      this.switchToNewerLogin();
      return true;
    }
    if (!('ended' in shared)) return false;

    this.tearDown();
    this.logoutService.logout(REASONS_BY_SHARED_ENDING[shared.ended]);
    return true;
  }

  // The newer login owns the shared credentials now, so they stay untouched. Reloading discards everything that
  // belongs to the older login and starts the tab with the newer one.
  private switchToNewerLogin(): void {
    this.switchingLoginSignal.set(true);
    this.tearDown();
    this.logoutService.clearProtectedState();
    this.reloadPage();
  }

  // Recomputes the remaining time from the wall clock, since timers are suspended while the computer sleeps.
  private followDeadline(): void {
    clearTimeout(this.deadlineTimer);
    const remaining = (this.deadline?.localDeadline ?? 0) - Date.now();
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

  // Asks once at a time. While the tab is usable its known deadline stands until the answer arrives.
  private checkStatus(): void {
    if (this.statusCheck && !this.statusCheck.closed) return;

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

  // Ends the session in this tab and, through the shared record, in every other tab.
  private end(reason?: LogoutReason): void {
    if (this.state() === 'terminating') return;

    const sessionId = this.deadline?.sessionId;
    if (sessionId) {
      if (this.yieldToOtherTab(this.sharedSession.read(), sessionId)) return;

      // Without a reason the user signed out here, which this tab need not explain but the others do.
      this.sharedSession.write({
        sessionId,
        ended: reason ? SHARED_ENDINGS_BY_REASON[reason] : 'logout',
      });
    }
    this.tearDown();
    this.logoutService.logout(reason);
  }

  // Stops everything that runs for the session. Nothing brings a terminated tab back.
  private tearDown(): void {
    this.stateSignal.set('terminating');
    clearTimeout(this.deadlineTimer);
    this.deadline = null;
    this.endedSubject.next();
    this.sessionIdSignal.set(null);
    this.remainingMsSignal.set(null);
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

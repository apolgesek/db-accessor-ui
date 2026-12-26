import { HttpErrorResponse } from '@angular/common/http';
import { inject, Injectable, NgZone, OnDestroy, signal } from '@angular/core';
import { OidcSecurityService } from 'angular-auth-oidc-client';
import {
  catchError,
  defer,
  from,
  lastValueFrom,
  map,
  MonoTypeOperatorFunction,
  Observable,
  of,
  ReplaySubject,
  share,
  Subscription,
  switchMap,
  take,
  takeUntil,
  tap,
  timeout,
} from 'rxjs';
import { LocalStorageService } from '../../auth/local-storage.service';
import {
  ConfirmedSession,
  isSessionRejectionCode,
  SessionRejectionCode,
  SharedDeadline,
  SharedEnding,
  SharedSession,
} from '../models';
import { PAGE_RELOAD } from '../page-reload';
import { PAGE_RESUMED, PageResume } from '../page-resumed';
import { LogoutReason, LogoutReasonService } from './logout-reason.service';
import { LogoutService } from './logout.service';
import { SessionHttp } from './session-http';
import { SharedSessionService } from './shared-session.service';

export type SessionState =
  'bootstrapping' | 'setupError' | 'active' | 'warning' | 'locked' | 'terminating' | 'signedOut';

const WARNING_MS = 2 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const INVALIDATION_TIMEOUT_MS = 3_000;
const RENEWAL_TIMEOUT_MS = 10_000;
// Leaves time for the request to arrive before the token expires. The OIDC library renews earlier than this.
const TOKEN_EXPIRY_MARGIN_MS = 5_000;

const REJECTION_REASONS: Record<SessionRejectionCode, LogoutReason> = {
  SESSION_EXPIRED: 'inactivity',
  SESSION_REVOKED: 'signed-out',
  SESSION_REQUIRED: 'session-ended',
  LOGIN_REQUIRED: 'session-ended',
};

const SHARED_ENDINGS_BY_REASON: Record<LogoutReason, SharedEnding> = {
  inactivity: 'timeout',
  'signed-out': 'logout',
  'signed-out-unconfirmed': 'logout',
  'session-ended': 'session-ended',
  'login-expired': 'login-expired',
};

const REASONS_BY_SHARED_ENDING: Record<SharedEnding, LogoutReason> = {
  timeout: 'inactivity',
  logout: 'signed-out',
  'session-ended': 'session-ended',
  'login-expired': 'login-expired',
};

// The value the OIDC library reads from storage, which it emits synchronously. Undefined when reading fails.
function readNow<T>(source: Observable<T>): T | undefined {
  let value: T | undefined;
  source.pipe(take(1)).subscribe({ next: (stored) => (value = stored), error: () => undefined });
  return value;
}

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
  private readonly logoutService = inject(LogoutService);
  private readonly logoutReasonService = inject(LogoutReasonService);
  private readonly oidcSecurityService = inject(OidcSecurityService);
  private readonly oidcStorage = inject(LocalStorageService);
  private readonly reloadPage = inject(PAGE_RELOAD);
  private readonly zone = inject(NgZone);
  private readonly stateSignal = signal<SessionState>('bootstrapping');
  private readonly storageBlockedSignal = signal(false);
  private readonly remainingMsSignal = signal<number | null>(null);
  private readonly sessionIdSignal = signal<string | null>(null);
  private readonly endedSubject = new ReplaySubject<void>(1);
  private readonly retryOfferedSignal = signal(false);
  private readonly switchingLoginSignal = signal(false);
  private usableWaiters: (() => void)[] = [];
  // Session ID of the login this tab started with, known before the backend confirms the session.
  private loginSessionId: string | null = null;
  private deadline: SharedDeadline | null = null;
  private deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  private statusCheck: Subscription | undefined;
  private readonly otherTabsSubscription = this.sharedSession.changedElsewhere.subscribe(() =>
    this.followSharedSession(),
  );
  private readonly resumeSubscription = inject(PAGE_RESUMED).subscribe((resume) => this.reconcile(resume));

  readonly state = this.stateSignal.asReadonly();
  readonly storageBlocked = this.storageBlockedSignal.asReadonly();
  readonly remainingMs = this.remainingMsSignal.asReadonly();
  // Set once per confirmed session, unlike `state`, which also changes with every warning.
  readonly sessionId = this.sessionIdSignal.asReadonly();
  // Locked tab: the session could not be confirmed, or not shared with the other tabs, so the user can retry.
  readonly retryOffered = this.retryOfferedSignal.asReadonly();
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
    this.otherTabsSubscription.unsubscribe();
    this.resumeSubscription.unsubscribe();
  }

  // Called before the OIDC login is checked, since OIDC keeps its state in the same storage. Without shared
  // storage the tabs cannot act as one session, so the tab shows the setup error instead of running one alone.
  canStart(): boolean {
    if (this.sharedSession.isAvailable()) return true;

    this.storageBlockedSignal.set(true);
    this.stateSignal.set('setupError');
    return false;
  }

  // Called once the OIDC login is confirmed: fresh login, reload, or a new tab.
  start(): void {
    this.logoutReasonService.clear();
    this.loginSessionId = this.credentialsSessionId();
    this.oidcStorage.restrictTo(this.loginSessionId);
    this.establish();
  }

  // Locked tab: ask for the status again. Setup error screen: try establishing again, or rerun the whole startup
  // if it never got past storage.
  retry(): void {
    if (this.state() === 'locked' && this.retryOffered()) {
      this.checkStatus();
      return;
    }
    if (this.state() !== 'setupError') return;

    if (this.storageBlocked()) this.reloadPage();
    else this.establish();
  }

  // The user chose to sign out, from any state. Every tab ends at once; the redirect waits a moment for the backend
  // to end the session too. The access token is not kept beyond that single attempt.
  logout(): void {
    const sessionId = this.currentSessionId();
    const accessToken = this.accessToken();
    if (!this.endInEveryTab('signed-out')) return;

    this.logoutService.clearLogin();
    this.invalidate(accessToken).subscribe((reason) => this.leaveAfterLogout(sessionId, reason));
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

  // Reads the clock too: after sleep the deadline can be over before the timer that locks the tab runs.
  isUsable(): boolean {
    return (
      (this.state() === 'active' || this.state() === 'warning') &&
      Date.now() < (this.deadline?.localDeadline ?? 0)
    );
  }

  // Whether work done for this tab's session still counts. Ends the tab's session first when another tab already
  // did, or signed in anew: the browser can deliver an answer or a socket event before it reports that.
  isCurrent(): boolean {
    return !this.yieldToOtherTab() && this.state() !== 'terminating';
  }

  // Emits once a business request can be sent: the session is usable, and the access token has not expired, as the
  // refusal of an expired one cannot be told from the end of the login. Synchronously when both already hold.
  readyForRequests(): Observable<unknown> {
    return this.isUsable()
      ? this.tokenRenewed()
      : from(this.whenUsable()).pipe(switchMap(() => this.tokenRenewed()));
  }

  whenUsable(): Promise<void> {
    if (this.isUsable()) return Promise.resolve();

    return new Promise((resolve) => this.usableWaiters.push(resolve));
  }

  private invalidate(accessToken: string): Observable<LogoutReason> {
    // Without a token no request could be authenticated.
    if (!accessToken) return of('signed-out-unconfirmed');

    return this.sessionHttp.invalidate(accessToken).pipe(
      timeout(INVALIDATION_TIMEOUT_MS),
      map((): LogoutReason => 'signed-out'),
      catchError(() => of<LogoutReason>('signed-out-unconfirmed')),
    );
  }

  // The user may have signed in again in another tab meanwhile. That login must survive, so this tab joins it
  // instead of redirecting through the Cognito logout.
  private leaveAfterLogout(sessionId: string | null, reason: LogoutReason): void {
    const owner = this.credentialsSessionId();
    if (owner && owner !== sessionId) this.switchToNewerLogin();
    else this.logoutService.redirectToLogin(reason);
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

    if (this.yieldToOtherTab()) return;

    let latest: SharedDeadline = { sessionId, localDeadline, revision };
    for (const known of [this.deadline, this.sharedSession.read()]) {
      // A tab that is starting can still find the record of an earlier login, which it replaces.
      if (!known || 'ended' in known || known.sessionId !== sessionId) continue;
      if (known.revision > latest.revision) latest = known;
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
    this.retryOfferedSignal.set(true);
  }

  // Another tab changed the shared record. A tab that is still starting learns its deadline from the backend.
  private followSharedSession(): void {
    if (this.yieldToOtherTab() || !this.deadline) return;

    const shared = this.sharedSession.read();
    if (!shared) {
      this.checkStatus();
      return;
    }
    if ('ended' in shared || shared.revision <= this.deadline.revision) return;

    this.deadline = shared;
    // Only the backend's answer unlocks a tab.
    if (this.isUsable()) this.followDeadline();
    else this.checkStatus();
  }

  // Gives way when another tab already ended this session or signed in anew, and returns whether it did. Checked
  // before acting on any response too, since one can arrive before the browser reports the other tab's change.
  private yieldToOtherTab(): boolean {
    const sessionId = this.currentSessionId();
    if (!sessionId) return false;

    const shared = this.sharedSession.read();
    if (this.isReplaced(shared)) {
      this.switchToNewerLogin();
      return true;
    }
    if (!shared || !('ended' in shared) || shared.sessionId !== sessionId) return false;

    this.tearDown();
    this.logoutService.logout(REASONS_BY_SHARED_ENDING[shared.ended]);
    return true;
  }

  // A newer login owns the shared credentials from the moment it completes, before its session is recorded. For a
  // tab that is still starting only the credentials tell, as the record can also be left from an earlier login.
  private isReplaced(shared: SharedSession | null): boolean {
    const owner = this.credentialsSessionId();
    if (owner && this.loginSessionId && owner !== this.loginSessionId) return true;

    return Boolean(this.deadline && shared && shared.sessionId !== this.deadline.sessionId);
  }

  // Null for a tab without a login, and once the session is over.
  private currentSessionId(): string | null {
    return this.deadline?.sessionId ?? this.loginSessionId;
  }

  // The backend uses the access token's `origin_jti` as the session ID. Null when a logout cleared the credentials.
  private credentialsSessionId(): string | null {
    const { origin_jti: sessionId } = this.accessTokenPayload();
    return typeof sessionId === 'string' ? sessionId : null;
  }

  // The access token in shared storage; empty when there is none.
  private accessToken(): string {
    return readNow(this.oidcSecurityService.getAccessToken()) ?? '';
  }

  // The claims of the access token in shared storage; empty when there is none.
  private accessTokenPayload(): Record<string, unknown> {
    return readNow<Record<string, unknown>>(this.oidcSecurityService.getPayloadFromAccessToken()) ?? {};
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

  // The tab may have missed a logout, or an extension, while it was away. The session is confirmed before it can be
  // used again; asking does not extend it.
  private reconcile(resume: PageResume): void {
    // The Back button brings back a page that already left for the login page, and nothing would move it on.
    if (this.state() === 'terminating' && resume === 'restored') {
      this.reloadPage();
      return;
    }
    // Nothing to confirm yet, or no longer.
    if (!this.deadline || this.yieldToOtherTab()) return;

    clearTimeout(this.deadlineTimer);
    this.remainingMsSignal.set(Math.max(0, this.deadline.localDeadline - Date.now()));
    this.lock();
  }

  private lock(): void {
    this.stateSignal.set('locked');
    this.checkStatus();
  }

  // Asks once at a time. While the tab is usable its known deadline stands until the answer arrives.
  private checkStatus(): void {
    if (this.statusCheck && !this.statusCheck.closed) return;

    this.retryOfferedSignal.set(false);
    this.statusCheck = this.tokenRenewed()
      .pipe(
        switchMap(() => this.sessionHttp.getStatus().pipe(this.applyAnswer())),
        takeUntil(this.ended),
      )
      .subscribe({ error: () => this.retryOfferedSignal.set(true) });
  }

  // An idle session can reach its deadline just as its access token expires, and a hidden tab's timers run too rarely
  // to renew it in time. An expired token is refused before the session is looked at, so it is renewed first; the OIDC
  // library takes over the tokens of another tab that is already renewing. Emits anyway when that fails or takes too
  // long: the backend's answer decides, as this browser's clock may be wrong about the token.
  private tokenRenewed(): Observable<unknown> {
    return defer(() =>
      this.isTokenExpired()
        ? this.oidcSecurityService.forceRefreshSession().pipe(
            timeout(RENEWAL_TIMEOUT_MS),
            catchError(() => of(undefined)),
          )
        : of(undefined),
    );
  }

  // False without a token, as there is nothing to renew then.
  private isTokenExpired(): boolean {
    const { exp } = this.accessTokenPayload();
    return typeof exp === 'number' && exp * 1_000 - Date.now() <= TOKEN_EXPIRY_MARGIN_MS;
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

  private end(reason: LogoutReason): void {
    if (this.endInEveryTab(reason)) this.logoutService.logout(reason);
  }

  // Ends the session in this tab and, through the shared record, in every other tab. Returns false when it was
  // already over, or another tab decided how this one leaves.
  private endInEveryTab(reason: LogoutReason): boolean {
    if (this.state() === 'terminating' || this.yieldToOtherTab()) return false;

    const sessionId = this.currentSessionId();
    if (sessionId) this.sharedSession.write({ sessionId, ended: SHARED_ENDINGS_BY_REASON[reason] });
    this.tearDown();
    return true;
  }

  // Stops everything that runs for the session. Nothing brings a terminated tab back.
  private tearDown(): void {
    this.stateSignal.set('terminating');
    clearTimeout(this.deadlineTimer);
    this.deadline = null;
    this.loginSessionId = null;
    this.endedSubject.next();
    this.sessionIdSignal.set(null);
    this.remainingMsSignal.set(null);
  }
}

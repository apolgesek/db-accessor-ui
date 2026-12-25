import { Component, signal, WritableSignal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HttpClient, HttpErrorResponse, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting, TestRequest } from '@angular/common/http/testing';
import { provideNoopAnimations } from '@angular/platform-browser/animations';
import { provideRouter, Router } from '@angular/router';
import { OidcSecurityService } from 'angular-auth-oidc-client';
import { provideNzIcons } from 'ng-zorro-antd/icon';
import { of, Subject } from 'rxjs';
import { App } from './app';
import { startApplication } from './core/app-startup';
import { BASE_URL } from './core/base-url';
import { canMatchAuthenticated } from './core/guards/can-match-authenticated.guard';
import { PAGE_NAVIGATION } from './core/page-navigation';
import { PAGE_RELOAD } from './core/page-reload';
import { sessionInterceptor } from './core/session.interceptor';
import { SHARED_STORAGE } from './core/shared-storage';
import { IS_USER_INPUT } from './core/user-input';
import { WEB_SOCKET_FACTORY } from './core/web-socket-factory';
import { icons } from './icons-provider';
import { Login } from './modules/login/login';

const API = 'https://api.test';
const activityUrl = `${API}/session/activity`;
const LOGIN_PAGE = encodeURIComponent(`${window.location.origin}/login`);
const COGNITO_LOGOUT = `https://login.test/logout?client_id=web-client&logout_uri=${LOGIN_PAGE}`;
const SIGN_IN = new Date('2026-01-05T09:00:00Z');
const MINUTE = 60_000;
// Taken before any test installs the mock clock, so settling always passes real time.
const realSetTimeout = window.setTimeout;
const snapshot = { sessionId: 'lineage-1', serverNow: 1_000, idleExpiresAt: 901_000, revision: 1 };
const extended = { ...snapshot, revision: 2 };

const unavailable = (request: TestRequest) =>
  request.flush(
    { message: 'Session unavailable', code: 'SESSION_UNAVAILABLE' },
    { status: 503, statusText: 'Service Unavailable' },
  );

const uncoded401 = (request: TestRequest) =>
  request.flush({ message: 'Unauthorized' }, { status: 401, statusText: 'Unauthorized' });

// Ways a session request can fail without saying anything about the session.
const unconfirmed: { name: string; fail: (request: TestRequest) => void }[] = [
  { name: 'the session store is unavailable', fail: unavailable },
  { name: 'the network fails', fail: (request) => request.error(new ProgressEvent('error')) },
  { name: 'no answer arrives within 10 seconds', fail: () => jasmine.clock().tick(10_000) },
  { name: 'the access token is still waiting for renewal', fail: uncoded401 },
];

@Component({ template: '<p class="protected-page">My requests</p><input class="reason" />' })
class ProtectedPage {}

describe('application shell browser login session', () => {
  let fixture: ComponentFixture<App>;
  let http: HttpTestingController;
  let router: Router;
  let socketUrls: string[];
  let navigateAway: jasmine.Spy;
  let logoffLocal: jasmine.Spy;
  // Whether the OIDC library still holds credentials it can renew.
  let authenticated: WritableSignal<{ isAuthenticated: boolean }>;
  let reloadPage: jasmine.Spy;
  let checkAuth: jasmine.Spy;
  let storage: Storage | null;
  let userInput: WeakSet<Event>;
  let sockets: Subject<unknown>[];

  function setUp() {
    socketUrls = [];
    sockets = [];
    navigateAway = jasmine.createSpy('navigateAway');
    logoffLocal = jasmine.createSpy('logoffLocal');
    authenticated = signal({ isAuthenticated: true });
    reloadPage = jasmine.createSpy('reloadPage');
    checkAuth = jasmine
      .createSpy('checkAuth')
      .and.returnValue(of({ isAuthenticated: true, userData: { username: 'alice' } }));
    TestBed.configureTestingModule({
      imports: [App],
      providers: [
        provideRouter([
          { path: 'my-requests', canMatch: [canMatchAuthenticated], component: ProtectedPage },
          { path: 'login', component: Login },
        ]),
        provideHttpClient(withInterceptors([sessionInterceptor])),
        provideHttpClientTesting(),
        provideNoopAnimations(),
        provideNzIcons(icons),
        { provide: BASE_URL, useValue: API },
        {
          provide: OidcSecurityService,
          useValue: {
            checkAuth,
            authenticated,
            getPayloadFromIdToken: () => of({}),
            getAccessToken: () => of('fake-access-token'),
            getIdToken: () => of('fake-id-token'),
            logoffLocal,
          },
        },
        { provide: SHARED_STORAGE, useValue: storage },
        {
          provide: WEB_SOCKET_FACTORY,
          useValue: (url: string) => {
            socketUrls.push(url);
            const socket = new Subject();
            sockets.push(socket);
            return socket;
          },
        },
        { provide: PAGE_NAVIGATION, useValue: navigateAway },
        { provide: PAGE_RELOAD, useValue: reloadPage },
        { provide: IS_USER_INPUT, useValue: (event: Event) => userInput.has(event) },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    router = TestBed.inject(Router);
    fixture = TestBed.createComponent(App);
    fixture.detectChanges();
  }

  // Not fixture.whenStable(): it also waits for the router, and navigation waits for the session.
  async function settle(): Promise<void> {
    for (let i = 0; i < 3; i++) {
      await new Promise((resolve) => realSetTimeout(resolve));
      fixture.detectChanges();
    }
  }

  // Runs the real app initializer, as bootstrap does, then opens a route.
  async function startApp(url: string): Promise<void> {
    TestBed.runInInjectionContext(startApplication).subscribe();
    http.expectOne('config.json').flush({
      version: 'test',
      apiUrl: API,
      webSocketUrl: 'wss://ws.test',
      storagePrefix: 'test',
      auth: { authority: 'https://idp.test', clientId: 'web-client', cognitoDomain: 'https://login.test' },
    });
    void router.navigateByUrl(url);
    await settle();
  }

  const startAndOpenProtectedRoute = () => startApp('/my-requests');

  // Starts an active session under a controlled clock, so windows, timeouts, and deadlines can be stepped.
  async function startActiveSession(established = snapshot): Promise<void> {
    jasmine.clock().install().mockDate(SIGN_IN);
    setUp();
    await startAndOpenProtectedRoute();
    http.expectOne(`${API}/session`).flush(established, { status: 201, statusText: 'Created' });
    await settle();
    http.expectOne(`${API}/notifications?limit=5`).flush({ count: 0, unreadCount: 0, items: [] });
  }

  async function passTime(ms: number): Promise<void> {
    jasmine.clock().tick(ms);
    await settle();
  }

  // Dispatches an event the way user input arrives: on an element inside the app, bubbling.
  function userEvent(event: Event, target: Element = fixture.nativeElement as HTMLElement): void {
    userInput.add(event);
    target.dispatchEvent(event);
  }

  const press = () => userEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'a' }));
  const click = (target?: Element) => userEvent(new MouseEvent('click', { bubbles: true }), target);

  // The warning is rendered in the CDK overlay, outside the shell element.
  const warning = () => document.querySelector('.session-warning');
  const countdown = () => warning()?.querySelector('.session-warning__countdown')?.textContent?.trim();
  const continueButton = () => warning()!.querySelector<HTMLButtonElement>('.session-warning__continue')!;
  const clickLogout = () =>
    (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>('.app__logout')!.click();
  const lock = () => document.querySelector('.session-lock');
  const retryButton = () => lock()!.querySelector<HTMLButtonElement>('.session-lock__retry');

  const reject = (request: TestRequest, code: string) =>
    request.flush({ message: 'Rejected', code }, { status: 401, statusText: 'Unauthorized' });

  // The Cognito logout ends in a fresh page load on the login page, with only shared storage carried over.
  async function returnToLoginPage(): Promise<string> {
    expect(navigateAway).toHaveBeenCalledOnceWith(COGNITO_LOGOUT);
    http.verify();
    return loadLoginPage();
  }

  async function loadLoginPage(): Promise<string> {
    TestBed.resetTestingModule();
    setUp();
    checkAuth.and.returnValue(of({ isAuthenticated: false, userData: null }));
    await startApp('/login');
    return text();
  }

  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  beforeEach(() => {
    window.localStorage.clear();
    storage = window.localStorage;
    userInput = new WeakSet();
  });

  afterEach(() => {
    jasmine.clock().uninstall();
    http.verify();
  });

  it('activates routes and notifications only after the backend confirms the session', async () => {
    setUp();
    await startAndOpenProtectedRoute();

    const establish = http.expectOne(`${API}/session`);
    expect(establish.request.method).toBe('POST');
    expect(text()).not.toContain('My requests');
    expect(socketUrls).toEqual([]);
    http.expectNone(`${API}/notifications?limit=5`);

    establish.flush(snapshot, { status: 201, statusText: 'Created' });
    await settle();

    expect(router.url).toBe('/my-requests');
    expect(text()).toContain('My requests');
    http.expectOne(`${API}/notifications?limit=5`).flush({ count: 0, unreadCount: 0, items: [] });
    expect(socketUrls).toEqual(['wss://ws.test?token=fake-access-token']);
  });

  it('shows the setup error when the session store is unavailable, and Retry recovers', async () => {
    setUp();
    await startAndOpenProtectedRoute();

    http
      .expectOne(`${API}/session`)
      .flush(
        { message: 'Session unavailable', code: 'SESSION_UNAVAILABLE' },
        { status: 503, statusText: 'Service Unavailable' },
      );
    await settle();

    expect(text()).toContain('Your session could not be started');
    expect(text()).not.toContain('Browser storage is blocked');
    expect(text()).not.toContain('My requests');
    expect(socketUrls).toEqual([]);

    (fixture.nativeElement as HTMLElement)
      .querySelector<HTMLButtonElement>('.app__session-retry')!
      .click();
    await settle();
    http.expectOne(`${API}/session`).flush(snapshot, { status: 200, statusText: 'OK' });
    await settle();

    expect(text()).toContain('My requests');
    http.expectOne(`${API}/notifications?limit=5`).flush({ count: 0, unreadCount: 0, items: [] });
  });

  it('shows the setup error when the backend cannot be reached', async () => {
    setUp();
    await startAndOpenProtectedRoute();

    http.expectOne(`${API}/session`).error(new ProgressEvent('error'), { status: 0, statusText: 'Unknown Error' });
    await settle();

    expect(text()).toContain('Your session could not be started');
    expect(text()).not.toContain('My requests');
    expect(navigateAway).not.toHaveBeenCalled();
  });

  it('explains that browser storage is blocked without checking the login, and reloading restarts', async () => {
    storage = null;
    setUp();
    await startAndOpenProtectedRoute();

    // OIDC keeps its state in the same storage, so checking the login would throw.
    expect(checkAuth).not.toHaveBeenCalled();
    http.expectNone(`${API}/session`);
    expect(text()).toContain('Browser storage is blocked for this site');
    expect(text()).not.toContain('Your session could not be started');
    expect(text()).toContain('Reload page');

    (fixture.nativeElement as HTMLElement)
      .querySelector<HTMLButtonElement>('.app__session-retry')!
      .click();
    expect(reloadPage).toHaveBeenCalled();
  });

  it('ends the login when the backend refuses to establish its session', async () => {
    setUp();
    await startAndOpenProtectedRoute();

    http
      .expectOne(`${API}/session`)
      .flush(
        { message: 'Login required', code: 'LOGIN_REQUIRED' },
        { status: 401, statusText: 'Unauthorized' },
      );
    await settle();

    expect(navigateAway).toHaveBeenCalledOnceWith(COGNITO_LOGOUT);
    expect(text()).not.toContain('My requests');
  });

  for (const { name, data, skeleton } of [
    { name: 'table', data: {}, skeleton: 'app-loading-skeleton-table' },
    { name: 'default', data: { skeleton: 2 }, skeleton: 'app-loading-skeleton-default' },
  ]) {
    it(`shows the ${name} skeleton while a route resolves its data, then the page`, async () => {
      setUp();
      const routeData = new Subject<string>();
      router.resetConfig([
        ...router.config,
        { path: 'slow', component: ProtectedPage, data, resolve: { items: () => routeData } },
      ]);
      await startAndOpenProtectedRoute();
      http.expectOne(`${API}/session`).flush(snapshot, { status: 201, statusText: 'Created' });
      await settle();
      http.expectOne(`${API}/notifications?limit=5`).flush({ count: 0, unreadCount: 0, items: [] });
      const shell = fixture.nativeElement as HTMLElement;
      expect(shell.querySelector(skeleton)).toBeNull();

      void router.navigateByUrl('/slow');
      await settle();

      expect(shell.querySelector(skeleton)).not.toBeNull();
      expect(shell.querySelector('.protected-page')).toBeNull();

      routeData.next('items');
      routeData.complete();
      await settle();

      expect(router.url).toBe('/slow');
      expect(shell.querySelector(skeleton)).toBeNull();
      expect(shell.querySelector('.protected-page')).not.toBeNull();
    });
  }

  it('shows no page skeleton while the login page loads for a signed-out user', async () => {
    setUp();
    checkAuth.and.returnValue(of({ isAuthenticated: false, userData: null }));
    let finishLoading!: (page: typeof Login) => void;
    const loginPage = new Promise<typeof Login>((resolve) => (finishLoading = resolve));
    router.resetConfig([{ path: 'login', loadComponent: () => loginPage }]);

    await startApp('/login');

    const shell = fixture.nativeElement as HTMLElement;
    expect(shell.querySelector('app-login')).toBeNull();
    expect(shell.querySelector('app-loading-skeleton-table, app-loading-skeleton-default')).toBeNull();

    finishLoading(Login);
    await settle();

    expect(shell.querySelector('app-login')).not.toBeNull();
  });

  describe('qualifying activity', () => {
    it('reports the first keydown immediately with an empty body', async () => {
      await startActiveSession();

      press();

      const report = http.expectOne(activityUrl);
      expect(report.request.method).toBe('POST');
      expect(report.request.body).toBeNull();
      report.flush(extended);
    });

    it('reports further events within 5 seconds exactly once at the end of the window, then stops', async () => {
      await startActiveSession();

      click();
      http.expectOne(activityUrl).flush(extended);
      jasmine.clock().tick(1_000);
      press();
      jasmine.clock().tick(2_000);
      click();
      jasmine.clock().tick(1_999);
      http.expectNone(activityUrl);

      jasmine.clock().tick(1);
      http.expectOne(activityUrl).flush(extended);

      jasmine.clock().tick(60_000);
      http.expectNone(activityUrl);
    });

    it('keeps one report in flight and sends the pending one when it completes', async () => {
      await startActiveSession();

      press();
      const slow = http.expectOne(activityUrl);
      jasmine.clock().tick(1_000);
      click();
      jasmine.clock().tick(6_000);
      http.expectNone(activityUrl);

      slow.flush(extended);

      http.expectOne(activityUrl).flush(extended);
      jasmine.clock().tick(60_000);
      http.expectNone(activityUrl);
    });

    it('abandons a hung report after 10 seconds without blocking later reports', async () => {
      await startActiveSession();

      press();
      const hung = http.expectOne(activityUrl);
      jasmine.clock().tick(1_000);
      press();
      jasmine.clock().tick(8_999);
      expect(hung.cancelled).toBeFalse();
      http.expectNone(activityUrl);

      jasmine.clock().tick(1);

      expect(hung.cancelled).toBeTrue();
      http.expectOne(activityUrl).flush(extended);
    });

    it('does not report scrolling, pointer movement, focus or visibility changes, or synthetic events', async () => {
      await startActiveSession();
      const page = fixture.nativeElement as HTMLElement;

      userEvent(new Event('scroll'));
      userEvent(new WheelEvent('wheel', { bubbles: true }));
      userEvent(new PointerEvent('pointermove', { bubbles: true }));
      userEvent(new PointerEvent('pointerdown', { bubbles: true }));
      userEvent(new FocusEvent('focusin', { bubbles: true }));
      const visibilityChange = new Event('visibilitychange');
      userInput.add(visibilityChange);
      document.dispatchEvent(visibilityChange);
      page.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'a' }));
      page.dispatchEvent(new MouseEvent('click', { bubbles: true }));

      http.expectNone(activityUrl);
    });

    it('does not report activity before the backend confirms the session', async () => {
      setUp();
      await startAndOpenProtectedRoute();

      press();
      click();

      http.expectNone(activityUrl);
      http.expectOne(`${API}/session`).flush(snapshot, { status: 201, statusText: 'Created' });
      await settle();
      http.expectOne(`${API}/notifications?limit=5`).flush({ count: 0, unreadCount: 0, items: [] });
      http.expectNone(activityUrl);
    });

    it('does not report business API requests', async () => {
      await startActiveSession();

      TestBed.inject(HttpClient).get(`${API}/request`).subscribe();
      http.expectOne(`${API}/request`).flush([]);
      jasmine.clock().tick(10_000);

      http.expectNone(activityUrl);
    });
  });

  describe('expiry warning', () => {
    it('warns from 13:00 idle with the exact remaining time, then locks and checks the status at 15:00', async () => {
      await startActiveSession();

      await passTime(13 * MINUTE - 1);
      expect(warning()).toBeNull();

      await passTime(1);
      expect(countdown()).toBe('2:00');
      expect(warning()!.textContent).toContain('unsaved changes will be lost');

      await passTime(1_000);
      expect(countdown()).toBe('1:59');
      await passTime(MINUTE);
      expect(countdown()).toBe('0:59');
      await passTime(58_000);
      expect(countdown()).toBe('0:01');
      expect(lock()).toBeNull();
      http.expectNone(`${API}/session`);

      await passTime(1_000);
      expect(lock()).not.toBeNull();
      expect(warning()).toBeNull();
      const status = http.expectOne(`${API}/session`);
      expect(status.request.method).toBe('GET');
    });

    it('counts down from the server times in the response, whatever the server clock says', async () => {
      const serverNow = SIGN_IN.getTime() + 37 * MINUTE;
      await startActiveSession({ ...snapshot, serverNow, idleExpiresAt: serverNow + 90_000 });

      expect(countdown()).toBe('1:30');
      await passTime(30_000);
      expect(countdown()).toBe('1:00');
    });

    it('extends the session on Continue, closing the warning and keeping the route and form values', async () => {
      await startActiveSession();
      const reason = (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>('.reason')!;
      reason.value = 'investigating an incident';
      await passTime(14 * MINUTE);

      click(continueButton());
      http.expectOne(activityUrl).flush(extended);
      await passTime(1_000);

      expect(warning()).toBeNull();
      expect(router.url).toBe('/my-requests');
      expect((fixture.nativeElement as HTMLElement).querySelector('.reason')).toBe(reason);
      expect(reason.value).toBe('investigating an incident');

      // The fresh deadline runs from the response: the next warning is 13 minutes after it.
      await passTime(13 * MINUTE - 1_001);
      expect(warning()).toBeNull();
      await passTime(1);
      expect(countdown()).toBe('2:00');
    });

    it('opens with Continue focused, so a key typed as it appears cannot sign the user out', async () => {
      await startActiveSession();
      const focus = spyOn(HTMLElement.prototype, 'focus').and.callThrough();
      await passTime(14 * MINUTE);

      // Without animations the modal focuses its container last, so look at which button it picked.
      const buttons = focus.calls.all().map(({ object }) => object as HTMLElement).filter((el) => el.matches('button'));
      expect(buttons).toEqual([continueButton()]);
    });

    it('signs out from the warning without extending the session or giving a reason', async () => {
      await startActiveSession();
      await passTime(14 * MINUTE);

      click(warning()!.querySelector('.session-warning__logout')!);
      const report = http.expectOne(activityUrl);
      await settle();

      expect(report.cancelled).toBeTrue();
      expect(warning()).toBeNull();
      expect(await returnToLoginPage()).not.toContain('signed out');
    });

    for (const { name, fail } of unconfirmed) {
      it(`says so and keeps the deadline when Continue fails because ${name}`, async () => {
        await startActiveSession();
        await passTime(14 * MINUTE);
        const failedAt = Date.now();

        click(continueButton());
        await settle();
        expect(warning()!.textContent).not.toContain('could not be extended');
        fail(http.expectOne(activityUrl));
        await settle();

        expect(warning()!.textContent).toContain('Your session could not be extended');
        expect(countdown()).toBe(Date.now() === failedAt ? '1:00' : '0:50');

        click(continueButton());
        http.expectOne(activityUrl).flush(extended);
        await passTime(1);
        expect(warning()).toBeNull();
      });
    }

    it('reports activity during the warning immediately, even right after an earlier report', async () => {
      await startActiveSession();
      await passTime(13 * MINUTE - 1_000);
      press();
      http.expectOne(activityUrl).error(new ProgressEvent('error'));

      await passTime(1_000);
      userEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }), warning()!);
      const report = http.expectOne(activityUrl);
      await settle();
      expect(warning()).not.toBeNull();

      report.flush(extended);
      await passTime(1);
      expect(warning()).toBeNull();
    });
  });

  describe('locked tab', () => {
    const reasonInput = () => (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>('.reason')!;

    async function lockAtDeadline(): Promise<TestRequest> {
      await startActiveSession();
      reasonInput().value = 'investigating an incident';
      await passTime(15 * MINUTE);
      return http.expectOne({ method: 'GET', url: `${API}/session` });
    }

    for (const { name, remaining, shown } of [
      { name: 'without a warning when more than two minutes remain', remaining: 10 * MINUTE, shown: undefined },
      { name: 'into the warning with the actual remaining time', remaining: 75_000, shown: '1:15' },
    ]) {
      it(`resumes ${name}`, async () => {
        const status = await lockAtDeadline();

        status.flush({ ...snapshot, idleExpiresAt: snapshot.serverNow + remaining, revision: 2 });
        await passTime(0);

        expect(lock()).toBeNull();
        expect(countdown()).toBe(shown);
        expect(reasonInput().value).toBe('investigating an incident');
        expect(navigateAway).not.toHaveBeenCalled();

        await passTime(remaining);
        expect(lock()).not.toBeNull();
        http.expectOne({ method: 'GET', url: `${API}/session` });
      });
    }

    for (const { name, fail } of unconfirmed) {
      it(`stays locked with Retry when ${name}, leaving the shared login untouched`, async () => {
        const status = await lockAtDeadline();
        const stored = JSON.stringify(window.localStorage);
        fail(status);
        await settle();

        expect(lock()!.textContent).toContain('could not be confirmed');
        await passTime(5 * MINUTE);
        http.expectNone(`${API}/session`);
        expect(lock()).not.toBeNull();
        expect(logoffLocal).not.toHaveBeenCalled();
        expect(navigateAway).not.toHaveBeenCalled();
        expect(JSON.stringify(window.localStorage)).toBe(stored);

        click(retryButton()!);
        http.expectOne({ method: 'GET', url: `${API}/session` }).flush(extended);
        await settle();
        expect(lock()).toBeNull();
        expect(reasonInput().value).toBe('investigating an incident');
      });
    }

    it('disables the page and does not report activity', async () => {
      const status = await lockAtDeadline();

      expect(reasonInput().closest('[inert]')).not.toBeNull();
      press();
      click();
      await passTime(10_000 - 1);
      http.expectNone(activityUrl);

      status.flush(extended);
      await settle();
      expect(reasonInput().closest('[inert]')).toBeNull();
      http.expectNone(activityUrl);
    });

    it('performs the timeout logout once the backend confirms expiry, even with unsaved form changes', async () => {
      const status = await lockAtDeadline();
      let socketClosed = false;
      sockets[0].subscribe({ complete: () => (socketClosed = true) });

      reject(status, 'SESSION_EXPIRED');
      await settle();

      expect(socketClosed).toBeTrue();
      expect(logoffLocal).toHaveBeenCalled();
      expect(reasonInput()).toBeNull();
      expect(text()).not.toContain('alice');
      await passTime(20 * MINUTE);
      expect(await returnToLoginPage()).toContain('signed out because of inactivity');
    });
  });

  describe('session ended by the backend or the login', () => {
    const tokenEndpoint = 'https://login.test/oauth2/token';

    // The request the OIDC library sends to renew tokens.
    const renewTokens = () =>
      TestBed.inject(HttpClient).post(tokenEndpoint, 'grant_type=refresh_token&client_id=web-client&refresh_token=fake');

    for (const { code, message } of [
      { code: 'SESSION_EXPIRED', message: 'signed out because of inactivity' },
      { code: 'SESSION_REVOKED', message: 'You have signed out' },
      { code: 'SESSION_REQUIRED', message: 'Your session has ended' },
      { code: 'LOGIN_REQUIRED', message: 'Your session has ended' },
    ]) {
      it(`logs out with its own reason when an activity report is answered with ${code}`, async () => {
        await startActiveSession();
        press();
        const report = http.expectOne(activityUrl);
        press();

        reject(report, code);
        press();
        await passTime(20 * MINUTE);

        http.expectNone(activityUrl);
        expect(await returnToLoginPage()).toContain(message);
      });
    }

    it('logs out with the login-expired reason and no server call when the refresh token is rejected', async () => {
      await startActiveSession();
      let failed = false;
      renewTokens().subscribe({ error: () => (failed = true) });

      http.expectOne(tokenEndpoint).flush({ error: 'invalid_grant' }, { status: 400, statusText: 'Bad Request' });
      await settle();

      expect(failed).toBeTrue();
      expect(text()).not.toContain('My requests');
      expect(await returnToLoginPage()).toContain('Your sign-in has expired');
    });

    it('keeps the session when renewal fails for any other reason', async () => {
      await startActiveSession();
      renewTokens().subscribe({ error: () => undefined });
      http.expectOne(tokenEndpoint).error(new ProgressEvent('error'));
      renewTokens().subscribe({ error: () => undefined });
      http.expectOne(tokenEndpoint).flush(null, { status: 503, statusText: 'Service Unavailable' });
      await settle();

      expect(navigateAway).not.toHaveBeenCalled();
      expect(text()).toContain('My requests');
    });

    // A renewal that fails with a server error makes the library drop its credentials for good.
    it('logs out with the login-expired reason when activity is refused after the credentials were dropped', async () => {
      await startActiveSession();
      authenticated.set({ isAuthenticated: false });

      press();
      uncoded401(http.expectOne(activityUrl));
      await settle();

      http.expectNone(activityUrl);
      expect(await returnToLoginPage()).toContain('Your sign-in has expired');
    });

    it('releases a locked tab to the login page when the credentials were dropped', async () => {
      await startActiveSession();
      await passTime(15 * MINUTE);
      authenticated.set({ isAuthenticated: false });

      uncoded401(http.expectOne(`${API}/session`));

      expect(await returnToLoginPage()).toContain('Your sign-in has expired');
    });

    it('logs out with the login-expired reason when a fresh access token is refused at startup', async () => {
      setUp();
      await startAndOpenProtectedRoute();

      uncoded401(http.expectOne(`${API}/session`));
      await settle();

      http.expectNone(`${API}/session`);
      expect(await returnToLoginPage()).toContain('Your sign-in has expired');
    });

    it('logs out with the login-expired reason when a business request gets a 401 without a code', async () => {
      await startActiveSession();
      TestBed.inject(HttpClient).get(`${API}/request`).subscribe();
      TestBed.inject(HttpClient).get(`${API}/accounts`).subscribe();
      const other = http.expectOne(`${API}/accounts`);

      uncoded401(http.expectOne(`${API}/request`));
      await settle();

      expect(other.cancelled).toBeTrue();
      expect(await returnToLoginPage()).toContain('Your sign-in has expired');
    });

    it('logs out with the reason of the code when a business request is refused', async () => {
      await startActiveSession();
      TestBed.inject(HttpClient).get(`${API}/request`).subscribe();

      reject(http.expectOne(`${API}/request`), 'SESSION_EXPIRED');

      expect(await returnToLoginPage()).toContain('signed out because of inactivity');
    });

    it('leaves other business errors to the caller', async () => {
      await startActiveSession();
      let status = 0;
      TestBed.inject(HttpClient)
        .get(`${API}/request`)
        .subscribe({ error: (error: HttpErrorResponse) => (status = error.status) });

      http.expectOne(`${API}/request`).flush(null, { status: 403, statusText: 'Forbidden' });

      expect(status).toBe(403);
      expect(navigateAway).not.toHaveBeenCalled();
    });

    it('holds business requests while the tab is locked and sends them when it resumes', async () => {
      await startActiveSession();
      await passTime(15 * MINUTE);
      const items: unknown[] = [];
      TestBed.inject(HttpClient).get(`${API}/request`).subscribe((response) => items.push(response));
      http.expectNone(`${API}/request`);

      http.expectOne(`${API}/session`).flush(extended);
      await settle();
      http.expectOne(`${API}/request`).flush('requests');

      expect(items).toEqual(['requests']);
    });

    it('is not revived by a response that arrives after logout', async () => {
      setUp();
      await startAndOpenProtectedRoute();
      const establish = http.expectOne(`${API}/session`);

      clickLogout();
      if (!establish.cancelled) establish.flush(snapshot);
      await settle();

      expect(text()).not.toContain('My requests');
      expect(socketUrls).toEqual([]);
      expect(navigateAway).toHaveBeenCalledOnceWith(COGNITO_LOGOUT);
    });
  });

  it('explains the logout once, not again when the login page is reloaded or opened in a new tab', async () => {
    await startActiveSession();
    await passTime(15 * MINUTE);
    reject(http.expectOne(`${API}/session`), 'SESSION_EXPIRED');

    expect(await returnToLoginPage()).toContain('signed out because of inactivity');
    expect(await loadLoginPage()).not.toContain('signed out because of inactivity');
  });

  it('drops a reason the login page never showed once the user signs in again', async () => {
    await startActiveSession();
    await passTime(15 * MINUTE);
    reject(http.expectOne(`${API}/session`), 'SESSION_EXPIRED');

    // The tab was closed during the redirect.
    TestBed.resetTestingModule();
    setUp();
    await startAndOpenProtectedRoute();
    http.expectOne(`${API}/session`).flush(snapshot, { status: 201, statusText: 'Created' });
    await settle();
    http.expectOne(`${API}/notifications?limit=5`).flush({ count: 0, unreadCount: 0, items: [] });

    expect(await loadLoginPage()).not.toContain('signed out because of inactivity');
  });
});

describe('user-input check', () => {
  it('treats script-dispatched events as not coming from the user', () => {
    const isUserInput = TestBed.inject(IS_USER_INPUT);

    expect(isUserInput(new KeyboardEvent('keydown', { key: 'a' }))).toBeFalse();
    expect(isUserInput(new MouseEvent('click'))).toBeFalse();
  });
});

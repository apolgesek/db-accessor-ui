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
import { NotificationService } from './core/services/notification.service';
import { sessionInterceptor } from './core/session.interceptor';
import { SHARED_STORAGE } from './core/shared-storage';
import { TAB_STORAGE } from './core/tab-storage';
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
// Every login gets its own session ID.
const newerLogin = { ...snapshot, sessionId: 'lineage-2' };
// The localStorage key every tab of the browser shares.
const SHARED_SESSION = 'test:session';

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

function newTabStorage(): Storage {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  } as Storage;
}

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
  // Asks the OIDC library to renew the tokens; the subject answers for it.
  let forceRefreshSession: jasmine.Spy;
  let renewal: Subject<unknown>;
  let checkAuth: jasmine.Spy;
  let storage: Storage | null;
  // The login whose credentials are in shared storage; null once a logout cleared them.
  let credentialsOf: string | null;
  // When the stored access token expires.
  let tokenExpiresAt: number;
  // Belongs to one tab and survives its page loads.
  let tabStorage: Storage;
  let userInput: WeakSet<Event>;
  // A real one closes when nothing observes it anymore.
  let sockets: Subject<unknown>[];
  // Reports the latest socket as open, as the browser does once the backend accepted the connection.
  let socketOpened: () => void;
  let accessToken: string;

  function setUp() {
    socketUrls = [];
    sockets = [];
    navigateAway = jasmine.createSpy('navigateAway');
    logoffLocal = jasmine.createSpy('logoffLocal').and.callFake(() => (credentialsOf = null));
    authenticated = signal({ isAuthenticated: true });
    reloadPage = jasmine.createSpy('reloadPage');
    renewal = new Subject();
    forceRefreshSession = jasmine.createSpy('forceRefreshSession').and.callFake(() => renewal);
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
            getAccessToken: () => of(credentialsOf ? accessToken : ''),
            getPayloadFromAccessToken: () => of(credentialsOf ? { origin_jti: credentialsOf, exp: tokenExpiresAt / 1_000 } : {}),
            getIdToken: () => of('fake-id-token'),
            logoffLocal,
            forceRefreshSession,
          },
        },
        { provide: SHARED_STORAGE, useValue: storage },
        { provide: TAB_STORAGE, useValue: tabStorage },
        {
          provide: WEB_SOCKET_FACTORY,
          useValue: (url: string, onOpen: () => void) => {
            socketUrls.push(url);
            socketOpened = onOpen;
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
    answerNotifications();
  }

  function answerNotifications(): void {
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
  const lockLogoutButton = () => lock()!.querySelector<HTMLButtonElement>('.session-lock__logout')!;
  const invalidation = () => http.expectOne({ method: 'DELETE', url: `${API}/session` });
  const confirmLogout = () => invalidation().flush(null, { status: 204, statusText: 'No Content' });
  const retryButton = () => lock()!.querySelector<HTMLButtonElement>('.session-lock__retry');

  const reject = (request: TestRequest, code: string) =>
    request.flush({ message: 'Rejected', code }, { status: 401, statusText: 'Unauthorized' });

  // The Cognito logout ends in a fresh page load on the login page, with only browser storage carried over.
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

  const sharedSession = () => JSON.parse(window.localStorage.getItem(SHARED_SESSION) ?? 'null');

  // Another tab writes to the shared storage, and the browser tells this tab.
  async function otherTabStores(value: unknown): Promise<void> {
    const newValue = typeof value === 'string' ? value : JSON.stringify(value);
    window.localStorage.setItem(SHARED_SESSION, newValue);
    window.dispatchEvent(new StorageEvent('storage', { key: SHARED_SESSION, newValue }));
    await settle();
  }

  beforeEach(() => {
    window.localStorage.clear();
    storage = window.localStorage;
    tabStorage = newTabStorage();
    credentialsOf = 'lineage-1';
    tokenExpiresAt = Infinity;
    accessToken = 'fake-access-token';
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
    answerNotifications();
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
    answerNotifications();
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
      answerNotifications();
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

  describe('notification connection', () => {
    const notification = { id: 'n-1', status: 'APPROVED', createdAt: '2026-01-05T09:05:00Z' };
    const notificationCount = () => TestBed.inject(NotificationService).notificationCount();
    const drops: { name: string; drop: (socket: Subject<unknown>) => void }[] = [
      { name: 'is closed', drop: (socket) => socket.complete() },
      { name: 'fails', drop: (socket) => socket.error(new Event('error')) },
    ];

    for (const { name, drop } of drops) {
      it(`reconnects with the current access token when it ${name}, and loads what it missed`, async () => {
        await startActiveSession();
        socketOpened();
        accessToken = 'renewed-access-token';

        drop(sockets[0]);
        await passTime(1_000);

        expect(socketUrls.slice(1)).toEqual(['wss://ws.test?token=renewed-access-token']);
        http.expectNone(`${API}/notifications?limit=5`);

        socketOpened();
        http.expectOne(`${API}/notifications?limit=5`).flush({ count: 1, unreadCount: 1, items: [notification] });
        expect(notificationCount()).toBe(1);

        sockets[1].next({ type: 'REQUEST_STATUS_CHANGED', notification: { ...notification, id: 'n-2' } });
        expect(notificationCount()).toBe(2);
      });
    }

    it('waits twice as long after every failed attempt, up to a minute, until one succeeds', async () => {
      await startActiveSession();

      for (const seconds of [1, 2, 4, 8, 16, 32, 60, 60]) {
        const attempts = sockets.length;
        sockets[attempts - 1].error(new Event('error'));
        await passTime(seconds * 1_000 - 1);
        expect(sockets.length).withContext(`before ${seconds} s`).toBe(attempts);
        await passTime(1);
        expect(sockets.length).withContext(`after ${seconds} s`).toBe(attempts + 1);
      }

      socketOpened();
      answerNotifications();
      const attempts = sockets.length;
      sockets[attempts - 1].complete();
      await passTime(1_000);
      expect(sockets.length).toBe(attempts + 1);
    });

    it('reconnects from a locked tab only once the backend confirms the session', async () => {
      await startActiveSession();
      await passTime(15 * MINUTE);
      expect(lock()).not.toBeNull();

      sockets[0].complete();
      await passTime(MINUTE / 12);
      expect(sockets.length).toBe(1);

      http.expectOne(`${API}/session`).flush(extended);
      await settle();
      expect(sockets.length).toBe(2);
    });

    it('renews an expired access token before it reconnects', async () => {
      await startActiveSession();
      tokenExpiresAt = Date.now();

      sockets[0].complete();
      await passTime(1_000);
      expect(forceRefreshSession).toHaveBeenCalledTimes(1);
      expect(sockets.length).toBe(1);

      accessToken = 'renewed-access-token';
      tokenExpiresAt = Infinity;
      renewal.next({});
      await settle();
      expect(socketUrls.slice(1)).toEqual(['wss://ws.test?token=renewed-access-token']);
    });

    it('does not reconnect after the session ended', async () => {
      await startActiveSession();
      sockets[0].complete();

      clickLogout();
      confirmLogout();
      await passTime(2 * MINUTE);

      expect(sockets.length).toBe(1);
    });

    it('does not extend the session by reconnecting', async () => {
      await startActiveSession();
      const before = sharedSession();

      sockets[0].complete();
      await passTime(1_000);
      socketOpened();
      answerNotifications();

      http.expectNone(activityUrl);
      expect(sharedSession()).toEqual(before);
    });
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

    it('does not report scrolling, pointer movement, focus changes, or synthetic events', async () => {
      await startActiveSession();
      const page = fixture.nativeElement as HTMLElement;

      userEvent(new Event('scroll'));
      userEvent(new WheelEvent('wheel', { bubbles: true }));
      userEvent(new PointerEvent('pointermove', { bubbles: true }));
      userEvent(new PointerEvent('pointerdown', { bubbles: true }));
      userEvent(new FocusEvent('focusin', { bubbles: true }));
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
      answerNotifications();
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

    it('signs out from the warning without extending the session', async () => {
      await startActiveSession();
      await passTime(14 * MINUTE);

      click(warning()!.querySelector('.session-warning__logout')!);
      const report = http.expectOne(activityUrl);
      await settle();

      expect(report.cancelled).toBeTrue();
      expect(warning()).toBeNull();
      confirmLogout();
      expect(await returnToLoginPage()).toContain('You have signed out');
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

    // The access token can expire together with the session, and timers of a hidden tab run only once a minute.
    describe('whose access token expired before the library renewed it', () => {
      const status = { method: 'GET', url: `${API}/session` };
      const renewToken = () => {
        tokenExpiresAt = Date.now() + 15 * MINUTE;
        renewal.next({ isAuthenticated: true });
        renewal.complete();
      };

      async function lockWithExpiredToken(): Promise<void> {
        await startActiveSession();
        tokenExpiresAt = Date.now() + 15 * MINUTE;
        await passTime(15 * MINUTE);
        http.expectNone(status);
        expect(lock()!.textContent).toContain('Checking whether your session is still active');
      }

      it('renews the token before it asks, and performs the timeout logout', async () => {
        await lockWithExpiredToken();
        await passTime(3_000);
        http.expectNone(status);
        expect(forceRefreshSession).toHaveBeenCalledTimes(1);

        renewToken();
        reject(http.expectOne(status), 'SESSION_EXPIRED');

        expect(await returnToLoginPage()).toContain('signed out because of inactivity');
      });

      it('asks anyway when the renewal takes longer than 10 seconds, and Retry renews again', async () => {
        await lockWithExpiredToken();
        await passTime(10_000);
        uncoded401(http.expectOne(status));
        await settle();
        expect(lock()!.textContent).toContain('could not be confirmed');

        click(retryButton()!);
        await settle();
        http.expectNone(status);
        expect(forceRefreshSession).toHaveBeenCalledTimes(2);
        renewToken();
        http.expectOne(status).flush(extended);
        await settle();
        expect(lock()).toBeNull();
      });

      it('logs out when the renewal fails and the credentials are dropped', async () => {
        await lockWithExpiredToken();

        credentialsOf = null;
        authenticated.set({ isAuthenticated: false });
        renewal.error(new Error('no refresh token found, please login'));
        uncoded401(http.expectOne(status));

        expect(await returnToLoginPage()).toContain('Your sign-in has expired');
      });

      it('sends nothing when another tab ends the session meanwhile', async () => {
        await lockWithExpiredToken();

        await otherTabStores({ sessionId: 'lineage-1', ended: 'timeout' });
        renewToken();
        await passTime(MINUTE);

        expect(await returnToLoginPage()).toContain('signed out because of inactivity');
      });

      it('asks without renewing when another tab already renewed the token', async () => {
        await startActiveSession();
        tokenExpiresAt = Date.now() + 29 * MINUTE;
        await passTime(15 * MINUTE);

        http.expectOne(status).flush(extended);
        expect(forceRefreshSession).not.toHaveBeenCalled();
      });
    });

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

      reject(status, 'SESSION_EXPIRED');
      await settle();

      expect(sockets[0].observed).toBeFalse();
      expect(logoffLocal).toHaveBeenCalled();
      expect(reasonInput()).toBeNull();
      expect(text()).not.toContain('alice');
      await passTime(20 * MINUTE);
      expect(await returnToLoginPage()).toContain('signed out because of inactivity');
    });
  });

  describe('returning to the tab', () => {
    const status = { method: 'GET', url: `${API}/session` };
    const becomeVisible = () => document.dispatchEvent(new Event('visibilitychange'));
    const restoreFromCache = () => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    const reconnect = () => window.dispatchEvent(new Event('online'));
    const requestInput = () => (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>('.reason')!;
    // The backend's answer while the session has this much time left; asking does not raise the revision.
    const leaving = (remaining: number) => ({ ...snapshot, idleExpiresAt: snapshot.serverNow + remaining });

    // Timers stand still while the computer sleeps; the wall clock does not.
    const sleep = (ms: number) => jasmine.clock().mockDate(new Date(Date.now() + ms));

    for (const { name, resume } of [
      { name: 'when it becomes visible', resume: becomeVisible },
      { name: 'when the browser restores the page', resume: restoreFromCache },
      { name: 'when the network returns', resume: reconnect },
    ]) {
      it(`keeps the page usable while the backend confirms the session ${name}, without extending it`, async () => {
        await startActiveSession();
        await passTime(5 * MINUTE);
        requestInput().value = 'investigating an incident';
        requestInput().focus();

        resume();
        await settle();
        TestBed.inject(HttpClient).get(`${API}/request`).subscribe();

        expect(lock()).toBeNull();
        http.expectOne(`${API}/request`).flush('requests');

        http.expectOne(status).flush(leaving(10 * MINUTE));
        await settle();

        expect(lock()).toBeNull();
        expect(requestInput().value).toBe('investigating an incident');
        expect(document.activeElement).toBe(requestInput());
        expect(sharedSession()).toEqual({
          sessionId: 'lineage-1',
          localDeadline: SIGN_IN.getTime() + 15 * MINUTE,
          revision: 1,
        });
      });
    }

    it('ignores a tab going into the background and an ordinary page load', async () => {
      await startActiveSession();
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }));
      spyOnProperty(document, 'visibilityState').and.returnValue('hidden');
      becomeVisible();
      await settle();

      http.expectNone(status);
      expect(lock()).toBeNull();
    });

    it('asks once when several events report the same return', async () => {
      await startActiveSession();

      restoreFromCache();
      becomeVisible();
      reconnect();
      await settle();

      http.expectOne(status).flush(leaving(15 * MINUTE));
      await settle();
      expect(lock()).toBeNull();
    });

    it('leaves a tab alone that is still starting', async () => {
      setUp();
      await startAndOpenProtectedRoute();

      becomeVisible();

      http.expectOne({ method: 'POST', url: `${API}/session` }).flush(snapshot);
      await settle();
      answerNotifications();
      expect(text()).toContain('My requests');
    });

    it('shows the time actually left when it returns during the warning', async () => {
      await startActiveSession();
      sleep(14 * MINUTE + 15_000);

      becomeVisible();
      await passTime(0);
      expect(countdown()).toBe('0:45');

      http.expectOne(status).flush(leaving(45_000));
      await passTime(0);
      expect(countdown()).toBe('0:45');
    });

    it('signs out when the backend says that the session is over', async () => {
      await startActiveSession();

      becomeVisible();
      await settle();
      reject(http.expectOne(status), 'SESSION_REVOKED');

      expect(await returnToLoginPage()).toContain('signed out');
    });

    it('stays usable until the deadline when the session cannot be confirmed', async () => {
      await startActiveSession();
      await passTime(5 * MINUTE);

      becomeVisible();
      http.expectOne(status).error(new ProgressEvent('error'));
      await settle();
      expect(lock()).toBeNull();

      await passTime(10 * MINUTE);
      expect(lock()).not.toBeNull();
      http.expectOne(status);
    });

    it('performs the timeout logout when it returns after the deadline', async () => {
      await startActiveSession();
      sleep(MINUTE * 60);

      becomeVisible();
      await settle();
      expect(lock()).not.toBeNull();
      reject(http.expectOne(status), 'SESSION_EXPIRED');

      expect(await returnToLoginPage()).toContain('signed out because of inactivity');
    });

    it('asks again by itself once the network returns', async () => {
      await startActiveSession();
      sleep(20 * MINUTE);
      becomeVisible();
      http.expectOne(status).error(new ProgressEvent('error'));
      await settle();
      expect(lock()!.textContent).toContain('could not be confirmed');

      reconnect();
      http.expectOne(status).flush(leaving(15 * MINUTE));
      await settle();

      expect(lock()).toBeNull();
    });

    it('starts over when the Back button brings back a page whose session is over', async () => {
      await startActiveSession();
      clickLogout();
      becomeVisible();
      reconnect();
      confirmLogout();
      expect(reloadPage).not.toHaveBeenCalled();

      restoreFromCache();

      expect(reloadPage).toHaveBeenCalledTimes(1);
      http.expectNone(status);
    });

    it('follows another tab that ended the session meanwhile, without asking', async () => {
      await startActiveSession();
      window.localStorage.setItem(SHARED_SESSION, JSON.stringify({ sessionId: 'lineage-1', ended: 'timeout' }));

      becomeVisible();

      expect(await returnToLoginPage()).toContain('signed out because of inactivity');
    });

    describe('after the computer slept with the tab open', () => {
      it('shows the right countdown within a second', async () => {
        await startActiveSession();
        sleep(14 * MINUTE);

        await passTime(1_000);

        expect(countdown()).toBe('0:59');
      });

      it('locks within a second when the deadline has passed, holding requests made before that', async () => {
        await startActiveSession();
        sleep(20 * MINUTE);

        TestBed.inject(HttpClient).get(`${API}/request`).subscribe();
        press();
        http.expectNone(`${API}/request`);
        http.expectNone(activityUrl);
        await passTime(1_000);

        expect(lock()).not.toBeNull();
        reject(http.expectOne(status), 'SESSION_EXPIRED');
        expect(await returnToLoginPage()).toContain('signed out because of inactivity');
      });

      it('renews an expired access token before it sends a request', async () => {
        await startActiveSession();
        tokenExpiresAt = Date.now() + 2 * MINUTE;
        sleep(5 * MINUTE);

        TestBed.inject(HttpClient).get(`${API}/request`).subscribe();
        await settle();
        http.expectNone(`${API}/request`);

        tokenExpiresAt = Date.now() + 15 * MINUTE;
        renewal.next({ isAuthenticated: true });
        renewal.complete();
        http.expectOne(`${API}/request`).flush('requests');
      });

      it('does not count the time an answer was held up as time left', async () => {
        await startActiveSession();
        await passTime(MINUTE);
        press();
        const report = http.expectOne(activityUrl);
        sleep(5 * MINUTE);

        report.flush(extended);

        expect(sharedSession().localDeadline).toBe(SIGN_IN.getTime() + 16 * MINUTE);
      });
    });
  });

  // The browser can deliver these before it reports what another tab did.
  describe('work of a session that is no longer current', () => {
    const notification = { id: 'n-1', status: 'APPROVED', targetPk: 'SECRET#1', createdAt: '2026-01-05T09:00:00Z' };

    for (const { name, stored } of [
      { name: 'another tab ended', stored: { sessionId: 'lineage-1', ended: 'logout' } },
      {
        name: 'a newer login replaced',
        stored: { sessionId: 'lineage-2', localDeadline: SIGN_IN.getTime() + 15 * MINUTE, revision: 1 },
      },
    ]) {
      const replaceSession = () => window.localStorage.setItem(SHARED_SESSION, JSON.stringify(stored));
      const expectOver = () => {
        expect(lock()).not.toBeNull();
        expect(TestBed.inject(NotificationService).notifications()).toEqual([]);
        expect(TestBed.inject(NotificationService).notificationCount()).toBe(0);
      };

      for (const { outcome, answer } of [
        { outcome: 'response', answer: (request: TestRequest) => request.flush('requests') },
        {
          outcome: 'failure',
          answer: (request: TestRequest) => request.flush(null, { status: 500, statusText: 'Server Error' }),
        },
      ]) {
        it(`discards a business ${outcome} for a session that ${name}`, async () => {
          await startActiveSession();
          const outcomes: unknown[] = [];
          TestBed.inject(HttpClient)
            .get(`${API}/request`)
            .subscribe({ next: (body) => outcomes.push(body), error: (error) => outcomes.push(error) });
          replaceSession();

          answer(http.expectOne(`${API}/request`));
          await settle();

          expect(outcomes).toEqual([]);
          expectOver();
        });
      }

      it(`sends no business request for a session that ${name}`, async () => {
        await startActiveSession();
        replaceSession();

        TestBed.inject(HttpClient).post(`${API}/request`, {}).subscribe();
        await settle();

        expectOver();
      });

      it(`discards notifications for a session that ${name}`, async () => {
        await startActiveSession();
        TestBed.inject(NotificationService).loadNotifications();
        replaceSession();

        http
          .expectOne(`${API}/notifications?limit=5`)
          .flush({ count: 1, unreadCount: 1, items: [notification] });
        await settle();

        expectOver();
      });

      it(`discards a socket event for a session that ${name}`, async () => {
        await startActiveSession();
        replaceSession();

        sockets[0].next({ type: 'REQUEST_STATUS_CHANGED', notification });
        await settle();

        expectOver();
      });
    }

    it('takes a socket event for the current session', async () => {
      await startActiveSession();

      sockets[0].next({ type: 'REQUEST_STATUS_CHANGED', notification });

      expect(TestBed.inject(NotificationService).notificationCount()).toBe(1);
    });
  });

  const tokenEndpoint = 'https://login.test/oauth2/token';

  // The request the OIDC library sends to renew tokens.
  const renewTokens = () =>
    TestBed.inject(HttpClient).post(tokenEndpoint, 'grant_type=refresh_token&client_id=web-client&refresh_token=fake');

  describe('session ended by the backend or the login', () => {
    for (const { code, message, ended } of [
      { code: 'SESSION_EXPIRED', message: 'signed out because of inactivity', ended: 'timeout' },
      { code: 'SESSION_REVOKED', message: 'You have signed out', ended: 'logout' },
      { code: 'SESSION_REQUIRED', message: 'Your session has ended', ended: 'session-ended' },
      { code: 'LOGIN_REQUIRED', message: 'Your session has ended', ended: 'session-ended' },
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

      it(`logs out every tab with its own reason when a business request is answered with ${code}`, async () => {
        await startActiveSession();
        TestBed.inject(HttpClient).get(`${API}/request`).subscribe();
        TestBed.inject(HttpClient).get(`${API}/accounts`).subscribe();
        const other = http.expectOne(`${API}/accounts`);

        reject(http.expectOne(`${API}/request`), code);
        await settle();

        expect(other.cancelled).toBeTrue();
        expect(sharedSession()).toEqual({ sessionId: 'lineage-1', ended });
        expect(text()).not.toContain('My requests');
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

    it('fails only the request when its access token had expired and could not be renewed', async () => {
      await startActiveSession();
      tokenExpiresAt = Date.now();
      const before = sharedSession();
      let error: HttpErrorResponse | undefined;
      TestBed.inject(HttpClient)
        .get(`${API}/request`)
        .subscribe({ error: (failure: HttpErrorResponse) => (error = failure) });
      renewal.error(new Error('the token endpoint does not answer'));
      const request = http.expectOne(`${API}/request`);
      // The renewal can still succeed while the backend refuses the token this request was sent with.
      tokenExpiresAt = Date.now() + 15 * MINUTE;

      uncoded401(request);
      await settle();

      expect(error?.status).toBe(401);
      expect(sharedSession()).toEqual(before);
      expect(navigateAway).not.toHaveBeenCalled();
      expect(text()).toContain('My requests');
    });

    it('logs out when a request with an expired access token is refused after the credentials were dropped', async () => {
      await startActiveSession();
      tokenExpiresAt = Date.now();
      TestBed.inject(HttpClient).get(`${API}/request`).subscribe();
      authenticated.set({ isAuthenticated: false });
      renewal.error(new Error('no refresh token found, please login'));

      uncoded401(http.expectOne(`${API}/request`));
      await settle();

      expect(await returnToLoginPage()).toContain('Your sign-in has expired');
    });

    it('logs out when the backend refuses the session of a request with an expired access token', async () => {
      await startActiveSession();
      tokenExpiresAt = Date.now();
      TestBed.inject(HttpClient).get(`${API}/request`).subscribe();
      renewal.error(new Error('the token endpoint does not answer'));

      reject(http.expectOne(`${API}/request`), 'SESSION_EXPIRED');
      await settle();

      expect(await returnToLoginPage()).toContain('signed out because of inactivity');
    });

    it('leaves the session as it is when a business request finds the session store unavailable', async () => {
      await startActiveSession();
      const before = sharedSession();
      let error: HttpErrorResponse | undefined;
      TestBed.inject(HttpClient)
        .get(`${API}/request`)
        .subscribe({ error: (failure: HttpErrorResponse) => (error = failure) });

      unavailable(http.expectOne(`${API}/request`));
      await settle();

      expect(error?.status).toBe(503);
      expect(lock()).toBeNull();
      expect(text()).toContain('My requests');
      expect(sharedSession()).toEqual(before);
      expect(navigateAway).not.toHaveBeenCalled();
      TestBed.inject(HttpClient).get(`${API}/request`).subscribe();
      http.expectOne(`${API}/request`).flush('requests');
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
      confirmLogout();

      expect(text()).not.toContain('My requests');
      expect(socketUrls).toEqual([]);
      expect(navigateAway).toHaveBeenCalledOnceWith(COGNITO_LOGOUT);
    });
  });

  describe('explicit logout', () => {
    it('ends the session in every tab and drops the credentials before the server answers', async () => {
      await startActiveSession();
      TestBed.inject(HttpClient).get(`${API}/request`).subscribe();
      const inFlight = http.expectOne(`${API}/request`);

      clickLogout();
      await settle();

      expect(sharedSession()).toEqual({ sessionId: 'lineage-1', ended: 'logout' });
      expect(credentialsOf).toBeNull();
      expect(sockets[0].observed).toBeFalse();
      expect(inFlight.cancelled).toBeTrue();
      expect(text()).not.toContain('My requests');
      expect(text()).not.toContain('alice');
      expect(lock()!.textContent).toContain('Signing out');
      expect(navigateAway).not.toHaveBeenCalled();

      confirmLogout();
      expect(await returnToLoginPage()).toContain('You have signed out');
    });

    it('authenticates the invalidation with the access token held before the logout', async () => {
      await startActiveSession();

      clickLogout();

      const request = invalidation();
      expect(request.request.headers.get('Authorization')).toBe('Bearer fake-access-token');
      request.flush(null, { status: 204, statusText: 'No Content' });
    });

    it('redirects after 3 seconds without an answer, saying that the sign-out was not confirmed', async () => {
      await startActiveSession();
      clickLogout();
      const request = invalidation();

      await passTime(2_999);
      expect(navigateAway).not.toHaveBeenCalled();
      await passTime(1);

      expect(request.cancelled).toBeTrue();
      const page = await returnToLoginPage();
      expect(page).toContain('sign-out was not confirmed');
      expect(page).not.toContain('You have signed out');
    });

    for (const { name, fail } of [
      { name: 'the network fails', fail: (request: TestRequest) => request.error(new ProgressEvent('error')) },
      { name: 'the session store is unavailable', fail: unavailable },
      { name: 'the access token is refused', fail: uncoded401 },
    ]) {
      it(`says that the sign-out was not confirmed when ${name}, without trying again`, async () => {
        await startActiveSession();
        clickLogout();

        fail(invalidation());
        await passTime(MINUTE);

        expect(credentialsOf).toBeNull();
        expect(await returnToLoginPage()).toContain('sign-out was not confirmed');
      });
    }

    // The library holds its cross-tab lock until the request ends, and never releases it for a cancelled one.
    it('lets a token renewal in flight end', async () => {
      await startActiveSession();
      const outcomes: string[] = [];
      renewTokens().subscribe(() => outcomes.push('renewed'));

      clickLogout();
      http.expectOne(tokenEndpoint).flush({});

      expect(outcomes).toEqual(['renewed']);
      confirmLogout();
    });

    it('makes one attempt however often the user asks', async () => {
      await startActiveSession();

      clickLogout();
      clickLogout();
      confirmLogout();
      await settle();

      expect(navigateAway).toHaveBeenCalledOnceWith(COGNITO_LOGOUT);
    });

    for (const { name, fail } of [
      { name: 'while its status is being checked', fail: () => undefined },
      { name: 'after the backend could not be reached', fail: unavailable },
    ]) {
      it(`works from a locked tab ${name}`, async () => {
        await startActiveSession();
        await passTime(15 * MINUTE);
        const status = http.expectOne({ method: 'GET', url: `${API}/session` });
        fail(status);
        await settle();

        click(lockLogoutButton());
        await settle();

        expect(sharedSession()).toEqual({ sessionId: 'lineage-1', ended: 'logout' });
        expect(lock()!.textContent).toContain('Signing out');
        confirmLogout();
        expect(await returnToLoginPage()).toContain('You have signed out');
      });
    }

    it('works from a tab locked by a storage failure', async () => {
      await startActiveSession();
      const setItem = spyOn(Storage.prototype, 'setItem').and.throwError(new DOMException('full', 'QuotaExceededError'));
      press();
      http.expectOne(activityUrl).flush(extended);
      await settle();

      click(lockLogoutButton());
      confirmLogout();
      setItem.and.callThrough();

      expect(await returnToLoginPage()).toContain('You have signed out');
    });

    for (const { name, finish } of [
      { name: 'the server confirms', finish: async () => confirmLogout() },
      {
        name: 'the server never answers',
        finish: async () => {
          invalidation();
          await passTime(3_000);
        },
      },
    ]) {
      it(`leaves a login made in another tab meanwhile alone when ${name}`, async () => {
        await startActiveSession();
        clickLogout();
        expect(logoffLocal).toHaveBeenCalledTimes(1);

        credentialsOf = 'lineage-2';
        const newer = { sessionId: 'lineage-2', localDeadline: Date.now() + 15 * MINUTE, revision: 1 };
        await otherTabStores(newer);
        await finish();
        await settle();

        expect(credentialsOf as string | null).toBe('lineage-2');
        expect(sharedSession()).toEqual(newer);
        expect(reloadPage).toHaveBeenCalledTimes(1);
        expect(navigateAway).not.toHaveBeenCalled();
      });
    }

    // The OIDC library keeps the state of a sign-in in progress next to the credentials.
    it('does not clear shared login state again once the server answers', async () => {
      await startActiveSession();
      clickLogout();
      confirmLogout();

      expect(navigateAway).toHaveBeenCalledOnceWith(COGNITO_LOGOUT);
      expect(logoffLocal).toHaveBeenCalledTimes(1);
    });
  });

  describe('tabs of one browser', () => {
    it('shares the deadline of every accepted extension with the other tabs', async () => {
      await startActiveSession();
      const signedInAt = SIGN_IN.getTime();
      expect(sharedSession()).toEqual({
        sessionId: 'lineage-1',
        localDeadline: signedInAt + 15 * MINUTE,
        revision: 1,
      });

      await passTime(4 * MINUTE);
      press();
      http.expectOne(activityUrl).flush(extended);

      expect(sharedSession()).toEqual({
        sessionId: 'lineage-1',
        localDeadline: signedInAt + 19 * MINUTE,
        revision: 2,
      });
    });

    it('closes the warning and takes the same deadline when another tab extends the session', async () => {
      await startActiveSession();
      await passTime(14 * MINUTE);
      expect(countdown()).toBe('1:00');

      const localDeadline = Date.now() + 15 * MINUTE;
      await otherTabStores({ sessionId: 'lineage-1', localDeadline, revision: 2 });
      await passTime(0);

      expect(warning()).toBeNull();
      expect(router.url).toBe('/my-requests');
      await passTime(13 * MINUTE - 1);
      expect(warning()).toBeNull();
      await passTime(1);
      expect(countdown()).toBe('2:00');
    });

    it('never takes a deadline from an older or equal revision', async () => {
      await startActiveSession();
      await passTime(14 * MINUTE);
      press();
      http.expectOne(activityUrl).flush(extended);
      await passTime(0);

      for (const revision of [1, 2]) {
        await otherTabStores({ sessionId: 'lineage-1', localDeadline: Date.now() + MINUTE, revision });
        expect(warning()).toBeNull();
      }
      await passTime(13 * MINUTE);
      expect(countdown()).toBe('2:00');
    });

    it('keeps a deadline another tab already extended further when its own answer arrives late', async () => {
      await startActiveSession();
      await passTime(14 * MINUTE);
      press();
      const slow = http.expectOne(activityUrl);
      const further = { sessionId: 'lineage-1', localDeadline: Date.now() + 15 * MINUTE, revision: 3 };
      await otherTabStores(further);

      slow.flush({ ...extended, idleExpiresAt: extended.serverNow + 14 * MINUTE });
      await settle();

      expect(sharedSession()).toEqual(further);
      await passTime(13 * MINUTE - 1);
      expect(warning()).toBeNull();
      await passTime(1);
      expect(countdown()).toBe('2:00');
    });

    it('takes a further extension from the shared record before the browser reports it', async () => {
      await startActiveSession();
      await passTime(14 * MINUTE);
      press();
      const further = { sessionId: 'lineage-1', localDeadline: Date.now() + 15 * MINUTE, revision: 3 };
      window.localStorage.setItem(SHARED_SESSION, JSON.stringify(further));

      http.expectOne(activityUrl).flush({ ...extended, idleExpiresAt: extended.serverNow + 14 * MINUTE });
      await settle();

      expect(sharedSession()).toEqual(further);
      await passTime(13 * MINUTE - 1);
      expect(warning()).toBeNull();
    });

    for (const { ended, message } of [
      { ended: 'timeout', message: 'signed out because of inactivity' },
      { ended: 'login-expired', message: 'Your sign-in has expired' },
      { ended: 'logout', message: 'You have signed out' },
      { ended: 'session-ended', message: 'Your session has ended' },
    ]) {
      it(`logs out when another tab ends the session with ${ended}, explaining it once`, async () => {
        await startActiveSession();

        await otherTabStores({ sessionId: 'lineage-1', ended });

        expect(logoffLocal).toHaveBeenCalled();
        expect(text()).not.toContain('My requests');
        expect(await returnToLoginPage()).toContain(message);
        expect(await loadLoginPage()).not.toContain(message);
      });
    }

    it('explains a shared logout in every tab, whichever reaches the login page first', async () => {
      await startActiveSession();
      await otherTabStores({ sessionId: 'lineage-1', ended: 'timeout' });
      expect(navigateAway).toHaveBeenCalledOnceWith(COGNITO_LOGOUT);
      const thisTab = tabStorage;

      tabStorage = newTabStorage();
      expect(await loadLoginPage()).not.toContain('signed out because of inactivity');

      tabStorage = thisTab;
      expect(await loadLoginPage()).toContain('signed out because of inactivity');
    });

    for (const { name, ended, endSession } of [
      {
        name: 'the backend confirms the timeout',
        ended: 'timeout',
        endSession: async () => {
          await passTime(15 * MINUTE);
          reject(http.expectOne(`${API}/session`), 'SESSION_EXPIRED');
        },
      },
      {
        name: 'the login expires',
        ended: 'login-expired',
        endSession: async () => {
          TestBed.inject(HttpClient).get(`${API}/request`).subscribe();
          uncoded401(http.expectOne(`${API}/request`));
        },
      },
      {
        name: 'the backend no longer knows the session',
        ended: 'session-ended',
        endSession: async () => {
          press();
          reject(http.expectOne(activityUrl), 'SESSION_REQUIRED');
        },
      },
      {
        name: 'the user logs out',
        ended: 'logout',
        endSession: async () => {
          clickLogout();
          confirmLogout();
        },
      },
    ]) {
      it(`ends the session for the other tabs when ${name}`, async () => {
        await startActiveSession();

        await endSession();

        expect(navigateAway).toHaveBeenCalledOnceWith(COGNITO_LOGOUT);
        expect(sharedSession()).toEqual({ sessionId: 'lineage-1', ended });
      });
    }

    it('gives the reason of the tab that ended the session when a refusal arrives before that news', async () => {
      await startActiveSession();
      press();
      TestBed.inject(HttpClient).get(`${API}/request`).subscribe();
      window.localStorage.setItem(SHARED_SESSION, JSON.stringify({ sessionId: 'lineage-1', ended: 'timeout' }));

      uncoded401(http.expectOne(`${API}/session/activity`));
      uncoded401(http.expectOne(`${API}/request`));

      expect(sharedSession()).toEqual({ sessionId: 'lineage-1', ended: 'timeout' });
      expect(await returnToLoginPage()).toContain('signed out because of inactivity');
    });

    it('is not revived by an accepted extension that arrives after another tab ended the session', async () => {
      await startActiveSession();
      press();
      window.localStorage.setItem(SHARED_SESSION, JSON.stringify({ sessionId: 'lineage-1', ended: 'logout' }));

      http.expectOne(activityUrl).flush(extended);

      expect(sharedSession()).toEqual({ sessionId: 'lineage-1', ended: 'logout' });
      expect(await returnToLoginPage()).toContain('You have signed out');
    });

    describe('after a newer login in another tab', () => {
      const newerDeadline = () => ({
        sessionId: 'lineage-2',
        localDeadline: Date.now() + 15 * MINUTE,
        revision: 1,
      });

      // The tab gave way to the newer login, whose credentials and session it must leave alone.
      function expectSwitched(): void {
        expect(reloadPage).toHaveBeenCalledTimes(1);
        expect(text()).not.toContain('My requests');
        expect(text()).not.toContain('alice');
        expect(lock()!.textContent).toContain('Switching');
        expect(logoffLocal).not.toHaveBeenCalled();
        expect(navigateAway).not.toHaveBeenCalled();
        expect(sharedSession().sessionId).toBe('lineage-2');
        expect(sharedSession().ended).toBeUndefined();
      }

      it('drops its protected state and starts over as the newer login', async () => {
        await startActiveSession();
        TestBed.inject(HttpClient).get(`${API}/request`).subscribe();
        const inFlight = http.expectOne(`${API}/request`);

        await otherTabStores(newerDeadline());

        expectSwitched();
        expect(sockets[0].observed).toBeFalse();
        expect(inFlight.cancelled).toBeTrue();

        // The reloaded page establishes the session of the credentials now in storage.
        credentialsOf = 'lineage-2';
        TestBed.resetTestingModule();
        setUp();
        await startAndOpenProtectedRoute();
        http.expectOne({ method: 'POST', url: `${API}/session` }).flush(newerLogin);
        await settle();
        answerNotifications();
        expect(text()).toContain('My requests');
        expect(reloadPage).not.toHaveBeenCalled();
      });

      it('ignores everything from the older login afterwards', async () => {
        await startActiveSession();
        await otherTabStores(newerDeadline());

        const older = { sessionId: 'lineage-1', localDeadline: Date.now() + MINUTE, revision: 9 };
        await otherTabStores(older);
        await otherTabStores({ sessionId: 'lineage-1', ended: 'timeout' });
        press();
        await passTime(20 * MINUTE);

        http.expectNone(activityUrl);
        http.expectNone(`${API}/session`);
        expect(reloadPage).toHaveBeenCalledTimes(1);
        expect(logoffLocal).not.toHaveBeenCalled();
        expect(navigateAway).not.toHaveBeenCalled();
      });

      for (const { name, answer } of [
        { name: 'its session is refused', answer: (report: TestRequest) => reject(report, 'SESSION_EXPIRED') },
        { name: 'an extension is accepted', answer: (report: TestRequest) => report.flush(extended) },
      ]) {
        it(`switches instead when ${name} before the browser reports the newer login`, async () => {
          await startActiveSession();
          press();
          const report = http.expectOne(activityUrl);
          window.localStorage.setItem(SHARED_SESSION, JSON.stringify(newerDeadline()));

          answer(report);
          await settle();

          expectSwitched();
        });
      }

      it('switches when the backend answers for the newer login, whose credentials the request carried', async () => {
        await startActiveSession();
        press();
        http.expectOne(activityUrl).flush(newerLogin);
        await settle();

        expect(reloadPage).toHaveBeenCalledTimes(1);
        expect(text()).not.toContain('My requests');
        expect(logoffLocal).not.toHaveBeenCalled();
      });

      it('keeps the newer credentials when it learns late that its own session ended', async () => {
        await startActiveSession();
        // The user signed in again, but the backend has not confirmed the newer session yet.
        credentialsOf = 'lineage-2';

        await otherTabStores({ sessionId: 'lineage-1', ended: 'timeout' });

        expect(reloadPage).toHaveBeenCalledTimes(1);
        expect(logoffLocal).not.toHaveBeenCalled();
        expect(navigateAway).not.toHaveBeenCalled();
      });

      for (const { name, answer } of [
        { name: 'confirmed', answer: (establish: TestRequest) => establish.flush(snapshot) },
        { name: 'refused', answer: (establish: TestRequest) => reject(establish, 'LOGIN_REQUIRED') },
      ]) {
        it(`switches a tab that is still starting when the older session is ${name} late`, async () => {
          setUp();
          await startAndOpenProtectedRoute();
          const establish = http.expectOne(`${API}/session`);
          credentialsOf = 'lineage-2';
          window.localStorage.setItem(SHARED_SESSION, JSON.stringify(newerDeadline()));

          answer(establish);
          await settle();

          expectSwitched();
        });
      }

      it('replaces the record of an earlier login when it starts', async () => {
        jasmine.clock().install().mockDate(SIGN_IN);
        window.localStorage.setItem(
          SHARED_SESSION,
          JSON.stringify({ sessionId: 'lineage-0', localDeadline: Date.now() + MINUTE, revision: 7 }),
        );
        setUp();
        await startAndOpenProtectedRoute();
        http.expectOne(`${API}/session`).flush(snapshot);
        await settle();
        answerNotifications();

        expect(reloadPage).not.toHaveBeenCalled();
        expect(warning()).toBeNull();
        expect(sharedSession().sessionId).toBe('lineage-1');
      });
    });

    const statusRequest = { method: 'GET', url: `${API}/session` };

    it('resumes a background tab that missed the extension made in another tab', async () => {
      await startActiveSession();
      // The other tab extended the session, but the browser suspended this one before telling it.
      const localDeadline = SIGN_IN.getTime() + 25 * MINUTE;
      const extendedElsewhere = { sessionId: 'lineage-1', localDeadline, revision: 5 };
      window.localStorage.setItem(SHARED_SESSION, JSON.stringify(extendedElsewhere));

      await passTime(15 * MINUTE);
      http
        .expectOne(statusRequest)
        .flush({ ...snapshot, idleExpiresAt: snapshot.serverNow + 10 * MINUTE, revision: 5 });
      await settle();

      expect(lock()).toBeNull();
      expect(warning()).toBeNull();
      expect(text()).toContain('My requests');
      expect(sharedSession()).toEqual(extendedElsewhere);
      expect(navigateAway).not.toHaveBeenCalled();
      await passTime(8 * MINUTE);
      expect(countdown()).toBe('2:00');
    });

    describe('in a locked tab that could not reach the backend', () => {
      beforeEach(async () => {
        await startActiveSession();
        await passTime(15 * MINUTE);
        unavailable(http.expectOne(statusRequest));
        await settle();
        expect(retryButton()).not.toBeNull();
      });

      it('asks the backend again when another tab extends the session, and resumes only once it confirms', async () => {
        const localDeadline = Date.now() + 15 * MINUTE;
        await otherTabStores({ sessionId: 'lineage-1', localDeadline, revision: 2 });

        expect(lock()).not.toBeNull();
        http.expectOne(statusRequest).flush(extended);
        await settle();
        expect(lock()).toBeNull();
      });

      it('logs out when another tab ends the session', async () => {
        await otherTabStores({ sessionId: 'lineage-1', ended: 'timeout' });

        expect(await returnToLoginPage()).toContain('signed out because of inactivity');
      });
    });

    for (const { name, stored } of [
      { name: 'is not JSON', stored: '{"sessionId":' },
      { name: 'has no deadline', stored: { sessionId: 'lineage-1', revision: 9 } },
      { name: 'has a revision that is not a number', stored: { sessionId: 'lineage-1', localDeadline: 1, revision: '9' } },
      { name: 'has no session ID', stored: { ended: 'timeout' } },
      { name: 'has an unknown ending', stored: { sessionId: 'lineage-1', ended: 'constructor' } },
      { name: 'was removed', stored: 'null' },
    ]) {
      it(`checks the status, without establishing a session, when the shared record ${name}`, async () => {
        await startActiveSession();
        await passTime(14 * MINUTE);

        await otherTabStores(stored);
        await otherTabStores(stored);

        // One check, during which the known deadline stands.
        const status = http.expectOne(`${API}/session`);
        expect(status.request.method).toBe('GET');
        expect(countdown()).toBe('1:00');

        status.flush({ ...snapshot, idleExpiresAt: snapshot.serverNow + 90_000, revision: 2 });
        await passTime(0);
        expect(countdown()).toBe('1:30');
        expect(sharedSession()).toEqual({
          sessionId: 'lineage-1',
          localDeadline: Date.now() + 90_000,
          revision: 2,
        });
        expect(navigateAway).not.toHaveBeenCalled();
      });
    }

    describe('when shared storage stops working', () => {
      const breakStorage = () =>
        spyOn(Storage.prototype, 'setItem').and.throwError(new DOMException('full', 'QuotaExceededError'));

      it('locks the tab with Retry, which resumes it once storage works again', async () => {
        await startActiveSession();
        const reason = (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>('.reason')!;
        reason.value = 'investigating an incident';
        const setItem = breakStorage();

        press();
        http.expectOne(activityUrl).flush(extended);
        await settle();

        expect(lock()!.textContent).toContain('Browser storage');
        expect(navigateAway).not.toHaveBeenCalled();

        click(retryButton()!);
        http.expectOne(statusRequest).flush(extended);
        await settle();
        expect(lock()!.textContent).toContain('Browser storage');

        setItem.and.callThrough();
        click(retryButton()!);
        http.expectOne(statusRequest).flush(extended);
        await settle();
        expect(lock()).toBeNull();
        expect(reason.value).toBe('investigating an incident');
        expect(sharedSession().revision).toBe(2);
      });

      it('shows the setup error when it fails while the session starts', async () => {
        setUp();
        await startAndOpenProtectedRoute();
        breakStorage();

        http.expectOne(`${API}/session`).flush(snapshot);
        await settle();

        expect(text()).toContain('Browser storage is blocked for this site');
        expect(text()).not.toContain('My requests');
        expect(socketUrls).toEqual([]);
      });

      it('still logs out', async () => {
        await startActiveSession();
        const setItem = breakStorage();
        // The OIDC library keeps its credentials in the same storage.
        logoffLocal.and.throwError(new DOMException('full', 'QuotaExceededError'));

        await passTime(15 * MINUTE);
        reject(http.expectOne(statusRequest), 'SESSION_EXPIRED');
        await settle();
        setItem.and.callThrough();

        expect(navigateAway).toHaveBeenCalledOnceWith(COGNITO_LOGOUT);
      });
    });

    describe('while a tab has not confirmed the session yet', () => {
      const establishRequest = { method: 'POST', url: `${API}/session` };

      async function openSecondTab(): Promise<TestRequest> {
        const localDeadline = Date.now() + 10 * MINUTE;
        const running = { sessionId: 'lineage-1', localDeadline, revision: 3 };
        window.localStorage.setItem(SHARED_SESSION, JSON.stringify(running));
        setUp();
        await startAndOpenProtectedRoute();
        return http.expectOne(establishRequest);
      }

      for (const { name, ended, endSession } of [
        {
          name: 'the user logs out of the setup error',
          ended: 'logout',
          endSession: async (establish: TestRequest) => {
            unavailable(establish);
            await settle();
            clickLogout();
            confirmLogout();
          },
        },
        {
          name: 'the backend refuses the login',
          ended: 'session-ended',
          endSession: async (establish: TestRequest) => reject(establish, 'LOGIN_REQUIRED'),
        },
        {
          name: 'the access token is refused',
          ended: 'login-expired',
          endSession: async (establish: TestRequest) => uncoded401(establish),
        },
      ]) {
        it(`ends the session for the other tabs when ${name}`, async () => {
          await endSession(await openSecondTab());
          await settle();

          expect(navigateAway).toHaveBeenCalledOnceWith(COGNITO_LOGOUT);
          expect(sharedSession()).toEqual({ sessionId: 'lineage-1', ended });
        });
      }

      it('logs out of the setup error when another tab ends the session', async () => {
        unavailable(await openSecondTab());
        await settle();
        expect(text()).toContain('Your session could not be started');

        credentialsOf = null;
        await otherTabStores({ sessionId: 'lineage-1', ended: 'timeout' });

        expect(await returnToLoginPage()).toContain('signed out because of inactivity');
      });

      it('leaves a signed-out tab on the login page alone', async () => {
        credentialsOf = null;
        await loadLoginPage();

        await otherTabStores({ sessionId: 'lineage-1', ended: 'timeout' });
        credentialsOf = 'lineage-2';
        await otherTabStores({ sessionId: 'lineage-2', localDeadline: Date.now() + MINUTE, revision: 1 });

        expect(router.url).toBe('/login');
        expect(navigateAway).not.toHaveBeenCalled();
        expect(reloadPage).not.toHaveBeenCalled();
      });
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
    credentialsOf = 'lineage-2';
    TestBed.resetTestingModule();
    setUp();
    await startAndOpenProtectedRoute();
    http.expectOne(`${API}/session`).flush(newerLogin, { status: 201, statusText: 'Created' });
    await settle();
    answerNotifications();

    expect(text()).toContain('My requests');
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

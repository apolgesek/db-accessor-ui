import { ApplicationRef, mergeApplicationConfig } from '@angular/core';
import { provideLocationMocks } from '@angular/common/testing';
import { HttpBackend, HttpErrorResponse, HttpEvent, HttpRequest, HttpResponse } from '@angular/common/http';
import { createApplication } from '@angular/platform-browser';
import { OidcSecurityService } from 'angular-auth-oidc-client';
import { firstValueFrom, NEVER, Observable, of, Subject } from 'rxjs';
import { appConfig } from '../app.config';
import { PAGE_NAVIGATION } from '../core/page-navigation';
import { PAGE_RELOAD } from '../core/page-reload';
import { SessionCoordinator } from '../core/services/session-coordinator';
import { TAB_STORAGE } from '../core/tab-storage';
import { WEB_SOCKET_FACTORY } from '../core/web-socket-factory';
import { LocalStorageService } from './local-storage.service';

const API = 'https://api.test';
const IDP = 'https://idp.test';
const MINUTE = 60_000;
const TOKEN_LIFETIME = 15 * MINUTE;
// The library checks every 4 seconds and renews once less than 30 seconds are left.
const RENEWAL_TIME = 14 * MINUTE + 32_000;
// Taken before any test installs the mock clock.
const realSetTimeout = window.setTimeout;

interface Renewal {
  refreshToken: string | null;
  answer: () => Promise<void>;
  reject: (status: number, error: string) => void;
}

interface Tab {
  app: ApplicationRef;
  oidc: OidcSecurityService;
  coordinator: SessionCoordinator;
  storage: Map<string, string>;
  navigateAway: jasmine.Spy;
  requestLock: LockManager['request'];
}

// A tab to which the browser has not delivered the latest changes made by other tabs. What it writes meanwhile stays
// with it, so that it cannot overwrite those changes.
class LateStorage extends LocalStorageService {
  private outdated: string | null = null;

  holdBack(entry: string | null): void {
    this.outdated = entry;
  }

  deliver(): void {
    this.outdated = null;
  }

  override read(key: string): string | null {
    return this.outdated ?? super.read(key);
  }

  override write(key: string, value: string): void {
    if (this.outdated === null) super.write(key, value);
    else this.outdated = value;
  }
}

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const encode = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));

async function waitFor(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await condition()) return;
    await new Promise((resolve) => realSetTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const RENEWAL_LOCK = 'angular-auth-oidc-client-refresh-token-0-web-client';

async function renewalLock() {
  const { held = [], pending = [] } = await navigator.locks.query();
  const count = (locks: LockInfo[]) => locks.filter(({ name }) => name === RENEWAL_LOCK).length;
  return { held: count(held), pending: count(pending) };
}

// The library holds the lock until it has dealt with the answer, and a waiting tab until it has taken the tokens over.
const renewalsEnded = () =>
  waitFor(async () => {
    const { held, pending } = await renewalLock();
    return held + pending === 0;
  }, 'the end of the renewals');

// Runs the app's own configuration with the real OIDC library, storage, and Web Locks, one application per tab. The
// storage guard reads the entry the library stores, so an upgrade that changes its format must fail here.
describe('token renewal across the tabs of one browser', () => {
  const originalUrl = window.location.href;
  let keys: CryptoKeyPair;
  let publicKey: JsonWebKey;
  let tabs: Tab[];
  let renewals: Renewal[];
  let logins: number;
  // Counts on across the tests, as Cognito never issues the same token ID twice.
  let tokensIssued = 0;
  let landingPages: number;
  let nonce: string | null;

  async function tokensOf(sessionId: string, idTokenClaims = {}) {
    const issuedAt = Math.floor(Date.now() / 1_000);
    const claims = {
      sub: 'alice',
      iss: IDP,
      iat: issuedAt,
      exp: issuedAt + TOKEN_LIFETIME / 1_000,
      origin_jti: sessionId,
      jti: `token-${++tokensIssued}`,
    };
    const sign = async (payload: object) => {
      const content = `${encode({ alg: 'RS256', kid: 'key-1' })}.${encode(payload)}`;
      const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(content));
      return `${content}.${base64url(new Uint8Array(signature))}`;
    };
    return {
      access_token: await sign({ ...claims, client_id: 'web-client', token_use: 'access' }),
      id_token: await sign({ ...claims, ...idTokenClaims, aud: 'web-client', token_use: 'id' }),
      token_type: 'Bearer',
      expires_in: TOKEN_LIFETIME / 1_000,
    };
  }

  // The identity provider and the backend. Renewals wait for the test to answer them.
  function handle(req: HttpRequest<unknown>): Observable<HttpEvent<unknown>> {
    const reply = (body: unknown) => of(new HttpResponse({ status: 200, body, url: req.url }));

    switch (req.url) {
      case 'config.json':
        return reply({
          version: 'test',
          apiUrl: API,
          webSocketUrl: 'wss://ws.test',
          storagePrefix: 'test',
          auth: { authority: IDP, clientId: 'web-client', cognitoDomain: 'https://login.test' },
        });
      case `${IDP}/.well-known/openid-configuration`:
        return reply({
          issuer: IDP,
          authorization_endpoint: `${IDP}/authorize`,
          token_endpoint: `${IDP}/token`,
          userinfo_endpoint: `${IDP}/userinfo`,
          jwks_uri: `${IDP}/jwks`,
        });
      case `${IDP}/jwks`:
        return reply({ keys: [{ ...publicKey, kid: 'key-1', use: 'sig', alg: 'RS256' }] });
      case `${IDP}/userinfo`:
        return reply({ sub: 'alice', username: 'alice' });
      case `${IDP}/token`:
        return answerTokenRequest(new URLSearchParams(req.body as string), req.url);
      case `${API}/session`:
        return req.method === 'DELETE' ? NEVER : reply(sessionOf(req));
      case `${API}/request`:
        landingPages++;
        return NEVER;
      default:
        return NEVER;
    }
  }

  function sessionOf(req: HttpRequest<unknown>) {
    const payload = req.headers.get('Authorization')!.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const serverNow = Date.now();
    return {
      sessionId: JSON.parse(atob(payload)).origin_jti,
      serverNow,
      idleExpiresAt: serverNow + 60 * MINUTE,
      revision: 1,
    };
  }

  function answerTokenRequest(form: URLSearchParams, url: string): Observable<HttpEvent<unknown>> {
    const response = new Subject<HttpEvent<unknown>>();
    const succeed = (body: unknown) => {
      response.next(new HttpResponse({ status: 200, body, url }));
      response.complete();
    };

    if (form.get('grant_type') === 'authorization_code') {
      const sessionId = `lineage-${++logins}`;
      void tokensOf(sessionId, { nonce }).then((tokens) =>
        succeed({ ...tokens, refresh_token: `refresh-${sessionId}` }),
      );
      return response;
    }

    const refreshToken = form.get('refresh_token');
    renewals.push({
      refreshToken,
      // Without a refresh token, as Cognito answers while rotation is off.
      answer: async () => succeed(await tokensOf(refreshToken!.replace('refresh-', ''))),
      reject: (status, error) => response.error(new HttpErrorResponse({ status, error: { error }, url })),
    });
    return response;
  }

  // Loads the page: in a new tab, or on the return from the identity provider.
  async function openTab(oidcStorage = new LocalStorageService()): Promise<Tab> {
    const storage = new Map<string, string>();
    const navigateAway = jasmine.createSpy('navigateAway');
    const app = await createApplication(
      mergeApplicationConfig(appConfig, {
        providers: [
          provideLocationMocks(),
          { provide: HttpBackend, useValue: { handle } },
          { provide: LocalStorageService, useValue: oidcStorage },
          {
            provide: TAB_STORAGE,
            useValue: {
              getItem: (key: string) => storage.get(key) ?? null,
              setItem: (key: string, value: string) => void storage.set(key, value),
              removeItem: (key: string) => void storage.delete(key),
            },
          },
          { provide: WEB_SOCKET_FACTORY, useValue: () => NEVER },
          { provide: PAGE_NAVIGATION, useValue: navigateAway },
          { provide: PAGE_RELOAD, useValue: () => undefined },
        ],
      }),
    );
    const tab = {
      app,
      oidc: app.injector.get(OidcSecurityService),
      coordinator: app.injector.get(SessionCoordinator),
      storage,
      navigateAway,
      requestLock: navigator.locks.request,
    };
    tabs.push(tab);
    return tab;
  }

  // Only for a tab without a login: the library's renewal timer would outlive the application.
  function closeTab(tab: Tab): void {
    tabs = tabs.filter((other) => other !== tab);
    tab.app.destroy();
  }

  // The tabs share one window, so its locks belong to the tab opened last unless a test chooses another.
  function useLocksOf(tab: Tab): void {
    navigator.locks.request = tab.requestLock;
  }

  // Goes through the library's own sign-in, so the stored entry is the one it writes. Returns the tab that signed in,
  // once its landing page has loaded: the page's request would otherwise go out at any point of the test.
  async function signIn(): Promise<Tab> {
    const loginPage = await openTab();
    let authorizeUrl = '';
    loginPage.oidc.authorize(undefined, { urlHandler: (url) => (authorizeUrl = url) });
    await waitFor(() => authorizeUrl !== '', 'the redirect to the identity provider');
    closeTab(loginPage);

    const params = new URL(authorizeUrl).searchParams;
    nonce = params.get('nonce');
    window.history.replaceState({}, '', `/?code=code-1&state=${encodeURIComponent(params.get('state')!)}`);
    const landed = landingPages;
    const tab = await openTab();
    expect(tab.coordinator.state()).toBe('active');
    await waitFor(() => landingPages > landed, 'the landing page');
    return tab;
  }

  // Everything the library keeps for the login.
  const storedEntry = () => window.localStorage.getItem('0-web-client');
  const stored = () => JSON.parse(storedEntry() ?? '{}');
  const accessTokenOf = (tab: Tab) => firstValueFrom(tab.oidc.getAccessToken());

  async function startRenewal(): Promise<Renewal> {
    const before = renewals.length;
    jasmine.clock().tick(RENEWAL_TIME);
    await waitFor(() => renewals.length > before, 'a renewal');
    return renewals[before];
  }

  beforeAll(async () => {
    const algorithm = {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    };
    keys = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
    publicKey = await crypto.subtle.exportKey('jwk', keys.publicKey);
  });

  beforeEach(() => {
    window.localStorage.clear();
    tabs = [];
    renewals = [];
    logins = 0;
    landingPages = 0;
    nonce = null;
    jasmine.clock().install().mockDate(new Date('2026-01-05T09:00:00Z'));
  });

  afterEach(async () => {
    // Frees the lock for the next test.
    renewals.forEach((renewal) => renewal.reject(503, 'unavailable'));
    try {
      await renewalsEnded();
    } finally {
      jasmine.clock().uninstall();
      [...tabs].forEach(closeTab);
      window.history.replaceState({}, '', originalUrl);
      window.localStorage.clear();
    }
  });

  it('sends one request when all tabs reach the renewal time together, again and again', async () => {
    const open = [await signIn(), await openTab(), await openTab()];

    for (const round of [1, 2, 3]) {
      const before = stored().authzData;
      const renewal = await startRenewal();
      expect(renewal.refreshToken).toBe('refresh-lineage-1');

      await renewal.answer();
      await renewalsEnded();
      jasmine.clock().tick(8_000);
      await renewalsEnded();

      expect(renewals.length).toBe(round);
      expect(stored().authzData).not.toBe(before);
      for (const tab of open) {
        expect(await accessTokenOf(tab)).toBe(stored().authzData);
        expect(tab.oidc.authenticated().isAuthenticated).toBeTrue();
        expect(tab.coordinator.state()).toBe('active');
      }
    }
  });

  // One tab renewed and passed the lock to the other, which does not see the renewed tokens yet.
  async function passLockEarly(): Promise<{ late: Tab; storage: LateStorage }> {
    const storage = new LateStorage();
    const [first, late] = [await signIn(), await openTab(storage)];
    useLocksOf(first);
    const renewal = await startRenewal();
    useLocksOf(late);
    late.oidc.forceRefreshSession().subscribe({ error: () => undefined });
    await waitFor(async () => (await renewalLock()).pending === 1, 'the other tab to queue');
    storage.holdBack(storedEntry());

    await renewal.answer();
    await waitFor(async () => (await renewalLock()).pending === 0, 'the lock to reach the other tab');
    return { late, storage };
  }

  it('waits for the renewed tokens when the lock reaches a tab before they do', async () => {
    const { late, storage } = await passLockEarly();
    storage.deliver();
    window.dispatchEvent(new StorageEvent('storage', { key: '0-web-client' }));
    await waitFor(async () => renewals.length > 1 || (await renewalLock()).held === 0, 'the other tab');

    expect(renewals.length).toBe(1);
    expect(await accessTokenOf(late)).toBe(stored().authzData);
    expect(late.oidc.authenticated().isAuthenticated).toBeTrue();
    expect(late.coordinator.state()).toBe('active');
  });

  it('renews itself, and frees the lock, when the renewed tokens of the other tab do not arrive', async () => {
    const { storage } = await passLockEarly();
    await waitFor(() => {
      jasmine.clock().tick(1_000);
      return renewals.length === 2;
    }, 'a renewal by the other tab');
    storage.deliver();
    renewals[1].reject(400, 'invalid_request');

    await renewalsEnded();
    expect(renewals.length).toBe(2);
  });

  for (const status of [429, 503]) {
    it(`keeps the login of every tab while the token endpoint answers ${status}, and renews once it recovers`, async () => {
      const open = [await signIn(), await openTab()];
      const before = stored().authzData;
      (await startRenewal()).reject(status, 'unavailable');

      // Longer than the library lets a single renewal take.
      for (let elapsed = 0; elapsed < 60_000; elapsed += 1_000) {
        jasmine.clock().tick(1_000);
        await new Promise((resolve) => realSetTimeout(resolve));
        renewals.forEach((renewal) => renewal.reject(status, 'unavailable'));
      }
      expect(stored().authzData).toBe(before);
      for (const tab of open) {
        expect(tab.oidc.authenticated().isAuthenticated).toBeTrue();
        expect(tab.coordinator.state()).toBe('active');
      }

      const failed = renewals.length;
      await waitFor(() => {
        jasmine.clock().tick(1_000);
        return renewals.length > failed;
      }, 'another attempt');
      expect(renewals[failed].refreshToken).toBe('refresh-lineage-1');
      await renewals[failed].answer();
      await renewalsEnded();
      expect(stored().authzData).not.toBe(before);
      for (const tab of open) expect(await accessTokenOf(tab)).toBe(stored().authzData);
    });
  }

  it('keeps the credentials cleared when a renewal ends after the logout', async () => {
    const tab = await signIn();
    const renewal = await startRenewal();

    tab.coordinator.logout();
    const cleared = storedEntry();
    expect(cleared).not.toContain('lineage-1');
    await renewal.answer();
    await renewalsEnded();

    expect(storedEntry()).toBe(cleared);
  });

  for (const { name, end } of [
    { name: 'succeeds', end: (renewal: Renewal) => renewal.answer() },
    { name: 'is rejected', end: (renewal: Renewal) => renewal.reject(400, 'invalid_grant') },
    { name: 'fails', end: (renewal: Renewal) => renewal.reject(500, 'server_error') },
  ]) {
    it(`leaves a newer login alone when a renewal for the older one ${name}`, async () => {
      const [stale, other] = [await signIn(), await openTab()];
      const renewal = await startRenewal();
      other.coordinator.logout();
      await signIn();
      const newer = storedEntry();
      expect(newer).toContain('refresh-lineage-2');

      await end(renewal);
      await renewalsEnded();

      expect(storedEntry()).toBe(newer);
      expect(stale.navigateAway).not.toHaveBeenCalled();
    });
  }

  it('signs out every tab with the login-expired reason when the refresh token is rejected', async () => {
    const open = [await signIn(), await openTab()];
    const renewal = await startRenewal();

    renewal.reject(400, 'invalid_grant');
    // The browser reports a change only to other windows, and these tabs share one.
    window.dispatchEvent(new StorageEvent('storage', { key: 'test:session' }));
    await renewalsEnded();

    expect(storedEntry()).not.toContain('lineage-1');
    for (const tab of open) {
      expect(tab.navigateAway).toHaveBeenCalledTimes(1);
      expect([...tab.storage.values()].join()).toContain('login-expired');
    }
  });
});

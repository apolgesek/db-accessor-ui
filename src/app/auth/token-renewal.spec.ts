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
}

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const encode = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));

async function waitFor(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (condition()) return;
    await new Promise((resolve) => realSetTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

// Long enough for the library to validate a token and for a freed lock to reach the next tab.
const settle = () => new Promise((resolve) => realSetTimeout(resolve, 100));

// Runs the app's own configuration with the real OIDC library, storage, and Web Locks, one application per tab. The
// storage guard reads the entry the library stores, so an upgrade that changes its format must fail here.
describe('token renewal across the tabs of one browser', () => {
  const originalUrl = window.location.href;
  let keys: CryptoKeyPair;
  let publicKey: JsonWebKey;
  let tabs: Tab[];
  let renewals: Renewal[];
  let logins: number;
  let tokensIssued: number;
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
  async function openTab(): Promise<Tab> {
    const storage = new Map<string, string>();
    const navigateAway = jasmine.createSpy('navigateAway');
    const app = await createApplication(
      mergeApplicationConfig(appConfig, {
        providers: [
          provideLocationMocks(),
          { provide: HttpBackend, useValue: { handle } },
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
    };
    tabs.push(tab);
    return tab;
  }

  // Only for a tab without a login: the library's renewal timer would outlive the application.
  function closeTab(tab: Tab): void {
    tabs = tabs.filter((other) => other !== tab);
    tab.app.destroy();
  }

  // Goes through the library's own sign-in, so the stored entry is the one it writes. Returns the tab that signed in.
  async function signIn(): Promise<Tab> {
    const loginPage = await openTab();
    let authorizeUrl = '';
    loginPage.oidc.authorize(undefined, { urlHandler: (url) => (authorizeUrl = url) });
    await waitFor(() => authorizeUrl !== '', 'the redirect to the identity provider');
    closeTab(loginPage);

    const params = new URL(authorizeUrl).searchParams;
    nonce = params.get('nonce');
    window.history.replaceState({}, '', `/?code=code-1&state=${encodeURIComponent(params.get('state')!)}`);
    const tab = await openTab();
    expect(tab.coordinator.state()).toBe('active');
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
    tokensIssued = 0;
    nonce = null;
    jasmine.clock().install().mockDate(new Date('2026-01-05T09:00:00Z'));
  });

  afterEach(async () => {
    // Frees the lock for the next test.
    renewals.forEach((renewal) => renewal.reject(503, 'unavailable'));
    await settle();
    jasmine.clock().uninstall();
    [...tabs].forEach(closeTab);
    window.history.replaceState({}, '', originalUrl);
    window.localStorage.clear();
  });

  it('sends one request when all tabs reach the renewal time together, again and again', async () => {
    const open = [await signIn(), await openTab(), await openTab()];

    for (const round of [1, 2, 3]) {
      const before = stored().authzData;
      const renewal = await startRenewal();
      await settle();
      expect(renewals.length).toBe(round);
      expect(renewal.refreshToken).toBe('refresh-lineage-1');

      await renewal.answer();
      await waitFor(() => stored().authzData !== before, 'the renewed tokens');
      await settle();
      jasmine.clock().tick(8_000);
      await settle();

      expect(renewals.length).toBe(round);
      for (const tab of open) {
        expect(await accessTokenOf(tab)).toBe(stored().authzData);
        expect(tab.oidc.authenticated().isAuthenticated).toBeTrue();
        expect(tab.coordinator.state()).toBe('active');
      }
    }
  });

  it('keeps the credentials cleared when a renewal ends after the logout', async () => {
    const tab = await signIn();
    const renewal = await startRenewal();

    tab.coordinator.logout();
    const cleared = storedEntry();
    expect(cleared).not.toContain('lineage-1');
    await renewal.answer();
    await settle();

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
      await settle();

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
    await settle();

    expect(storedEntry()).not.toContain('lineage-1');
    for (const tab of open) {
      expect(tab.navigateAway).toHaveBeenCalledTimes(1);
      expect([...tab.storage.values()].join()).toContain('login-expired');
    }
  });
});

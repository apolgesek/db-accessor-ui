import {
  ApplicationConfig,
  inject,
  provideAppInitializer,
  provideBrowserGlobalErrorListeners,
  provideEnvironmentInitializer,
  provideZoneChangeDetection,
} from '@angular/core';
import { provideRouter } from '@angular/router';
import { registerLocaleData } from '@angular/common';
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import en from '@angular/common/locales/en';
import { provideAnimationsAsync } from '@angular/platform-browser/animations/async';
import {
  AbstractSecurityStorage,
  authInterceptor,
  OpenIdConfiguration,
  provideAuth,
  StsConfigHttpLoader,
  StsConfigLoader,
} from 'angular-auth-oidc-client';
import { en_US, provideNzI18n } from 'ng-zorro-antd/i18n';
import { provideNzIcons } from 'ng-zorro-antd/icon';
import { filter, map } from 'rxjs';
import { routes } from './app.routes';
import { LocalStorageService } from './auth/local-storage.service';
import { awaitRenewalsOfOtherTabs } from './auth/renewal-lock';
import { AppAuthConfig, ConfigService } from './core';
import { startApplication } from './core/app-startup';
import { BASE_URL } from './core/base-url';
import { sessionInterceptor } from './core/session.interceptor';
import { icons } from './icons-provider';
import { toObservable } from '@angular/core/rxjs-interop';
import { RouterEventsService } from './core/services/router-events.service';

const authFactory = (configService: ConfigService) => {
  const obs$ = toObservable(configService.auth).pipe(
    filter(
      (authConfig): authConfig is AppAuthConfig =>
        authConfig !== null && authConfig.authority !== '' && authConfig.clientId !== '',
    ),
    map(
      (authConfig): OpenIdConfiguration => ({
        authority: authConfig.authority,
        redirectUrl: window.location.origin,
        postLogoutRedirectUri: window.location.origin,
        clientId: authConfig.clientId,
        scope: authConfig.scope ?? 'openid email profile',
        responseType: 'code',
        silentRenew: true,
        useRefreshToken: true,
        // With rotation off, Cognito issues a refresh token only at login, so renewals reuse it.
        allowUnsafeReuseRefreshToken: true,
        // The tabs share one login, so one tab renews at a time and the others take over its tokens.
        useRefreshTokenLock: true,
        renewTimeBeforeTokenExpiresInSeconds: 30,
        secureRoutes: [configService.apiUrl()],
        ...(authConfig.identityProviderName
          ? {
              customParamsAuthRequest: {
                identity_provider: authConfig.identityProviderName,
              },
            }
          : {}),
      }),
    ),
  );

  return new StsConfigHttpLoader(obs$);
};

registerLocaleData(en);

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideZoneChangeDetection({ eventCoalescing: true }),
    provideRouter(routes),
    provideNzIcons(icons),
    provideNzI18n(en_US),
    provideAnimationsAsync(),
    {
      provide: BASE_URL,
      deps: [ConfigService],
      useFactory: (configService: ConfigService) => {
        return configService.apiUrl();
      },
    },
    // eagerly initialize router events service
    provideEnvironmentInitializer(() => {
      inject(RouterEventsService);
    }),
    provideEnvironmentInitializer(awaitRenewalsOfOtherTabs),
    provideAppInitializer(startApplication),
    // The session interceptor runs first, so a held request gets the access token current when it is sent.
    provideHttpClient(withInterceptors([sessionInterceptor, authInterceptor()])),
    provideAuth({
      loader: {
        provide: StsConfigLoader,
        useFactory: authFactory,
        deps: [ConfigService],
      },
    }),
    { provide: AbstractSecurityStorage, useExisting: LocalStorageService },
  ],
};

# Repository Guide

## Scope and navigation

Work from the repo root. This repo owns the Angular 20 UI. Sibling `db-accessor` owns backend APIs and application CDK; `db-accessor-infra` owns shared DNS, certificates, CloudFront, and static frontend hosting.

- `src/app/app.config.ts`: providers (OIDC, `BASE_URL`, auth interceptor, `RouterEventsService`); the app initializer `core/app-startup.ts` loads runtime config, checks shared storage, then the OIDC login, then starts the browser login session.
- `src/app/app.routes.ts`: top-level routes; feature route arrays live beside modules as `*.routes.ts`.
- `src/app/core/models`: shared DTOs. Prefer extending these before adding duplicate local shapes.
- HTTP services are thin API wrappers: `modules/admin/services/admin-http.ts` and `modules/my-requests/services/*`.
- Notifications: `core/services/notification.service.ts` owns HTTP pagination, unread state, and WebSocket messages; `app.ts` loads notifications and connects the socket (with the access token) once the browser login session is active. A lost connection is opened again, with a growing delay, once the session is usable and the token fresh, and then loads what it missed.
- Browser login session: `core/services/session-coordinator.ts` owns the session state machine. It establishes the session at startup (`POST /session`), follows the idle deadline from the latest session response (`warning` for the final two minutes, `locked` once it passes, then `GET /session` decides), and runs the single teardown behind every logout. End a session only through the coordinator: `logout.service.ts` clears protected state, stores the reason for this tab (`logout-reason.service.ts`), and redirects through Cognito to the login page, which shows it once. Explicit logout first clears this tab's protected state and the shared credentials and ends the other tabs, then waits up to 3 seconds for `DELETE /session` before it stores the reason and redirects; nothing after that wait may clear shared storage, since a newer login can own it by then.
  - `core/services/shared-session.service.ts` holds the `localStorage` record through which the tabs of one browser act as one session: the current deadline with its revision, or how the session ended. A higher revision moves the deadline, an ending logs the tab out, and another session ID is a newer login, for which the tab reloads and leaves the shared credentials alone. Whose credentials are stored is read from the access token's `origin_jti`, the session ID. An unusable record makes a running tab ask for the status; if its deadline cannot be written, the tab locks, or shows the setup error while starting.
  - Returning to a tab (`core/page-resumed.ts`: visible again, restored by the Back button, or back online) asks `GET /session` about the session, which never extends it. The tab stays usable meanwhile, also when no answer comes, because the backend refuses every request of a session that is over. Only a tab past its deadline locks until the session is confirmed.
  - `core/session.interceptor.ts` holds business requests until the session is usable and the access token is fresh, cancels them on logout, and turns 401s and a rejected refresh token into the matching logout. A request sent with an expired token, because the renewal failed or took too long, fails on its own while the login can still be renewed. The OIDC library drops the credentials when a renewal fails with anything but a network failure, so the interceptor passes it a 429 or 5xx from the token endpoint as one. Answers and socket events are dropped once `isCurrent()` says that another tab ended or replaced the session; check it in anything else that finishes later.
  - Tokens: the OIDC library renews them, one tab at a time under its Web Lock, and the other tabs take over what it stored. `auth/local-storage.service.ts` is the library's storage; once the tab's session starts, it drops every write made while the stored credentials are not that session's, so a renewal that ends after a logout or a newer login changes nothing. The lock stays held if a renewal request is cancelled, so never cancel renewals. `auth/stored-login.ts` is the only place that knows the format of the library's stored entry, so keep the library version pinned and check that file when upgrading; its `StoredLogin` answers everything else about the stored credentials (session ID, expiry, whether they can be renewed). `auth/renewal-lock.ts` wraps the library's lock requests, because the browser can pass the lock on before the next tab sees the renewed tokens, and that tab would then renew again: a tab that renewed announces it in the name of a second lock, and the next one waits until that renewal has reached its storage.
  - `core/services/activity-reporter.ts` reports qualifying activity (trusted `keydown`/`click`) through the coordinator to `POST /session/activity`.
  - The warning and the lock overlay are `core/components/session-warning` and `session-lock`; the setup-error screen with Retry is in `app.html`. `canMatchAuthenticated` waits for a usable session.
  - OIDC keeps its state in the same `localStorage`, so unavailable storage stops startup before OIDC runs and Retry reloads the page.
  - Shared and per-tab storage, page reload and navigation, the WebSocket, and the user-input check are injected through `core/shared-storage.ts`, `core/tab-storage.ts`, `core/page-reload.ts`, `core/page-navigation.ts`, `core/web-socket-factory.ts`, and `core/user-input.ts`.
- `src/app/modules/admin/CLAUDE.md`: PII scanning and suggestion rules for the admin module.

## Verification

- Install: `npm ci`. Dev server: `npm run start`.
- `npm run build` (production by default) is the main check for template/type errors, followed by `npm run lint`; PR CI runs both plus the Karma suite.
- `npm test -- --watch=false --browsers=ChromeHeadless` runs Karma/Jasmine and requires Chrome (or `CHROME_BIN`).
- Build/lint do not verify live API behavior. Documentation-only edits need content/diff checks.

## Code conventions

- Use standalone components with explicit `imports` arrays. Do not add NgModules.
- Use `inject(...)` consistently for dependencies unless an existing file uses constructor injection.
- Prefer `Boolean(value)` over `!!value` when converting values to booleans.
- Write evergreen comments: what the code alone cannot tell a future reader (intent, constraints, non-obvious reasons). Put the history of a change (an earlier bug, a rejected alternative, a decision reached in conversation) in the commit message or PR description.
- Keep API DTOs typed. Avoid `any`; shared response/request/ruleset/account/table types belong in `src/app/core/models`.
- Region selectors use enabled regions per target account from `/accounts.regionsByAccount` through `core/account-regions.ts`. Changing accounts clears the region and cancels stale table reads; missing region data produces no selectable regions.
- `BASE_URL` is injected from runtime config; do not hardcode API origins in services.
- Auth:
  - `AuthService` stores `isAuthenticated`, `username`, and `appRoles`.
  - Admin access is guarded by `canMatchAdmin`; authenticated routes use `canMatchAuthenticated`.
  - Username display strips the configured external identity provider prefix.
- Route resolvers commonly preload data into `ActivatedRoute.snapshot.data`; keep resolver payload types explicit in consuming components.
- Loading skeletons are driven by route `data.skeleton` through `RouterEventsService`.
- Admin request filtering uses the `REQUESTS_FILTER` injection token; keep pending/all request screens sharing the same `Requests` component.
- Use Angular reactive forms with typed `FormGroup`/`FormControl` definitions for form-heavy screens.
- Use `takeUntilDestroyed(...)` for long-lived subscriptions created in components.
- Ruleset edit route ids are base64url strings containing `accountId#region#table#scopeKey`; decode defensively and keep generated links compatible.
- Record routes use base64url-encoded request ids; the record view depends on JSONEditor for redacted path selection.
- PII DTOs in `core/models` (`aws.ts`, `pii-suggestions.ts`) are governed by `src/app/modules/admin/CLAUDE.md`; read it before changing them.

## Runtime configuration and deployment

- `src/app/config.json` is copied as a build asset; bootstrap loads the served `config.json` into `ConfigService`. Keep API/auth/WebSocket settings in this configuration rather than component/service literals.
- `.github/workflows/cd.yml` deploys application changes after a merged PR to `main`. It writes release version and auth settings into built `config.json` from SSM, uploads `dist/db-accessor-ui/browser` to the shared frontend bucket, and invalidates CloudFront. Build output edits are not source changes.
- Changes to config fields may need matching updates to `core/app-config.ts`, bootstrap, and the deployment workflow. Preserve revalidation for `index.html`/`config.json` and immutable caching for hashed assets.

## UI conventions

- Use ng-zorro components already present in the feature (`nz-table`, `nz-form`, `nz-select`, `nz-alert`, `nz-icon`, etc.).
- Prefer existing layout patterns over new design systems. Sidebar shell is in `app.html` / `app.scss`.
- Keep operational screens dense and utilitarian: tables, forms, filters, actions. Avoid landing-page or marketing layouts.
- For icons, use registered ng-zorro icons from `src/app/icons-provider.ts`; add icons there when needed.
- Assets intended for app use go in `public/` and should be referenced by root-relative paths such as `/4eyesdb-logo.svg`.

## Workflow

- Make focused changes; avoid unrelated style churn in templates and SCSS.
- Preserve existing user changes in the working tree.
- Run the narrowest useful check first, then `npm run build` for route/template/type changes.
- Use throwaway tests to verify code changes and remove them after verification. Add permanent tests only when explicitly requested. Exception: `src/app/app.spec.ts` is the approved permanent application-shell suite for browser login sessions (db-accessor#159); keep it passing, and CI runs it. So is `src/app/auth/token-renewal.spec.ts`, which runs several tabs with the real OIDC library. `src/app/modules/admin/audit-log/audit-log-csv.spec.ts` is the third: it keeps exported record keys from running as spreadsheet formulas.
- Starting a dev server is useful for UI work; use `npm run start` and report the local URL.
- Never commit, deploy, or open PRs unless explicitly asked.
- When commits are requested, use `feat`, `fix`, `refactor`, or `chore`; CI validates conventional commits and derives release labels from them.

## Pull request descriptions

Use these three sections, in this order, for every PR. Keep descriptions concise and describe the final change for a reviewer who has not seen the conversation. Include a relevant architecture diagram in Summary when expanding the architecture. Report only checks actually performed; use "None" in Deployment notes when no additional steps are needed.

```markdown
## Summary

- Describe the change and its purpose, including user-visible behavior where applicable.
- Include relevant behavior or implementation decisions.

## Verification

- List checks performed and their results.
- State any relevant behavior that wasn't verified.

## Deployment notes

- List prerequisites, migrations, or configuration changes.
- Write "None" when no additional steps are needed.
```

## Agent skills

### Issue tracker

Issues are tracked in GitHub Issues for `apolgesek/db-accessor-ui` via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context, using the shared glossary and ADRs in sibling `db-accessor` plus any repo-local `docs/adr/`. See `docs/agents/domain.md`.

### Specs

A spec's "Implementation Decisions" must let a reader who has not seen the conversation understand the building blocks:

- Module map: each new or changed module's responsibility, public interface, and dependencies.
- Data schema: stored records, keys, and the conditions that guard writes.
- API contracts: routes or events, payloads, and error cases with their codes.
- Key interaction sequences, step by step, including failure and concurrency paths.
- A component diagram, plus sequence diagrams where an interaction spans more than two modules.

Describe modules by name and responsibility, not file paths. Include a state machine, type shape, or schema snippet when it states a decision more precisely than prose.

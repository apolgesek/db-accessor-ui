# Admin Feature Notes

These notes apply to `src/app/modules/admin/`. Paths below are relative to the repository root.

## PII scanning

- `src/app/modules/admin/manage-tables/` reads `piiDetectionEnabled` from configured tables and toggles it through `AdminHttp.updatePiiDetection`. DTOs live in `src/app/core/models/aws.ts`; the API is `PUT /admin/configured-tables/pii-detection` with `{ accountId, region, table, enabled }` (table comes from the row's `name`).
- Enabling queues an initial scan and enables daily scans; it does not mean a scan is currently running.
- `src/app/modules/admin/new-ruleset/pii-suggestions` verifies table registration through `AccountsHttp.getConfiguredTables` before fetching `GET /admin/configured-tables/pii-suggestions`. DTOs live in `src/app/core/models/pii-suggestions.ts`.
- Suggestion review is opt-in: merge selected paths without duplicates or overwriting edits; never infer key scope or save automatically. Cancel stale reads and reset selection when the table context changes.
- Saved suggestions can remain available when scanning is disabled or the latest scan fails. Display their generation time separately from the latest scan status.
- Keep pending state per account/region/table. On failure, restore the form-control value without triggering another API call.

## Ruleset scopes

- The backend blocks records that no active scope covers. A scope for the whole table has an empty `targetPk` with `BEGINS_WITH` and no sort key; a scope with an empty `ruleset` states that nothing in it is sensitive. Both are explicit choices in `new-ruleset`; the second needs a confirmation before saving.
- Removing a scope blocks its records, or makes paths visible where another scope still covers them. `removalImpact` in `ruleset-scope.ts` works out which for the confirmation in `list-ruleset`; it depends on all scopes of the table, so the removal sends the loaded `updatedAt` and the backend refuses it with 409 if any of them changed.
- `new-ruleset` locks the rules while an active scope has the entered keys. It compares text, so it misses a number key in another spelling (`5.0` for `5`); the backend reduces both to one key and answers 409. Loading that scope also takes its `version`, which the backend requires for an update.

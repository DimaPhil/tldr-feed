# Agent notes

- Stack: Node 22, TypeScript (strict, NodeNext), Hono + Hono JSX views, htmx, postgres.js. No client build step; `public/` is served as-is.
- Layout: `src/sources` (one folder per source: provider + pure mapper), `src/llm` (text providers), `src/media-ingest` (REST client), `src/analysis` (prompt resolution, analyzers, queue), `src/article` (video article schema, transcript, pure renderings, frame files), `src/channels` (add/sync/history, feed paging), `src/monitor`, `src/db` (repos, migrations runner), `src/settings` (encrypted settings), `src/web` (routes + views; `routes/api-routes.ts` is the read-only JSON API), `cli/` (the `tldr` CLI and its agent skill: plain Node ESM, no dependencies, not part of the server build; tests run with `node --test` from `pnpm check`). `src/container.ts` is the only place wiring implementations.
- Add a source: implement `SourceProvider`, keep API parsing in a pure mapper with unit tests, register it in `container.ts`.
- Add a setting: `src/settings/definitions.ts`; it appears in Admin automatically.
- Schema changes: add a new numbered file in `migrations/`; never edit applied ones.
- Gates: `pnpm check` (typecheck, `oxlint --deny-warnings`, `oxfmt --check`, vitest). Run `pnpm test:db` for SQL changes in `src/db` and `pnpm test:e2e` for UI/flow changes; both need the `compose.test.yml` Postgres.
- UI: minimal; prefer `data-tip` tooltips over explanatory text. Server returns fragments for htmx; errors from htmx requests surface as toasts (`public/app.js`).
- Never read `.env` files; secrets live in the encrypted settings table.

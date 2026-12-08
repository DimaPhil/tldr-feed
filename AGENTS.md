# Agent notes

- Stack: Node 22, TypeScript (strict, NodeNext), Hono + Hono JSX views, htmx, postgres.js. No client build step; `public/` is served as-is.
- Layout: `src/sources` (one folder per source: provider + pure mapper), `src/llm` (text providers), `src/media-ingest` (REST client), `src/analysis` (prompt resolution, analyzers, queue), `src/article` (video article schema, transcript, pure renderings, frame files), `src/channels` (add/sync/history, feed paging), `src/monitor`, `src/db` (repos, migrations runner), `src/settings` (encrypted settings), `src/web` (routes + views; `routes/api-routes.ts` is the read-only JSON API), `cli/` (the `tldr` CLI and its agent skill: plain Node ESM, no dependencies, not part of the server build; tests run with `node --test` from `pnpm check`). `src/container.ts` is the only place wiring implementations.
- Add a source: implement `SourceProvider`, keep API parsing in a pure mapper with unit tests, register it in `container.ts`.
- Add a setting: `src/settings/definitions.ts`; it appears in Admin automatically.
- Schema changes: add a new numbered file in `migrations/`; never edit, rename or delete one already on `main` (CI rejects it). The runner records only names, so an edited migration never reaches a database that already ran it.
- Agent surface: the `/api/v1` JSON API and the Markdown twin are read by the `tldr` CLI and its skill. Change them, `cli/`, `cli/skill/SKILL.md` and README "Agent access" in the same change, and keep response changes additive: the CLI on another machine updates only when its checkout is pulled and `tldr skill install` is rerun.
- Gates: `pnpm check` (typecheck, `oxlint --deny-warnings`, `oxfmt --check`, vitest). Run `pnpm test:db` for SQL changes in `src/db` and `pnpm test:e2e` for UI/flow changes; both need the `compose.test.yml` Postgres.
- UI: minimal; prefer `data-tip` tooltips over explanatory text. Server returns fragments for htmx; errors from htmx requests surface as toasts (`public/app.js`).
- Never read `.env` files; secrets live in the encrypted settings table.
- Production data: on the server run `docker compose exec -T app node …` with `process.env.DATABASE_URL` and print aggregates only; the connection string never leaves the container.
- Record a verified trap a teammate would hit as one line under Pitfalls (symptom, then rule) in the same change; prefer a test, lint or CI check when one can enforce it. Per-machine state (hosts, credentials, what is deployed) stays out of the repo.

## Pitfalls

- A POST without `HX-Request: true` gets 403 `Forbidden` from `src/web/csrf-guard.ts`; scripts and `curl` calls must send that header.
- Production Postgres is Neon at about 70 ms per round trip: a per-row query loop that is instant against local Postgres costs seconds per hundred rows. Batch reads and writes.

# Showcase

The public half of TLDR Feed's showcases: one Next.js app that serves every published showcase to readers and takes pushes from the private app through an authenticated ingest API. It has its own database and its own image storage, and it never calls back into the private app. The wire format lives in `packages/showcase-contract`; this app parses every request with it.

## Two ways to route

`PLATFORM_DOMAIN` decides how showcases are told apart. Both modes read the same database, so moving from the first to the second is only setting the variable.

|                | Path mode                                           | Subdomain mode                        |
| -------------- | --------------------------------------------------- | ------------------------------------- |
| When           | `PLATFORM_DOMAIN` is unset or ends in `.vercel.app` | `PLATFORM_DOMAIN` is any other domain |
| A showcase     | `https://<host>/s/<slug>`                           | `https://<slug>.<domain>`             |
| Ingest API     | `https://<host>/api/v1/…`                           | `https://ingest.<domain>/v1/…`        |
| Needs          | nothing: a free `*.vercel.app` address works        | wildcard DNS for `*.<domain>`         |
| Preview cookie | scoped to the path `/s/<slug>`                      | scoped to the showcase's host         |

`GET …/v1/platform` reports the mode as `routing`, and the `url` in the answers to a tenant `PUT` and an item `PUT` is the real public address in the active mode. The publisher uses those and never builds an address itself.

In subdomain mode the domain may have any number of labels (`fieldbooks.page`, or a free `fieldbooks.dpdns.org`). The apex, unknown, reserved and malformed hosts answer 404, and so does a direct request to `/s/…`, `/preview/…` or (on a showcase's host) `/v1/…`. In path mode `/s/<slug>` is the public address on purpose; `/v1/…` and `/preview/…` still answer 404.

A showcase that is `paused`, `archived` or deleted answers 404 in both modes, and so does a `draft` without a valid preview cookie.

## Environment

| Variable                                                                 | Meaning                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PLATFORM_DOMAIN`                                                        | See above. In path mode it may name the serving host (`my-app.vercel.app`); unset, Vercel's `VERCEL_PROJECT_PRODUCTION_URL` is used for absolute links.                                                                                                                                             |
| `MEDIA_PUBLIC_URL`                                                       | The HTTPS prefix images are loaded from: an R2 custom domain (`https://media.<domain>`), R2's free `https://pub-<hash>.r2.dev`, or any other base. It need not share `PLATFORM_DOMAIN`; a path prefix and a trailing slash are fine. An image is at `<MEDIA_PUBLIC_URL>/<tenantId>/<sha256>.<ext>`. |
| `INGEST_KEY_SHA256`                                                      | SHA-256 (hex) of the ingest key. The key itself is never stored here.                                                                                                                                                                                                                               |
| `INGEST_KEY_SHA256_NEXT`                                                 | Optional second digest, accepted alongside the first while a key is rotated.                                                                                                                                                                                                                        |
| `PREVIEW_SIGNING_SECRET`                                                 | Signs preview links. Changing it ends every preview.                                                                                                                                                                                                                                                |
| `DATABASE_URL`                                                           | The runtime Postgres URL (Neon: the pooled one). Prepared statements are off.                                                                                                                                                                                                                       |
| `DATABASE_URL_UNPOOLED`                                                  | The direct URL, used only by `pnpm migrate`.                                                                                                                                                                                                                                                        |
| `ASSET_STORE`                                                            | `r2` (default), `vercel-blob` or `memory`.                                                                                                                                                                                                                                                          |
| `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | For `r2`: the bucket and an S3 API token scoped to it.                                                                                                                                                                                                                                              |
| `BLOB_READ_WRITE_TOKEN`                                                  | For `vercel-blob` (Vercel sets it when a Blob store is connected).                                                                                                                                                                                                                                  |

`next build` needs none of them and no database: nothing is rendered from data at build time.

## Setup A: free, on a `*.vercel.app` address (path mode)

1. Create a Neon project for this app alone (never a branch of the private database) and run `DATABASE_URL_UNPOOLED=… pnpm --filter @tldr-feed/showcase migrate`.
2. Create an R2 bucket, enable its public `r2.dev` URL, and create an S3 API token scoped to the bucket.
3. Create a Vercel project with Root Directory `showcase`. `vercel.json` sets the build command and skips a build when nothing the app is built from changed since the last deployed commit (`VERCEL_GIT_PREVIOUS_SHA`): `showcase/`, the contract package, the lockfile, `pnpm-workspace.yaml` and the root `package.json`. Without that commit (a first deployment, or a shallow clone that does not reach it) it builds.
4. Set `DATABASE_URL`, `MEDIA_PUBLIC_URL` (the `https://pub-….r2.dev` URL), the four `R2_*` variables, `INGEST_KEY_SHA256` and `PREVIEW_SIGNING_SECRET`. Leave `PLATFORM_DOMAIN` unset.
5. In the private app, set the showcase URL to `https://<project>.vercel.app/api` and test it.

## Setup B: a wildcard domain (subdomain mode)

Do steps 1 to 3 of setup A, then:

1. Attach `<domain>` and `*.<domain>` to the Vercel project and point DNS at it. Vercel issues the wildcard certificate once `_acme-challenge.<domain>` is delegated to it (`NS ns1.vercel-dns.com`, `NS ns2.vercel-dns.com`); `*.<domain>` is a `CNAME` to `cname.vercel-dns.com`. With Cloudflare DNS keep those records DNS-only.
2. Optionally give the bucket a custom domain (`media.<domain>`); otherwise keep the `r2.dev` URL.
3. Set `PLATFORM_DOMAIN=<domain>` and, if it changed, `MEDIA_PUBLIC_URL`.
4. In the private app, set the showcase URL to `https://ingest.<domain>`.

Coming from setup A, step 3 is the whole migration on this side: the data stays, and every address is answered anew from the new mode.

## How it works

- **Routing** (`proxy.ts`, `src/routing`). The decision is a pure function of the request's `Host` header and path. `X-Forwarded-Host` and other forwarded headers are never read, and neither is `request.nextUrl.host`, which a self-hosted server builds from its own listening address. A showcase request is rewritten to `/s/<slug>/…`, so every cached page is keyed by showcase. Only the paths a showcase has are let through; anything else is answered 404 by the proxy and never reaches a route or a cache.
- **Caching** (`src/site/data.ts`, `src/cache`). Reads go through `unstable_cache` with tags `tenant:{id}`, `tenant:{id}:lists`, `item:{id}:{key}` and `tenant:host:{slug}` and a 24-hour lifetime; pages are built on first request (`revalidate = 86400`, empty `generateStaticParams`) and carry the tags of what they read. Every write expires its tags with `revalidateTag(tag, { expire: 0 })` and waits for the expiry before answering; a failure is `503 invalidation_failed`. An idle showcase asks the database nothing. The exception is `/search`, which queries Postgres on every request and answers `no-store`. Which showcase a host names is two cached reads: whose the name is (`tenant:host:{slug}`), then that showcase under the name, which also carries `tenant:{id}`. So a rename or a delete whose first invalidation failed still unmaps the old host when it is sent again, although the retry no longer knows the old name.
- **Preview** (`src/preview`). `POST …/preview-links` mints a 24-hour HMAC token for one tenant. Visiting the link stores it in a cookie and redirects to the clean address. With the cookie, requests go to a second route tree (`/preview/<slug>/…`) that is rendered per request, answers `no-store` and `noindex`, shows a banner, and uses the `preview` config (or `live` when there is none). The page checks that the token was minted for the showcase being shown; any other token counts as none.
- **Images** (`src/assets`). `AssetStore` has three adapters: `r2` (aws4fetch; presigned `PUT` bound to the exact `Content-Length`, `Content-Type`, `x-amz-checksum-sha256` and `Cache-Control`; `HeadObject`; `DeleteObjects`), `vercel-blob` and `memory` (served at `…/v1/media/<tenantId>/<name>` for local runs). An image is registered for a showcase when an entry or a logo that shows it is accepted, and deleted when the last one that shows it is gone. Objects are stored with `Cache-Control: public, max-age=300`, so a copy of a withdrawn image lives at most five minutes in a CDN or a browser.
- **Ingest** (`src/ingest`). One method per endpoint of the contract. Writes to one showcase are serialized by a row lock, and `decidePut` / `decideDelete` from the contract decide what a revision does. Storage is asked about images that are not registered yet before the lock is taken, and unreferenced images are looked for only after a write that took an image away from an entry or a config. A withdrawal (`DELETE` of an entry or a showcase) commits its tombstone, then expires the caches, and only then deletes objects: a storage failure is logged and answers 200, the rows of the images stay, and a replay of the `DELETE` or the next collection for the showcase deletes them.
- **Security headers** (`src/routing/headers.ts`). Every response carries `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin` and `Content-Security-Policy: frame-ancestors 'none'; base-uri 'self'; object-src 'none'`: the proxy sets them on what it answers and `next.config.ts` on the rest (`/_next/static`). The policy has no `default-src`, so it restricts framing, `<base>` and plugins and nothing else.
- **Reader site** (`src/site`). Three archetypes (`editorial`, `cookbook`, `academy`) and a plain-article layout for any entry without its site's archetype data. The config selects among code: no HTML, CSS or script from the database is ever rendered, and theme colors reach the page only as `#rrggbb` custom properties.

### Search engines

A showcase is hidden from search engines unless its config says `indexable`. That is stated three ways: `robots.txt` (`Disallow: /`), `<meta name="robots" content="noindex, nofollow">` on every page, and the `X-Robots-Tag: noindex, nofollow` header on every file route (`/index.json`, `/search`, `/feed.xml`, `/sitemap.xml`, `/robots.txt`), on every page of a hidden showcase, on every preview response and on every 404 of the proxy. In path mode the host's own `/robots.txt` only disallows `/api/`; pages speak for themselves.

A cached page cannot set a response header and the proxy has no data cache, so for a page the proxy asks the app (`src/routing/listing.ts`): it requests the showcase's own cached `/robots.txt` at `request.nextUrl.origin` with the visitor's `Host`, and sends the header when that answer carries it. No database is asked. What a live showcase answers is kept in the proxy's memory for a minute, so after `indexable` changes the header of its pages follows within a minute, while the meta tag and `robots.txt` change at once. When the app cannot be asked, the proxy sends what it knew last, and no header when it knew nothing; the meta tag is always there.

## Commands

```sh
pnpm --filter @tldr-feed/showcase typecheck
pnpm --filter @tldr-feed/showcase lint
pnpm --filter @tldr-feed/showcase test     # needs the test Postgres, see below
pnpm --filter @tldr-feed/showcase build    # builds the contract, then next build
pnpm --filter @tldr-feed/showcase migrate  # DATABASE_URL_UNPOOLED=…
```

Tests run against `TEST_DATABASE_URL` (default `postgres://postgres:test-only@127.0.0.1:54331/showcase_test`, the server of `compose.test.yml`). They migrate it and delete everything in it, so a URL that is not local or whose database name does not end in `_test` is refused.

`scripts/smoke.sh subdomain` and `scripts/smoke.sh path` start the built app on a local port with the in-memory image store and drive the whole flow with `curl` and explicit `Host` headers: platform, draft tenant, config, image, entry, 404 without preview, preview link and cookie, go live, cached page, security headers, index, search, feed, sitemap, robots, a second showcase that is hidden from search engines (`X-Robots-Tag` on its page), withdrawal (404 at once, image deleted), pause (404), delete.

### Run it locally

```sh
pnpm --filter @tldr-feed/showcase build
DATABASE_URL=postgres://postgres:test-only@127.0.0.1:54331/showcase_test \
ASSET_STORE=memory MEDIA_PUBLIC_URL=http://localhost:3000/api/v1/media \
INGEST_KEY_SHA256=$(printf %s dev-key | sha256sum | cut -d' ' -f1) \
PREVIEW_SIGNING_SECRET=dev-secret \
pnpm --filter @tldr-feed/showcase start
```

That is path mode: the API is at `http://localhost:3000/api/v1` and a showcase at `http://localhost:3000/s/<slug>`.

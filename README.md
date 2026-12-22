# tldr-feed

Monitors channels (Telegram, YouTube, Discord, X), keeps web pages saved by hand, stores their posts and analyzes them: media through [Media Ingest](https://github.com/DimaPhil/media-ingester), post text through a subscription agent (Codex or Claude Code) that Media Ingest runs headless. Single user, no auth — keep it on a private network.

## How it works

```mermaid
flowchart LR
  S[Source provider<br/>Telegram · YouTube · Discord · X] -->|fetchPage| C[ChannelService]
  M[ChannelMonitor<br/>followed channels] --> C
  C --> DB[(Postgres / Neon)]
  UI[Web UI<br/>Hono JSX + htmx] --> C
  UI -->|analyze| Q[AnalysisQueue]
  M -->|new posts| Q
  Q --> A[PostAnalyzer]
  A -->|image · video · audio| MI[Media Ingest]
  A -->|text + media findings| LLM[Media Ingest /v1/completions · codex exec · claude -p]
```

- **Sources** implement `SourceProvider` (`src/sources/source-provider.ts`): `resolve`, `fetchPage(cursor)`, optional `refreshMedia`. A new source is one class registered in `src/container.ts`. Each declares the content types it can produce; prompts are limited to those (YouTube: video only).
- **Prompts**: one global prompt per content type (Admin) and optional channel overrides (channel → Prompts). Media prompts do not choose a provider: they run with the channel's media provider (channel → Prompts), else the Admin `media_provider` setting, else Codex. Text prompts choose a subscription agent (Codex or Claude Code) and a model; Media Ingest runs the agent under its own login (`codex exec`, `claude -p`, no tools), so text analysis uses the subscriptions, never an API key. The model list comes from the agent itself (`GET /v1/agents/{provider}/models`).
- **Analysis**: Media Ingest analyzes each distinct attachment. The text prompt combines the post text and attachment findings into one summary. Telegram albums use the text prompt even without a caption. A post with a single attachment and no text uses the media result directly. Telegram analysis requires a prompt for each attachment type and a text prompt for captions, text posts and albums. When the text prompt runs, its final `Categories:` line determines the tags, even for posts with articles. A standalone media summary supplies its own `Categories:` line. Transient failures (network, timeouts, 429/5xx) are retried automatically after 1, 5 and 30 minutes, reusing completed Media Ingest jobs; other failures, and empty or cut-off model answers, mark the post failed. Analyzing a failed or finished post again by hand submits new jobs; Media Ingest still reuses its retained result for media it already processed, except when a finished analysis is redone, which forces fresh processing.
- **Video articles**: Codex and Claude Code use Media Ingest `article` jobs for YouTube, Telegram and saved web videos. Telegram articles cover every video in the post. A Transcript tab appears when speech is available. Only videos count toward numbering, so a photo followed by two videos has Video 1 and Video 2. Timestamps restart for each video. For older video posts, select Codex or Claude Code as the media provider and reanalyze the post. Gemini returns a summary only. An `article` job returns a structured article (title, dek, takeaways, timestamped sections, figures) plus real video frames; it is validated, and a malformed one fails the analysis. When the text prompt does not run, the article’s `categories` field determines the tags. When the job completes, the app copies each figure’s frame from Media Ingest (`/v1/frames/{id}`) to `FRAMES_DIR` as `<sha256>.webp` and serves it from `/frames/<sha256>.webp`. If the copy fails, the app drops the figure and keeps the article. The feed card shows the dek, takeaways, first frame and audience line; `/posts/{id}/article` is the full article. **Transcription** chooses how speech becomes text for Codex and Claude Code: Media Ingest's default (YouTube captions, else local Parakeet) or Codex audio (`speech: "codex"`, slower, uses the Codex quota). The Admin `transcription` setting is the default; a channel can choose its own (channel → Prompts, shown for Codex and Claude Code). YouTube timestamps link into the video. Re-analysis replaces the article and its frame rows; frame files are never deleted, so orphans can accumulate (a few dozen KB each).
- **For agents**: every analysed post has a Markdown twin at `/posts/{id}/article.md` (also `/posts/{id}/article` with `Accept: text/markdown`): the article with its figures as image links, or the summary and original text of a post without one. A video with a transcript also has `/posts/{id}/transcript.md` (or `/posts/{id}/transcript` with `Accept: text/markdown`). YouTube timestamps link into the video; frame and page links are absolute, built from `PUBLIC_URL` when set, else from the request (`X-Forwarded-Proto`, `X-Forwarded-Host`, `Host`). The read API and the `tldr` CLI are described under [Agent access](#agent-access).
- **Stored per post**: original text, permalink and links, media links (not files), per-media analysis, summary and categories; for a video article also its structured content, frame references and available transcript. Frame files live on disk. Full-text search covers text and summary.
- **Feed** (`/`) lists the stored posts of every channel, newest first under day headings, and never pulls history from sources. Its filters (search, section, channel, category, status, content type, publication time) live in the address, as do a channel page's (search, category, status, content type), so a reload, Back or a bookmark keeps them. Category tags anywhere open the feed of that category, and a section in a post's header the feed of that section. The Channels list is at `/channels`; it filters its rows in place.
- **Post page** (`/posts/{id}`): where a post is from (section › channel), its state with Stop and Analyze, the original, its text, the analysis, each media item with its state and Media Ingest job (kept after success), how a video article was made, and the channel's newer and older post. It refreshes while the analysis is under way. Feed cards, job rows and the article and transcript pages (its Post tab) lead to it; a card's time and name open it. `/posts/{id}/card` is the card fragment the feed and channel pages refresh.
- **Sections** group channels on the channels page, Slack-style: drag channels between sections, drag section headers to reorder, collapse per browser; the channel page has a section menu too. A channel's section is passed to every prompt as a one-line context (`Channel section: AI`).
- **X** reads the public [FxTwitter API](https://github.com/FxEmbed/FxEmbed) (`api.fxtwitter.com/2`, no account or key). The account's own posts are stored and replies to others are skipped; a self-thread becomes one post keyed by its first status (`groupthreads=true`). Reposts are kept only when the channel's **Include reposts** option is on (channel page → options menu); they are stored as `Repost of @author:` posts, and since FxTwitter reports only the original's time, each is dated just before the timeline entry above it (or the fetch time on the newest page). Changing the option affects posts synced afterwards. Quotes are inlined into the text. Photos and videos go to Media Ingest as direct `twimg.com` links (`http` source); videos use the best MP4 whose short side is at most 720 px. Protected accounts are not supported; previewing or adding a renamed account updates the stored handle.
- **Saved links**: a link to a public page with one embedded video (Media Ingest extracts it), or to a direct video, audio or image file, is saved as one post and analyzed at once (Add → Web, or a collection's Add link). Pages go to a **collection**, a channel of source `web` that is never synced or followed, or to the `Unsorted` collection, created on first use. A collection has its own prompts, media provider and section like a channel. A link is one post per collection (saving it again opens it); the file extension decides image or audio, anything else is sent as a video. A video page becomes an article with frames like a YouTube video; a YouTube video link keeps YouTube's source (captions, seekable timestamps). Media Ingest fetches the page itself (`http` source), so its web extraction must be on (`MEDIA_ALLOW_WEB_EXTRACTION`, default). A link can be named when saved or later (the name leads its card, the read API and search), and moved between collections or into a new one from its card. Unsorted groups its links by site.
- **Channel options** use typed columns. `channels.reposts` defaults to false and can only be enabled for X. `channels.transcription` (`auto`, `codex`, or null to follow the Admin `transcription` setting, itself `auto` by default) is sent to Media Ingest as `speech` only when it resolves to `codex` and the media provider is an agent, and is part of the job's idempotency key only then. Adding a persisted option requires a migration.
- **Avatars** store only an approved public HTTPS URL in `channels.avatar_url`. Missing URLs are retried on startup. The browser contacts the X, YouTube or Discord image host directly, exposing its IP but not sending a referrer. Missing or broken images fall back to the source icon. Telegram always uses the icon rather than exposing the private proxy.
- **New posts** (per channel: Off, Update or Analyze; off by default). Update keeps the channel current and leaves its posts to be analyzed by hand. Analyze does the same and also queues posts published after it was chosen, including posts whose content grew later (a self-thread, an album caption). Each sync, and startup, queues any such post still waiting, so a crash or failed sync loses no analysis. Posts published before that stay manual, so choosing it later never starts a backlog. `channels.auto_follow` stands for updating, `auto_follow_since` for the start of the analysis.
- **Jobs** (`/jobs`) lists running, queued and held-back posts, and those that failed or were stopped in the last 24 h, grouped by channel, with the Media Ingest stage of each running job; it refreshes every 5 s while open. Its Finished tab (`/jobs/finished`) pages done and failed posts by when their last run ended (50 at a time, along `posts_finished_desc_idx`, never refreshing), optionally of one channel, each with its run time, writer and job. Stop ends an analysis wherever it is (one post, a channel or all): the post fails as "Stopped by you", its run is aborted (another process's run at its next heartbeat) and its Media Ingest jobs are canceled. Retry queues failed posts again as a new run; Retry now runs a held-back retry at once. A post's status badge links to its Media Ingest job page (timeline and error) through `/media-jobs/{id}`, at Admin → Integrations → Media Ingest → Admin URL (the browser's address for Media Ingest; default: its URL). Channel rows show their running, queued and retrying posts while there are any. Temporary failures are retried automatically after 1, 5 and 30 minutes (4 runs in all).
- **Cheap monitoring.** Every `POLL_INTERVAL_SECONDS` the monitor asks each source for batched newest-item markers (`SourceProvider.latestMarkers`) and fully syncs only channels whose marker changed, or that weren't fully synced for 6 h: YouTube reads the free channel RSS feeds (no API quota; ~15 min lag), Discord reads one channel list per server, Telegram asks the proxy once per 100 channels (`/chats/latest`), X fingerprints each account's newest page (the request a sync starts with; FxTwitter has nothing cheaper). Telegram also pushes: following a channel joins it (muted, archived) and the monitor keeps one `/updates/stream` open for all followed channels, syncing exactly the channel that got a post. Manual refresh always syncs.
- **Failing sources.** A channel whose automatic sync fails is tried again after 15 minutes, then 30 and so on up to 6 hours, until one succeeds; a manual refresh ignores that delay, and saving a setting in Admin ends it. When a server answers with `Retry-After`, nothing more is sent to it until then, by anyone (`src/lib/request-gate.ts`): a Telegram flood wait pauses all Telegram requests, while the proxy's own budgets for joins and username lookups pause only those. Both are kept in memory, so a restart forgets them.
- **Secrets** (API keys/tokens) are entered in Admin → Integrations and stored AES-GCM-encrypted. The key comes from `APP_SECRET_KEY` or a generated `DATA_DIR/secret.key`; losing it means re-entering secrets.

## Agent access

A read-only JSON API under `/api/v1`, off (503) until a token is saved in Admin → Integrations → Agent API; every request then carries `Authorization: Bearer <token>`. Errors are `{ "error": { "code", "message" } }`.

| Endpoint                            | Returns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/v1/posts`                 | `{ posts, nextCursor }`, newest first. Filters: `since` (ISO time, by publication), `channel` (id), `q` (full-text, as in the UI search), `status` (`done` by default; `new`, `queued`, `running`, `failed`, `any`), `limit` (1–100, default 20), `cursor` (the previous `nextCursor`). Each post: `id`, `channel { id, title, provider }`, `url`, `publishedAt`, `analyzedAt`, `status`, `categories`, `title`, `brief`, `hasArticle`, `hasTranscript`, `links { html, markdown, transcript }`. |
| `GET /api/v1/posts/{id}`            | The same plus `summary`, `article` (each figure with an absolute `frameUrl`, null when its frame is not stored), `transcript` (how it was made: `durationMs`, `language`, `writer`, `writerModel`, `engine`; null without one) and `markdown` (the twin).                                                                                                                                                                                                                                        |
| `GET /api/v1/posts/{id}/transcript` | A video article's transcript: `id`, `title`, `url`, the `transcript` fields above, `segments` (`startMs`, `endMs`, `text`, plus one-based `videoNumber` for multi-video Telegram albums) and `markdown`; 404 when the post has none.                                                                                                                                                                                                                                                             |
| `GET /api/v1/channels`              | `{ channels }`: `id`, `title`, `provider`, `handle`, `url`, `section`.                                                                                                                                                                                                                                                                                                                                                                                                                           |

The `tldr` CLI in `cli/` (Node 22+, no dependencies) wraps it and carries a skill for coding agents:

```sh
npm install -g ./cli                      # or the tarball from `cd cli && npm pack`
tldr setup --url https://<host>:8448 --token-stdin   # token on standard input; checked, then saved
tldr skill install                        # ~/.agents/skills/tldr-feed, linked from ~/.claude/skills
tldr feed --since 24h
tldr search "vector database"
tldr get 412                              # Markdown; --json for the API response
tldr transcript 412                       # a video's timestamped transcript
tldr channels
```

Configuration lives in `~/.config/tldr-feed/config.json` (mode 0600); `TLDR_API_URL` and `TLDR_API_TOKEN` override it. `tldr skill install` leaves a locally edited skill alone unless `--force` is given.

## Develop

Node 22+, pnpm 11, Docker for the test database.

```sh
pnpm install
docker compose -f compose.test.yml -p tldr-test up -d --wait
pnpm db:types      # migrate local tldr_test and regenerate Kysely types
DATABASE_URL=postgres://postgres:test-only@127.0.0.1:54331/postgres pnpm dev
pnpm check         # migration guard, dead-code & eval checks, typecheck, oxlint, oxfmt, unit/formal/property/simulation/contract tests
pnpm test:db       # repository SQL, differential & model-based tests against Postgres; resets tldr_test
pnpm test:e2e      # Playwright against fake upstreams; resets tldr_test
pnpm test:mutation # targeted mutation testing across critical invariants
pnpm eval          # verifies agent-judgment evals (`--cmd "<agent>"` runs a live ablation)
```

Migrations in `migrations/` run on startup over `DATABASE_URL_UNPOOLED` when set. E2E needs `pnpm exec playwright install chromium` once; CI runs it only on pull requests and manual runs.

## Database (Neon)

```mermaid
erDiagram
  sections o|--o{ channels : groups
  channels o|--o{ prompts : overrides
  channels ||--o{ posts : publishes
  posts ||--o{ post_media : includes
  posts ||--o{ post_frames : illustrates
  posts ||--o| post_articles : summarizes
  post_articles ||--|{ post_article_sections : contains
  post_articles ||--o{ post_article_takeaways : highlights
  post_frames o|--o{ post_article_sections : illustrates
  posts ||--o| post_transcripts : transcribes
  post_transcripts ||--o{ post_transcript_segments : contains
```

SQL is the source of truth. Append a migration, run `pnpm db:types` against a clean local `*_test` database, and include `src/db/generated.ts` with the change. CI regenerates it and rejects drift. Kysely checks repository queries against these types; PostgreSQL enforces constraints even for raw SQL. Status and content/source kinds are closed enums, and channel providers a closed check (a new source needs a migration). LLM and media provider identifiers stay open to new integrations.

`post_articles` holds one header per video article. Its `post_article_sections` and `post_article_takeaways`, like `post_transcript_segments` under `post_transcripts`, preserve source order by `(post_id, position)`, not timestamp. Each article must have section zero, every figure must reference a `post_frames` row on that post, frames belong to an article, and a transcript has segment zero. PostgreSQL checks these relationships at commit so replacement and cascading deletion can run in one transaction. Zod validates the assembled documents. `posts.categories` is a post's only category list (articles show it); rename and delete through the repository to keep posts in sync. Analysis carries category ids and stores their names current at completion. Category names are unique ignoring case. Every write of an analysis run, media results included, is fenced by its claim token. PostgreSQL enforces the queue's state rules (a claim only while running, a retry time only while queued, no error on done) and one `post_media` row per media identity (`mediaKey`). The summary duplicates article text for search. Feed cards fetch a preview and media in one query; opening a post loads the full article.

**Upgrading to 019:** Back up first. The migration aborts with counts on data it cannot fix safely, such as blank or case-duplicate category names or media holding both an analysis and an error. It clears stale claim and retry times, keeps the analyzed copy of duplicate media rows, drops the article copy of categories, and adds checks and indexes. It runs in one short transaction.

**Upgrading to 018:** Back up and verify the dump, build the new image, stop old writers and start the new app with the direct migration connection. The migration locks the source tables, copies article and segment data into typed rows and drops the old JSON columns in one transaction. Duplicate frame IDs within a post or missing figure references abort the upgrade. After commit, restore the backup before switching back to the old code.

**Upgrading from 014:** Back up first, stop old writers and allow spare space for table rewrites. Start the new app with the direct migration connection. Migrations 015–017 take table locks and run together in one transaction. Unsupported options or malformed documents abort the upgrade; fix the offending data before retrying. Success discards the old binary avatar cache to save space, not because `bytea` lacks a type. Restoring the old schema and cache requires the backup.

Pino writes JSON to stdout. Filter by `requestId` for one HTTP request or `jobId` for one analysis attempt. `LOG_LEVEL` defaults to `info`; use `debug` for routine query timings and successful upstream calls. Queries taking at least 500 ms produce warnings. Timings omit SQL, parameters, URLs and request bodies.

`neon.ts` declares the Neon project (linked in `.neon`). `neon deploy` provisions it and writes `DATABASE_URL` (pooled, app traffic) and `DATABASE_URL_UNPOOLED` (direct, migrations) to `.env.local`, which Compose loads. The driver is postgres.js over TCP. Prepared statements are on (Neon's PgBouncer pooler supports them): a repeated query then takes one round trip instead of two. The pooler's connections keep those statements across deploys, so queries name their columns: a `select *` fails with `cached plan must not change result type` once a migration adds a column, and a migration that changes the type of a column in use fails the same way until those connections are recycled. Neon suspends the compute only after 5 minutes without a query, so nothing runs a query on a timer more often than about every 30 minutes while idle: idle connections close after 180 s (reconnecting takes about 0.8 s); the analysis queue is woken in-process on enqueue, rechecks leases left by a previous run when they expire, and otherwise polls every `ANALYSIS_IDLE_POLL_SECONDS` (1800); the monitor keeps polling sources every `POLL_INTERVAL_SECONDS` but serves followed channels from memory (updated by the app's own writes, reloaded every `MONITOR_DB_REFRESH_SECONDS`, 1800) and touches the database only when a marker changed, a push arrived, or "last checked" times and due full syncs are written in one batch per refresh interval. Lower the refresh intervals only if other processes edit the database.

## Deploy (lilfeel-ai-mf)

```sh
git pull --ff-only
neon deploy        # once, or after neon.ts changes; refreshes .env.local
docker compose -f docker-compose.yml -f compose.server.yml up -d --build
```

`compose.server.yml` joins the Media Ingest and Telegram proxy Compose networks. Setting `COMPOSE_FILE=docker-compose.yml:compose.server.yml` in `.env` makes plain `docker compose` do the same. Startup logs `db.migrated` when it ran new migrations; the image carries no revision label, so compare the container's creation time with the commit time to confirm a deploy. With Media Ingest on the same host, its URL in Admin is `http://media-ingester-api-1:4000`; that name must stay in Media Ingest's `MEDIA_INTERNAL_HOSTS` (its Compose default), or requests fail with `invalid_host`. Two named volumes hold state outside the database: `app-data` (the generated secret key) and `frames` (video frames, `FRAMES_DIR=/frames` in the image; `./data/frames` outside Docker). The app listens on `127.0.0.1:4002`; `tailscale serve --bg --https=8448 http://127.0.0.1:4002` exposes it on the tailnet, and the `tldr-feed` short name (dotfiles `services.yaml` → `dots hosts --apply`) redirects there. Then fill Admin → Integrations.

#!/usr/bin/env bash
# End-to-end check of a built app: starts `next start`, drives the whole publishing flow with curl
# and stops the server. Run `pnpm build` first.
#
#   scripts/smoke.sh subdomain   # showcases on <slug>.example.test, API on ingest.example.test
#   scripts/smoke.sh path        # showcases under /s/<slug>, API under /api/v1 (free *.vercel.app)
#
# Needs a migrated Postgres in SMOKE_DATABASE_URL (default: the local test database).
set -euo pipefail
cd "$(dirname "$0")/.."

MODE="${1:-subdomain}"
PORT="${SMOKE_PORT:-3917}"
DB="${SMOKE_DATABASE_URL:-postgres://postgres:test-only@127.0.0.1:54331/showcase_test}"
KEY="smoke-ingest-key"
TENANT="$(node -e 'console.log(crypto.randomUUID())')"
SLUG="smoke$(node -e 'console.log(crypto.randomBytes(4).toString("hex"))')"
# A second showcase that stays hidden from search engines, to compare the headers of its pages.
HIDDEN="$(node -e 'console.log(crypto.randomUUID())')"
HIDDEN_SLUG="hidden$(node -e 'console.log(crypto.randomBytes(4).toString("hex"))')"
WORK="$(mktemp -d)"
BASE="http://127.0.0.1:$PORT"

if [ "$MODE" = path ]; then
  DOMAIN="smoke.vercel.app"; API_HOST="$DOMAIN"; SITE_HOST="$DOMAIN"; API="/api/v1"; SITE="/s/$SLUG"
  MEDIA="http://$DOMAIN/api/v1/media"; HIDDEN_HOST="$DOMAIN"; HIDDEN_SITE="/s/$HIDDEN_SLUG"
else
  DOMAIN="example.test"; API_HOST="ingest.$DOMAIN"; SITE_HOST="$SLUG.$DOMAIN"; API="/v1"; SITE=""
  MEDIA="http://ingest.$DOMAIN/v1/media"; HIDDEN_HOST="$HIDDEN_SLUG.$DOMAIN"; HIDDEN_SITE="/"
fi

node scripts/smoke-fixtures.mjs "$WORK" "$SLUG" "$HIDDEN_SLUG"
ITEM_KEY="$(cat "$WORK/item.key")"; ITEM_PATH="$(cat "$WORK/item.path")"; ASSET="$(cat "$WORK/asset.name")"

PLATFORM_DOMAIN="$DOMAIN" MEDIA_PUBLIC_URL="$MEDIA" DATABASE_URL="$DB" ASSET_STORE=memory \
  INGEST_KEY_SHA256="$(printf %s "$KEY" | sha256sum | cut -d' ' -f1)" \
  PREVIEW_SIGNING_SECRET="smoke-preview-secret" \
  node_modules/.bin/next start -p "$PORT" >"$WORK/server.log" 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null || true; wait $SERVER 2>/dev/null || true' EXIT
for _ in $(seq 1 50); do curl -s -o /dev/null "$BASE/" && break; sleep 0.2; done

FAILED=0
# expect <name> <wanted status> <curl args…>: prints one line per step; the body is kept in $WORK/body.
expect() {
  local name="$1" wanted="$2"; shift 2
  local got
  got="$(curl -s -o "$WORK/body" -D "$WORK/headers" -w '%{http_code}' "$@")"
  if [ "$got" = "$wanted" ]; then echo "ok    $got  $name"; else
    echo "FAIL  $got (wanted $wanted)  $name"; head -c 300 "$WORK/body"; echo; FAILED=1; fi
}
contains() { if grep -q -- "$2" "$WORK/$1"; then echo "ok         … has '$2'"; else echo "FAIL       … lacks '$2'"; FAILED=1; fi; }
lacks() { if grep -q -- "$2" "$WORK/$1"; then echo "FAIL       … has '$2'"; FAILED=1; else echo "ok         … lacks '$2'"; fi; }
# Response headers of the last step, whatever the case of their names.
header() { if grep -qi -- "^$1" "$WORK/headers"; then echo "ok         … header '$1'"; else echo "FAIL       … no header '$1'"; FAILED=1; fi; }
no_header() { if grep -qi -- "^$1" "$WORK/headers"; then echo "FAIL       … header '$1'"; FAILED=1; else echo "ok         … no header '$1'"; fi; }
secured() { header 'x-content-type-options: nosniff'; header 'referrer-policy: strict-origin-when-cross-origin'
  header "content-security-policy: frame-ancestors 'none'; base-uri 'self'; object-src 'none'"; }
api() { local name="$1" wanted="$2" method="$3" path="$4"; shift 4
  expect "$name" "$wanted" -X "$method" -H "Host: $API_HOST" -H "Authorization: Bearer $KEY" \
    -H 'x-showcase-contract: 1' -H 'content-type: application/json' "$@" "$BASE$API$path"; }
site() { local name="$1" wanted="$2" path="$3"; shift 3
  # Under /s/<slug> the front page has no trailing slash.
  if [ -n "$SITE" ]; then case "$path" in /|/\?*) path="${path#/}";; esac; fi
  expect "$name" "$wanted" -H "Host: $SITE_HOST" "$@" "$BASE$SITE$path"; }

echo "== $MODE mode: tenant $TENANT, slug $SLUG"
expect 'platform without a key' 401 -H "Host: $API_HOST" "$BASE$API/platform"
api 'platform' 200 GET /platform; contains body "\"routing\":\"$MODE\""; secured
api 'tenant draft' 200 PUT "/tenants/$TENANT" --data-binary "@$WORK/tenant-draft.json"; contains body '"url"'
api 'config (preview)' 200 PUT "/tenants/$TENANT/config" --data-binary "@$WORK/config-preview.json"
api 'config (live)' 200 PUT "/tenants/$TENANT/config" --data-binary "@$WORK/config-live.json"
api 'item before its image' 422 PUT "/tenants/$TENANT/items/$ITEM_KEY" --data-binary "@$WORK/item.json"; contains body missing_assets
api 'assets/missing' 200 POST "/tenants/$TENANT/assets/missing" --data-binary "@$WORK/assets-missing.json"; contains body '"via":"proxy"'
expect 'asset upload' 200 -X PUT -H "Host: $API_HOST" -H "Authorization: Bearer $KEY" -H 'content-type: image/png' \
  --data-binary "@$WORK/asset.png" "$BASE$API/tenants/$TENANT/assets/$ASSET"
api 'item' 200 PUT "/tenants/$TENANT/items/$ITEM_KEY" --data-binary "@$WORK/item.json"; contains body '"applied":true'
expect 'stored image is served' 200 -H "Host: $API_HOST" "$BASE$API/media/$TENANT/$ASSET"

site 'draft: front page without preview' 404 /
site 'draft: entry without preview' 404 "$ITEM_PATH"
api 'preview link' 200 POST "/tenants/$TENANT/preview-links"
TOKEN="$(node -e 'const u=new URL(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).url);console.log(u.searchParams.get("preview"))' "$WORK/body")"
site 'preview link sets a cookie' 307 "/?preview=$TOKEN"; contains headers 'showcase_preview='
contains headers "Path=${SITE:-/};"
site 'draft: front page with the cookie' 200 / -H "Cookie: showcase_preview=$TOKEN"; contains body 'preview-banner'
contains headers 'no-store'; contains headers 'noindex'
site 'draft: entry with the cookie' 200 "$ITEM_PATH" -H "Cookie: showcase_preview=$TOKEN"
site 'draft: a forged cookie' 404 / -H "Cookie: showcase_preview=${TOKEN}x"

api 'tenant live' 200 PUT "/tenants/$TENANT" --data-binary "@$WORK/tenant-live.json"
site 'live: front page' 200 /; contains body 'How the workshop runs'; lacks body 'preview-banner'
secured; no_header 'x-robots-tag'
STYLE="$(grep -o '/_next/static/[^"]*\.css' "$WORK/body" | head -n 1)"
expect 'live: a stylesheet of the page' 200 -H "Host: $SITE_HOST" "$BASE$STYLE"; secured
site 'live: front page again (from the cache)' 200 /; contains headers 'x-nextjs-cache: HIT'
site 'live: entry' 200 "$ITEM_PATH"; contains body "$TENANT/$ASSET"; contains body 'og:title'; no_header 'x-robots-tag'
site 'live: old slug redirects' 308 "/p/old-title-$ITEM_KEY"
site 'live: track' 200 /t/notes
site 'live: index.json' 200 /index.json; contains body "\"key\":\"$ITEM_KEY\""
site 'live: search' 200 '/search?q=pencil'; contains body "\"key\":\"$ITEM_KEY\""; header 'cache-control: no-store'
site 'live: feed.xml' 200 /feed.xml; contains body "$ITEM_PATH"
site 'live: sitemap.xml' 200 /sitemap.xml; contains body "$ITEM_PATH"
site 'live: robots.txt' 200 /robots.txt; contains body 'Sitemap:'
site 'live: forged X-Forwarded-Host changes nothing' 200 / -H 'X-Forwarded-Host: other.example.test'
if [ "$MODE" = subdomain ]; then
  expect 'apex' 404 -H "Host: $DOMAIN" "$BASE/"; secured
  expect 'unknown showcase' 404 -H "Host: nobody-here.$DOMAIN" "$BASE/"
  expect 'reserved host' 404 -H "Host: admin.$DOMAIN" "$BASE/"
  expect 'forged X-Forwarded-Host on the apex' 404 -H "Host: $DOMAIN" -H "X-Forwarded-Host: $SITE_HOST" "$BASE/"
  expect 'internal tree on a showcase host' 404 -H "Host: $SITE_HOST" "$BASE/s/$SLUG"
  expect 'internal tree on the API host' 404 -H "Host: $API_HOST" "$BASE/s/$SLUG"
  expect 'API on a showcase host' 404 -H "Host: $SITE_HOST" -H "Authorization: Bearer $KEY" "$BASE/v1/platform"
  expect 'reader page on the API host' 404 -H "Host: $API_HOST" "$BASE/"
else
  expect 'host root' 404 -H "Host: $SITE_HOST" "$BASE/"; secured
  expect 'unknown showcase' 404 -H "Host: $SITE_HOST" "$BASE/s/nobody-here"
  expect 'API without its prefix' 404 -H "Host: $SITE_HOST" -H "Authorization: Bearer $KEY" "$BASE/v1/platform"
fi
expect 'preview tree by its path' 404 -H "Host: $SITE_HOST" "$BASE/preview/$SLUG"

api 'hidden tenant' 200 PUT "/tenants/$HIDDEN" --data-binary "@$WORK/hidden-tenant.json"
api 'hidden config' 200 PUT "/tenants/$HIDDEN/config" --data-binary "@$WORK/hidden-config.json"
expect 'hidden: front page says so in a header' 200 -H "Host: $HIDDEN_HOST" "$BASE$HIDDEN_SITE"
header 'x-robots-tag: noindex, nofollow'; contains body 'noindex'; secured
expect 'hidden: robots.txt' 200 -H "Host: $HIDDEN_HOST" "$BASE${HIDDEN_SITE%/}/robots.txt"; header 'x-robots-tag: noindex, nofollow'
api 'hidden tenant DELETE' 200 DELETE "/tenants/$HIDDEN?revision=2"

api 'item DELETE' 200 DELETE "/tenants/$TENANT/items/$ITEM_KEY?revision=2"
site 'withdrawn: entry is gone at once' 404 "$ITEM_PATH"
site 'withdrawn: front page no longer lists it' 200 /; lacks body 'How the workshop runs'
site 'withdrawn: index.json no longer lists it' 200 /index.json; lacks body "$ITEM_KEY"
expect 'withdrawn: its image is deleted' 404 -H "Host: $API_HOST" "$BASE$API/media/$TENANT/$ASSET"
api 'late PUT of the withdrawn revision' 409 PUT "/tenants/$TENANT/items/$ITEM_KEY" --data-binary "@$WORK/item.json"; contains body stale_revision

api 'tenant paused' 200 PUT "/tenants/$TENANT" --data-binary "@$WORK/tenant-paused.json"
site 'paused: front page' 404 /
site 'paused: index.json' 404 /index.json
site 'paused: with the preview cookie' 404 / -H "Cookie: showcase_preview=$TOKEN"
api 'tenant DELETE' 200 DELETE "/tenants/$TENANT?revision=4"
api 'state of a deleted tenant' 410 GET "/tenants/$TENANT/state"

if [ "$FAILED" = 0 ]; then echo "== smoke ($MODE): all steps passed"; else
  echo "== smoke ($MODE): FAILED; server log: $WORK/server.log"; exit 1; fi

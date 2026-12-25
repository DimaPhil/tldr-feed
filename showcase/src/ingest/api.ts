import { createHash } from 'node:crypto';
import { type Transaction, sql } from 'kysely';
import {
  ARCHETYPES,
  type AssetRef,
  CONTRACT_HEADER,
  CONTRACT_RANGE,
  ITEM_KEY_PATTERN,
  MAX_ASSET_BYTES,
  MAX_ITEM_BYTES,
  type PlatformResponse,
  type TenantStateResponse,
  type WireSchemas,
  type WriteDecision,
  assetName,
  contractOfHeader,
  decideDelete,
  decidePut,
  entryPath,
  itemAssets,
  siteIssues,
  slugProblem,
  wireSchemas,
} from '@tldr-feed/showcase-contract';
import { canonicalJson, sha256Of } from '@tldr-feed/showcase-contract/node';
import {
  type AssetStore,
  UUID_PATTERN,
  contentTypeOf,
  matchesMagic,
  parseAssetName,
} from '@/assets/store';
import { hostTag, itemTag, listsTag, tenantTag } from '@/cache/tags';
import { type Db, json, sqlState } from '@/db/client';
import type { Database } from '@/db/schema';
import { PREVIEW_PARAM, PREVIEW_TTL_MS, mintPreviewToken } from '@/preview/token';
import {
  PATH_API_PREFIX,
  type RoutingMode,
  type SiteAddress,
  siteAddress,
  siteUrl,
} from '@/routing/mode';
import { cardOfItem } from '@/site/card';
import {
  ApiError,
  bearerAuthorized,
  jsonResponse,
  parseWith,
  readBody,
  readJson,
  revisionOf,
} from './http';

export interface IngestDeps {
  db: Db;
  assets: AssetStore;
  /** Expires cache tags and resolves once nothing stale can be served; rejects when it cannot. */
  expireTags: (tags: string[]) => Promise<void>;
  /** `subdomain` or `path`: how a showcase's public address is formed (`routing/mode.ts`). */
  mode: RoutingMode;
  /** The wildcard domain, or in `path` mode the serving host; unset: the host of the request. */
  baseDomain: string | undefined;
  mediaBaseUrl: string;
  /** SHA-256 digests (hex) of the accepted ingest keys. */
  keyDigests: readonly string[];
  previewSecret: string | undefined;
  now?: () => Date;
}

type Trx = Transaction<Database>;

const SMALL_BODY = 16 * 1024;
const CONFIG_BODY = 256 * 1024;
const STATE_PAGE = 500;
/** `tsvector` has a size limit; the start of a long text is what search needs of it. */
const SEARCH_TEXT_MAX = 60_000;

const conflict = (decision: Extract<WriteDecision, { outcome: 'conflict' }>, what: string) =>
  new ApiError(
    decision.code,
    decision.code === 'stale_revision'
      ? `${what} is already at revision ${decision.currentRevision}`
      : `${what} has other content at revision ${decision.currentRevision}`,
    { currentRevision: decision.currentRevision },
  );

/**
 * The push API. Each method is one endpoint and answers with a `Response`; the route files only
 * pass the request and its path parameters in.
 */
export class IngestApi {
  constructor(private readonly deps: IngestDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /** Authentication first, for every endpoint; then the endpoint, with refusals as envelopes. */
  private async handle(request: Request, endpoint: () => Promise<Response>): Promise<Response> {
    try {
      if (!bearerAuthorized(request.headers.get('authorization'), this.deps.keyDigests))
        throw new ApiError('unauthorized', 'a valid ingest key is required');
      return await endpoint();
    } catch (error) {
      if (error instanceof ApiError) return error.response();
      console.error('ingest: request failed', error);
      return new ApiError('internal', 'the request could not be completed').response();
    }
  }

  private schemas(request: Request): WireSchemas {
    const version = contractOfHeader(request.headers.get(CONTRACT_HEADER));
    const schemas = version === null ? null : wireSchemas(version);
    if (!schemas)
      throw new ApiError(
        'unsupported_contract',
        `this app reads contract versions ${CONTRACT_RANGE.min} to ${CONTRACT_RANGE.max}`,
      );
    return schemas;
  }

  private tenantIdOf(value: string): string {
    const id = value.toLowerCase();
    if (!UUID_PATTERN.test(id))
      throw new ApiError('invalid_request', 'the tenant id is not a UUID');
    return id;
  }

  private async expire(tags: string[]): Promise<void> {
    try {
      await this.deps.expireTags(tags);
    } catch (error) {
      console.error('ingest: cache invalidation failed', error);
      throw new ApiError(
        'invalidation_failed',
        'the change is stored but cached pages could not be expired; send it again',
      );
    }
  }

  /**
   * The showcase, locked until the transaction ends: every write to one showcase waits for the one
   * before it, so a revision is compared with what is stored and not with what was stored.
   */
  private async lockTenant(trx: Trx, tenantId: string) {
    const tenant = await trx
      .selectFrom('tenants')
      .select(['id', 'slug', 'status', 'revision', 'deleted'])
      .where('id', '=', tenantId)
      .forUpdate()
      .executeTakeFirst();
    return this.liveTenant(tenant);
  }

  private async readTenant(tenantId: string) {
    const tenant = await this.deps.db
      .selectFrom('tenants')
      .select(['id', 'slug', 'status', 'revision', 'deleted'])
      .where('id', '=', tenantId)
      .executeTakeFirst();
    return this.liveTenant(tenant);
  }

  private liveTenant<T extends { slug: string | null; deleted: boolean }>(tenant: T | undefined) {
    if (!tenant) throw new ApiError('not_found', 'no such showcase');
    if (tenant.deleted || tenant.slug === null)
      throw new ApiError('tenant_deleted', 'the showcase was deleted');
    return { ...tenant, slug: tenant.slug };
  }

  /** The public address of a showcase in the active routing mode. */
  private address(request: Request, slug: string): SiteAddress {
    return siteAddress(this.deps.mode, slug, {
      domain: this.deps.baseDomain,
      origin: originOf(request),
    });
  }

  /**
   * Makes sure each image is stored and registered for the showcase. One that is not registered
   * yet is looked up in storage; one that is not there either is reported by name.
   */
  private async registerAssets(trx: Trx, tenantId: string, refs: AssetRef[]): Promise<void> {
    if (refs.length === 0) return;
    const known = await trx
      .selectFrom('assets')
      .select(['sha256', 'ext'])
      .where('tenant_id', '=', tenantId)
      .where(
        'sha256',
        'in',
        refs.map((ref) => ref.sha256),
      )
      .execute();
    const registered = new Set(known.map(assetName));
    const unknown = refs.filter((ref) => !registered.has(assetName(ref)));
    if (unknown.length === 0) return;
    const heads = await Promise.all(
      unknown.map((ref) => this.deps.assets.head(tenantId, assetName(ref))),
    );
    const missing = unknown.filter((_, index) => heads[index] === null).map(assetName);
    if (missing.length > 0)
      throw new ApiError('missing_assets', `${missing.length} image(s) are not stored`, {
        missing,
      });
    await trx
      .insertInto('assets')
      .values(
        unknown.map((ref, index) => ({
          tenant_id: tenantId,
          sha256: ref.sha256,
          ext: ref.ext,
          bytes: Math.max(1, heads[index]!.bytes),
        })),
      )
      .onConflict((oc) => oc.doNothing())
      .execute();
  }

  /**
   * Deletes the images of a showcase that no entry and no logo shows any more: the objects first,
   * then their rows, so a failure leaves rows to try again with and never a row without an object
   * that something still shows.
   */
  private async collectGarbage(tenantId: string): Promise<number> {
    return this.deps.db.transaction().execute(async (trx) => {
      await trx
        .selectFrom('tenants')
        .select('id')
        .where('id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();
      const orphans = await trx
        .selectFrom('assets as a')
        .select(['a.sha256', 'a.ext'])
        .where('a.tenant_id', '=', tenantId)
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom('item_assets as ia')
                .select('ia.item_key')
                .whereRef('ia.tenant_id', '=', 'a.tenant_id')
                .whereRef('ia.sha256', '=', 'a.sha256')
                .whereRef('ia.ext', '=', 'a.ext'),
            ),
          ),
        )
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom('site_configs as c')
                .select('c.channel')
                .whereRef('c.tenant_id', '=', 'a.tenant_id')
                .where(sql<boolean>`c.site -> 'logo' ->> 'sha256' = a.sha256`)
                .where(sql<boolean>`c.site -> 'logo' ->> 'ext' = a.ext`),
            ),
          ),
        )
        .execute();
      if (orphans.length === 0) return 0;
      await this.deps.assets.delete(tenantId, orphans.map(assetName));
      await trx
        .deleteFrom('assets')
        .where('tenant_id', '=', tenantId)
        .where(
          sql<boolean>`(sha256, ext) in (${sql.join(
            orphans.map((orphan) => sql`(${orphan.sha256}, ${orphan.ext})`),
          )})`,
        )
        .execute();
      return orphans.length;
    });
  }

  /** `GET /v1/platform` */
  platform(request: Request): Promise<Response> {
    return this.handle(request, async () => {
      const body: PlatformResponse = {
        baseDomain: this.deps.baseDomain ?? new URL(originOf(request)).host,
        routing: this.deps.mode,
        contract: { ...CONTRACT_RANGE },
        archetypes: [...ARCHETYPES],
        mediaBaseUrl: this.deps.mediaBaseUrl,
        assetUpload: this.deps.assets.upload,
      };
      return jsonResponse(body);
    });
  }

  /** `PUT /v1/tenants/{tenantId}` */
  putTenant(request: Request, params: { tenantId: string }): Promise<Response> {
    return this.handle(request, async () => {
      const tenantId = this.tenantIdOf(params.tenantId);
      const schemas = this.schemas(request);
      const raw = await readJson(request, SMALL_BODY);
      const asked = (raw as { slug?: unknown } | null)?.slug;
      if (typeof asked === 'string' && slugProblem(asked) === 'reserved')
        throw new ApiError('slug_reserved', `"${asked}" is a reserved name`);
      const body = parseWith(schemas.tenantPut, raw);

      const previousSlug = await this.deps.db.transaction().execute(async (trx) => {
        // The row may not exist yet, so the lock is on the id and not on the row.
        await sql`select pg_advisory_xact_lock(hashtextextended(${tenantId}, 0))`.execute(trx);
        const stored = await trx
          .selectFrom('tenants')
          .select(['slug', 'status', 'revision', 'deleted'])
          .where('id', '=', tenantId)
          .forUpdate()
          .executeTakeFirst();
        const decision = decidePut(
          stored ? { revision: stored.revision, deleted: stored.deleted } : null,
          body.revision,
          stored?.slug === body.slug && stored.status === body.status,
        );
        if (decision.outcome === 'conflict') throw conflict(decision, 'the showcase');
        if (decision.outcome === 'apply') {
          try {
            await trx
              .insertInto('tenants')
              .values({
                id: tenantId,
                slug: body.slug,
                status: body.status,
                revision: body.revision,
                deleted: false,
                updated_at: this.now(),
              })
              .onConflict((oc) =>
                oc.column('id').doUpdateSet({
                  slug: body.slug,
                  status: body.status,
                  revision: body.revision,
                  deleted: false,
                  updated_at: this.now(),
                }),
              )
              .execute();
          } catch (error) {
            if (sqlState(error) === '23505')
              throw new ApiError('slug_taken', `"${body.slug}" belongs to another showcase`);
            throw error;
          }
        }
        return stored?.slug ?? null;
      });

      const tags = [tenantTag(tenantId), hostTag(body.slug)];
      if (previousSlug && previousSlug !== body.slug) tags.push(hostTag(previousSlug));
      await this.expire(tags);
      return jsonResponse({
        tenantId,
        slug: body.slug,
        status: body.status,
        revision: body.revision,
        url: siteUrl(this.address(request, body.slug), '/'),
      });
    });
  }

  /** `DELETE /v1/tenants/{tenantId}?revision=N` */
  deleteTenant(request: Request, params: { tenantId: string }): Promise<Response> {
    return this.handle(request, async () => {
      const tenantId = this.tenantIdOf(params.tenantId);
      this.schemas(request);
      const revision = revisionOf(request);

      const previousSlug = await this.deps.db.transaction().execute(async (trx) => {
        await sql`select pg_advisory_xact_lock(hashtextextended(${tenantId}, 0))`.execute(trx);
        const stored = await trx
          .selectFrom('tenants')
          .select(['slug', 'revision', 'deleted'])
          .where('id', '=', tenantId)
          .forUpdate()
          .executeTakeFirst();
        const decision = decideDelete(
          stored ? { revision: stored.revision, deleted: stored.deleted } : null,
          revision,
        );
        if (decision.outcome === 'conflict') throw conflict(decision, 'the showcase');
        // The tombstone first: from here on the host is unmapped for anyone who can see this row.
        await trx
          .insertInto('tenants')
          .values({
            id: tenantId,
            slug: null,
            status: 'archived',
            revision,
            deleted: true,
            updated_at: this.now(),
          })
          .onConflict((oc) =>
            oc.column('id').doUpdateSet({
              slug: null,
              status: 'archived',
              revision,
              deleted: true,
              updated_at: this.now(),
            }),
          )
          .execute();
        // A replay purges again: whatever an interrupted first attempt left is removed now.
        const objects = await trx
          .selectFrom('assets')
          .select(['sha256', 'ext'])
          .where('tenant_id', '=', tenantId)
          .execute();
        if (objects.length > 0) await this.deps.assets.delete(tenantId, objects.map(assetName));
        await trx.deleteFrom('item_assets').where('tenant_id', '=', tenantId).execute();
        await trx.deleteFrom('items').where('tenant_id', '=', tenantId).execute();
        await trx.deleteFrom('assets').where('tenant_id', '=', tenantId).execute();
        await trx.deleteFrom('site_configs').where('tenant_id', '=', tenantId).execute();
        return stored?.slug ?? null;
      });

      const tags = [tenantTag(tenantId), listsTag(tenantId)];
      if (previousSlug) tags.push(hostTag(previousSlug));
      await this.expire(tags);
      return jsonResponse({ tenantId, deleted: true });
    });
  }

  /** `PUT /v1/tenants/{tenantId}/config` */
  putConfig(request: Request, params: { tenantId: string }): Promise<Response> {
    return this.handle(request, async () => {
      const tenantId = this.tenantIdOf(params.tenantId);
      const schemas = this.schemas(request);
      const body = parseWith(schemas.configPut, await readJson(request, CONFIG_BODY));
      const issues = siteIssues(body.site);
      if (issues.length > 0)
        throw new ApiError(
          'invalid_request',
          issues
            .slice(0, 5)
            .map((issue) => `${issue.path}: ${issue.message}`)
            .join('; '),
        );
      const contentHash = sha256Of(canonicalJson(body.site));

      const applied = await this.deps.db.transaction().execute(async (trx) => {
        await this.lockTenant(trx, tenantId);
        const stored = await trx
          .selectFrom('site_configs')
          .select(['revision', 'content_hash'])
          .where('tenant_id', '=', tenantId)
          .where('channel', '=', body.channel)
          .executeTakeFirst();
        const decision = decidePut(
          stored ? { revision: stored.revision, deleted: false } : null,
          body.revision,
          stored?.content_hash === contentHash,
        );
        if (decision.outcome === 'conflict') throw conflict(decision, `the ${body.channel} config`);
        if (decision.outcome === 'replay') return false;
        if (body.site.logo) await this.registerAssets(trx, tenantId, [body.site.logo]);
        const row = {
          revision: body.revision,
          site: json(body.site),
          content_hash: contentHash,
          updated_at: this.now(),
        };
        await trx
          .insertInto('site_configs')
          .values({ tenant_id: tenantId, channel: body.channel, ...row })
          .onConflict((oc) => oc.columns(['tenant_id', 'channel']).doUpdateSet(row))
          .execute();
        return true;
      });

      // A replaced logo is no longer shown by anything.
      if (applied) await this.collectGarbage(tenantId).catch(logGarbageFailure);
      await this.expire([tenantTag(tenantId)]);
      return jsonResponse({ channel: body.channel, revision: body.revision });
    });
  }

  /** `POST /v1/tenants/{tenantId}/preview-links` */
  previewLink(request: Request, params: { tenantId: string }): Promise<Response> {
    return this.handle(request, async () => {
      const tenantId = this.tenantIdOf(params.tenantId);
      this.schemas(request);
      const tenant = await this.readTenant(tenantId);
      const secret = this.deps.previewSecret;
      if (!secret) throw new Error('PREVIEW_SIGNING_SECRET is not set');
      const expiresAt = new Date(this.now().getTime() + PREVIEW_TTL_MS);
      const token = mintPreviewToken(secret, tenantId, expiresAt);
      return jsonResponse({
        url: `${siteUrl(this.address(request, tenant.slug), '/')}?${PREVIEW_PARAM}=${token}`,
        expiresAt: expiresAt.toISOString(),
      });
    });
  }

  /** `POST /v1/tenants/{tenantId}/assets/missing` */
  assetsMissing(request: Request, params: { tenantId: string }): Promise<Response> {
    return this.handle(request, async () => {
      const tenantId = this.tenantIdOf(params.tenantId);
      const schemas = this.schemas(request);
      const body = parseWith(schemas.assetsMissing, await readJson(request, CONFIG_BODY));
      await this.readTenant(tenantId);
      const known = await this.deps.db
        .selectFrom('assets')
        .select(['sha256', 'ext'])
        .where('tenant_id', '=', tenantId)
        .where(
          'sha256',
          'in',
          body.assets.map((asset) => asset.sha256),
        )
        .execute();
      const registered = new Set(known.map(assetName));
      const wanted = new Map(body.assets.map((asset) => [assetName(asset), asset]));
      const api = `${originOf(request)}${this.deps.mode === 'path' ? PATH_API_PREFIX : ''}`;
      const missing = await Promise.all(
        [...wanted.values()]
          .filter((asset) => !registered.has(assetName(asset)))
          .map(async (asset) => {
            const { sha256, ext } = asset;
            const presigned = await this.deps.assets.presign?.(tenantId, asset);
            if (presigned)
              return {
                sha256,
                ext,
                via: 'presigned' as const,
                uploadUrl: presigned.url,
                headers: presigned.headers,
                expiresAt: presigned.expiresAt.toISOString(),
              };
            return {
              sha256,
              ext,
              via: 'proxy' as const,
              uploadUrl: `${api}/v1/tenants/${tenantId}/assets/${assetName(asset)}`,
              headers: { 'content-type': contentTypeOf(ext) },
              expiresAt: null,
            };
          }),
      );
      return jsonResponse({ missing });
    });
  }

  /** `PUT /v1/tenants/{tenantId}/assets/{sha256}.{ext}` */
  putAsset(request: Request, params: { tenantId: string; name: string }): Promise<Response> {
    return this.handle(request, async () => {
      const tenantId = this.tenantIdOf(params.tenantId);
      this.schemas(request);
      const asset = parseAssetName(params.name);
      if (!asset) throw new ApiError('invalid_request', 'the name must be <sha256>.<webp|jpg|png>');
      const contentType = contentTypeOf(asset.ext);
      const given = (request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
      if (given !== contentType)
        throw new ApiError('asset_invalid', `a .${asset.ext} must be sent as ${contentType}`);
      await this.readTenant(tenantId);
      const bytes = await readBody(request, MAX_ASSET_BYTES);
      if (bytes.byteLength === 0) throw new ApiError('asset_invalid', 'the body is empty');
      if (createHash('sha256').update(bytes).digest('hex') !== asset.sha256)
        throw new ApiError('asset_invalid', 'the bytes do not have the SHA-256 in the name');
      if (!matchesMagic(asset.ext, bytes))
        throw new ApiError('asset_invalid', `the bytes are not a ${asset.ext} image`);
      await this.deps.assets.put(tenantId, params.name, bytes, contentType);
      return jsonResponse({ ...asset, bytes: bytes.byteLength });
    });
  }

  /** `PUT /v1/tenants/{tenantId}/items/{itemKey}` */
  putItem(request: Request, params: { tenantId: string; itemKey: string }): Promise<Response> {
    return this.handle(request, async () => {
      const tenantId = this.tenantIdOf(params.tenantId);
      const schemas = this.schemas(request);
      const { item, payloadHash } = parseWith(
        schemas.itemPut,
        await readJson(request, MAX_ITEM_BYTES),
      );
      if (item.key !== params.itemKey)
        throw new ApiError('invalid_request', 'item.key differs from the key in the path');
      const refs = itemAssets(item);

      const { slug, applied } = await this.deps.db.transaction().execute(async (trx) => {
        const tenant = await this.lockTenant(trx, tenantId);
        const stored = await trx
          .selectFrom('items')
          .select(['revision', 'deleted', 'payload_hash'])
          .where('tenant_id', '=', tenantId)
          .where('key', '=', item.key)
          .executeTakeFirst();
        const decision = decidePut(
          stored ?? null,
          item.revision,
          stored?.payload_hash === payloadHash,
        );
        if (decision.outcome === 'conflict') throw conflict(decision, 'the entry');
        if (decision.outcome === 'replay') return { slug: tenant.slug, applied: false };

        await this.registerAssets(trx, tenantId, refs);
        const secondary = [item.dek, ...item.tags].join(' ');
        const search = sql`setweight(to_tsvector('simple', ${item.title}), 'A') ||
          setweight(to_tsvector('simple', ${secondary}), 'B') ||
          setweight(to_tsvector('simple', ${item.searchText.slice(0, SEARCH_TEXT_MAX)}), 'C')`;
        const row = {
          revision: item.revision,
          deleted: false,
          payload_hash: payloadHash,
          payload: json(item),
          slug: item.slug,
          track_id: item.trackId,
          featured: item.featured,
          published_at: new Date(item.publishedAt),
          card: json(cardOfItem(item)),
          search,
          updated_at: this.now(),
        };
        await trx
          .insertInto('items')
          .values({ tenant_id: tenantId, key: item.key, ...row })
          .onConflict((oc) => oc.columns(['tenant_id', 'key']).doUpdateSet(row))
          .execute();
        await trx
          .deleteFrom('item_assets')
          .where('tenant_id', '=', tenantId)
          .where('item_key', '=', item.key)
          .execute();
        if (refs.length > 0)
          await trx
            .insertInto('item_assets')
            .values(
              refs.map((ref) => ({
                tenant_id: tenantId,
                item_key: item.key,
                sha256: ref.sha256,
                ext: ref.ext,
              })),
            )
            .execute();
        return { slug: tenant.slug, applied: true };
      });

      // Images the entry showed before this revision and nothing shows now.
      if (applied) await this.collectGarbage(tenantId).catch(logGarbageFailure);
      await this.expire([listsTag(tenantId), itemTag(tenantId, item.key)]);
      return jsonResponse({
        key: item.key,
        revision: item.revision,
        applied,
        url: siteUrl(this.address(request, slug), entryPath(item)),
      });
    });
  }

  /** `DELETE /v1/tenants/{tenantId}/items/{itemKey}?revision=N` */
  deleteItem(request: Request, params: { tenantId: string; itemKey: string }): Promise<Response> {
    return this.handle(request, async () => {
      const tenantId = this.tenantIdOf(params.tenantId);
      this.schemas(request);
      const key = params.itemKey;
      if (!ITEM_KEY_PATTERN.test(key))
        throw new ApiError('invalid_request', 'the key must be 16 lowercase hex digits');
      const revision = revisionOf(request);

      await this.deps.db.transaction().execute(async (trx) => {
        await this.lockTenant(trx, tenantId);
        const stored = await trx
          .selectFrom('items')
          .select(['revision', 'deleted'])
          .where('tenant_id', '=', tenantId)
          .where('key', '=', key)
          .executeTakeFirst();
        const decision = decideDelete(stored ?? null, revision);
        if (decision.outcome === 'conflict') throw conflict(decision, 'the entry');
        if (decision.outcome === 'replay') return;
        await trx
          .deleteFrom('item_assets')
          .where('tenant_id', '=', tenantId)
          .where('item_key', '=', key)
          .execute();
        // The tombstone keeps the revision, also for a key never seen: an older `PUT` that
        // arrives late must not bring the entry back.
        const row = {
          revision,
          deleted: true,
          payload_hash: null,
          payload: sql`null`,
          slug: null,
          track_id: null,
          featured: false,
          published_at: null,
          card: sql`null`,
          search: sql`null`,
          updated_at: this.now(),
        };
        await trx
          .insertInto('items')
          .values({ tenant_id: tenantId, key, ...row })
          .onConflict((oc) => oc.columns(['tenant_id', 'key']).doUpdateSet(row))
          .execute();
      });

      // Also on a replay: a first attempt that failed here is finished by the retry. A failure is
      // an error to the publisher, which sends the `DELETE` again.
      await this.collectGarbage(tenantId);
      await this.expire([listsTag(tenantId), itemTag(tenantId, key)]);
      return jsonResponse({ key, revision, deleted: true });
    });
  }

  /** `GET /v1/tenants/{tenantId}/state?cursor=…` */
  state(request: Request, params: { tenantId: string }): Promise<Response> {
    return this.handle(request, async () => {
      const tenantId = this.tenantIdOf(params.tenantId);
      this.schemas(request);
      const cursor = new URL(request.url).searchParams.get('cursor');
      if (cursor !== null && !ITEM_KEY_PATTERN.test(cursor))
        throw new ApiError('invalid_request', 'the cursor is not one this API gave out');
      const tenant = await this.readTenant(tenantId);
      const [configs, rows] = await Promise.all([
        this.deps.db
          .selectFrom('site_configs')
          .select(['channel', 'revision'])
          .where('tenant_id', '=', tenantId)
          .execute(),
        this.deps.db
          .selectFrom('items')
          .select(['key', 'revision', 'deleted', 'payload_hash'])
          .where('tenant_id', '=', tenantId)
          .$if(cursor !== null, (query) => query.where('key', '>', cursor!))
          .orderBy('key')
          .limit(STATE_PAGE + 1)
          .execute(),
      ]);
      const page = rows.slice(0, STATE_PAGE);
      const revisionOfChannel = (channel: string) =>
        configs.find((config) => config.channel === channel)?.revision ?? null;
      const body: TenantStateResponse = {
        tenant: {
          slug: tenant.slug,
          status: tenant.status,
          revision: tenant.revision,
          liveConfigRevision: revisionOfChannel('live'),
          previewConfigRevision: revisionOfChannel('preview'),
        },
        items: page.map((row) => ({
          key: row.key,
          revision: row.revision,
          deleted: row.deleted,
          payloadHash: row.payload_hash,
        })),
        nextCursor: rows.length > STATE_PAGE ? page.at(-1)!.key : null,
      };
      return jsonResponse(body);
    });
  }
}

function logGarbageFailure(error: unknown): void {
  // The rows of the unreferenced images stay, so the next write to the showcase tries again.
  console.error('ingest: deleting unreferenced images failed', error);
}

/** The origin the publisher called, to hand it back an upload address on the same one. */
function originOf(request: Request): string {
  const url = new URL(request.url);
  const host = request.headers.get('host') ?? url.host;
  const forwarded = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
  const protocol =
    forwarded === 'http' || forwarded === 'https' ? forwarded : url.protocol.slice(0, -1);
  return `${protocol}://${host}`;
}

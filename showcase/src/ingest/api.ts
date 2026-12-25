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
import { proxyHostSecret } from '@/env';
import { PREVIEW_PARAM, PREVIEW_TTL_MS, mintPreviewToken } from '@/preview/token';
import { resolveHost } from '@/routing/host';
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

  /** The names among `refs` that are registered for the showcase. */
  private async registeredAmong(
    db: Db | Trx,
    tenantId: string,
    refs: { sha256: string }[],
  ): Promise<Set<string>> {
    const rows = await db
      .selectFrom('assets')
      .select(['sha256', 'ext'])
      .where('tenant_id', '=', tenantId)
      .where(
        'sha256',
        'in',
        refs.map((ref) => ref.sha256),
      )
      .execute();
    return new Set(rows.map(assetName));
  }

  /**
   * Asks storage about the images that are not registered yet. This runs before the write's
   * transaction, so no row is locked while storage answers. A failure is kept and not thrown:
   * the write may turn out to be a replay or a conflict, which never needed the answer.
   */
  private async probeAssets(tenantId: string, refs: AssetRef[]): Promise<AssetProbe> {
    const stored = new Map<string, number>();
    if (refs.length === 0) return { stored };
    try {
      const registered = await this.registeredAmong(this.deps.db, tenantId, refs);
      const unknown = refs.filter((ref) => !registered.has(assetName(ref)));
      const heads = await Promise.all(
        unknown.map((ref) => this.deps.assets.head(tenantId, assetName(ref))),
      );
      for (const [index, head] of heads.entries())
        if (head) stored.set(assetName(unknown[index]!), head.bytes);
      return { stored };
    } catch (failure) {
      return { stored, failure };
    }
  }

  /**
   * Makes sure each image is registered for the showcase, inside the write's transaction. It asks
   * only the database: an image without a row counts as stored when `probe` saw it in storage, and
   * is reported by name otherwise. That covers an image whose row was collected between the probe
   * and the lock, because its object went with the row. What it cannot see is an image that had
   * no row at the probe and was registered and collected again by other writes before the lock.
   */
  private async registerAssets(
    trx: Trx,
    tenantId: string,
    refs: AssetRef[],
    probe: AssetProbe,
  ): Promise<void> {
    if (refs.length === 0) return;
    const registered = await this.registeredAmong(trx, tenantId, refs);
    const unknown = refs.filter((ref) => !registered.has(assetName(ref)));
    if (unknown.length === 0) return;
    const missing = unknown.filter((ref) => !probe.stored.has(assetName(ref))).map(assetName);
    if (missing.length > 0) {
      if (probe.failure !== undefined) throw probe.failure;
      throw new ApiError('missing_assets', `${missing.length} image(s) are not stored`, {
        missing,
      });
    }
    await trx
      .insertInto('assets')
      .values(
        unknown.map((ref) => ({
          tenant_id: tenantId,
          sha256: ref.sha256,
          ext: ref.ext,
          bytes: Math.max(1, probe.stored.get(assetName(ref))!),
        })),
      )
      .onConflict((oc) => oc.doNothing())
      .execute();
  }

  /**
   * Deletes the images of a showcase that no entry and no logo shows any more: the objects first,
   * then their rows, so a failure leaves rows to try again with and never a row without an object
   * that something still shows. The showcase stays locked while storage deletes: a write that
   * came in between could otherwise register an image that is about to go.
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
        .where(sql<boolean>`(sha256, ext) in (${assetTuples(orphans)})`)
        .execute();
      return orphans.length;
    });
  }

  /**
   * Garbage collection after a withdrawal. The withdrawal is committed and no page shows it any
   * more by the time this runs, so a storage failure is logged and never undoes either: the rows
   * of the images stay, and the next collection for the showcase (a replay of the `DELETE`
   * included) deletes them.
   */
  private async collectAfterWithdrawal(tenantId: string): Promise<void> {
    await this.collectGarbage(tenantId).catch(logGarbageFailure);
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
        // The tombstone: once this commits the host is unmapped for anyone who can see the row.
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
        // The rows of its images stay until storage has deleted the objects (see below).
        await trx.deleteFrom('item_assets').where('tenant_id', '=', tenantId).execute();
        await trx.deleteFrom('items').where('tenant_id', '=', tenantId).execute();
        await trx.deleteFrom('site_configs').where('tenant_id', '=', tenantId).execute();
        return stored?.slug ?? null;
      });

      const tags = [tenantTag(tenantId), listsTag(tenantId)];
      if (previousSlug) tags.push(hostTag(previousSlug));
      await this.expire(tags);
      // Nothing shows an image of the showcase now, so every one of them is collected. Also on a
      // replay: whatever an earlier attempt left in storage is removed now.
      await this.collectAfterWithdrawal(tenantId);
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
      const logo = body.site.logo;
      const probe = await this.probeAssets(tenantId, logo ? [logo] : []);

      const logoFreed = await this.deps.db.transaction().execute(async (trx) => {
        await this.lockTenant(trx, tenantId);
        const stored = await trx
          .selectFrom('site_configs')
          .select(['revision', 'content_hash', sql<AssetRef | null>`site -> 'logo'`.as('logo')])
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
        if (logo) await this.registerAssets(trx, tenantId, [logo], probe);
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
        return stored?.logo ? !logo || assetName(stored.logo) !== assetName(logo) : false;
      });

      // The logo this config replaced or dropped may be shown by nothing any more.
      if (logoFreed) await this.collectGarbage(tenantId).catch(logGarbageFailure);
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
      const registered = await this.registeredAmong(this.deps.db, tenantId, body.assets);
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
      const probe = await this.probeAssets(tenantId, refs);

      const { slug, applied, freed } = await this.deps.db.transaction().execute(async (trx) => {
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
        if (decision.outcome === 'replay')
          return { slug: tenant.slug, applied: false, freed: false };

        await this.registerAssets(trx, tenantId, refs, probe);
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
        // Only the rows of images the entry no longer shows are deleted, so their count says
        // whether anything may have lost its last use.
        const dropped = await trx
          .deleteFrom('item_assets')
          .where('tenant_id', '=', tenantId)
          .where('item_key', '=', item.key)
          .$if(refs.length > 0, (query) =>
            query.where(sql<boolean>`(sha256, ext) not in (${assetTuples(refs)})`),
          )
          .executeTakeFirst();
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
            .onConflict((oc) => oc.doNothing())
            .execute();
        return { slug: tenant.slug, applied: true, freed: dropped.numDeletedRows > 0n };
      });

      // Images the entry showed before this revision and nothing shows now.
      if (freed) await this.collectGarbage(tenantId).catch(logGarbageFailure);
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

      await this.expire([listsTag(tenantId), itemTag(tenantId, key)]);
      // Also on a replay: images an earlier attempt left in storage are removed by the retry.
      await this.collectAfterWithdrawal(tenantId);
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

/** What storage holds of the images a write names that were not registered when it arrived. */
interface AssetProbe {
  /** Name to size in bytes, for each of them that is stored. */
  stored: Map<string, number>;
  /** Why the others could not be asked about, when asking failed. */
  failure?: unknown;
}

/** `(sha256, ext)` pairs as the right-hand side of an SQL `in`. */
const assetTuples = (refs: { sha256: string; ext: string }[]) =>
  sql.join(refs.map((ref) => sql`(${ref.sha256}, ${ref.ext})`));

function logGarbageFailure(error: unknown): void {
  // The rows of the unreferenced images stay, so the next collection for the showcase tries again.
  console.error('ingest: deleting unreferenced images failed', error);
}

/** The origin the publisher called, to hand it back an upload address on the same one. */
function originOf(request: Request): string {
  const url = new URL(request.url);
  const host = resolveHost(request.headers, proxyHostSecret()) ?? url.host;
  const forwarded = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
  const protocol =
    forwarded === 'http' || forwarded === 'https' ? forwarded : url.protocol.slice(0, -1);
  return `${protocol}://${host}`;
}

import { createHash } from 'node:crypto';
import { AwsClient } from 'aws4fetch';
import type { AssetExt } from '@tldr-feed/showcase-contract';
import { required } from '@/env';
import {
  type AssetStore,
  OBJECT_CACHE_CONTROL,
  type PresignedUpload,
  contentTypeOf,
  objectKey,
} from './store';

const PRESIGN_SECONDS = 600;
const DELETE_BATCH = 1000;

const xmlEscape = (text: string) => text.replace(/[<>&'"]/g, (char) => `&#${char.charCodeAt(0)};`);

/** Cloudflare R2 through its S3 API. */
export class R2AssetStore implements AssetStore {
  readonly kind = 'r2' as const;
  readonly upload = 'presigned' as const;
  private readonly client: AwsClient;
  private readonly bucketUrl: string;

  constructor(
    options: { accountId: string; bucket: string; accessKeyId: string; secretAccessKey: string },
    private readonly now: () => Date = () => new Date(),
  ) {
    this.client = new AwsClient({
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
      service: 's3',
      region: 'auto',
    });
    this.bucketUrl = `https://${options.accountId}.r2.cloudflarestorage.com/${options.bucket}`;
  }

  static fromEnv(): R2AssetStore {
    return new R2AssetStore({
      accountId: required('R2_ACCOUNT_ID'),
      bucket: required('R2_BUCKET'),
      accessKeyId: required('R2_ACCESS_KEY_ID'),
      secretAccessKey: required('R2_SECRET_ACCESS_KEY'),
    });
  }

  private url(tenantId: string, name: string): string {
    return `${this.bucketUrl}/${objectKey(tenantId, name)}`;
  }

  /**
   * A `PUT` URL whose signature covers the length, the type and the SHA-256 of the body: storage
   * refuses any other bytes, so the object under a content hash can only be that content. It
   * covers `Cache-Control` too, which storage keeps with the object and serves it with.
   */
  async presign(
    tenantId: string,
    asset: { sha256: string; ext: AssetExt; bytes: number },
  ): Promise<PresignedUpload> {
    const headers = {
      'cache-control': OBJECT_CACHE_CONTROL,
      'content-length': String(asset.bytes),
      'content-type': contentTypeOf(asset.ext),
      'x-amz-checksum-sha256': Buffer.from(asset.sha256, 'hex').toString('base64'),
    };
    const issued = this.now();
    const url = new URL(this.url(tenantId, `${asset.sha256}.${asset.ext}`));
    url.searchParams.set('X-Amz-Expires', String(PRESIGN_SECONDS));
    const signed = await this.client.sign(url.toString(), {
      method: 'PUT',
      headers,
      aws: {
        signQuery: true,
        allHeaders: true,
        datetime: issued.toISOString().replace(/[:-]|\.\d{3}/g, ''),
      },
    });
    return {
      url: signed.url,
      headers,
      expiresAt: new Date(issued.getTime() + PRESIGN_SECONDS * 1000),
    };
  }

  async put(tenantId: string, name: string, bytes: Uint8Array, contentType: string) {
    const response = await this.client.fetch(this.url(tenantId, name), {
      method: 'PUT',
      headers: {
        'cache-control': OBJECT_CACHE_CONTROL,
        'content-type': contentType,
        'x-amz-checksum-sha256': createHash('sha256').update(bytes).digest('base64'),
      },
      body: bytes as BodyInit,
    });
    if (!response.ok) throw new Error(`R2 PutObject answered ${response.status}`);
  }

  async head(tenantId: string, name: string) {
    const response = await this.client.fetch(this.url(tenantId, name), { method: 'HEAD' });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`R2 HeadObject answered ${response.status}`);
    return { bytes: Number(response.headers.get('content-length') ?? 0) };
  }

  async delete(tenantId: string, names: string[]) {
    for (let at = 0; at < names.length; at += DELETE_BATCH) {
      const keys = names.slice(at, at + DELETE_BATCH).map((name) => objectKey(tenantId, name));
      const body = `<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet>${keys
        .map((key) => `<Object><Key>${xmlEscape(key)}</Key></Object>`)
        .join('')}</Delete>`;
      const response = await this.client.fetch(`${this.bucketUrl}?delete`, {
        method: 'POST',
        headers: {
          'content-type': 'application/xml',
          'content-md5': createHash('md5').update(body).digest('base64'),
        },
        body,
      });
      const text = await response.text();
      if (!response.ok || text.includes('<Error>'))
        throw new Error(`R2 DeleteObjects answered ${response.status}`);
    }
  }
}

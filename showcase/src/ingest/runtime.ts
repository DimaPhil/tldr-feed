import { assetStore } from '@/assets';
import { expireTags } from '@/cache/invalidate';
import { db } from '@/db/client';
import { ingestKeyDigests, mediaBaseUrl, previewSecret, routingMode, servingHost } from '@/env';
import { IngestApi } from './api';

/** The ingest API wired to this deployment. Everything is read when a request needs it. */
export function ingest(): IngestApi {
  return new IngestApi({
    get db() {
      return db();
    },
    get assets() {
      return assetStore();
    },
    expireTags,
    mode: routingMode(),
    baseDomain: servingHost(),
    mediaBaseUrl: mediaBaseUrl(),
    keyDigests: ingestKeyDigests(),
    previewSecret: previewSecret(),
  });
}

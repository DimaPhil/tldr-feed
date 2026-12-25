import { revalidateTag } from 'next/cache';
import { workAsyncStorage } from 'next/dist/server/app-render/work-async-storage.external';
import { executeRevalidates } from 'next/dist/server/revalidation-utils';

/**
 * Expires cache tags now: nothing stale is served after this resolves, and it rejects when the
 * cache could not be told.
 *
 * `revalidateTag` only queues the expiry; Next.js sends it after the handler has answered. A
 * withdrawal must not answer before the page is gone, so the queue is flushed here with the
 * function Next.js itself runs later (which then finds nothing new to do, or repeats a harmless
 * expiry). Those two imports are internal to Next.js: `next` is pinned to an exact version, and
 * the smoke test (`README.md`) fails if a withdrawn page is still served after the `DELETE`.
 */
export async function expireTags(tags: string[]): Promise<void> {
  for (const tag of new Set(tags)) revalidateTag(tag, { expire: 0 });
  const store = workAsyncStorage.getStore();
  if (!store) throw new Error('tags can only be expired while handling a request');
  await executeRevalidates(store);
}

/** The source whose channels are collections of saved links. */
export const COLLECTION_SOURCE = 'web';
/** External id of the collection that holds links saved outside a named one. */
export const UNSORTED = 'unsorted';

export function isUnsorted(channel: { provider: string; externalId: string }): boolean {
  return channel.provider === COLLECTION_SOURCE && channel.externalId === UNSORTED;
}

const CHANNEL_WIDTH = 24;

const oneLine = (text) =>
  String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
const fit = (text, width) =>
  text.length > width ? `${text.slice(0, width - 1)}…` : text.padEnd(width);

/** `2026-12-05 14:30` in UTC. */
const when = (iso) => new Date(iso).toISOString().slice(0, 16).replace('T', ' ');

/** One line per post: id, published (UTC), channel, title. */
export function formatPosts(posts) {
  if (posts.length === 0) return 'No posts.';
  const idWidth = Math.max(...posts.map((post) => String(post.id).length));
  const channelWidth = Math.min(
    CHANNEL_WIDTH,
    Math.max(...posts.map((post) => oneLine(post.channel.title).length)),
  );
  return posts
    .map((post) =>
      [
        String(post.id).padStart(idWidth),
        when(post.publishedAt),
        fit(oneLine(post.channel.title), channelWidth),
        oneLine(post.title),
      ].join('  '),
    )
    .join('\n');
}

/** One line per channel: id, source, title, handle, section. */
export function formatChannels(channels) {
  if (channels.length === 0) return 'No channels.';
  const idWidth = Math.max(...channels.map((channel) => String(channel.id).length));
  const providerWidth = Math.max(...channels.map((channel) => channel.provider.length));
  return channels
    .map((channel) =>
      [
        String(channel.id).padStart(idWidth),
        channel.provider.padEnd(providerWidth),
        oneLine(channel.title),
        oneLine(channel.handle),
        channel.section ? `[${oneLine(channel.section)}]` : '',
      ]
        .filter(Boolean)
        .join('  '),
    )
    .join('\n');
}

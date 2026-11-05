/** Rendered as an ISO date; the browser turns it into relative time with a local tooltip. */
export function TimeAgo({ date }: { date: Date | null }) {
  if (!date) return <span class="muted">never</span>;
  const iso = date.toISOString();
  return <time datetime={iso}>{iso.slice(0, 16).replace('T', ' ')}</time>;
}

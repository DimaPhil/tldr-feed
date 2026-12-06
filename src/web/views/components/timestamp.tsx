/** A `[m:ss]` position that plays the YouTube video from there; plain text without a video link. */
export function TimestampLink(props: { watchUrl: string | null; seconds: number; label: string }) {
  const { watchUrl, seconds, label } = props;
  if (!watchUrl) return <>{label}</>;
  return (
    <a
      class="timestamp"
      href={`${watchUrl}&t=${seconds}s`}
      target="_blank"
      rel="noopener"
      aria-label={`Play video at ${label.slice(1, -1)}`}
    >
      {label}
    </a>
  );
}

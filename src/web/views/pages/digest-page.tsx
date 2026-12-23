import type { Child } from 'hono/jsx';
import { citationsOf } from '../../../digest/citations.js';
import type {
  Digest,
  DigestHead,
  DigestImage,
  DigestSection,
  DigestSource,
} from '../../../domain/digest.js';
import { mediaProviderLabel } from '../../../media-ingest/media-providers.js';
import { DigestMarkdown } from '../components/digest-markdown.js';
import { Icon, sourceIcon } from '../components/icon.js';
import { PENDING, href, postUrl } from '../components/post-card.js';
import { Layout } from '../layout.js';

export interface DigestViewProps {
  digest: Digest;
  sources: DigestSource[];
  images: DigestImage[];
  /** The section's digests around and after this one, newest first. */
  history: DigestHead[];
  timeZone: string;
}

export interface OverviewItem {
  section: DigestSection;
  /** The section's newest written digest. */
  digest: Digest | null;
  sources: DigestSource[];
  images: DigestImage[];
  next: Date | null;
}

const digestUrl = (digest: Pick<Digest, 'id'>) => `/digests/${digest.id}`;
const sectionUrl = (section: Pick<DigestSection, 'id'>) => `/digests/sections/${section.id}`;

function formatter(options: Intl.DateTimeFormatOptions) {
  const format = new Intl.DateTimeFormat('en-GB', options);
  return (date: Date) => format.format(date);
}

function dates(timeZone: string) {
  const day = { weekday: 'short', day: 'numeric', month: 'short', timeZone } as const;
  const time = { hour: '2-digit', minute: '2-digit', timeZone } as const;
  return { day: formatter(day), time: formatter(time), full: formatter({ ...day, ...time }) };
}

const isUnread = (digest: DigestHead) => digest.writtenAt !== null && digest.readAt === null;

function Frame(props: {
  title: string;
  sections: DigestSection[];
  /** The section shown; null on the overview. */
  current: DigestSection | null;
  children: Child;
}) {
  const { title, sections, current, children } = props;
  return (
    <Layout title={title} section="digest">
      <div class="page-head">
        <h1>Digests</h1>
        {sections.length > 0 ? (
          <nav class="tabs" aria-label="Sections">
            {sections.length > 1 ? (
              <a href="/digests" aria-current={current ? undefined : 'page'}>
                Overview
              </a>
            ) : null}
            {sections.map((section) => (
              <a
                href={sectionUrl(section)}
                aria-current={section.id === current?.id ? 'page' : undefined}
              >
                {section.name}
                {section.writing ? (
                  <span class="spinner" role="img" aria-label="Writing"></span>
                ) : section.unread ? (
                  <span class="dot on" role="img" aria-label="Unread"></span>
                ) : null}
              </a>
            ))}
          </nav>
        ) : null}
        <span class="spacer"></span>
        <div class="toolbar">
          <a
            class="icon-btn"
            href={current ? `/admin#digest-${current.id}` : '/admin#digests'}
            data-tip={current ? 'Schedule, agent and prompt' : 'Set up digests'}
            aria-label="Digest settings"
          >
            <Icon name="settings" />
          </a>
          {current?.settings ? <CreateButton section={current} /> : null}
        </div>
      </div>
      {children}
    </Layout>
  );
}

function CreateButton({ section }: { section: DigestSection }) {
  return (
    <button
      type="button"
      class="btn"
      hx-post={sectionUrl(section)}
      hx-disabled-elt="this"
      data-tip="Write about what came since the last digest"
    >
      <Icon name="sparkles" />
      New digest
    </button>
  );
}

/** The latest digest of every section in brief. */
export function DigestOverviewPage({ items }: { items: OverviewItem[] }) {
  return (
    <Frame title="Digests" sections={items.map((item) => item.section)} current={null}>
      {items.length === 0 ? (
        <div class="empty-state">
          <Icon name="clock" size={28} />
          <p>
            No digests yet: <a href="/admin#digests">choose sections and times</a>
          </p>
        </div>
      ) : (
        items.map((item) => <OverviewCard {...item} />)
      )}
    </Frame>
  );
}

function OverviewCard({ section, digest, sources, images, next }: OverviewItem) {
  const format = dates(section.settings?.timeZone ?? 'UTC');
  if (!digest)
    return (
      <section class="card digest-card">
        <p class="article-meta">
          <a href={sectionUrl(section)}>{section.name}</a>
          <span>{next ? `First digest ${format.full(next)}` : 'No digest yet'}</span>
        </p>
      </section>
    );
  const image = images[0];
  return (
    <section class="card digest-card">
      <p class="article-meta">
        <a href={sectionUrl(section)}>{section.name}</a>
        <span>{format.full(digest.windowEnd)}</span>
        {isUnread(digest) ? <span class="badge accent">New</span> : null}
      </p>
      <div class={image ? 'brief with-frame' : 'brief'}>
        <div class="digest">
          <h2>
            <a href={digestUrl(digest)}>{digest.title ?? 'Digest'}</a>
          </h2>
          <DigestMarkdown
            lead
            {...markdownProps({ digest, sources, images, history: [] }, format)}
          />
          <a class="read-article" href={digestUrl(digest)}>
            <Icon name="text" size={14} />
            Read the digest
          </a>
        </div>
        {image ? (
          <a class="frame-thumb" href={digestUrl(digest)} tabindex={-1} aria-hidden="true">
            <img
              src={image.path}
              alt=""
              width={image.width}
              height={image.height}
              loading="lazy"
              decoding="async"
            />
          </a>
        ) : null}
      </div>
    </section>
  );
}

function markdownProps(
  props: Pick<DigestViewProps, 'digest' | 'sources' | 'images' | 'history'>,
  format: ReturnType<typeof dates>,
) {
  return {
    content: props.digest.content ?? '',
    sources: new Map(props.sources.map((source) => [source.id, source])),
    images: new Map(props.images.map((image) => [image.ref, image])),
    digests: new Map(props.history.map((item) => [item.id, format.day(item.windowEnd)])),
  };
}

/** A section's digest beside the section's other digests. */
export function DigestPage(
  props: DigestViewProps & {
    sections: DigestSection[];
    section: DigestSection;
    next: Date | null;
  },
) {
  const { sections, section, next, ...view } = props;
  const { digest, history, timeZone } = view;
  const format = dates(timeZone);
  const at = history.findIndex((item) => item.id === digest.id);
  const [newer, older] = [history[at - 1], history[at + 1]];
  return (
    <Frame
      title={digest.title ?? `${section.name}, ${format.full(digest.windowEnd)}`}
      sections={sections}
      current={section}
    >
      <div class="digest-layout">
        <div>
          <DigestView {...view} />
          <nav class="post-nav digest-nav" aria-label="Other digests">
            {newer ? (
              <a href={digestUrl(newer)}>← {format.full(newer.windowEnd)}</a>
            ) : (
              <span></span>
            )}
            {older ? <a href={digestUrl(older)}>{format.full(older.windowEnd)} →</a> : null}
          </nav>
        </div>
        <nav class="digest-list" aria-label={`${section.name} digests`}>
          {next ? (
            <p class="muted" data-tip={timeZone}>
              Next {format.full(next)}
            </p>
          ) : null}
          <ol>
            {history.map((item) => (
              <li>
                <a href={digestUrl(item)} aria-current={item.id === digest.id ? 'page' : undefined}>
                  <span class="digest-date">
                    {format.day(item.windowEnd)}
                    <span class="muted">{format.time(item.windowEnd)}</span>
                    {PENDING.has(item.status) ? (
                      <span class="spinner" role="img" aria-label="Writing"></span>
                    ) : item.status === 'failed' ? (
                      <span class="dot error" role="img" aria-label="Failed"></span>
                    ) : isUnread(item) && item.id !== digest.id ? (
                      <span class="dot on" role="img" aria-label="Unread"></span>
                    ) : null}
                  </span>
                  {item.title ? <span class="digest-headline">{item.title}</span> : null}
                </a>
              </li>
            ))}
          </ol>
        </nav>
      </div>
    </Frame>
  );
}

/** A section that has no digest yet. */
export function DigestSectionEmptyPage(props: {
  sections: DigestSection[];
  section: DigestSection;
  next: Date | null;
}) {
  const { sections, section, next } = props;
  return (
    <Frame title={`${section.name} digests`} sections={sections} current={section}>
      <div class="empty-state">
        <Icon name="clock" size={28} />
        <p>
          {next
            ? `The first digest comes ${dates(section.settings!.timeZone).full(next)}`
            : 'No digest yet'}
        </p>
      </div>
    </Frame>
  );
}

/** One digest with its state and sources; it refreshes itself while it is being written. */
export function DigestView(props: DigestViewProps) {
  const { digest, sources, timeZone } = props;
  const url = digestUrl(digest);
  const pending = PENDING.has(digest.status);
  const polling = pending
    ? {
        'hx-get': `${url}/view`,
        'hx-trigger': `every ${digest.retryAt ? 30 : 3}s [document.visibilityState === 'visible']`,
        'hx-swap': 'outerHTML',
      }
    : {};
  const format = dates(timeZone);
  return (
    <article id="digest-view" class="article digest" data-status={digest.status} {...polling}>
      <div class="post-actions">
        {pending ? (
          <span class="badge running" data-tip={digest.error ?? undefined}>
            <span class="spinner"></span>
            {digest.retryAt ? 'Trying again soon' : 'Writing'}
          </span>
        ) : digest.status === 'failed' ? (
          <span class="badge danger">Failed</span>
        ) : null}
        <span
          class="muted"
          data-tip={
            digest.provider
              ? `Written by ${mediaProviderLabel(digest.provider)} (${digest.model})`
              : undefined
          }
        >
          {format.full(digest.windowEnd)}
        </span>
        <span class="spacer"></span>
        {digest.status === 'running' ? null : (
          <button
            type="button"
            class="btn"
            hx-post={`${url}/rewrite`}
            hx-target="#digest-view"
            hx-swap="outerHTML"
            hx-disabled-elt="this"
            data-tip="Replace this digest, using the current posts, channels and settings"
          >
            <Icon name="refresh" />
            Regenerate
          </button>
        )}
        <button
          type="button"
          class="icon-btn danger"
          hx-delete={url}
          hx-confirm="Delete this digest?"
          data-tip="Delete"
          aria-label="Delete digest"
        >
          <Icon name="trash" />
        </button>
      </div>
      {digest.status === 'failed' && digest.error ? <p class="post-error">{digest.error}</p> : null}
      {digest.title ? <h1>{digest.title}</h1> : null}
      {digest.content ? <DigestMarkdown {...markdownProps(props, format)} /> : null}
      <Sources digest={digest} sources={sources} />
    </article>
  );
}

/** Every post the digest was written from. */
function Sources({ digest, sources }: { digest: Digest; sources: DigestSource[] }) {
  if (sources.length === 0) return null;
  const cited = new Set(
    citationsOf(digest.content ?? '').flatMap((item) => (item.kind === 'post' ? [item.id] : [])),
  );
  return (
    <details class="digest-sources">
      <summary>
        {sources.length} {sources.length === 1 ? 'source' : 'sources'}
      </summary>
      <ul class="media-list">
        {sources.map((source) => (
          <li class={cited.has(source.id) ? undefined : 'muted'}>
            <Icon name={sourceIcon(source.provider)} size={14} />
            <a
              href={postUrl(source)}
              data-tip={cited.has(source.id) ? undefined : 'Not mentioned in the digest'}
            >
              {source.channel}: {source.title}
            </a>
            <a
              href={href(source.url)}
              target="_blank"
              rel="noopener"
              aria-label="Original"
              data-tip="Original"
            >
              <Icon name="external" size={14} />
            </a>
          </li>
        ))}
      </ul>
    </details>
  );
}

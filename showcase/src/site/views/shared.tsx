import { sitePath } from '@/routing/mode';
import type { ArchetypeId, SiteConfig } from '@tldr-feed/showcase-contract';
import { entryPath } from '@tldr-feed/showcase-contract';
import type { Card } from '../card';
import { formatAmount, formatClock, formatDate, timestampHref } from '../format';
import { type Words, wordsOf } from '../i18n';

/**
 * What a card needs to know about its site. Plain data, so a server page can hand it to the
 * browser-side list that renders the same cards.
 */
export interface CardEnv {
  tenantId: string;
  mediaBase: string;
  /** The path every link of the showcase starts with: empty, or `/s/<slug>`. */
  base: string;
  archetype: ArchetypeId;
  locale: string;
  tracks: { id: string; slug: string; title: string }[];
}

export const cardEnvOf = (ctx: {
  tenantId: string;
  mediaBase: string;
  base: string;
  site: SiteConfig;
}): CardEnv => ({
  tenantId: ctx.tenantId,
  mediaBase: ctx.mediaBase,
  base: ctx.base,
  archetype: ctx.site.archetype.id,
  locale: ctx.site.locale,
  tracks: ctx.site.tracks
    .toSorted((a, b) => a.order - b.order)
    .map(({ id, slug, title }) => ({ id, slug, title })),
});

export const imageUrl = (
  env: { tenantId: string; mediaBase: string },
  asset: { sha256: string; ext: string },
): string => `${env.mediaBase}/${env.tenantId}/${asset.sha256}.${asset.ext}`;

/**
 * A paragraph's text. Backticks mark inline code and nothing else means anything: every part is
 * a text node, so whatever the text contains is shown as written.
 */
export function Inline({ text }: { text: string }) {
  const parts = text.split('`');
  // An odd backtick has no partner: it and what follows are ordinary text.
  if (parts.length % 2 === 0) {
    const tail = parts.pop();
    parts[parts.length - 1] += `\`${tail}`;
  }
  return (
    <>
      {parts.map((part, index) =>
        index % 2 === 1 ? <code key={index}>{part}</code> : <span key={index}>{part}</span>,
      )}
    </>
  );
}

/** An image with its stored size, so the page keeps its shape while the image loads. */
export function Picture({
  env,
  asset,
  eager = false,
  className,
}: {
  env: { tenantId: string; mediaBase: string };
  asset: { sha256: string; ext: string; width: number; height: number; alt?: string };
  eager?: boolean;
  className?: string;
}) {
  return (
    <img
      className={className}
      src={imageUrl(env, asset)}
      width={asset.width}
      height={asset.height}
      alt={asset.alt ?? ''}
      loading={eager ? 'eager' : 'lazy'}
      decoding="async"
    />
  );
}

/** A moment in the entry's video: a link into it when the showcase allows one, else a label. */
export function Timestamp({
  item,
  settings,
  words,
  atMs,
  videoNumber,
}: {
  item: { source: { videoUrl?: string } };
  settings: SiteConfig['item'];
  words: Words;
  atMs: number | undefined;
  videoNumber?: number;
}) {
  if (atMs === undefined || !settings.timestamps) return null;
  const clock = formatClock(atMs);
  const label = videoNumber === undefined ? clock : `${words.video(videoNumber)} · ${clock}`;
  const href = timestampHref(item, settings, atMs, videoNumber);
  return href ? (
    <a
      className="ts"
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={words.openAt(label)}
    >
      {label}
    </a>
  ) : (
    <span className="ts">{label}</span>
  );
}

const totalMinutes = (prep: number | null, cook: number | null): number | null =>
  prep === null && cook === null ? null : (prep ?? 0) + (cook ?? 0);

/** The facts a card shows under its title; each appears only when the entry states it. */
function CardFacts({
  card,
  env,
  words,
  inModule,
}: {
  card: Card;
  env: CardEnv;
  words: Words;
  /** The card is listed under its module's heading, which already names it. */
  inModule: boolean;
}) {
  const facets = card.facets?.archetype === env.archetype ? card.facets : null;
  const facts: { key: string; text: string; tip?: string }[] = [];
  if (facets?.archetype === 'cookbook') {
    const minutes = totalMinutes(facets.prepMinutes, facets.cookMinutes);
    if (facets.mealType)
      facts.push({ key: 'meal', text: words.meals[facets.mealType] ?? facets.mealType });
    if (minutes !== null) facts.push({ key: 'time', text: words.minutes(minutes) });
    if (facets.proteinG !== null) {
      const grams = words.grams(formatAmount(facets.proteinG, env.locale));
      const basis = facets.macroBasis ? (words.basis[facets.macroBasis] ?? '') : '';
      facts.push({
        key: 'protein',
        text: `${facets.macrosEstimated ? '≈ ' : ''}${grams} ${words.protein.toLowerCase()}`,
        tip: [basis, facets.macrosEstimated ? words.estimated.toLowerCase() : '']
          .filter(Boolean)
          .join(' · '),
      });
    }
  } else if (facets?.archetype === 'academy') {
    if (facets.difficulty)
      facts.push({ key: 'level', text: words.levels[facets.difficulty] ?? facets.difficulty });
    if (facets.module && !inModule) facts.push({ key: 'module', text: facets.module });
    facts.push({ key: 'date', text: formatDate(card.publishedAt, env.locale) });
  } else {
    facts.push({ key: 'date', text: formatDate(card.publishedAt, env.locale) });
    if (facets?.archetype === 'editorial' && facets.readingMinutes !== null)
      facts.push({ key: 'read', text: words.readingMinutes(facets.readingMinutes) });
  }
  if (facts.length === 0) return null;
  return (
    <ul className="facts">
      {facts.map((fact) => (
        <li key={fact.key} data-fact={fact.key} data-tip={fact.tip || undefined}>
          {fact.text}
        </li>
      ))}
    </ul>
  );
}

export function CardView({
  card,
  env,
  lead = false,
  number,
}: {
  card: Card;
  env: CardEnv;
  /** The first, larger card of a featured row. */
  lead?: boolean;
  /** A lesson's place in its module. */
  number?: number;
}) {
  const words = wordsOf(env.locale);
  const kicker =
    card.facets?.archetype === 'editorial' && env.archetype === 'editorial'
      ? card.facets.kicker
      : null;
  const visual = env.archetype !== 'academy';
  return (
    <article className="card" data-lead={lead || undefined} lang={card.language || undefined}>
      {visual && card.cover ? (
        <Picture env={env} asset={card.cover} className="card-cover" />
      ) : visual && env.archetype === 'cookbook' ? (
        <div className="card-cover card-cover-empty" aria-hidden="true">
          {[...card.title][0]}
        </div>
      ) : null}
      <div className="card-body">
        {number !== undefined ? <span className="card-number">{number}</span> : null}
        {kicker ? <p className="kicker">{kicker}</p> : null}
        <h3 className="card-title">
          <a href={sitePath(env.base, entryPath(card))}>{card.title}</a>
        </h3>
        {card.dek ? <p className="card-dek">{card.dek}</p> : null}
        <CardFacts card={card} env={env} words={words} inModule={number !== undefined} />
      </div>
    </article>
  );
}

export function CardGrid({
  cards,
  env,
  leadFirst = false,
}: {
  cards: Card[];
  env: CardEnv;
  leadFirst?: boolean;
}) {
  return (
    <ul className="cards" data-lead-first={leadFirst || undefined}>
      {cards.map((card, index) => (
        <li key={card.key}>
          <CardView card={card} env={env} lead={leadFirst && index === 0} />
        </li>
      ))}
    </ul>
  );
}

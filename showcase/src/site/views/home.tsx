import { sitePath } from '@/routing/mode';
import type { HomeBlock } from '@tldr-feed/showcase-contract';
import type { Card } from '../card';
import type { SiteContext } from '../context';
import { wordsOf } from '../i18n';
import { LaneBrowser } from './academy';
import { Explorer } from './explorer';
import { CardGrid, cardEnvOf } from './shared';

const SEARCH_PAGE = 12;

/** The front page: the blocks the showcase's config lists, in its order. */
export function HomeView({
  ctx,
  cards,
  total,
}: {
  ctx: SiteContext;
  cards: Card[];
  total: number;
}) {
  const { site } = ctx;
  const words = wordsOf(site.locale);
  const env = cardEnvOf(ctx);
  const academy = site.archetype.id === 'academy';
  const trackOf = (id: string) => site.tracks.find((track) => track.id === id);

  const block = (entry: HomeBlock, index: number) => {
    switch (entry.type) {
      case 'hero':
        return (
          <section key={index} className="hero">
            <h1>{site.name}</h1>
            {site.tagline ? <p className="hero-tagline">{site.tagline}</p> : null}
          </section>
        );
      case 'featured': {
        const featured = cards.filter((card) => card.featured).slice(0, entry.limit);
        return featured.length > 0 ? (
          <section key={index} className="block" aria-labelledby={`block-${index}`}>
            <h2 id={`block-${index}`}>{words.featured}</h2>
            <CardGrid cards={featured} env={env} leadFirst />
          </section>
        ) : null;
      }
      case 'trackGrid': {
        const tracks = site.tracks.toSorted((a, b) => a.order - b.order);
        return (
          <section key={index} className="block" aria-labelledby={`block-${index}`}>
            <h2 id={`block-${index}`}>{words.tracks}</h2>
            <ul className="track-grid">
              {tracks.map((track) => {
                const count = cards.filter((card) => card.trackId === track.id).length;
                return (
                  <li key={track.id}>
                    <a href={sitePath(ctx.base, `/t/${track.slug}`)}>
                      <span className="track-title">{track.title}</span>
                      {track.description ? (
                        <span className="track-description">{track.description}</span>
                      ) : null}
                      <span className="count">
                        {academy ? words.lessons(count) : words.entries(count)}
                      </span>
                    </a>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      }
      case 'trackRail': {
        const track = trackOf(entry.trackId);
        const ofTrack = cards.filter((card) => card.trackId === entry.trackId);
        return track && ofTrack.length > 0 ? (
          <section key={index} className="block" aria-labelledby={`block-${index}`}>
            <h2 id={`block-${index}`}>
              <a href={sitePath(ctx.base, `/t/${track.slug}`)}>{track.title}</a>
            </h2>
            <CardGrid cards={ofTrack.slice(0, entry.limit)} env={env} />
          </section>
        ) : null;
      }
      case 'latest':
        // An academy's lanes have their own tabs; a heading above them would say "Learn" twice.
        if (academy)
          return (
            <section key={index} className="block" aria-label={words.learn}>
              <LaneBrowser cards={cards} env={env} />
            </section>
          );
        return (
          <section key={index} className="block" aria-labelledby={`block-${index}`}>
            <h2 id={`block-${index}`}>{words.latest}</h2>
            {cards.length > 0 ? (
              <CardGrid cards={cards.slice(0, entry.limit)} env={env} />
            ) : (
              <p className="empty">{words.empty}</p>
            )}
          </section>
        );
      case 'search':
        return (
          <section key={index} className="block block-search" aria-label={words.searchLabel}>
            <Explorer
              env={env}
              initial={[]}
              total={total}
              pageSize={SEARCH_PAGE}
              facets={site.archetype.id === 'cookbook'}
              resultsOnly
            />
          </section>
        );
      case 'about':
        return site.about ? (
          <section key={index} className="block about" aria-labelledby={`block-${index}`}>
            <h2 id={`block-${index}`}>{words.about}</h2>
            {site.about.split(/\n{2,}/).map((paragraph, at) => (
              <p key={at}>{paragraph}</p>
            ))}
          </section>
        ) : null;
    }
  };

  // An academy always offers its three views, also when the config lists no `latest` block.
  const needsLanes = academy && !site.home.some((entry) => entry.type === 'latest');
  return (
    <div className="home">
      {site.home.map(block)}
      {needsLanes ? (
        <section className="block">
          <LaneBrowser cards={cards} env={env} />
        </section>
      ) : null}
    </div>
  );
}

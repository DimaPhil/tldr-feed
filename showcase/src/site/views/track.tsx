import { sitePath } from '@/routing/mode';
import type { Track } from '@tldr-feed/showcase-contract';
import type { Card } from '../card';
import type { SiteContext } from '../context';
import { wordsOf } from '../i18n';
import { LaneBrowser } from './academy';
import { Explorer } from './explorer';
import { cardEnvOf } from './shared';

const PAGE = 24;

/** One track: its entries, with the archetype's way of finding one among them. */
export function TrackView({
  ctx,
  track,
  cards,
}: {
  ctx: SiteContext;
  track: Track;
  cards: Card[];
}) {
  const words = wordsOf(ctx.site.locale);
  const env = cardEnvOf(ctx);
  const academy = ctx.site.archetype.id === 'academy';
  return (
    <div className="track">
      <header className="page-head">
        <p className="kicker">
          <a href={sitePath(ctx.base, '/')}>{ctx.site.name}</a>
        </p>
        <h1>{track.title}</h1>
        {track.description ? <p className="page-dek">{track.description}</p> : null}
        <p className="count">
          {academy ? words.lessons(cards.length) : words.entries(cards.length)}
        </p>
      </header>
      {academy ? (
        <LaneBrowser
          cards={cards}
          env={{ ...env, tracks: env.tracks.filter((t) => t.id === track.id) }}
        />
      ) : (
        <Explorer
          env={env}
          initial={cards.slice(0, PAGE)}
          total={cards.length}
          trackId={track.id}
          pageSize={PAGE}
          facets
        />
      )}
    </div>
  );
}

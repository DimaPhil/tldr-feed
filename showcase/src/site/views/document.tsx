import { sitePath } from '@/routing/mode';
import type { ReactNode } from 'react';
import type { SiteContext } from '../context';
import { wordsOf } from '../i18n';
import { FONT_STACKS, themeCss } from '../theme';
import { Picture } from './shared';

const NAV_TRACKS = 7;

/**
 * The page around every view of a showcase. The stored config chooses among what is written
 * here: a locale, an archetype, colors, two bundled fonts, a radius and a density. None of it is
 * markup or CSS of its own.
 */
export function SiteDocument({ ctx, children }: { ctx: SiteContext | null; children: ReactNode }) {
  if (!ctx)
    return (
      <html lang="en">
        <body>{children}</body>
      </html>
    );
  const { site } = ctx;
  const words = wordsOf(site.locale);
  const tracks = site.tracks.toSorted((a, b) => a.order - b.order);
  const fonts = {
    '--font-heading': FONT_STACKS[site.theme.font.heading] ?? FONT_STACKS['system-sans'],
    '--font-body': FONT_STACKS[site.theme.font.body] ?? FONT_STACKS['system-sans'],
  } as React.CSSProperties;
  return (
    <html
      lang={site.locale}
      data-archetype={site.archetype.id}
      data-radius={site.theme.radius}
      data-density={site.theme.density}
    >
      <head>
        <style>{themeCss(site.theme)}</style>
      </head>
      <body style={fonts}>
        <a className="skip" href="#content">
          {words.skip}
        </a>
        {ctx.preview ? (
          <p className="preview-banner" role="status">
            {words.preview}
          </p>
        ) : null}
        <header className="site-head">
          <a
            className="brand"
            href={sitePath(ctx.base, '/')}
            aria-label={`${site.name} — ${words.home}`}
          >
            {site.logo ? (
              <Picture env={ctx} asset={site.logo} eager className="brand-logo" />
            ) : null}
            <span className="brand-name">{site.name}</span>
          </a>
          {tracks.length > 1 ? (
            <nav aria-label={words.tracks}>
              <ul>
                {tracks.slice(0, NAV_TRACKS).map((track) => (
                  <li key={track.id}>
                    <a href={sitePath(ctx.base, `/t/${track.slug}`)}>{track.title}</a>
                  </li>
                ))}
              </ul>
            </nav>
          ) : null}
        </header>
        <main id="content">{children}</main>
        <footer className="site-foot">
          <p>
            <strong>{site.name}</strong>
            {site.tagline ? <span> — {site.tagline}</span> : null}
          </p>
          <a href={sitePath(ctx.base, '/feed.xml')}>{words.feed}</a>
        </footer>
      </body>
    </html>
  );
}

/**
 * The 404 of a showcase. It is rendered without knowing which showcase it is for, so it carries
 * each language the site speaks and the stylesheet shows the one of the page.
 */
export function NotFoundView() {
  return (
    <>
      {(['en', 'ru'] as const).map((locale) => {
        const words = wordsOf(locale);
        return (
          <section key={locale} lang={locale} className="not-found">
            <p className="not-found-code">404</p>
            <h1>{words.notFoundTitle}</h1>
            <p>{words.notFoundBody}</p>
            <a href="../">{words.backHome}</a>
          </section>
        );
      })}
    </>
  );
}

import type { Child } from 'hono/jsx';
import { ASSET_VERSION, assetUrl } from '../assets.js';
import { Icon } from './components/icon.js';

export type Section = 'feed' | 'digest' | 'channels' | 'showcases' | 'jobs' | 'admin';

interface LayoutProps {
  title: string;
  section: Section;
  /** Extra `<head>` elements. */
  head?: Child;
  /** Whether the top bar offers search (all but the feed, which filters itself). */
  search?: boolean;
  children: Child;
}

export function Layout({ title, section, head, search = true, children }: LayoutProps) {
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{`${title} · tldr-feed`}</title>
        <link rel="icon" href={assetUrl('/static/favicon.ico')} sizes="32x32" />
        <link rel="icon" href={assetUrl('/static/favicon.svg')} type="image/svg+xml" />
        <link rel="apple-touch-icon" href={assetUrl('/static/apple-touch-icon.png')} />
        <link rel="stylesheet" href={assetUrl('/static/app.css')} />
        <script src={assetUrl('/static/vendor/htmx.min.js')} defer></script>
        <script src={assetUrl('/static/app.js')} defer></script>
        {head}
      </head>
      <body hx-boost="true" hx-headers={JSON.stringify({ 'X-Asset-Version': ASSET_VERSION })}>
        <header class="topbar">
          <a class="brand" href="/">
            tldr<span>feed</span>
          </a>
          <nav>
            <a href="/" aria-current={section === 'feed' ? 'page' : undefined}>
              Feed
            </a>
            <a href="/digests" aria-current={section === 'digest' ? 'page' : undefined}>
              Digest
            </a>
            <a href="/channels" aria-current={section === 'channels' ? 'page' : undefined}>
              Channels
            </a>
            <a href="/showcases" aria-current={section === 'showcases' ? 'page' : undefined}>
              Showcases
            </a>
            <a href="/jobs" aria-current={section === 'jobs' ? 'page' : undefined}>
              Jobs
            </a>
            <a href="/admin" aria-current={section === 'admin' ? 'page' : undefined}>
              Admin
            </a>
          </nav>
          {/* The feed has its own search among its filters. */}
          {search ? (
            <form class="top-search search" method="get" action="/" role="search">
              <Icon name="search" />
              <input
                type="search"
                name="q"
                placeholder="Search all posts"
                aria-label="Search all posts"
              />
            </form>
          ) : null}
        </header>
        <main>{children}</main>
        <div id="toast" role="status" aria-live="polite"></div>
      </body>
    </html>
  );
}

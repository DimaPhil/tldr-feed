import type { Child } from 'hono/jsx';
import { assetUrl } from '../assets.js';

export type Section = 'channels' | 'jobs' | 'admin';

interface LayoutProps {
  title: string;
  section: Section;
  /** Extra `<head>` elements. */
  head?: Child;
  children: Child;
}

export function Layout({ title, section, head, children }: LayoutProps) {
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
      <body hx-boost="true">
        <header class="topbar">
          <a class="brand" href="/">
            tldr<span>feed</span>
          </a>
          <nav>
            <a href="/" aria-current={section === 'channels' ? 'page' : undefined}>
              Channels
            </a>
            <a href="/jobs" aria-current={section === 'jobs' ? 'page' : undefined}>
              Jobs
            </a>
            <a href="/admin" aria-current={section === 'admin' ? 'page' : undefined}>
              Admin
            </a>
          </nav>
        </header>
        <main>{children}</main>
        <div id="toast" role="status" aria-live="polite"></div>
      </body>
    </html>
  );
}

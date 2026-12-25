// oxlint-disable-next-line import/no-unassigned-import -- a stylesheet is imported for its effect
import '../../fonts.css';
// oxlint-disable-next-line import/no-unassigned-import
import '../../site.css';
import type { ReactNode } from 'react';
import { type SiteParams, previewSite, siteMetadata } from '@/site/pages';
import { SiteDocument } from '@/site/views/document';

// Behind a preview cookie: rendered for each request and stored nowhere.
export const dynamic = 'force-dynamic';

export const generateMetadata = async ({ params }: SiteParams) =>
  siteMetadata(await previewSite((await params).site));

export default async function Layout({ children, params }: SiteParams & { children: ReactNode }) {
  return <SiteDocument ctx={await previewSite((await params).site)}>{children}</SiteDocument>;
}

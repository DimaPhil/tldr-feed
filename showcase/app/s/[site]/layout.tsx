// oxlint-disable-next-line import/no-unassigned-import -- a stylesheet is imported for its effect
import '../../fonts.css';
// oxlint-disable-next-line import/no-unassigned-import
import '../../site.css';
import type { ReactNode } from 'react';
import { type SiteParams, publicSite, siteMetadata } from '@/site/pages';
import { SiteDocument } from '@/site/views/document';

// Built on the first request, kept for a day, and expired by tag when the showcase changes.
export const revalidate = 86400;
export const dynamicParams = true;
export const generateStaticParams = () => [];

export const generateMetadata = async ({ params }: SiteParams) =>
  siteMetadata(await publicSite((await params).site));

export default async function Layout({ children, params }: SiteParams & { children: ReactNode }) {
  return <SiteDocument ctx={await publicSite((await params).site)}>{children}</SiteDocument>;
}

import { type SiteParams, homePage, publicSite } from '@/site/pages';

// Built on the first request, kept for a day, and expired by tag when the showcase changes.
export const revalidate = 86400;
export const dynamicParams = true;
export const generateStaticParams = () => [];

export default async function Page({ params }: SiteParams) {
  return homePage(await publicSite((await params).site));
}

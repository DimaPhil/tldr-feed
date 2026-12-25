import { itemMetadata, itemPage, publicSite } from '@/site/pages';

type Props = { params: Promise<{ site: string; slugKey: string }> };

// Built on the first request, kept for a day, and expired by tag when the showcase changes.
export const revalidate = 86400;
export const dynamicParams = true;
export const generateStaticParams = () => [];

export async function generateMetadata({ params }: Props) {
  const { site, slugKey } = await params;
  return itemMetadata(await publicSite(site), slugKey);
}

export default async function Page({ params }: Props) {
  const { site, slugKey } = await params;
  return itemPage(await publicSite(site), slugKey);
}

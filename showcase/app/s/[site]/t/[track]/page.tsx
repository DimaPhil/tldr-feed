import { publicSite, trackMetadata, trackPage } from '@/site/pages';

type Props = { params: Promise<{ site: string; track: string }> };

// Built on the first request, kept for a day, and expired by tag when the showcase changes.
export const revalidate = 86400;
export const dynamicParams = true;
export const generateStaticParams = () => [];

export async function generateMetadata({ params }: Props) {
  const { site, track } = await params;
  return trackMetadata(await publicSite(site), track);
}

export default async function Page({ params }: Props) {
  const { site, track } = await params;
  return trackPage(await publicSite(site), track);
}

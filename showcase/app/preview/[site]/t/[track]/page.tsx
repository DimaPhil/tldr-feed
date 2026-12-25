import { previewSite, trackMetadata, trackPage } from '@/site/pages';

type Props = { params: Promise<{ site: string; track: string }> };

// Behind a preview cookie: rendered for each request and stored nowhere.
export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: Props) {
  const { site, track } = await params;
  return trackMetadata(await previewSite(site), track);
}

export default async function Page({ params }: Props) {
  const { site, track } = await params;
  return trackPage(await previewSite(site), track);
}

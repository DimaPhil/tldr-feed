import { itemMetadata, itemPage, previewSite } from '@/site/pages';

type Props = { params: Promise<{ site: string; slugKey: string }> };

// Behind a preview cookie: rendered for each request and stored nowhere.
export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: Props) {
  const { site, slugKey } = await params;
  return itemMetadata(await previewSite(site), slugKey);
}

export default async function Page({ params }: Props) {
  const { site, slugKey } = await params;
  return itemPage(await previewSite(site), slugKey);
}

import { type SiteParams, homePage, previewSite } from '@/site/pages';

// Behind a preview cookie: rendered for each request and stored nowhere.
export const dynamic = 'force-dynamic';

export default async function Page({ params }: SiteParams) {
  return homePage(await previewSite((await params).site));
}

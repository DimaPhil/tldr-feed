import { type SiteParams, sitemapFile, previewSite } from '@/site/pages';

export const dynamic = 'force-dynamic';

export const GET = async (_request: Request, { params }: SiteParams) =>
  sitemapFile(await previewSite((await params).site));

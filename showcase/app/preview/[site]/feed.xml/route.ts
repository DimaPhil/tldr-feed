import { type SiteParams, feedFile, previewSite } from '@/site/pages';

export const dynamic = 'force-dynamic';

export const GET = async (_request: Request, { params }: SiteParams) =>
  feedFile(await previewSite((await params).site));

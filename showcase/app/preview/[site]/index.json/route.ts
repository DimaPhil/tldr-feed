import { type SiteParams, indexFile, previewSite } from '@/site/pages';

export const dynamic = 'force-dynamic';

export const GET = async (_request: Request, { params }: SiteParams) =>
  indexFile(await previewSite((await params).site));

import { type SiteParams, previewSite, searchFile } from '@/site/pages';

export const dynamic = 'force-dynamic';

export const GET = async (request: Request, { params }: SiteParams) =>
  searchFile(await previewSite((await params).site), request);

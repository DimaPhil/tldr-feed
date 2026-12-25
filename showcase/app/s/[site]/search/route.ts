import { type SiteParams, publicSite, searchFile } from '@/site/pages';

export const dynamic = 'force-dynamic';

export const GET = async (request: Request, { params }: SiteParams) =>
  searchFile(await publicSite((await params).site), request);

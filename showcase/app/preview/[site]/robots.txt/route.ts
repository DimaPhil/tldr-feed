import { type SiteParams, robotsFile, previewSite } from '@/site/pages';

export const dynamic = 'force-dynamic';

export const GET = async (_request: Request, { params }: SiteParams) =>
  robotsFile(await previewSite((await params).site));

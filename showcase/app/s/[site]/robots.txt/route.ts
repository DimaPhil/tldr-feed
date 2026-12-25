import { type SiteParams, robotsFile, publicSite } from '@/site/pages';

export const dynamic = 'force-static';
export const revalidate = 86400;
export const generateStaticParams = () => [];

export const GET = async (_request: Request, { params }: SiteParams) =>
  robotsFile(await publicSite((await params).site));

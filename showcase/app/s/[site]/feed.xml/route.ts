import { type SiteParams, feedFile, publicSite } from '@/site/pages';

export const dynamic = 'force-static';
export const revalidate = 86400;
export const generateStaticParams = () => [];

export const GET = async (_request: Request, { params }: SiteParams) =>
  feedFile(await publicSite((await params).site));

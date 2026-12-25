import { ingest } from '@/ingest/runtime';

type Context = { params: Promise<{ tenantId: string }> };

export const POST = async (request: Request, { params }: Context) =>
  ingest().previewLink(request, await params);

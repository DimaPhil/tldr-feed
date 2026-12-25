import { ingest } from '@/ingest/runtime';

type Context = { params: Promise<{ tenantId: string }> };

export const PUT = async (request: Request, { params }: Context) =>
  ingest().putConfig(request, await params);

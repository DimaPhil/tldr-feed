import { ingest } from '@/ingest/runtime';

type Context = { params: Promise<{ tenantId: string; name: string }> };

export const PUT = async (request: Request, { params }: Context) =>
  ingest().putAsset(request, await params);

import { ingest } from '@/ingest/runtime';

type Context = { params: Promise<{ tenantId: string }> };

export const GET = async (request: Request, { params }: Context) =>
  ingest().state(request, await params);

import { ingest } from '@/ingest/runtime';

type Context = { params: Promise<{ tenantId: string; itemKey: string }> };

export const PUT = async (request: Request, { params }: Context) =>
  ingest().putItem(request, await params);

export const DELETE = async (request: Request, { params }: Context) =>
  ingest().deleteItem(request, await params);

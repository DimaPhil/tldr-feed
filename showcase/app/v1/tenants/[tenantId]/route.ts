import { ingest } from '@/ingest/runtime';

type Context = { params: Promise<{ tenantId: string }> };

export const PUT = async (request: Request, { params }: Context) =>
  ingest().putTenant(request, await params);

export const DELETE = async (request: Request, { params }: Context) =>
  ingest().deleteTenant(request, await params);

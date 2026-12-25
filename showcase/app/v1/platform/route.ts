import { ingest } from '@/ingest/runtime';

export const GET = (request: Request) => ingest().platform(request);

import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { csrfGuard } from '../../src/web/csrf-guard.js';

const app = new Hono().use(csrfGuard()).all('/x', (c) => c.text('ok'));

describe('csrfGuard', () => {
  it('allows reads and htmx writes', async () => {
    expect((await app.request('/x')).status).toBe(200);
    expect(
      (await app.request('/x', { method: 'POST', headers: { 'HX-Request': 'true' } })).status,
    ).toBe(200);
  });

  it('rejects plain or cross-site writes', async () => {
    const plain = await app.request('/x', { method: 'POST' });
    expect(plain.status).toBe(403);
    // Scripts and curl calls meet this first; the answer says what to send.
    expect(await plain.text()).toContain('HX-Request: true');
    const crossSite = { 'HX-Request': 'true', 'Sec-Fetch-Site': 'cross-site' };
    expect((await app.request('/x', { method: 'DELETE', headers: crossSite })).status).toBe(403);
  });
});

import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { PROXY_HOST_HEADER, PROXY_SECRET_HEADER } from './host';

/**
 * A `GET` from the proxy to the app it fronts, the way the Next.js docs have Proxy ask a Route
 * Handler: at the address the server knows itself by (`request.nextUrl.origin`). It is sent with
 * `node:http` because the request must carry the visitor's `Host`: a self-hosted server knows
 * itself as `localhost`, and `fetch` does not let a caller set that header. When fronted by an
 * edge proxy (`proxySecret` set), pass the logical host via the signed proxy headers so the
 * `.vercel.app` origin routes the self-request cleanly.
 */
export function getFromApp(
  url: string,
  host: string,
  timeoutMs: number,
  proxySecret?: string,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const send = url.startsWith('https:') ? httpsRequest : httpRequest;
    const headers: Record<string, string> = proxySecret
      ? { [PROXY_HOST_HEADER]: host, [PROXY_SECRET_HEADER]: proxySecret }
      : { host };
    const request = send(url, { method: 'GET', headers, timeout: timeoutMs }, (response) => {
      response.resume();
      resolve({ status: response.statusCode ?? 0, headers: response.headers });
    });
    request.on('timeout', () => request.destroy(new Error(`${url} did not answer in time`)));
    request.on('error', reject);
    request.end();
  });
}

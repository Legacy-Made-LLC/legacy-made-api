/**
 * R2Service.listUploadedFiles' time limit, against the real AWS SDK and a
 * local server that hangs. The other R2 tests (r2.service.spec.ts) mock the
 * SDK, so they can't show that a hung listing really ends.
 */
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ApiConfigService } from '../config/api-config.service';
import { R2Service } from './r2.service';

describe('R2Service.listUploadedFiles time limit', () => {
  let server: Server;

  /** Start the server and return a service whose bucket lives on it. */
  async function serviceOn(listener: RequestListener): Promise<R2Service> {
    server = createServer(listener);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    return new R2Service({
      get: (key: string) =>
        key === 'R2_ENDPOINT' ? `http://127.0.0.1:${port}` : 'test',
    } as unknown as ApiConfigService);
  }

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it.each<[string, RequestListener]>([
    ['never answers', () => {}],
    [
      'stalls halfway through its answer',
      (_request, response) => {
        response.writeHead(200, { 'content-type': 'application/xml' });
        response.write('<ListBucketResult>');
      },
    ],
  ])('gives up when storage %s', async (_name, listener) => {
    const service = await serviceOn(listener);

    await expect(service.listUploadedFiles({ timeoutMs: 200 })).rejects.toThrow(
      /aborted due to timeout/,
    );
  });
});

/**
 * R2Service.deleteObject's time limit, against the real AWS SDK and a local
 * server that accepts the request and never answers. The other R2 tests
 * (r2.service.spec.ts) mock the SDK, so they can't show that a hung request
 * really ends.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ApiConfigService } from '../config/api-config.service';
import { R2Service } from './r2.service';

describe('R2Service.deleteObject time limit', () => {
  let hungServer: Server;
  let requestsReceived: number;
  let service: R2Service;

  beforeAll(async () => {
    requestsReceived = 0;
    hungServer = createServer(() => {
      // Never answer.
      requestsReceived += 1;
    });
    await new Promise<void>((resolve) =>
      hungServer.listen(0, '127.0.0.1', resolve),
    );
    const { port } = hungServer.address() as AddressInfo;

    const settings: Record<string, string> = {
      R2_ENDPOINT: `http://127.0.0.1:${port}`,
      R2_ACCESS_KEY_ID: 'test-access-key',
      R2_SECRET_ACCESS_KEY: 'test-secret-key',
      R2_BUCKET_NAME: 'test-bucket',
    };
    service = new R2Service({
      get: (key: string) => settings[key],
    } as unknown as ApiConfigService);
  });

  afterAll(async () => {
    hungServer.closeAllConnections();
    await new Promise((resolve) => hungServer.close(resolve));
  });

  it('gives up on a request that never answers, soon after the limit', async () => {
    const startedAt = Date.now();

    await expect(
      service.deleteObject('entries/entry-1/file-1', { timeoutMs: 200 }),
    ).rejects.toThrow(/aborted due to timeout/);

    // The limit covers the whole call: retries don't each get a new one.
    expect(Date.now() - startedAt).toBeLessThan(3000);
    expect(requestsReceived).toBeGreaterThanOrEqual(1);
  });
});

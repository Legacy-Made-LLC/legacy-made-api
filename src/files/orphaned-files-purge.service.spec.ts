import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ApiConfigService } from 'src/config/api-config.service';
import { DbService } from 'src/db/db.service';
import {
  ORPHAN_MIN_AGE_MS,
  OrphanedFilesPurgeService,
} from './orphaned-files-purge.service';
import { R2Service } from './r2.service';

const NOW = new Date('2027-01-15T05:00:00Z');
const OLD = new Date(NOW.getTime() - ORPHAN_MIN_AGE_MS - 1);
const RECENT = new Date(NOW.getTime() - ORPHAN_MIN_AGE_MS);

describe('OrphanedFilesPurgeService', () => {
  const r2 = { listUploadedFiles: jest.fn(), deleteObject: jest.fn() };
  const db = { bypassRls: jest.fn() };

  /** Build the service over the given bucket contents and `files` rows. */
  async function setUp(options: {
    stored: { key: string; lastModified: Date }[];
    known: string[];
    enabled?: boolean;
  }): Promise<OrphanedFilesPurgeService> {
    r2.listUploadedFiles.mockResolvedValue(options.stored);
    db.bypassRls.mockResolvedValue(
      options.known.map((storageKey) => ({ storageKey })),
    );
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OrphanedFilesPurgeService,
        { provide: R2Service, useValue: r2 },
        { provide: DbService, useValue: db },
        {
          provide: ApiConfigService,
          useValue: { get: () => options.enabled ?? true },
        },
      ],
    }).compile();
    return module.get(OrphanedFilesPurgeService);
  }

  beforeEach(() => {
    jest.resetAllMocks();
  });

  it('deletes only old files that no row points to', async () => {
    const service = await setUp({
      stored: [
        { key: 'entries/a/kept', lastModified: OLD },
        { key: 'entries/b/orphan', lastModified: OLD },
        { key: 'wishes/c/recent-orphan', lastModified: RECENT },
      ],
      known: ['entries/a/kept'],
    });

    await service.purge(NOW);

    expect(r2.deleteObject.mock.calls).toEqual([
      ['entries/b/orphan', { timeoutMs: expect.any(Number) as number }],
    ]);
    // The other way around, a file uploaded in between would look orphaned.
    expect(r2.listUploadedFiles.mock.invocationCallOrder[0]).toBeLessThan(
      db.bypassRls.mock.invocationCallOrder[0],
    );
  });

  it('deletes nothing while the purge is off', async () => {
    const service = await setUp({
      stored: [
        { key: 'entries/a/kept', lastModified: OLD },
        { key: 'entries/b/orphan', lastModified: OLD },
      ],
      known: ['entries/a/kept'],
      enabled: false,
    });

    await service.purge(NOW);

    expect(r2.deleteObject).not.toHaveBeenCalled();
  });

  it('deletes nothing when more than half of the files look orphaned', async () => {
    const service = await setUp({
      stored: [
        { key: 'entries/a/kept', lastModified: OLD },
        { key: 'entries/b/orphan', lastModified: OLD },
        { key: 'entries/c/orphan', lastModified: OLD },
      ],
      known: ['entries/a/kept'],
    });

    await expect(service.purge(NOW)).rejects.toThrow('2 of 3 stored files');
    expect(r2.deleteObject).not.toHaveBeenCalled();
  });

  it('logs the found keys without the extension the user typed', async () => {
    const log = jest.spyOn(Logger.prototype, 'log').mockReturnValue(undefined);
    const service = await setUp({
      stored: [{ key: 'entries/a/1-ab. Jane Doe', lastModified: OLD }],
      known: [],
    });

    await expect(service.purge(NOW)).rejects.toThrow('1 of 1 stored files');

    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ keys: ['entries/a/1-ab'] }),
    );
    log.mockRestore();
  });

  it('carries on after one file fails to delete', async () => {
    const service = await setUp({
      stored: [
        { key: 'entries/a/kept', lastModified: OLD },
        { key: 'entries/a/kept-too', lastModified: OLD },
        { key: 'entries/b/fails', lastModified: OLD },
        { key: 'entries/b/orphan', lastModified: OLD },
      ],
      known: ['entries/a/kept', 'entries/a/kept-too'],
    });
    r2.deleteObject.mockRejectedValueOnce(new Error('R2 down'));

    await service.purge(NOW);

    expect(r2.deleteObject).toHaveBeenCalledTimes(2);
  });

  it('deletes nothing and does not throw when the database cannot be read', async () => {
    const service = await setUp({
      stored: [{ key: 'entries/a/file', lastModified: OLD }],
      known: [],
    });
    db.bypassRls.mockRejectedValue(new Error('db down'));

    await expect(service.purgeOrphanedFiles()).resolves.toBeUndefined();
    expect(r2.deleteObject).not.toHaveBeenCalled();
  });
});

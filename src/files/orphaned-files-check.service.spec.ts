import { Logger } from '@nestjs/common';
import { DbService } from 'src/db/db.service';
import {
  ORPHAN_MIN_AGE_MS,
  OrphanedFilesCheckService,
} from './orphaned-files-check.service';
import { R2Service } from './r2.service';

const NOW = new Date('2027-01-15T05:00:00Z');
const OLD = new Date(NOW.getTime() - ORPHAN_MIN_AGE_MS - 1);
const RECENT = new Date(NOW.getTime() - ORPHAN_MIN_AGE_MS);

describe('OrphanedFilesCheckService', () => {
  const r2 = { listUploadedFiles: jest.fn(), deleteObject: jest.fn() };
  const db = { bypassRls: jest.fn() };
  const service = new OrphanedFilesCheckService(
    db as unknown as DbService,
    r2 as unknown as R2Service,
  );
  let error: jest.SpyInstance;

  /** Set the bucket contents and the storage keys of the `files` rows. */
  function given(
    stored: { key: string; lastModified: Date }[],
    known: string[],
  ) {
    r2.listUploadedFiles.mockResolvedValue(stored);
    db.bypassRls.mockResolvedValue(known.map((storageKey) => ({ storageKey })));
  }

  beforeEach(() => {
    jest.resetAllMocks();
    jest.spyOn(Logger.prototype, 'log').mockReturnValue(undefined);
    error = jest.spyOn(Logger.prototype, 'error').mockReturnValue(undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('reports old files that no row points to, and deletes nothing', async () => {
    given(
      [
        { key: 'entries/a/kept', lastModified: OLD },
        // The extension is what the user typed, so it must not be logged.
        { key: 'entries/b/1-ab. Jane Doe', lastModified: OLD },
        { key: 'wishes/c/recent-orphan', lastModified: RECENT },
      ],
      ['entries/a/kept'],
    );

    await service.check(NOW);

    expect(error).toHaveBeenCalledWith({
      msg: 'orphaned_files_found',
      stored: 3,
      orphaned: 1,
      keys: ['entries/b/1-ab'],
    });
    expect(r2.deleteObject).not.toHaveBeenCalled();
    // The other way around, a file uploaded in between would look orphaned.
    expect(r2.listUploadedFiles.mock.invocationCallOrder[0]).toBeLessThan(
      db.bypassRls.mock.invocationCallOrder[0],
    );
  });

  it('raises no error when every file has a row', async () => {
    given([{ key: 'entries/a/kept', lastModified: OLD }], ['entries/a/kept']);

    await service.check(NOW);

    expect(error).not.toHaveBeenCalled();
  });

  it('logs a failed check instead of throwing', async () => {
    given([], []);
    r2.listUploadedFiles.mockRejectedValue(new Error('R2 down'));

    await expect(service.checkOrphanedFiles()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith(
      { msg: 'orphaned_files_check_failed' },
      expect.any(Error),
    );
  });
});

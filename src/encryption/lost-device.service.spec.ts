import {
  ConflictException,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ApiClsService } from '../lib/api-cls.service';
import { CLERK_CLIENT } from '../lib/clerk/client';
import { EncryptionService } from './encryption.service';
import { LostDeviceService } from './lost-device.service';

const USER_ID = 'user_reporter';
/** The session of the device the report is sent from. */
const REPORTING_SESSION = 'sess_reporting_device';

interface ListRequest {
  userId: string;
  status?: string;
  limit: number;
  offset: number;
}

describe('LostDeviceService', () => {
  let service: LostDeviceService;

  /**
   * Every session Clerk holds for the user, newest first, by id. Clerk keeps
   * ended sessions on the list.
   */
  let sessionsInClerk: Map<string, string>;
  /** What happened, in order: `check`, `revoke:<id>`, `deactivate`. */
  let steps: string[];
  let clsValues: { userId?: string; sessionId?: string };

  const getSessionList = jest.fn();
  const revokeSession = jest.fn();
  const mockEncryptionService = {
    assertKeyCanBeDeactivated: jest.fn(),
    deactivateKey: jest.fn(),
  };
  const deactivatedKey = { keyVersion: 2, isActive: false };

  /** The ids of the sessions that are still signed in. */
  const signedIn = () =>
    [...sessionsInClerk]
      .filter(([, status]) => status === 'active')
      .map(([id]) => id);

  let logError: jest.SpyInstance;

  beforeEach(async () => {
    jest.resetAllMocks();
    // Each test starts with a lost phone and a tablet signed in as well, and
    // two sessions from the past.
    sessionsInClerk = new Map([
      [REPORTING_SESSION, 'active'],
      ['sess_lost_phone', 'active'],
      ['sess_tablet', 'active'],
      ['sess_signed_out_last_year', 'ended'],
      ['sess_revoked_before', 'revoked'],
    ]);
    steps = [];
    clsValues = { userId: USER_ID, sessionId: REPORTING_SESSION };

    // Like Clerk: every status unless asked for one, a page at a time.
    getSessionList.mockImplementation(
      ({ status, limit, offset }: ListRequest) => {
        const sessions = [...sessionsInClerk]
          .map(([id, sessionStatus]) => ({ id, status: sessionStatus }))
          .filter((session) => !status || session.status === status);
        return Promise.resolve({
          data: sessions.slice(offset, offset + limit),
          totalCount: sessions.length,
        });
      },
    );
    revokeSession.mockImplementation((sessionId: string) => {
      steps.push(`revoke:${sessionId}`);
      sessionsInClerk.set(sessionId, 'revoked');
      return Promise.resolve({ id: sessionId, status: 'revoked' });
    });
    mockEncryptionService.assertKeyCanBeDeactivated.mockImplementation(() => {
      steps.push('check');
      return Promise.resolve();
    });
    mockEncryptionService.deactivateKey.mockImplementation(() => {
      steps.push('deactivate');
      return Promise.resolve(deactivatedKey);
    });

    logError = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'log').mockImplementation();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        LostDeviceService,
        {
          provide: CLERK_CLIENT,
          useValue: { sessions: { getSessionList, revokeSession } },
        },
        {
          provide: ApiClsService,
          useValue: {
            requireUserId: () => clsValues.userId,
            get: (key: 'userId' | 'sessionId') => clsValues[key],
          },
        },
        { provide: EncryptionService, useValue: mockEncryptionService },
      ],
    }).compile();

    service = module.get(LostDeviceService);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('checks the key, ends the other sessions, then deactivates the key', async () => {
    await expect(service.reportLost(2)).resolves.toBe(deactivatedKey);

    expect(steps).toEqual([
      'check',
      'revoke:sess_lost_phone',
      'revoke:sess_tablet',
      'deactivate',
    ]);
    expect(mockEncryptionService.deactivateKey).toHaveBeenCalledWith(2);
  });

  it('leaves only the session the report came from signed in', async () => {
    await service.reportLost(2);

    expect(signedIn()).toEqual([REPORTING_SESSION]);
  });

  it("only asks Clerk for the reporting user's sessions", async () => {
    await service.reportLost(2);

    const askedFor = getSessionList.mock.calls.map(
      ([request]: [ListRequest]) => request.userId,
    );
    expect(askedFor).toEqual([USER_ID]);
  });

  it('ends a pending session too, since it can become a signed-in one', async () => {
    sessionsInClerk.set('sess_pending', 'pending');

    await service.reportLost(2);

    expect(sessionsInClerk.get('sess_pending')).toBe('revoked');
  });

  it('leaves alone the sessions that ended before', async () => {
    await service.reportLost(2);

    expect(revokeSession).toHaveBeenCalledTimes(2);
    expect(sessionsInClerk.get('sess_signed_out_last_year')).toBe('ended');
  });

  it('deactivates the key when no other device is signed in', async () => {
    sessionsInClerk.set('sess_lost_phone', 'expired');
    sessionsInClerk.set('sess_tablet', 'ended');

    await expect(service.reportLost(2)).resolves.toBe(deactivatedKey);

    expect(revokeSession).not.toHaveBeenCalled();
  });

  it('reads every page of sessions before it ends any', async () => {
    // Three pages: old sessions first in the count, live ones on each page.
    for (let index = 0; index < 1200; index++) {
      sessionsInClerk.set(
        `sess_${index}`,
        index % 3 === 0 ? 'active' : 'ended',
      );
    }

    await service.reportLost(2);

    expect(getSessionList).toHaveBeenCalledTimes(3);
    expect(revokeSession).toHaveBeenCalledTimes(402);
    expect(signedIn()).toEqual([REPORTING_SESSION]);
    // Listing was finished before the first session was ended.
    expect(Math.max(...getSessionList.mock.invocationCallOrder)).toBeLessThan(
      Math.min(...revokeSession.mock.invocationCallOrder),
    );
  });

  it('ends no session for a key that cannot be deactivated', async () => {
    mockEncryptionService.assertKeyCanBeDeactivated.mockRejectedValue(
      new ConflictException('Key is already deactivated'),
    );

    await expect(service.reportLost(2)).rejects.toThrow(ConflictException);

    expect(getSessionList).not.toHaveBeenCalled();
    expect(revokeSession).not.toHaveBeenCalled();
    expect(mockEncryptionService.deactivateKey).not.toHaveBeenCalled();
  });

  describe('from a device whose own session has ended', () => {
    // A session's last token still passes the API's check for up to a
    // minute, so a phone that was just reported lost can still send this.
    it.each(['revoked', 'ended', 'expired', 'removed', 'abandoned'])(
      'changes nothing when its session is %s',
      async (status) => {
        sessionsInClerk.set(REPORTING_SESSION, status);

        await expect(service.reportLost(2)).rejects.toThrow(
          UnauthorizedException,
        );

        expect(revokeSession).not.toHaveBeenCalled();
        expect(mockEncryptionService.deactivateKey).not.toHaveBeenCalled();
        expect(signedIn()).toEqual(['sess_lost_phone', 'sess_tablet']);
      },
    );

    it('changes nothing when Clerk no longer knows its session', async () => {
      sessionsInClerk.delete(REPORTING_SESSION);

      await expect(service.reportLost(2)).rejects.toThrow(
        UnauthorizedException,
      );

      expect(revokeSession).not.toHaveBeenCalled();
      expect(mockEncryptionService.deactivateKey).not.toHaveBeenCalled();
    });
  });

  describe('when Clerk fails', () => {
    it('leaves the key active when the sessions cannot be listed', async () => {
      getSessionList.mockRejectedValue(new Error('Clerk is down'));

      await expect(service.reportLost(2)).rejects.toThrow(
        ServiceUnavailableException,
      );

      expect(mockEncryptionService.deactivateKey).not.toHaveBeenCalled();
      expect(logError).toHaveBeenCalledWith(
        expect.stringContaining('could not end the other sessions'),
        expect.any(Error),
      );
    });

    it('still tries the other sessions when one cannot be ended, and leaves the key active', async () => {
      revokeSession.mockImplementation((sessionId: string) => {
        steps.push(`revoke:${sessionId}`);
        if (sessionId === 'sess_lost_phone') {
          return Promise.reject(new Error('Clerk refused'));
        }
        sessionsInClerk.set(sessionId, 'revoked');
        return Promise.resolve({ id: sessionId });
      });

      await expect(service.reportLost(2)).rejects.toThrow(
        "The device's key is still active",
      );

      expect(steps).toEqual([
        'check',
        'revoke:sess_lost_phone',
        'revoke:sess_tablet',
      ]);
      expect(signedIn()).toEqual([REPORTING_SESSION, 'sess_lost_phone']);
    });

    it('finishes on a second try, ending only what is still signed in', async () => {
      revokeSession.mockRejectedValueOnce(new Error('Clerk refused'));
      await expect(service.reportLost(2)).rejects.toThrow(
        ServiceUnavailableException,
      );
      // The first try ended the tablet's session.
      expect(signedIn()).toEqual([REPORTING_SESSION, 'sess_lost_phone']);

      revokeSession.mockClear();
      await expect(service.reportLost(2)).resolves.toBe(deactivatedKey);

      expect(revokeSession).toHaveBeenCalledTimes(1);
      expect(revokeSession).toHaveBeenCalledWith('sess_lost_phone');
    });

    it('carries on when a session it could not end is no longer signed in', async () => {
      // The lost phone's session ended some other way between the listing
      // and the revocation, and Clerk refused to revoke it.
      revokeSession.mockImplementation((sessionId: string) => {
        steps.push(`revoke:${sessionId}`);
        if (sessionId === 'sess_lost_phone') {
          sessionsInClerk.set(sessionId, 'ended');
          return Promise.reject(new Error('Session is not active'));
        }
        sessionsInClerk.set(sessionId, 'revoked');
        return Promise.resolve({ id: sessionId });
      });

      await expect(service.reportLost(2)).resolves.toBe(deactivatedKey);

      expect(steps.at(-1)).toBe('deactivate');
      expect(logError).not.toHaveBeenCalled();
    });

    it('gives up after ten seconds without a list of sessions, and leaves the key active', async () => {
      jest.useFakeTimers();
      getSessionList.mockReturnValue(new Promise(() => undefined));

      const refusal = expect(service.reportLost(2)).rejects.toThrow(
        ServiceUnavailableException,
      );
      await jest.advanceTimersByTimeAsync(10_000);
      await refusal;

      expect(mockEncryptionService.deactivateKey).not.toHaveBeenCalled();
    });

    it('gives up when one revocation never answers, and leaves the key active', async () => {
      jest.useFakeTimers();
      revokeSession.mockImplementation((sessionId: string) =>
        sessionId === 'sess_lost_phone'
          ? new Promise(() => undefined)
          : Promise.resolve({ id: sessionId }),
      );

      const refusal = expect(service.reportLost(2)).rejects.toThrow(
        ServiceUnavailableException,
      );
      await jest.advanceTimersByTimeAsync(10_000);
      await refusal;

      expect(mockEncryptionService.deactivateKey).not.toHaveBeenCalled();
    });
  });

  it('ends no session when the request has no session id, and still deactivates the key', async () => {
    clsValues.sessionId = undefined;

    await expect(service.reportLost(2)).resolves.toBe(deactivatedKey);

    expect(getSessionList).not.toHaveBeenCalled();
    expect(revokeSession).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining('no session id'),
    );
  });
});

import { type ClerkClient } from '@clerk/express';
import {
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiClsService } from '../lib/api-cls.service';
import { CLERK_CLIENT } from '../lib/clerk/client';
import { EncryptionService } from './encryption.service';

/**
 * Clerk session statuses that are signed in, or can become signed in
 * (`pending` turns `active` once its session task is done).
 */
const LIVE_SESSION_STATUSES: readonly string[] = ['active', 'pending'];

/**
 * Sessions asked for per Clerk request (the most Clerk allows). The list
 * holds every session the user ever had that Clerk still keeps, not only
 * the live ones.
 */
const SESSION_PAGE_SIZE = 500;

/**
 * The most requests one listing makes. At Clerk's 500 a page that is 10,000
 * sessions. Past that the listing fails instead of guessing which sessions
 * are live.
 */
const MAX_SESSION_PAGES = 21;

/** What revokeSessionsExcept answers when the session to keep has ended. */
const CALLER_SIGNED_OUT = Symbol('caller signed out');

/** How long Report Lost waits for Clerk before it gives up, in milliseconds. */
const CLERK_TIME_LIMIT_MS = 10_000;

/**
 * "Report Lost": what the account owner does from one device when another
 * device is lost or stolen.
 *
 * - Deactivating the device's key removes the server's copies of the plan
 *   keys that were wrapped for it. A plan key the device had already
 *   unwrapped stays on the device.
 * - Ending its sign-in session is what stops it from reaching the account's
 *   data. That part runs only when the request asks for it
 *   (`signOutOtherDevices`), because it signs other devices out too and the
 *   user has to be told first.
 * - A session cannot be matched to a device key (the app does not send its
 *   key version with a request, and nothing ties a Clerk session to a key),
 *   so every session except the caller's is ended. A third device is signed
 *   out too. It keeps its key and has to sign in again.
 */
@Injectable()
export class LostDeviceService {
  private readonly logger = new Logger(LostDeviceService.name);

  constructor(
    @Inject(CLERK_CLIENT) private readonly clerkClient: ClerkClient,
    private readonly cls: ApiClsService,
    private readonly encryption: EncryptionService,
  ) {}

  /**
   * Deactivate the lost device's key. When asked to, sign the user's other
   * devices out first.
   *
   * The API checks session tokens without calling Clerk, and a token lives
   * for 60 seconds, so a signed-out device can keep calling the API for up
   * to a minute.
   *
   * @param keyVersion - the lost device's key version
   * @param options.signOutOtherDevices - true to also end every other
   *   sign-in session of the user; false deactivates the key and nothing else
   * @returns the deactivated key row, as `EncryptionService.deactivateKey`
   * @throws NotFoundException, BadRequestException or ConflictException for
   *   a key that cannot be deactivated; no session is ended
   * @throws UnauthorizedException when sessions were to be ended and the
   *   caller's own session has ended (its token can outlive it by a minute);
   *   nothing is changed
   * @throws ServiceUnavailableException when Clerk could not end every other
   *   session; the key stays active, so the request can be sent again
   */
  async reportLost(
    keyVersion: number,
    options: { signOutOtherDevices: boolean },
  ) {
    if (!options.signOutOtherDevices) {
      return this.encryption.deactivateKey(keyVersion);
    }

    // 1. Refuse a bad request before anyone is signed out.
    await this.encryption.assertKeyCanBeDeactivated(keyVersion);

    // 2. Sessions first: if this fails, the key is still active and a second
    //    try does both steps. The other order would leave a deactivated key
    //    (which a retry refuses with a 409) and a lost device still signed in.
    await this.endOtherSessions();

    // 3. Deactivate the key and remove the key copies wrapped for it.
    return this.encryption.deactivateKey(keyVersion);
  }

  /**
   * End every sign-in session of the current user except the one this
   * request came from.
   *
   * @throws UnauthorizedException when the request's own session has ended
   * @throws ServiceUnavailableException when Clerk fails, or takes longer
   *   than CLERK_TIME_LIMIT_MS
   */
  private async endOtherSessions(): Promise<void> {
    const userId = this.cls.requireUserId();
    const currentSessionId = this.cls.get('sessionId');

    // Without the caller's session there is no telling which one to keep.
    // Signing the caller out of the device they are reporting from would be
    // worse than what the endpoint did before sessions were ended at all.
    if (!currentSessionId) {
      this.logger.error(
        'Report Lost: the request has no session id, so no session was ended',
      );
      return;
    }

    let endedCount: number | typeof CALLER_SIGNED_OUT;
    try {
      endedCount = await settledWithin(
        this.revokeSessionsExcept(userId, currentSessionId),
        CLERK_TIME_LIMIT_MS,
      );
    } catch (err) {
      this.logger.error('Report Lost: could not end the other sessions', err);
      throw new ServiceUnavailableException(
        "Could not finish signing the other devices out. The device's key is still active. Please try again.",
      );
    }

    if (endedCount === CALLER_SIGNED_OUT) {
      this.logger.warn(
        'Report Lost refused: the session it came from has already ended',
      );
      throw new UnauthorizedException();
    }
    this.logger.log(`Report Lost: ended ${endedCount} other session(s)`);
  }

  /**
   * Revoke the user's live Clerk sessions, keeping one.
   *
   * Does nothing when the session to keep is itself no longer live. The API
   * accepts a session's last token for up to a minute after the session
   * ends, so without this a device that was just reported lost could report
   * the owner's device in return, and stay the one that is signed in.
   *
   * @param userId - the Clerk user whose sessions to end
   * @param keptSessionId - the session to leave alone
   * @returns how many sessions were found and ended, or CALLER_SIGNED_OUT
   *   when `keptSessionId` is not one of the user's live sessions
   * @throws the first Clerk error, when a session it could not revoke is
   *   still live after every revocation has been tried
   */
  private async revokeSessionsExcept(
    userId: string,
    keptSessionId: string,
  ): Promise<number | typeof CALLER_SIGNED_OUT> {
    // 1. Collect the ids first, so revoking does not shift the pages.
    const sessionIds = await this.liveSessionIds(userId);
    if (!sessionIds.delete(keptSessionId)) {
      return CALLER_SIGNED_OUT;
    }

    // 2. Try all of them: one failure must not leave the rest signed in.
    const outcomes = await Promise.allSettled(
      [...sessionIds].map((sessionId) =>
        this.clerkClient.sessions.revokeSession(sessionId),
      ),
    );
    const failed = outcomes.find((outcome) => outcome.status === 'rejected');
    if (!failed) {
      return sessionIds.size;
    }

    // 3. A revocation can fail for a session that ended some other way in
    //    the meantime. What matters is that none of them is still live.
    const stillLive = await this.liveSessionIds(userId);
    if ([...sessionIds].some((sessionId) => stillLive.has(sessionId))) {
      throw toError(failed.reason);
    }

    return sessionIds.size;
  }

  /**
   * The ids of a user's sessions that are signed in, or can become signed in.
   *
   * Asks Clerk for every session and picks the live ones here. Clerk's
   * `status` filter cannot do it: it has no `pending` value, and it ignores
   * one it is sent, answering with every session (seen Dec 2026).
   *
   * @param userId - the Clerk user whose sessions to list
   * @returns the ids, across every page Clerk has
   * @throws Error when the list has not ended after MAX_SESSION_PAGES requests
   */
  private async liveSessionIds(userId: string): Promise<Set<string>> {
    const sessionIds = new Set<string>();
    let sessionsRead = 0;
    for (let pageNumber = 0; pageNumber < MAX_SESSION_PAGES; pageNumber++) {
      // The offset is what was actually read, in case Clerk answers with
      // shorter pages than it was asked for.
      const page = await this.clerkClient.sessions.getSessionList({
        userId,
        limit: SESSION_PAGE_SIZE,
        offset: sessionsRead,
      });
      // Only an empty page ends the list. A short page, or Clerk's own
      // count, could end it early and leave a live session unread.
      if (page.data.length === 0) {
        return sessionIds;
      }
      for (const session of page.data) {
        if (LIVE_SESSION_STATUSES.includes(session.status)) {
          sessionIds.add(session.id);
        }
      }
      sessionsRead += page.data.length;
    }
    throw new Error(
      `The list of sessions did not end within ${MAX_SESSION_PAGES} requests`,
    );
  }
}

/**
 * Wait for some work, but only for so long.
 *
 * @param work - the promise to wait for; it keeps running after the limit
 * @param limitMs - the longest to wait, in milliseconds
 * @returns what `work` resolved to
 * @throws what `work` rejected with, or an Error once the limit passes
 */
function settledWithin<T>(work: Promise<T>, limitMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`No answer within ${limitMs} ms`)),
      limitMs,
    );
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (reason: unknown) => {
        clearTimeout(timer);
        reject(toError(reason));
      },
    );
  });
}

/** A rejection reason as an Error, so it can be thrown and logged with a stack. */
function toError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(String(reason));
}

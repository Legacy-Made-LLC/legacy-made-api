import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { randomInt } from 'crypto';
import { and, count, eq, isNull, sql } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import { DbService, DrizzleTransaction } from 'src/db/db.service';
import { EmailService } from 'src/email/email.service';
import { syncStoredPlans } from 'src/email/loops-plan';
import {
  communities,
  communityAccounts,
  communityApartments,
  users,
} from 'src/schema';
import { communityCurrentUntil, windDown } from './coverage';

/** No 0/O, 1/I/L, or U: codes are printed on a card and typed by hand. */
const CODE_LETTERS = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 8;

/** Counts below this are never shown to a community: they'd point at people. */
export const SMALLEST_COUNT_SHOWN = 5;

/** "7K2MQ9XB". Shown on the card as "7K2M-Q9XB". */
export const newCode = () =>
  Array.from(
    { length: CODE_LENGTH },
    () => CODE_LETTERS[randomInt(CODE_LETTERS.length)],
  ).join('');

/** What a community's staff may see. No names, emails or codes in use. */
export interface CommunityTotals {
  apartments: number;
  /** Null while it's too few to show */
  apartmentsUsing: number | null;
}

/**
 * Communities, their apartments and the accounts they cover.
 * Everything here runs with bypassRls: no signed-in user is involved.
 */
@Injectable()
export class CommunitiesService {
  private readonly logger = new Logger(CommunitiesService.name);

  constructor(
    private readonly db: DbService,
    private readonly email: EmailService,
  ) {}

  /**
   * Cover an email address with an apartment's code. Using the same email
   * again changes nothing.
   * @throws NotFoundException when the code can't be used
   * @throws ConflictException when every account for the apartment is taken
   */
  async claim(code: string, email: string): Promise<{ providedBy: string }> {
    const { providedBy, userId } = await this.db.bypassRls(async (tx) => {
      // Locks the apartment, so two people can't take the last spot at once.
      const [apartment] = await tx
        .select({
          id: communityApartments.id,
          communityId: communityApartments.communityId,
        })
        .from(communityApartments)
        .where(
          and(
            eq(communityApartments.code, code),
            isNull(communityApartments.movedOutAt),
          ),
        )
        .for('update');
      const [community] = apartment
        ? await tx
            .select({
              name: communities.displayName,
              limit: communities.accountsPerApartment,
              isCurrent: sql<boolean>`(
                SELECT ${communityCurrentUntil} > now()
                FROM communities c WHERE c.id = ${apartment.communityId}
              )`,
            })
            .from(communities)
            .where(eq(communities.id, apartment.communityId))
        : [];
      // One answer for every reason, so codes can't be tested for more.
      if (!apartment || !community?.isCurrent)
        throw new NotFoundException(
          "That code isn't working. Check the card, or ask your community for a new one.",
        );

      const taken = await tx
        .select({ email: communityAccounts.email })
        .from(communityAccounts)
        .where(
          and(
            eq(communityAccounts.apartmentId, apartment.id),
            isNull(communityAccounts.removedAt),
          ),
        );
      const [user] = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(sql`lower(${users.email})`, email))
        .limit(1);
      if (!taken.some((account) => account.email === email)) {
        if (taken.length >= community.limit)
          throw new ConflictException(
            `All ${community.limit} accounts for this apartment are in use. Anyone else can still be invited to a plan for free.`,
          );
        await tx.insert(communityAccounts).values({
          apartmentId: apartment.id,
          email,
          userId: user?.id,
        });
      }
      return { providedBy: community.name, userId: user?.id };
    });
    if (userId) await syncStoredPlans(this.db, this.email, [userId]);
    return { providedBy };
  }

  /**
   * Every night: link accounts that signed up since they were claimed, and
   * tell Loops about anyone whose coverage started or ended. Limits never
   * wait for this. They're worked out on every request.
   */
  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async refresh(): Promise<void> {
    try {
      const userIds = await this.db.bypassRls(async (tx) => {
        await tx
          .update(communityAccounts)
          .set({ userId: users.id })
          .from(users)
          .where(
            and(
              isNull(communityAccounts.userId),
              eq(communityAccounts.email, sql`lower(${users.email})`),
            ),
          );
        return this.recentlyCoveredInTx(tx);
      });
      await syncStoredPlans(this.db, this.email, userIds);
    } catch (error) {
      this.logger.error('Failed to refresh community accounts', error);
    }
  }

  /** Covered now, or until a few days ago. Loops skips anyone unchanged. */
  private async recentlyCoveredInTx(tx: DrizzleTransaction) {
    const rows = await tx.execute<{ user_id: string }>(sql`
      SELECT DISTINCT a.user_id
      FROM community_accounts a
      JOIN community_apartments p ON p.id = a.apartment_id
      JOIN communities c ON c.id = p.community_id
      WHERE a.user_id IS NOT NULL
        AND LEAST(
          a.removed_at,
          LEAST(p.moved_out_at, ${communityCurrentUntil})
            + ${windDown}
        ) > now() - interval '7 days'
    `);
    return rows.rows.map((row) => row.user_id);
  }

  // ── For the admin command ────────────────────────────────────────────────

  /**
   * Add a community and its apartments. Returns the codes for its cards.
   * @param input.isPilot - a free trial: nothing has been paid yet, and
   *   `paidThrough` is the day the trial ends
   */
  async create(input: {
    displayName: string;
    apartments: number;
    paidThrough: Date;
    isPilot?: boolean;
  }): Promise<{ id: string; codes: string[] }> {
    return this.db.bypassRls(async (tx) => {
      const [{ id }] = await tx
        .insert(communities)
        .values({
          displayName: input.displayName,
          paidThrough: input.paidThrough,
          firstPaidAt: input.isPilot ? null : new Date(),
        })
        .returning({ id: communities.id });
      return { id, codes: await this.addInTx(tx, id, input.apartments) };
    });
  }

  /** Add apartments to a community. Returns their codes. */
  addApartments(communityId: string, apartments: number): Promise<string[]> {
    return this.db.bypassRls((tx) => this.addInTx(tx, communityId, apartments));
  }

  private async addInTx(tx: DrizzleTransaction, id: string, howMany: number) {
    if (howMany < 1) return [];
    const rows = await tx
      .insert(communityApartments)
      .values(
        Array.from({ length: howMany }, () => ({
          communityId: id,
          code: newCode(),
        })),
      )
      .returning({ code: communityApartments.code });
    return rows.map((row) => row.code);
  }

  /**
   * They paid, for a month or a year: move the date, and undo a cancellation.
   * The first payment turns a pilot into a paying community.
   */
  async renew(communityId: string, paidThrough: Date): Promise<void> {
    await this.change(communityId, {
      paidThrough,
      cancelledAt: null,
      firstPaidAt: sql`COALESCE(${communities.firstPaidAt}, now())`,
    });
  }

  /** They're leaving. Coverage runs to the date they paid for, then winds down. */
  async cancel(communityId: string): Promise<void> {
    await this.change(communityId, { cancelledAt: new Date() });
  }

  private async change(
    communityId: string,
    values: PgUpdateSetSource<typeof communities>,
  ) {
    const changed = await this.db.bypassRls((tx) =>
      tx
        .update(communities)
        .set(values)
        .where(eq(communities.id, communityId))
        .returning({ id: communities.id }),
    );
    if (changed.length === 0) throw new NotFoundException('No such community');
  }

  /**
   * A family moved out. Theirs winds down from today, and the next residents
   * get the new code this returns.
   */
  async moveOut(code: string): Promise<string> {
    return this.db.bypassRls(async (tx) => {
      const [apartment] = await tx
        .update(communityApartments)
        .set({ movedOutAt: new Date() })
        .where(
          and(
            eq(communityApartments.code, code),
            isNull(communityApartments.movedOutAt),
          ),
        )
        .returning({ communityId: communityApartments.communityId });
      if (!apartment) throw new NotFoundException('No such apartment');
      const [next] = await this.addInTx(tx, apartment.communityId, 1);
      return next;
    });
  }

  /** Free a spot, for an email that was typed wrong. Ends straight away. */
  async removeAccount(code: string, email: string): Promise<void> {
    const removed = await this.db.bypassRls((tx) =>
      tx
        .update(communityAccounts)
        .set({ removedAt: new Date() })
        .where(
          and(
            eq(communityAccounts.email, email.trim().toLowerCase()),
            isNull(communityAccounts.removedAt),
            sql`${communityAccounts.apartmentId} IN (
              SELECT id FROM community_apartments WHERE code = ${code}
            )`,
          ),
        )
        .returning({ userId: communityAccounts.userId }),
    );
    if (removed.length === 0) throw new NotFoundException('No such account');
    const userIds = removed.flatMap((row) => row.userId ?? []);
    if (userIds.length > 0) await syncStoredPlans(this.db, this.email, userIds);
  }

  /** The only numbers a community's staff ever get. */
  async totals(communityId: string): Promise<CommunityTotals> {
    return this.db.bypassRls(async (tx) => {
      const [all] = await tx
        .select({ apartments: count() })
        .from(communityApartments)
        .where(
          and(
            eq(communityApartments.communityId, communityId),
            isNull(communityApartments.movedOutAt),
          ),
        );
      const [used] = await tx
        .select({
          apartments: sql<number>`count(DISTINCT ${communityApartments.id})::int`,
        })
        .from(communityApartments)
        .innerJoin(
          communityAccounts,
          eq(communityAccounts.apartmentId, communityApartments.id),
        )
        .where(
          and(
            eq(communityApartments.communityId, communityId),
            isNull(communityApartments.movedOutAt),
            isNull(communityAccounts.removedAt),
          ),
        );
      return {
        apartments: all.apartments,
        apartmentsUsing:
          used.apartments < SMALLEST_COUNT_SHOWN ? null : used.apartments,
      };
    });
  }
}

import { Injectable } from '@nestjs/common';
import { and, eq, isNotNull, isNull, or } from 'drizzle-orm';
import { DbService } from '../db/db.service';
import { ApiClsService } from '../lib/api-cls.service';
import { AccessLevel, PlanAccessRole } from '../lib/types/cls';
import { planIsLive } from '../plans/plans.constants';
import {
  entries,
  files,
  messages,
  plans,
  trustedContacts,
  wishes,
} from '../schema';

/** A plan-scoped record that files hang off, as named in file routes. */
export type FileParentRef =
  | { type: 'entry' | 'wish' | 'message'; id: string }
  | { type: 'file'; id: string };

export interface PlanAccessContext {
  role: PlanAccessRole;
  accessLevel?: AccessLevel;
  ownerId: string;
}

@Injectable()
export class PlanAccessService {
  constructor(
    private readonly db: DbService,
    private readonly cls: ApiClsService,
  ) {}

  /**
   * Determine the current user's access role for a given plan.
   *
   * Uses bypassRls because:
   * - The plans table RLS would filter out plans owned by others
   * - The trusted_contacts RLS only allows plan owners to query
   * - We need to check both ownership and trusted contact status
   *
   * Security: The query explicitly filters by the authenticated user's ID.
   *
   * A plan its owner has deleted gives no access to anyone, the owner
   * included, for as long as it is in its recovery window. Both branches
   * filter on `planIsLive()`, so guarded routes answer as they do for a plan
   * that doesn't exist.
   *
   * @param planId - the plan named in the request
   * @returns the caller's role on the plan, or null when they have none or
   *   the plan is deleted
   */
  async getPlanAccess(planId: string): Promise<PlanAccessContext | null> {
    const userId = this.cls.get('userId');
    if (!userId) return null;

    return this.db.bypassRls(async (tx) => {
      // Check ownership first (fast path)
      const [ownedPlan] = await tx
        .select({ id: plans.id })
        .from(plans)
        .where(
          and(eq(plans.id, planId), eq(plans.userId, userId), planIsLive()),
        );

      if (ownedPlan) {
        return { role: 'owner' as const, ownerId: userId };
      }

      // Check trusted contact access
      const [contact] = await tx
        .select({
          accessLevel: trustedContacts.accessLevel,
          planOwnerId: plans.userId,
        })
        .from(trustedContacts)
        .innerJoin(plans, eq(trustedContacts.planId, plans.id))
        .where(
          and(
            eq(trustedContacts.planId, planId),
            eq(trustedContacts.clerkUserId, userId),
            eq(trustedContacts.accessStatus, 'accepted'),
            eq(trustedContacts.accessTiming, 'immediate'),
            planIsLive(),
          ),
        );

      if (contact) {
        return {
          role: 'trusted_contact' as const,
          accessLevel: contact.accessLevel as AccessLevel,
          ownerId: contact.planOwnerId,
        };
      }

      return null;
    });
  }

  /**
   * Find the plan a file route's record belongs to.
   *
   * File routes carry an entry, wish, message or file id instead of a planId,
   * so the plan has to be looked up before plan access can be decided.
   *
   * Uses bypassRls so a trusted contact's request can resolve the owner's plan.
   * Only the plan id is returned; getPlanAccess still decides whether the
   * caller may use it.
   *
   * @param ref - the record named in the route
   * @returns the plan id, or null when the record doesn't exist
   */
  async resolvePlanId(ref: FileParentRef): Promise<string | null> {
    return this.db.bypassRls(async (tx) => {
      switch (ref.type) {
        case 'entry': {
          const [row] = await tx
            .select({ planId: entries.planId })
            .from(entries)
            .where(eq(entries.id, ref.id));
          return row?.planId ?? null;
        }
        case 'wish': {
          const [row] = await tx
            .select({ planId: wishes.planId })
            .from(wishes)
            .where(eq(wishes.id, ref.id));
          return row?.planId ?? null;
        }
        case 'message': {
          const [row] = await tx
            .select({ planId: messages.planId })
            .from(messages)
            .where(eq(messages.id, ref.id));
          return row?.planId ?? null;
        }
        case 'file': {
          // A file belongs to exactly one of an entry, wish or message.
          const [row] = await tx
            .select({
              entryPlanId: entries.planId,
              wishPlanId: wishes.planId,
              messagePlanId: messages.planId,
            })
            .from(files)
            .leftJoin(entries, eq(files.entryId, entries.id))
            .leftJoin(wishes, eq(files.wishId, wishes.id))
            .leftJoin(messages, eq(files.messageId, messages.id))
            .where(and(eq(files.id, ref.id), isNull(files.deletedAt)));
          if (!row) return null;
          return row.entryPlanId ?? row.wishPlanId ?? row.messagePlanId ?? null;
        }
      }
    });
  }

  /**
   * Whether a plan is deleted (in its recovery window, or past it and not
   * purged yet).
   *
   * For plan-scoped services that aren't behind PlanAccessGuard and rely on
   * RLS, which doesn't hide a deleted plan's rows. They ask this first and
   * answer as they do for a plan that doesn't exist.
   *
   * Uses bypassRls because a trusted contact can't read the plans table.
   * Only a yes or no leaves this method.
   *
   * @param planId - the plan named in the request
   * @returns true when the plan exists and is deleted; false for an unknown
   *   or live plan
   */
  async isPlanDeleted(planId: string): Promise<boolean> {
    return this.db.bypassRls(async (tx) => {
      const [deletedPlan] = await tx
        .select({ id: plans.id })
        .from(plans)
        .where(and(eq(plans.id, planId), isNotNull(plans.deletedAt)));
      return !!deletedPlan;
    });
  }

  /**
   * Whether the record a file route names belongs to a deleted plan.
   *
   * File routes are not refused by FilePlanAccessGuard when the caller has no
   * access; they rely on RLS to answer 404. RLS still shows a deleted plan's
   * records to its owner and its trusted contacts, so FilesService asks this
   * before it reads or changes anything.
   *
   * Uses bypassRls because a trusted contact can't read the plans table.
   * Only a yes or no leaves this method.
   *
   * @param ref - the record named in the route
   * @returns true when the record exists and its plan is deleted; false for
   *   an unknown record or a live plan
   */
  async isInDeletedPlan(ref: FileParentRef): Promise<boolean> {
    return this.db.bypassRls(async (tx) => {
      const deleted = isNotNull(plans.deletedAt);
      switch (ref.type) {
        case 'entry': {
          const [row] = await tx
            .select({ planId: plans.id })
            .from(entries)
            .innerJoin(plans, eq(entries.planId, plans.id))
            .where(and(eq(entries.id, ref.id), deleted));
          return !!row;
        }
        case 'wish': {
          const [row] = await tx
            .select({ planId: plans.id })
            .from(wishes)
            .innerJoin(plans, eq(wishes.planId, plans.id))
            .where(and(eq(wishes.id, ref.id), deleted));
          return !!row;
        }
        case 'message': {
          const [row] = await tx
            .select({ planId: plans.id })
            .from(messages)
            .innerJoin(plans, eq(messages.planId, plans.id))
            .where(and(eq(messages.id, ref.id), deleted));
          return !!row;
        }
        case 'file': {
          // A file belongs to exactly one of an entry, wish or message.
          const [row] = await tx
            .select({ planId: plans.id })
            .from(files)
            .leftJoin(entries, eq(files.entryId, entries.id))
            .leftJoin(wishes, eq(files.wishId, wishes.id))
            .leftJoin(messages, eq(files.messageId, messages.id))
            .innerJoin(
              plans,
              or(
                eq(plans.id, entries.planId),
                eq(plans.id, wishes.planId),
                eq(plans.id, messages.planId),
              ),
            )
            .where(and(eq(files.id, ref.id), deleted));
          return !!row;
        }
      }
    });
  }
}

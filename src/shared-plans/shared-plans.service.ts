import { Injectable, NotFoundException } from '@nestjs/common';
import { and, eq, or } from 'drizzle-orm';
import { sameEmail } from '../lib/same-email';
import { InvitationActionsService } from '../access-invitations/invitation-actions.service';
import { DbService } from '../db/db.service';
import { ApiClsService } from '../lib/api-cls.service';
import { AccessLevel } from '../lib/types/cls';
import { getPermissionsForAccessLevel } from '../plan-access/plan-permissions';
import { planIsLive } from '../plans/plans.constants';
import { plans, trustedContacts, users } from '../schema';

@Injectable()
export class SharedPlansService {
  constructor(
    private readonly db: DbService,
    private readonly cls: ApiClsService,
    private readonly invitationActions: InvitationActionsService,
  ) {}

  /**
   * List all plans shared with the current user.
   *
   * Uses bypassRls because the query needs to cross RLS boundaries:
   * - trusted_contacts RLS only allows plan owners
   * - plans/users RLS only allows own records
   *
   * Security: Explicitly filters by the authenticated user's clerk_user_id.
   *
   * A plan its owner deleted is left out until it is restored.
   */
  async findAll() {
    const userId = this.cls.requireUserId();

    return this.db.bypassRls(async (tx) => {
      const userEmail = await this.getUserEmail(tx, userId);

      const rows = await tx
        .select({
          planId: plans.id,
          planName: plans.name,
          planType: plans.planType,
          forName: plans.forName,
          forLastName: plans.forLastName,
          ownerId: plans.userId,
          ownerFirstName: users.firstName,
          ownerLastName: users.lastName,
          ownerAvatarUrl: users.avatarUrl,
          accessLevel: trustedContacts.accessLevel,
          accessTiming: trustedContacts.accessTiming,
          accessStatus: trustedContacts.accessStatus,
          acceptedAt: trustedContacts.acceptedAt,
        })
        .from(trustedContacts)
        .innerJoin(plans, eq(plans.id, trustedContacts.planId))
        .innerJoin(users, eq(users.id, plans.userId))
        .where(
          and(
            planIsLive(),
            eq(trustedContacts.accessTiming, 'immediate'),
            or(
              and(
                eq(trustedContacts.clerkUserId, userId),
                eq(trustedContacts.accessStatus, 'accepted'),
              ),
              ...(userEmail
                ? [
                    and(
                      sameEmail(trustedContacts.email, userEmail),
                      eq(trustedContacts.accessStatus, 'pending'),
                    ),
                  ]
                : []),
            ),
          ),
        )
        .orderBy(trustedContacts.acceptedAt);

      return rows.map((row) => ({
        ...row,
        permissions: getPermissionsForAccessLevel(
          row.accessLevel as AccessLevel,
        ),
      }));
    });
  }

  /**
   * Get details of a specific shared plan including the user's access level.
   *
   * @throws NotFoundException when the plan isn't shared with the user, or
   *   its owner deleted it
   */
  async findOne(planId: string) {
    const userId = this.cls.requireUserId();

    const result = await this.db.bypassRls(async (tx) => {
      const userEmail = await this.getUserEmail(tx, userId);

      const [row] = await tx
        .select({
          planId: plans.id,
          planName: plans.name,
          planType: plans.planType,
          forName: plans.forName,
          forLastName: plans.forLastName,
          ownerId: plans.userId,
          planCreatedAt: plans.createdAt,
          ownerFirstName: users.firstName,
          ownerLastName: users.lastName,
          ownerAvatarUrl: users.avatarUrl,
          accessLevel: trustedContacts.accessLevel,
          accessTiming: trustedContacts.accessTiming,
          accessStatus: trustedContacts.accessStatus,
          acceptedAt: trustedContacts.acceptedAt,
        })
        .from(trustedContacts)
        .innerJoin(plans, eq(plans.id, trustedContacts.planId))
        .innerJoin(users, eq(users.id, plans.userId))
        .where(
          and(
            eq(trustedContacts.planId, planId),
            planIsLive(),
            eq(trustedContacts.accessTiming, 'immediate'),
            or(
              and(
                eq(trustedContacts.clerkUserId, userId),
                eq(trustedContacts.accessStatus, 'accepted'),
              ),
              ...(userEmail
                ? [
                    and(
                      sameEmail(trustedContacts.email, userEmail),
                      eq(trustedContacts.accessStatus, 'pending'),
                    ),
                  ]
                : []),
            ),
          ),
        );

      return row;
    });

    if (!result) {
      throw new NotFoundException('Shared plan not found');
    }

    return {
      ...result,
      permissions: getPermissionsForAccessLevel(
        result.accessLevel as AccessLevel,
      ),
    };
  }

  /**
   * Accept a pending invitation for the current user.
   * Matches by plan ID + current user's email.
   */
  async acceptInvitation(planId: string) {
    const userId = this.cls.requireUserId();

    return this.db.bypassRls(async (tx) => {
      const trustedContact = await this.findPendingInvitation(
        tx,
        planId,
        userId,
      );
      return this.invitationActions.performAccept(tx, trustedContact, userId);
    });
  }

  /**
   * Decline a pending invitation for the current user.
   * Matches by plan ID + current user's email.
   */
  async declineInvitation(planId: string) {
    const userId = this.cls.requireUserId();

    return this.db.bypassRls(async (tx) => {
      const trustedContact = await this.findPendingInvitation(
        tx,
        planId,
        userId,
      );
      return this.invitationActions.performDecline(tx, trustedContact);
    });
  }

  /**
   * Find a pending invitation for the given plan matching the current user's email.
   *
   * @throws NotFoundException when there is none, or the plan is deleted (the
   *   invitation can't be accepted or declined until the plan is back)
   */
  private async findPendingInvitation(
    tx: Parameters<Parameters<DbService['bypassRls']>[0]>[0],
    planId: string,
    userId: string,
  ) {
    const userEmail = await this.getUserEmail(tx, userId);
    if (!userEmail) {
      throw new NotFoundException('Invitation not found');
    }

    const [found] = await tx
      .select({ trustedContact: trustedContacts })
      .from(trustedContacts)
      .innerJoin(plans, eq(plans.id, trustedContacts.planId))
      .where(
        and(
          eq(trustedContacts.planId, planId),
          sameEmail(trustedContacts.email, userEmail),
          eq(trustedContacts.accessStatus, 'pending'),
          planIsLive(),
        ),
      );
    const trustedContact = found?.trustedContact;

    if (!trustedContact) {
      throw new NotFoundException('Invitation not found');
    }

    return trustedContact;
  }

  private async getUserEmail(
    tx: Parameters<Parameters<DbService['bypassRls']>[0]>[0],
    userId: string,
  ): Promise<string | null> {
    const [user] = await tx
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, userId));
    return user?.email ?? null;
  }
}

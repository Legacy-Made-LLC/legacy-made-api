import { AccessLevel } from './types/cls';

/**
 * Display labels for access levels. This is the single source of truth
 * for how access level values are presented to users in emails and other UI.
 */
export const ACCESS_LEVEL_LABELS: Record<AccessLevel, string> = {
  full_edit: 'Can Edit',
  full_view: 'View Only',
  limited_view: 'Limited View',
};

/**
 * Descriptions of what each access level grants, written from the
 * perspective of the contact (e.g., "can now view and edit your plan").
 */
export const ACCESS_LEVEL_DESCRIPTIONS: Record<AccessLevel, string> = {
  full_edit: 'can now view and edit your plan',
  full_view: 'can now view all information in your plan',
  limited_view: 'can now view your wishes and messages',
};

/**
 * Descriptions used in invitation emails, written from the perspective
 * of what the contact is being invited to do.
 */
export const ACCESS_LEVEL_INVITATION_DESCRIPTIONS: Record<
  Exclude<AccessLevel, 'full_edit'>,
  string
> = {
  full_view:
    'view all information in their legacy plan, including important entries, wishes, and messages',
  limited_view: 'view wishes and personal messages',
};

/**
 * What an accepted contact can now do, for text sent to the plan's owner.
 *
 * @param accessLevel the contact's access level
 * @param planSubjectName dependent plans only: what the owner calls the person
 *   the plan is about ("Mom"). Omit for a self plan.
 * @returns a clause such as "can now view and edit your plan", or
 *   "can now view and edit Mom's plan" for a dependent plan
 */
export function describeGrantedAccess(
  accessLevel: AccessLevel,
  planSubjectName?: string,
): string {
  if (!planSubjectName) return ACCESS_LEVEL_DESCRIPTIONS[accessLevel];

  const descriptions: Record<AccessLevel, string> = {
    full_edit: `can now view and edit ${planSubjectName}'s plan`,
    full_view: `can now view all information in ${planSubjectName}'s plan`,
    limited_view: `can now view ${planSubjectName}'s wishes and messages`,
  };
  return descriptions[accessLevel];
}

/**
 * What a contact is being invited to view, for invitation emails.
 *
 * The dependent-plan clauses follow "<owner> manages a Legacy Made plan for
 * <first name> and has invited you to", so the full-view one says "it" for
 * the plan instead of naming the plan and its subject again.
 *
 * @param accessLevel the view-only access level being offered
 * @param subjectFirstName dependent plans only: first name of the person the
 *   plan is about. Omit for a self plan.
 * @returns a clause such as "view wishes and personal messages", or
 *   "view Linda's wishes and personal messages" for a dependent plan
 */
export function describeInvitedAccess(
  accessLevel: Exclude<AccessLevel, 'full_edit'>,
  subjectFirstName?: string,
): string {
  if (!subjectFirstName) {
    return ACCESS_LEVEL_INVITATION_DESCRIPTIONS[accessLevel];
  }

  const descriptions: Record<Exclude<AccessLevel, 'full_edit'>, string> = {
    full_view:
      'view everything in it, including important entries, wishes, and messages',
    limited_view: `view ${subjectFirstName}'s wishes and personal messages`,
  };
  return descriptions[accessLevel];
}

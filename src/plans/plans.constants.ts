/** Who a dependent plan's subject is to its owner. Stored in plans.for_relationship. */
export const PLAN_RELATIONSHIPS = [
  'mother',
  'father',
  'spouse_partner',
  'grandparent',
  'other',
] as const;

export type PlanRelationship = (typeof PLAN_RELATIONSHIPS)[number];

/** Why a user signed up. Stored in users.signup_intent. */
export type SignupIntent = 'self' | 'other';

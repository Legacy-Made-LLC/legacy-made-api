/**
 * Plan and owner columns needed to name a plan in emails and notifications.
 * Every name part may be null, empty or padded with whitespace.
 */
export interface PlanDisplayInput {
  /** `plans.planType`: 'self' or 'dependent'. Anything else counts as 'self'. */
  planType: string | null | undefined;
  /** `plans.forName`: the subject's first name on a dependent plan. */
  forName?: string | null;
  /** `plans.forLastName`: the subject's last name on a dependent plan. */
  forLastName?: string | null;
  /**
   * `plans.forCalledName`: what the owner calls the subject ("Mom").
   * Private to the owner. Leave it out when wording text for anyone else.
   */
  forCalledName?: string | null;
  /** `users.firstName` of the plan's owner. */
  ownerFirstName?: string | null;
  /** `users.lastName` of the plan's owner. */
  ownerLastName?: string | null;
}

/** Names to use when wording text about a plan. */
export interface PlanDisplay {
  /**
   * True when the text should name someone other than the owner: a dependent
   * plan with a name for its subject.
   */
  isDependent: boolean;
  /** The owner's "First Last". Empty when the owner has no name. */
  ownerFullName: string;
  /** The person the plan is about, as "First Last". Safe to show to anyone. */
  subjectFullName: string;
  /** First name of the person the plan is about. Safe to show to anyone. */
  subjectFirstName: string;
  /**
   * What to call the subject in text sent to the owner: the called name, or
   * else the first name. Null when `isDependent` is false, where owner-facing
   * text says "your". Never show it to anyone but the owner.
   */
  ownerFacingName: string | null;
}

/**
 * Trims a name part.
 *
 * @param part a name column value
 * @returns the trimmed value, or '' for null, undefined and blank values
 */
function clean(part: string | null | undefined): string {
  return part?.trim() ?? '';
}

/**
 * Works out who a plan is about and how to name them.
 *
 * - Self plan: the subject is the owner.
 * - Dependent plan: the subject is the person in the `for*` columns.
 * - Dependent plan with neither `forName` nor `forLastName`: treated as a self
 *   plan, so callers never print an empty name.
 *
 * @param input plan and owner name columns; parts may be null or blank
 * @returns the names to use, all trimmed
 */
export function getPlanDisplay(input: PlanDisplayInput): PlanDisplay {
  const ownerFirstName = clean(input.ownerFirstName);
  const ownerFullName = [ownerFirstName, clean(input.ownerLastName)]
    .filter(Boolean)
    .join(' ');

  const subjectNameParts = [
    clean(input.forName),
    clean(input.forLastName),
  ].filter(Boolean);

  if (input.planType !== 'dependent' || subjectNameParts.length === 0) {
    return {
      isDependent: false,
      ownerFullName,
      subjectFullName: ownerFullName,
      subjectFirstName: ownerFirstName,
      ownerFacingName: null,
    };
  }

  // With no first name, the last name stands in for it.
  const subjectFirstName = subjectNameParts[0];

  return {
    isDependent: true,
    ownerFullName,
    subjectFullName: subjectNameParts.join(' '),
    subjectFirstName,
    ownerFacingName: clean(input.forCalledName) || subjectFirstName,
  };
}

/**
 * The person a dependent plan is about, as named to people other than the
 * owner (trusted contacts). Never built from the owner's called name.
 */
export interface DependentPlanSubject {
  /** "First Last", or just the first name when there is no last name. */
  fullName: string;
  firstName: string;
}

import { z } from 'zod';
import { PLAN_RELATIONSHIPS } from '../plans.constants';

/**
 * Characters a name can't contain:
 * - control characters (Cc): line breaks, tabs, NUL, escape
 * - the line and paragraph separators (U+2028, U+2029)
 * - format characters (Cf) that hide or reorder text: zero-width space, bidi
 *   marks and overrides, word joiner, byte order mark
 *
 * Three kinds of format character are allowed, because real names and emoji
 * need them:
 * - zero-width non-joiner and joiner (U+200C, U+200D): Persian and Indic
 *   names, and joined emoji such as a family or a flag
 * - tag characters (U+E0020 to U+E007F): the flags of England, Scotland and
 *   Wales
 */
const FORBIDDEN_NAME_CHARACTER =
  /[\p{Cc}\u2028\u2029]|(?![\u200C\u200D\u{E0020}-\u{E007F}])\p{Cf}/u;

/** The joiners allowed in names. Removed before looking for a link. */
const ALLOWED_JOINERS = /[\u200C\u200D]/g;

/**
 * Signs of a link, in any letter case:
 * - a URL scheme: "://", or "http:", "https:", "mailto:", "ftp:"
 * - a host that starts with "www."
 * - a bare domain with a common ending: "example.com", "bit.ly/x". Mail
 *   apps turn these into links without a scheme.
 *
 * "Awww." and "St. John" are not links: "www" must start a word, and a
 * domain ending must follow its period directly.
 */
const LINK_MARKER =
  /:\/\/|\b(?:https?|mailto|ftp):|\bwww\.|[\p{L}\p{N}]\.(?:com|net|org|io|co|ly|me|app|info|biz|xyz|link|site|online|top|ru|cn)\b/iu;

/**
 * A name the owner types: a person's name or a plan's nickname. These are
 * printed in emails and push notifications to other people, so they must stay
 * one line of visible text that isn't a link.
 *
 * - Trimmed, 1 to `maxLength` characters (UTF-16 units, so an emoji counts
 *   as two or more).
 * - None of the characters in FORBIDDEN_NAME_CHARACTER.
 * - Nothing that reads as a link (LINK_MARKER).
 * - Runs of spaces inside the name are stored as one space.
 * - Everything else is allowed: apostrophes, hyphens, periods, digits, "&",
 *   emoji, any script.
 *
 * @param maxLength - longest value accepted, counted after trimming
 * @returns the schema for one name field
 */
export function displayNameSchema(maxLength: number) {
  return z
    .string()
    .trim()
    .min(1)
    .max(maxLength)
    .refine((value) => !FORBIDDEN_NAME_CHARACTER.test(value), {
      error: "Names can't contain line breaks or invisible characters",
    })
    .refine((value) => !LINK_MARKER.test(value.replace(ALLOWED_JOINERS, '')), {
      error: "Names can't contain a web address",
    })
    .transform((value) => value.replace(/\s+/g, ' '));
}

/** Optional name the owner gives a plan ("Mom's Wishes"). */
export const planNicknameSchema = displayNameSchema(60);

/**
 * The person a dependent plan is for.
 * - forName: first name, shown to every viewer and in emails.
 * - forCalledName: what the owner calls them ("Mom"); only the owner sees it.
 * - forEmail: unverified; stored trimmed and lowercase. Nothing is sent to it.
 */
export const planSubjectSchema = z.object({
  forName: displayNameSchema(60),
  forLastName: displayNameSchema(60).nullish(),
  forCalledName: displayNameSchema(40).nullish(),
  forRelationship: z.enum(PLAN_RELATIONSHIPS).nullish(),
  forEmail: z
    .string()
    .trim()
    .pipe(z.email().max(254))
    .transform((email) => email.toLowerCase())
    .nullish(),
});

/**
 * One copy of the new plan's DEK, wrapped for one of the owner's device keys.
 * - encryptedDek: base64 RSA-OAEP ciphertext. A 4096-bit key wraps to 684
 *   characters, so the cap leaves room without accepting arbitrary blobs.
 * - keyVersion: the active device key it was wrapped for.
 */
export const planDekCopySchema = z.strictObject({
  encryptedDek: z.string().min(1).max(4096),
  keyVersion: z.number().int().positive(),
});

/**
 * Device copies sent with a new plan: one for each of the owner's active
 * device keys. An empty array means the same as leaving `deks` out.
 * Recovery-document and escrow copies are added afterwards through the
 * /encryption endpoints.
 */
const planDekCopiesSchema = z.array(planDekCopySchema).max(50);

export const createPlanSchema = z.discriminatedUnion('planType', [
  z.strictObject({
    planType: z.literal('self'),
    nickname: planNicknameSchema.nullish(),
    deks: planDekCopiesSchema.optional(),
  }),
  z.strictObject({
    planType: z.literal('dependent'),
    nickname: planNicknameSchema.nullish(),
    deks: planDekCopiesSchema.optional(),
    ...planSubjectSchema.shape,
  }),
]);

// A discriminated union can't extend createZodDto (see CLAUDE.md); the
// controller validates with ZodValidationPipe(createPlanSchema).
export type CreatePlanDto = z.infer<typeof createPlanSchema>;
export type PlanDekCopyDto = z.infer<typeof planDekCopySchema>;

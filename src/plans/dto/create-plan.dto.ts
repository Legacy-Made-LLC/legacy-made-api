import { z } from 'zod';
import { PLAN_RELATIONSHIPS } from '../plans.constants';

/** Control (Cc) or format (Cf) characters anywhere in a value. */
const CONTROL_OR_FORMAT_CHARACTER = /[\p{Cc}\p{Cf}]/u;

/** The start of a link: a URL scheme separator or a "www." host. */
const LINK_MARKER = /:\/\/|www\./i;

/**
 * A name the owner types: a person's name or a plan's nickname. These are
 * printed in emails and push notifications to other people, so they must stay
 * one line of visible text that isn't a link.
 *
 * - Trimmed, 1 to `maxLength` characters.
 * - No control or format characters: line breaks, NUL, bidi overrides,
 *   zero-width characters.
 * - No "://" or "www." (any letter case).
 * - Everything else is allowed: apostrophes, hyphens, periods, digits, "&",
 *   any script.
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
    .refine((value) => !CONTROL_OR_FORMAT_CHARACTER.test(value), {
      error: "Names can't contain line breaks or invisible characters",
    })
    .refine((value) => !LINK_MARKER.test(value), {
      error: "Names can't contain a web address",
    });
}

/** Optional name the owner gives a plan ("Mom's Wishes"). */
export const planNicknameSchema = displayNameSchema(60);

/**
 * The person a dependent plan is for.
 * - forName: first name, shown to every viewer and in emails.
 * - forCalledName: what the owner calls them ("Mom"); only the owner sees it.
 * - forEmail: unverified and stored lowercase. Nothing is sent to it.
 */
export const planSubjectSchema = z.object({
  forName: displayNameSchema(60),
  forLastName: displayNameSchema(60).nullish(),
  forCalledName: displayNameSchema(40).nullish(),
  forRelationship: z.enum(PLAN_RELATIONSHIPS).nullish(),
  forEmail: z
    .email()
    .max(254)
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
